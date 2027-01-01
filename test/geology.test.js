const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { registerGeologyRoutes, queryGeology } = require('../server/routes/geology');

test('point queries use the provincial polygon layers and geographic coordinates', async () => {
  for (const [kind, id, field] of [['bedrock', 11, 'UNIT_DESC'], ['surficial', 16, 'THICKNESS']]) {
    const result = await queryGeology(kind, 44.65, -63.57, async (url, options) => {
      const request = new URL(url);
      assert.equal(request.hostname, 'fletcher.novascotia.ca');
      assert.ok(request.pathname.endsWith('/' + id + '/query'));
      assert.equal(request.searchParams.get('geometry'), '-63.57,44.65');
      assert.equal(request.searchParams.get('geometryType'), 'esriGeometryPoint');
      assert.equal(request.searchParams.get('inSR'), '4326');
      assert.equal(request.searchParams.get('spatialRel'), 'esriSpatialRelIntersects');
      assert.equal(request.searchParams.get('returnGeometry'), 'false');
      assert.ok(request.searchParams.get('outFields').split(',').includes(field));
      assert.ok(options.signal);
      return { ok: true, json: async () => ({ features: [{ attributes: { [field]: 'example' } }], exceededTransferLimit: true }) };
    });
    assert.deepEqual(result, { units: [{ [field]: 'example' }], truncated: true });
  }
});

test('query reports no mapped units and rejects ArcGIS or HTTP errors', async () => {
  for (const data of [{ error: { message: 'failure' } }, { features: [{ attributes: null }] }]) {
    await assert.rejects(queryGeology('bedrock', 44, -63, async () => ({ ok: true, json: async () => data })));
  }
  await assert.rejects(queryGeology('bedrock', 44, -63, async () => ({ ok: false, status: 503 })));
  assert.deepEqual(await queryGeology('bedrock', 44, -63, async () => ({ ok: true, json: async () => ({ features: [] }) })), { units: [], truncated: false });
});

test('route rejects invalid layer names and coordinates without upstream calls', async () => {
  let handler;
  let calls = 0;
  registerGeologyRoutes({ get(route, fn) { if (route === '/api/geology/:kind') handler = fn; } }, { fetchImpl: async () => { calls++; } });
  for (const [kind, query] of [['constructor', { lat: '44', lng: '-63' }], ['bedrock', { lat: '91', lng: '-63' }], ['bedrock', { lat: ' ', lng: '-63' }], ['surficial', { lat: ['44'], lng: '-63' }], ['bedrock', { lat: '44' }]]) {
    const res = { status(n) { this.code = n; return this; }, json(data) { this.body = data; } };
    await handler({ params: { kind }, query }, res);
    assert.equal(res.code, 400);
  }
  assert.equal(calls, 0);
});

function harness(kinds, fetchImpl, mapWidth = 1000) {
  const handlers = new Map();
  const layers = new Map(['bedrock', 'surficial'].map(k => [k, { id: k }]));
  const enabled = new Set(kinds.map(k => layers.get(k)));
  const map = {
    current: null,
    getSize() { return { x: mapWidth }; },
    on(events, fn) { for (const e of events.split(' ')) handlers.set(e, fn); },
    hasLayer(layer) { return enabled.has(layer); },
    closePopup(popup) { if (this.current === popup) { this.current = null; handlers.get('popupclose')({ popup }); } },
  };
  const L = { GridLayer: { extend() { return function () {}; } }, popup(options) {
    return {
      options,
      setLatLng() { return this; },
      setContent(content) { this.content = content; return this; },
      openOn(map) { if (map.current) map.closePopup(map.current); map.current = this; return this; },
    };
  } };
  const context = { L, window: {}, fetch: fetchImpl, URLSearchParams, AbortController };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/src/modules/maplayers.js'), 'utf8'), context);
  context.window.NSPAMapLayers.installGeologyIdentify(map, layers);
  return { map, click: () => handlers.get('click')({ latlng: { lat: 44.65, lng: -63.57 } }), remove(kind) { const layer = layers.get(kind); enabled.delete(layer); handlers.get('layerremove')({ layer }); } };
}

const response = units => ({ ok: true, json: async () => ({ units }) });
test('map makes no queries with geology off; both active layers appear in one escaped popup', async () => {
  let calls = 0;
  const off = harness([], async () => { calls++; });
  await off.click();
  assert.equal(calls, 0);
  assert.equal(off.map.current, null);
  const urls = [];
  const on = harness(['bedrock', 'surficial'], async url => {
    urls.push(url);
    return url.includes('bedrock') ? response([{ UNIT_NAME: 'Halifax Formation', UNIT_DESC: '<script>bad</script>', AGE_DESC: 'Cambrian' }]) : response([{ UNIT: 'Stony Till Plain', ORIGIN: 'Glacial', THICKNESS: '2–20 m' }]);
  });
  await on.click();
  assert.equal(urls.length, 2);
  assert.match(on.map.current.content, /Halifax Formation/);
  assert.match(on.map.current.content, /Stony Till Plain/);
  assert.match(on.map.current.content, /2–20 m/);
  assert.match(on.map.current.content, /&lt;script&gt;/);
  assert.doesNotMatch(on.map.current.content, /<script>/);
});

test('one active layer, no match, and partial upstream failure are handled', async () => {
  const one = harness(['bedrock'], async url => { assert.match(url, /bedrock/); return response([]); });
  await one.click();
  assert.match(one.map.current.content, /No mapped unit/);
  assert.doesNotMatch(one.map.current.content, /Surficial geology/);
  const both = harness(['bedrock', 'surficial'], async url => url.includes('bedrock') ? { ok: false } : response([{ UNIT: 'Till' }]));
  await both.click();
  assert.match(both.map.current.content, /Could not load this layer/);
  assert.match(both.map.current.content, /Till/);
});

test('dismissed and removed geology popups ignore late responses', async () => {
  for (const dismiss of [h => h.map.closePopup(h.map.current), h => h.remove('bedrock')]) {
    let resolve;
    let signal;
    const h = harness(['bedrock'], (_, opts) => { signal = opts.signal; return new Promise(r => { resolve = r; }); });
    const pending = h.click();
    assert.match(h.map.current.content, /Looking up geology/);
    dismiss(h);
    assert.equal(signal.aborted, true);
    resolve(response([{ UNIT_NAME: 'Late result' }]));
    await pending;
    assert.equal(h.map.current, null);
  }
});

test('a newer map click wins over an earlier slow response', async () => {
  const pending = [];
  const h = harness(['bedrock'], (_, opts) => new Promise(resolve => pending.push({ resolve, signal: opts.signal })));
  const a = h.click();
  const b = h.click();
  assert.equal(pending[0].signal.aborted, true);
  pending[1].resolve(response([{ UNIT_NAME: 'New location' }]));
  await b;
  pending[0].resolve(response([{ UNIT_NAME: 'Old location' }]));
  await a;
  assert.match(h.map.current.content, /New location/);
  assert.doesNotMatch(h.map.current.content, /Old location/);
});

test('geology popup is wide on desktop and fits a narrow map', async () => {
  for (const [mapWidth, expectedWidth] of [[1000, 440], [340, 292]]) {
    const h = harness(['bedrock'], async () => response([{ UNIT_NAME: 'Example' }]), mapWidth);
    await h.click();
    assert.match(h.map.current.content, new RegExp('width:' + expectedWidth + 'px'));
    assert.equal(h.map.current.options.maxWidth, 440);
    assert.match(h.map.current.content, /max-width:calc\(100vw - 48px\)/);
  }
});

test('published geometry identifies both layers at Halifax and no units in open ocean', async () => {
  const { identifySnapshot } = require('../server/routes/geologySnapshot');
  for (const kind of ['bedrock','surficial']) {
    const result = await identifySnapshot(kind,44.65,-63.57);
    assert.ok(result.units.length > 0);
    assert.equal(result.source,'snapshot');
    assert.equal((await identifySnapshot(kind,40,-60)).units.length,0);
    assert.ok(result.units.every(unit => /^#[0-9a-f]{6}$/.test(unit.fillColor)));
  }
});

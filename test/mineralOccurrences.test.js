const test = require('node:test');
const assert = require('node:assert/strict');
const { createMineralOccurrenceService } = require('../server/services/mineralOccurrences');
const { registerMineralOccurrenceRoutes } = require('../server/routes/mineralOccurrences');

const point = i => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [-63, 45] },
  properties: { objectid: i, geo_num: 'G-' + i, occ_num: 'TEST-' + i, name: 'Synthetic occurrence', comm_prim: 'Au', occ_type: 'Occurrence' },
});
const collection = features => ({ type: 'FeatureCollection', features });
const snapshot = JSON.stringify({
  ...collection([point(999)]),
  source: { url: 'https://novascotia.ca/natr/meb/download/dp002.asp', version: '13 (2026)' },
});
const response = data => ({ ok: true, json: async () => data });

test('live service pages beyond 2000 and retains expected popup properties', async () => {
  const offsets = [];
  const service = createMineralOccurrenceService({
    sourceMode: 'live',
    fetchImpl: async url => {
      const request = new URL(url);
      assert.equal(request.origin + request.pathname, 'https://fisher.novascotia.ca/server/rest/services/Hosted/DBO_MODB_PROD/FeatureServer/0/query');
      if (request.searchParams.get('returnCountOnly') === 'true') return response({ count: 2002 });
      assert.equal(request.searchParams.get('orderByFields'), 'objectid ASC');
      assert.ok(request.searchParams.get('outFields').startsWith('objectid,geo_num,'));
      assert.equal(request.searchParams.get('outSR'), '4326');
      const offset = Number(request.searchParams.get('resultOffset'));
      offsets.push(offset);
      return response(collection(Array.from({ length: offset === 0 ? 2000 : 2 }, (_, i) => point(offset + i))));
    },
    readFile: async () => { throw Error('must not read fallback'); },
  });
  const [data, meta] = await Promise.all([service.loadMineralOccurrences(), service.getMetadata()]);
  assert.deepEqual(offsets, [0, 2000]);
  assert.equal(meta.count, 2002);
  assert.equal(meta.fallback, false);
  assert.equal(data.features[2001].properties.ID, 'TEST-2001');
  assert.equal(data.features[2001].properties.Commodity, 'Au');
});

test('network failure loads labeled official snapshot and retries live later', async () => {
  let available = false;
  let time = 0;
  const service = createMineralOccurrenceService({
    sourceMode: 'live',
    geojsonPath: 'fixture.geojson',
    readFile: async () => snapshot,
    now: () => time,
    fetchImpl: async url => {
      if (!available) throw new Error('fetch failed');
      if (new URL(url).searchParams.get('returnCountOnly') === 'true') return response({ count: 1 });
      return response(collection([point(1)]));
    },
  });
  const m = await service.getMetadata();
  assert.equal(m.fallback, true);
  assert.equal(m.version, '13 (2026)');
  assert.equal((await service.loadMineralOccurrences()).features[0].properties.ID, 'TEST-999');
  available = true;
  time = 301000;
  assert.equal((await service.getMetadata()).fallback, false);
  assert.equal((await service.loadMineralOccurrences()).features[0].properties.ID, 'TEST-1');
});

test('does not pretend unverified local data are official; unavailable route is clear', async () => {
  const service = createMineralOccurrenceService({
    sourceMode: 'live',
    geojsonPath: 'unverified.geojson',
    readFile: async () => JSON.stringify(collection([point(99)])),
    fetchImpl: async () => { throw new Error('fetch failed'); },
  });
  await assert.rejects(service.loadMineralOccurrences(), { code: 'OCCURRENCES_UNAVAILABLE' });
  const routes = new Map();
  registerMineralOccurrenceRoutes({ get(path, handler) { routes.set(path, handler); } }, { mineralOccurrences: service });
  const res = { status(n) { this.statusCode = n; return this; }, json(data) { this.body = data; }, setHeader() {} };
  await routes.get('/api/mineral-occurrences/meta')({}, res);
  assert.equal(res.body.available, false);
  assert.match(res.body.hint, /temporarily unavailable/);
  await routes.get('/api/mineral-occurrences')({}, res);
  assert.equal(res.statusCode, 503);
});

test('retains and labels last known live data during refresh failure', async () => {
  let available = true;
  let time = 0;
  const service = createMineralOccurrenceService({
    sourceMode: 'live',
    now: () => time,
    fetchImpl: async url => {
      if (!available) throw new Error('fetch failed');
      if (new URL(url).searchParams.get('returnCountOnly') === 'true') return response({ count: 1 });
      return response(collection([point(1)]));
    },
  });
  await service.getMetadata();
  available = false;
  time = 3600001;
  const meta = await service.getMetadata();
  assert.equal(meta.stale, true);
  assert.equal(meta.fallback, false);
  assert.equal(meta.count, 1);
});

test('actual official v13 snapshot is the default, loads all points without network access', async () => {
  let fetchCalls = 0;
  const service = createMineralOccurrenceService({
    geojsonPath: require('node:path').join(__dirname, '../data/reference/mineral-occurrences.geojson'),
    fetchImpl: async () => { fetchCalls++; throw new Error('unexpected network request'); },
  });
  const [data, meta] = await Promise.all([service.loadMineralOccurrences(), service.getMetadata()]);
  assert.equal(meta.count, 3254);
  assert.equal(meta.occurrenceCount, 2245);
  assert.equal(fetchCalls, 0);
  assert.equal(meta.fallback, false);
  assert.equal(meta.sourceMode, 'snapshot');
  assert.equal(meta.version, '13 (2026)');
  assert.equal(new Set(data.features.map(f => f.properties.geo_id)).size, 3254);
  for (const f of data.features) {
    assert.equal(f.geometry.type, 'Point');
    const [lon, lat] = f.geometry.coordinates;
    assert.ok(lon >= -67 && lon <= -59 && lat >= 43 && lat <= 48);
  }
  const north = data.features.filter(f => f.properties.ID === 'E08-012');
  assert.equal(north.length, 2);
  assert.ok(north.every(f => f.properties.Name === 'North Lochaber' && f.properties.Commodity === 'Fe' && f.properties.county === 'Antigonish'));
});

test('rejects incomplete pagination and falls back rather than labeling partial records live', async () => {
  const service = createMineralOccurrenceService({
    sourceMode: 'live',
    geojsonPath: 'fixture.geojson',
    readFile: async () => snapshot,
    fetchImpl: async url => {
      const params = new URL(url).searchParams;
      if (params.get('returnCountOnly') === 'true') return response({ count: 2002 });
      return response(collection(params.get('resultOffset') === '0' ? [point(1)] : []));
    },
  });
  const meta = await service.getMetadata();
  assert.equal(meta.fallback, true);
  assert.equal(meta.count, 1);
});

test('default snapshot mode fails closed without consulting live source, including an invalid snapshot', async () => {
  let calls = 0;
  const service = createMineralOccurrenceService({
    geojsonPath: 'fixture.geojson',
    readFile: async () => JSON.stringify(collection([point(99)])),
    fetchImpl: async () => { calls++; throw Error('network must not be used'); },
  });
  await assert.rejects(service.getMetadata(), { code: 'OCCURRENCES_UNAVAILABLE' });
  assert.equal(calls, 0);
});

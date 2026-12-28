const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const fs = require('node:fs');
const { registerPageRoutes } = require('../server/routes/pages');

function getRoutes(useSupabase = false) {
  const routes = new Map();
  const gate = () => {};
  const publicDir = path.resolve(__dirname, '../public');
  registerPageRoutes({
    get(url, ...handlers) { routes.set(url, handlers); },
    use() {},
  }, {
    publicDir, pagesDir: path.join(publicDir, 'src/pages'),
    modulesDir: path.join(publicDir, 'src/modules'),
    stylesDir: path.join(publicDir, 'src/styles'),
    useSupabase, requireMemberPage: gate, requireAdminPage: gate,
  });
  return { routes, gate };
}

test('normal submission still requires member authentication', () => {
  const { routes, gate } = getRoutes();
  assert.equal(routes.get('/index.html')[0], gate);
});

test('temporary unauthenticated submission preview is not registered in any deployment', () => {
  for (const useSupabase of [false, true]) {
    const { routes } = getRoutes(useSupabase);
    assert.equal(routes.has('/project-form-preview'), false);
  }
});

test('released submission form requires a primary and preserves optional secondary choices', async () => {
  const publicDir = path.resolve(__dirname, '../public');
  const { parse } = await import('parse5');
  const html = fs.readFileSync(path.join(publicDir, 'src/pages/index.html'), 'utf8');
  const nodes = new Map();
  const stack = [parse(html)];
  while (stack.length) {
    const node = stack.pop();
    const attrs = Object.fromEntries((node.attrs || []).map(({name,value}) => [name,value]));
    if (attrs.id) nodes.set(attrs.id, { tag: node.tagName, attrs });
    stack.push(...(node.childNodes || []));
  }
  const primary = nodes.get('primaryCommodity');
  assert.equal(primary.tag, 'select');
  assert.equal(primary.attrs.name, 'primaryCommodity');
  assert.ok('required' in primary.attrs);
  assert.ok('disabled' in primary.attrs);
  assert.equal(nodes.get('commodityBtn').tag, 'button');
  assert.equal(nodes.get('commodityBtn').attrs['aria-controls'], 'commodityList');
  assert.ok(nodes.has('commodityList'));
  assert.ok(nodes.has('submit-btn'));
  assert.doesNotMatch(html, /Submission disabled in preview|Illustrative form only/);
  const code = fs.readFileSync(path.join(publicDir, 'src/modules/script.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(code));
  assert.match(code, /primaryCommodity: primary/);
  assert.match(code, /secondaryCommodities: secondary/);
  assert.match(code, /commodities:\s*\[primary, \.\.\.secondary\]/);
});

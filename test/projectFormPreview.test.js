const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const fs = require('node:fs');
const cheerio = require('cheerio');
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

test('released submission form requires a primary and preserves optional secondary choices', () => {
  const publicDir = path.resolve(__dirname, '../public');
  const $ = cheerio.load(fs.readFileSync(path.join(publicDir, 'src/pages/index.html'), 'utf8'));
  assert.ok($('#primaryCommodity').is('select[required][name="primaryCommodity"]'));
  assert.ok($('#primaryCommodity').is('[disabled]')); // until official options load
  assert.ok($('#commodityBtn').is('button[aria-controls="commodityList"]'));
  assert.ok($('#commodityList').length);
  assert.ok($('#submit-btn').length);
  assert.doesNotMatch($.html(), /Submission disabled in preview|Illustrative form only/);
  const code = fs.readFileSync(path.join(publicDir, 'src/modules/script.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(code));
  assert.match(code, /primaryCommodity: primary/);
  assert.match(code, /secondaryCommodities: secondary/);
  assert.match(code, /commodities:\s*\[primary, \.\.\.secondary\]/);
});

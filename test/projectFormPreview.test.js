const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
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

function response() {
  return {
    statusCode: 200, headers: {},
    sendStatus(code) { this.statusCode = code; return this; },
    status(code) { this.statusCode = code; return this; },
    setHeader(key, value) { this.headers[key] = value; },
    type() { return this; },
    send(body) { this.body = body; return this; },
  };
}
test('normal submission still requires member authentication', () => {
  const { routes, gate } = getRoutes();
  assert.equal(routes.get('/index.html')[0], gate);
});

test('preview refuses production hostname and Supabase deployments', async () => {
  for (const [hostname, useSupabase] of [
    ['nspa-member-portal.onrender.com', false],
    ['nspa-portal-dev.onrender.com', true],
  ]) {
    const { routes } = getRoutes(useSupabase);
    const res = response();
    await routes.get('/project-form-preview')[0]({ hostname }, res);
    assert.equal(res.statusCode, 404);
  }
});

test('development form preview uses live form markup with disabled submission and no API calls', async () => {
  const { routes } = getRoutes();
  const res = response();
  await routes.get('/project-form-preview')[0]({ hostname: 'nspa-portal-dev.onrender.com' }, res);
  assert.equal(res.statusCode, 200);
  const $ = cheerio.load(res.body);
  assert.ok($('#primaryCommodity').is('[required]'));
  assert.match($('#submit-btn').text(), /disabled/);
  assert.ok($('#submit-btn').is('[disabled]'));
  assert.ok($('#contact-email').is('[disabled]'));
  assert.equal($('script').length, 1);
  assert.equal($('script[src]').length, 0);
  const code = $('script').text();
  assert.doesNotThrow(() => new vm.Script(code));
  assert.doesNotMatch(code, /fetch\(|\/api\/|requireSession|XMLHttpRequest/);
  assert.match(code, /function buildCommodities/);
  assert.match(code, /projectCommodityColor\(ordered\)/);
  assert.match(res.headers['Content-Security-Policy'], /connect-src 'none'; form-action 'none'/);
});

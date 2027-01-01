const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createMembershipRegistry } = require('../server/services/membershipRegistry');
const { createZeffyService } = require('../server/services/zeffy');
const { registerIntegrationRoutes } = require('../server/routes/integrations');
const { registerAuthRoutes } = require('../server/routes/auth');
const { registerMembershipRoutes } = require('../server/routes/membership');

// Provider and storage doubles, with the real webhook, verification, registry,
// profile and checkout route handlers. The companion SQL smoke test exercises
// the actual database functions separately. No network or real payments.
const email = 'automatic@example.invalid';
const id = 'fictional-2027-payment';
const secret = 'not-a-real-signing-secret';
const payment = {
  id, status: 'succeeded', type: 'online', currency: 'cad', amount: 3500,
  campaign_id: 'fictional-regular', campaign_type: 'ticketing', campaign_category: 'membership',
  created: Date.parse('2026-12-20T14:00:00Z') / 1000,
  refund_status: 'none', refunds: [], dispute: null, discount: null, recurring: null,
  contact: 'fictional-contact', buyer: { first_name: 'Fictional', last_name: 'Member', email },
  items: [{ type: 'ticket', currency: 'cad', amount: 3500, questions: [
    { question: 'Full Name', type: 'name', answer: 'Fictional Member' },
    { question: 'Email', type: 'email', answer: email },
  ] }],
};
const response = () => ({
  code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; },
});

function harness({ historic = false, provider = payment, renewed = false } = {}) {
  let user = null, receipt = null, linked = false, applies = 0, fetches = 0;
  if (renewed) { user = { memberId: 'fictional-user', wixMemberId: 'fictional-wix-id', email, firstName: 'Fictional', lastName: 'Member', memberSince: '2025-01-01', membershipStatus: 'active', membershipExpiry: '2027-01-01T03:59:59.999Z', accountStatus: 'active' }; linked = true; }
  const db = {
    eq: (key, value) => key + '=eq.' + value,
    select: async (table, filter) => {
      if (table === 'membership_registry') return linked ? [{ registry_id: 1 }] : [];
      assert.equal(table, 'membership_payments');
      if (filter.includes('state=in.')) return receipt && ['pending_account', 'review'].includes(receipt.state) ? [receipt] : [];
      if (filter.includes('state=eq.pending_account')) return receipt?.state === 'pending_account' ? [receipt] : [];
      return receipt ? [receipt] : [];
    },
    rpc: async (fn, args) => {
      if (fn === 'find_membership_registry_member') {
        if (historic && !linked) return { state: 'review' };
        linked = true;
        return { state: 'linked' };
      }
      if (fn === 'capture_membership_payment') {
        if (!receipt) receipt = { external_reference: args.p_reference, paid_at: args.p_paid_on, category: args.p_plan, state: args.p_candidate ? 'pending_account' : 'review' };
        return { state: receipt.state };
      }
      if (fn === 'apply_membership_payment') {
        assert.equal(args.p_member, user.memberId);
        assert.equal(args.p_year, 2027);
        applies++;
        user.membershipStatus = 'active';
        user.membershipExpiry = '2028-01-01T03:59:59.999Z';
        receipt.state = 'applied';
        return { state: 'applied' };
      }
      if (fn === 'review_membership_payment') { receipt.state = 'review'; return; }
      throw new Error('Unexpected RPC ' + fn);
    },
  };
  const zeffy = createZeffyService({
    apiKey: 'fictional-api-key', campaigns: { regular: 'fictional-regular' },
    fetchImpl: async (url, opts) => {
      if (url.includes('/payments?')) {
        const params = new URL(url).searchParams;
        assert.equal(params.get('campaign'), 'fictional-regular');
        assert.equal(params.get('status'), 'succeeded');
        assert.equal(params.get('created[gte]'), String(Date.parse('2026-12-01T00:00:00Z')/1000));
        return new Response(JSON.stringify({ data: [provider], has_more: false }));
      }
      assert.equal(url, 'https://api.zeffy.com/api/v1/payments/' + id);
      assert.equal(opts.headers.Authorization, 'Bearer fictional-api-key');
      fetches++;
      return new Response(JSON.stringify(provider));
    },
  });
  const registry = createMembershipRegistry({
    db, zeffy, auto: true, clock: () => new Date('2026-12-29T14:00:00Z'),
    findUserByEmail: async () => user, studentVerificationOk: async () => true,
  });
  const handlers = { get: {}, post: {} };
  const app = { get(path, ...f) { handlers.get[path] = f.at(-1); }, post(path, ...f) { handlers.post[path] = f.at(-1); } };
  const context = {
    zeffy, membershipRegistry: registry, zeffyWebhookSecret: secret,
    reconcileRegistryAccount: registry.reconcileAccount, registryCheckoutHold: registry.checkoutHold,
    findUserByEmail: async () => user, updateMembership: async (e, update) => { Object.assign(user, update); },
    invalidateSessionUser() {}, isActiveMember: u => u?.membershipStatus === 'active',
    publicMember: async u => u, isAdmin: () => false, requireAuth() {},
    wixAuth: { configured: true }, zeffyRegularUrl: 'https://example.invalid/checkout', studentEmailDomains: [],
    ZEFFY_REGULAR_URL: 'https://example.invalid/checkout', ZEFFY_STUDENT_URL: 'https://example.invalid/student',
  };
  registerIntegrationRoutes(app, context);
  registerAuthRoutes(app, context);
  registerMembershipRoutes(app, context);

  async function webhook() {
    const rawBody = Buffer.from(JSON.stringify({ type: 'payment.completed', data: { id } }));
    const t = Math.floor(Date.now()/1000);
    const sig = 't='+t+',v1='+crypto.createHmac('sha256', secret).update(t+'.').update(rawBody).digest('hex');
    const res = response();
    await handlers.post['/api/webhooks/zeffy']({ rawBody, body: JSON.parse(rawBody), get: () => sig }, res);
    return res;
  }
  async function profile() {
    user = { memberId: 'fictional-user', wixMemberId: 'fictional-wix-id', email, firstName: '', lastName: '', phone: '', membershipStatus: 'pending_payment', accountStatus: 'active' };
    const res = response();
    await handlers.post['/api/auth/wix/profile']({ user, body: { firstName: 'Fictional', lastName: 'Member', phone: '9025550100' } }, res);
    return res;
  }
  async function me() { const res = response(); await handlers.get['/api/me']({user},res); return res.body; }
  async function checkout() { const res = response(); await handlers.post['/api/checkout']({user,body:{plan:'regular'}},res); return res; }
  return { sync: (dryRun=false) => registry.syncPayments('2026-12-01T00:00:00Z',{dryRun}), webhook, profile, me, checkout, counts: () => ({ applies, fetches }), state: () => receipt?.state };
}

test('signed pre-signup receipt is reverified at profile completion and bypasses checkout', async () => {
  const h = harness();
  assert.equal((await h.webhook()).body.activated, false);
  assert.equal(h.state(), 'pending_account');
  const profile = await h.profile();
  assert.equal(profile.body.next, '/dashboard.html');
  assert.equal(profile.body.member.membershipStatus, 'active');
  assert.equal(profile.body.member.membershipExpiry, '2028-01-01T03:59:59.999Z');
  assert.equal(h.state(), 'applied');
  assert.deepEqual(h.counts(), { applies: 1, fetches: 2 });
  await h.webhook();
  assert.equal(h.counts().applies, 1);
  assert.equal((await h.me()).membershipCheckoutHold, false);
});

test('historical match is not auto-linked and cannot enter checkout until staff review', async () => {
  const h = harness({ historic: true });
  await h.webhook();
  assert.equal((await h.profile()).body.next, '/membership.html');
  assert.equal((await h.me()).membershipCheckoutHold, true);
  const checkout = await h.checkout();
  assert.equal(checkout.code, 409);
  assert.match(checkout.body.error, /do not pay again/i);
  assert.equal(h.counts().applies, 0);
});

test('unresolved payment holds checkout, but a new person with no payment may proceed', async () => {
  const h = harness({ provider: {...payment, refund_status:'partial', refunds:[{amount:100}]} });
  await h.webhook();
  await h.profile();
  assert.equal(h.state(), 'review');
  assert.equal((await h.me()).membershipCheckoutHold, true);
  assert.equal((await h.checkout()).code, 409);
  const newUser = harness();
  await newUser.profile();
  assert.equal((await newUser.me()).membershipCheckoutHold, false);
  assert.equal((await newUser.checkout()).code, 200);
});

test('membership page loads the shared Atlantic expiry formatter before rendering', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync(require('node:path').join(__dirname, '../public/src/pages/membership.html'), 'utf8');
  assert.ok(html.indexOf('/modules/portal.js') >= 0);
  assert.ok(html.indexOf('/modules/portal.js') < html.indexOf('/modules/public-pages.js'));
});

test('daily catch-up recovers a missed pre-signup webhook and applies exactly once', async () => {
  const h = harness();
  assert.equal((await h.sync()).pending, 1);
  assert.equal((await h.profile()).body.member.membershipStatus, 'active');
  assert.equal(h.state(), 'applied');
  assert.equal((await h.sync()).skipped, 1);
  await h.webhook();
  assert.equal(h.counts().applies, 1);
});

test('daily catch-up renews a linked existing member and does not duplicate an applied receipt', async () => {
  const h = harness({renewed: true});
  assert.equal((await h.sync()).applied, 1);
  assert.equal((await h.me()).member.membershipExpiry, '2028-01-01T03:59:59.999Z');
  assert.equal((await h.sync()).skipped, 1);
  assert.equal(h.counts().applies, 1);
});

test('daily catch-up routes ambiguous or refunded payments to review', async () => {
  const h = harness({renewed: true, provider: {...payment, refund_status: 'partial', refunds: [{amount: 100}]}});
  assert.equal((await h.sync()).review, 1);
  assert.equal(h.counts().applies, 0);
});

test('daily reconciliation read-only preview verifies payment without recording or activating it', async () => {
  const h=harness({renewed:true});
  const r=await h.sync(true);
  assert.equal(r.dryRun,true);
  assert.equal(r.scanned,1);
  assert.equal(r.pending,1);
  assert.equal(h.state(),undefined);
  assert.equal(h.counts().applies,0);
  assert.equal((await h.sync()).applied,1);
  assert.equal((await h.sync(true)).skipped,1);
  assert.equal(h.counts().applies,1);
});

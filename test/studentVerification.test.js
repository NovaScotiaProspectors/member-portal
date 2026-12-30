const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { registerMembershipRoutes } = require('../server/routes/membership');

function harness({ domains = ['example.edu'], mailFailure = false } = {}) {
  const routes = {};
  let record = null, sentCode = null, sends = 0;
  const portal = {
    async getStudentVerification() { return record && { ...record }; },
    async saveStudentVerification(value) { record = { ...value }; return record; },
    async updateStudentCode(id, previous, request, next) {
      if (record.codeHash !== previous || record.requestedAt !== request) return false;
      record.codeHash = next; return true;
    },
    async confirmStudentVerification(id, previous, request) {
      if (record.codeHash !== previous || record.requestedAt !== request) return null;
      record.status = 'verified'; record.codeHash = null; return record;
    },
  };
  const app = { get() {}, post(path, auth, handler) { routes[path] = handler; } };
  const hash = (id, email, code) => crypto.createHash('sha256').update(id + email + code).digest('hex');
  registerMembershipRoutes(app, {
    portal, requireAuth() {}, mailFrom: 'test@example.edu',
    mailer: { async sendMail(message) { sends++; if (mailFailure) throw new Error('mail failed'); sentCode = message.text.match(/\b\d{6}\b/)[0]; } },
    normalizeEmail: v => String(v || '').trim().toLowerCase(),
    emailDomain: v => v.split('@')[1], studentEmailDomains: domains,
    studentDomainAllowed: d => domains.includes(d),
    hashStudentCode: hash, clampText: v => String(v || ''),
    publicStudentVerification: r => ({ status: r.status }),
    studentVerificationOk: async () => record?.status === 'verified',
    zeffyStudentUrl: 'https://example.com/student',
  });
  async function post(route, body) {
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(value) { this.body = value; return this; } };
    await routes[route]({ user: { memberId: 'fake-1' }, body }, res);
    return res;
  }
  return { send: (email = 'student@example.edu') => post('/api/student-verification/send', { schoolEmail: email, institution: 'Example School' }),
    confirm: code => post('/api/student-verification/confirm', { code }),
    checkout: () => post('/api/checkout', { plan: 'student' }),
    code: () => sentCode, sends: () => sends, record: () => record };
}

test('student: approved school, code verification and checkout gating', async () => {
  const h = harness();
  assert.equal((await h.checkout()).statusCode, 403);
  const result = await h.send();
  assert.equal(result.statusCode, 200);
  assert.equal('codeHash' in result.body.verification, false);
  assert.equal((await h.send()).statusCode, 429);
  assert.equal((await h.confirm(h.code())).statusCode, 200);
  assert.equal((await h.checkout()).statusCode, 200);
  assert.equal((await h.confirm(h.code())).statusCode, 400);
  assert.equal((await h.send()).body.alreadyVerified, true);
  assert.equal(h.sends(), 1);
});
test('student: unapproved domains and empty allowlist fail closed', async () => {
  const h = harness();
  assert.equal((await h.send('student@example.com')).statusCode, 400);
  assert.equal(h.sends(), 0);
  assert.equal((await harness({ domains: [] }).send()).statusCode, 503);
});
test('student: five wrong codes lock the issued challenge', async () => {
  const h = harness();
  await h.send();
  const wrong = h.code() === '123456' ? '654321' : '123456';
  for (let i = 0; i < 5; i++) assert.equal((await h.confirm(wrong)).statusCode, 400);
  assert.equal((await h.confirm(h.code())).statusCode, 429);
  assert.equal((await h.checkout()).statusCode, 403);
});
test('student: expired codes cannot verify', async () => {
  const h = harness(); await h.send();
  h.record().expiresAt = '2000-01-01T00:00:00Z';
  assert.equal((await h.confirm(h.code())).statusCode, 400);
});
test('student: mail failure never reports success or verifies the account', async () => {
  const h = harness({ mailFailure: true });
  assert.equal((await h.send()).statusCode, 502);
  assert.equal((await h.checkout()).statusCode, 403);
});

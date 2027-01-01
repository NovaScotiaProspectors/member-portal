const test = require('node:test');
const assert = require('node:assert/strict');
const { registerMembershipIdentityRoutes } = require('../server/routes/membershipIdentity');

function fixture({ enabled = true, issue = 'issued', confirm = 'linked' } = {}) {
  const handlers = {}, sent = [], calls = [], invalidated = [];
  registerMembershipIdentityRoutes({ post: (path, ...steps) => { handlers[path] = steps; } }, {
    enabled, requireAuth: (req,res,next) => next(), secret: 'test-secret-'.repeat(5),
    db: { rpc: async (name, args) => { calls.push([name,args]); return { state: name.startsWith('issue') ? issue : confirm, email: 'approved@example.invalid' }; } },
    mailer: { sendMail: async data => sent.push(data) }, mailFrom: 'test@example.invalid',
    invalidate: email => invalidated.push(email),
  });
  async function run(path, body = {}, site = 'same-origin') {
    const req = { user: { memberId:'test-member' }, body, is: () => true, get: () => site };
    const res = { code:200, status(n) { this.code=n; return this; }, json(data) { this.data=data; return this; } };
    const steps = handlers['/api/membership-identity/'+path];
    let i=0; const next=() => steps[i++](req,res,next);
    await next(); return res;
  }
  return {run,sent,calls,invalidated};
}
test('email proof uses only trusted registry email and stores a hash, not plaintext', async () => {
  const f=fixture();
  assert.equal((await f.run('send',{email:'attacker@example.invalid'})).code,200);
  assert.equal(f.sent[0].to,'approved@example.invalid');
  const code=f.sent[0].text.match(/\b\d{8}\b/)[0];
  assert.match(f.calls[0][1].p_hash,/^[a-f0-9]{64}$/);
  assert.equal(f.calls[0][1].p_member,'test-member');
  assert.equal((await f.run('confirm',{code})).code,200);
  assert.equal(f.calls[0][1].p_hash,f.calls[1][1].p_hash);
  assert.deepEqual(f.invalidated,['approved@example.invalid']);
});
test('nonmatch and resend hold do not send mail; response does not disclose match', async () => {
  const a=fixture({issue:'review'}), b=fixture({issue:'waiting'});
  assert.deepEqual((await a.run('send')).data,(await b.run('send')).data);
  assert.equal(a.sent.length+b.sent.length,0);
});
test('invalid confirmation, cross-site attempts and disabled flag never grant access', async () => {
  const f=fixture({confirm:'invalid'}), off=fixture({enabled:false});
  assert.equal((await f.run('confirm',{code:'12345678'})).code,400);
  assert.equal(f.invalidated.length,0);
  assert.equal((await f.run('send',{},'cross-site')).code,415);
  assert.equal((await off.run('send')).code,503);
  assert.equal(off.calls.length,0);
});

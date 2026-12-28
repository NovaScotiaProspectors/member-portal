const test = require('node:test');
const assert = require('node:assert/strict');
const { preparePayment, paidYear, createMembershipRegistry } = require('../server/services/membershipRegistry');

const payment = {
  id: 'synthetic-1', email: 'test@example.invalid', plan: 'regular', customerId: 'synthetic-contact',
  payment: { id: 'synthetic-1', status: 'succeeded', type: 'online', currency: 'cad', amount: 3500,
    refund: null, createdAt: '2026-11-20T16:00:00Z',
    contact: { firstName: 'Test', lastName: 'Member' },
    lineItems: [{ quantity: 1, amount: 3500, attendees: [{ email: 'test@example.invalid', firstName: 'Test', lastName: 'Member' }] }] }
};
const now = new Date('2026-12-28T12:00:00Z');
const prepare = p => preparePayment(p, { auto: true, now });

test('strict one-member payment fixture qualifies for reconciliation', () => {
  assert.equal(prepare(payment).p_candidate, true);
  assert.equal(preparePayment(payment,{now}).p_candidate, false);
});
for (const [label, patch] of [
  ['multi purchase',{lineItems:[{quantity:2,amount:7000}]}],
  ['refund',{refund:{amount:3500}}],
  ['missing refund status',{refund:undefined}],
  ['missing payment date',{createdAt:undefined}],
  ['wrong currency',{currency:'usd'}],
  ['different amount',{amount:5000}],
  ['manual entry',{type:'manual'}],
  ['missing beneficiary',{lineItems:[{quantity:1,amount:3500}]}],
  ['future date',{createdAt:'2027-01-01T00:00:00Z'}],
  ['mismatched ID',{id:'other'}],
]) {
  test(label+' stays in review', () => {
    const result = prepare({...payment,payment:{...payment.payment,...patch}});
    assert.equal(result.p_candidate,false);
    assert.equal(result.p_reason,'details_require_review');
  });
}
test('payment date, not sign-up date, determines the correct renewal year', () => {
  assert.equal(paidYear(new Date('2026-11-20T16:00:00Z'),false),2027);
  assert.equal(paidYear(new Date('2026-12-20T16:00:00Z'),false),2027);
  assert.equal(paidYear(new Date('2027-01-02T16:00:00Z'),false),2027);
  assert.equal(paidYear(new Date('2026-08-20T16:00:00Z'),true),2027);
});
function harness({ result=payment, user=null, match='linked' }={}) {
  let stored; const calls=[];
  const db = {
    eq: (k,v)=>k+'=eq.'+v,
    select: async()=>stored?[stored]:[],
    rpc: async(name,args)=>{
      calls.push([name,args]);
      if(name==='capture_membership_payment') {
        if(!stored) stored={external_reference:args.p_reference,paid_at:args.p_paid_on,category:args.p_plan,state:args.p_candidate?'pending_account':'review'};
        return {state:stored.state};
      }
      if(name==='find_membership_registry_member') return {state:match};
      if(name==='apply_membership_payment') {stored.state='applied'; return {state:'applied'};}
      if(name==='review_membership_payment') {stored.state='review'; return;}
      throw new Error('unexpected RPC');
    }
  };
  const registry=createMembershipRegistry({
    db, zeffy:{configured:true, verifyCompletedWebhook:async()=>{calls.push(['provider']);return {...result,ok:true};}},
    findUserByEmail:async()=>user, studentVerificationOk:async()=>true,
    auto:true,clock:()=>now
  });
  return {registry,calls,setUser:u=>{user=u;}};
}
const account={memberId:'test',wixMemberId:'wix-test',firstName:'Test',lastName:'Member',email:payment.email,memberSince:'2020-01-01'};
test('pre-registration receipt survives and is claimed after sign-up',async()=>{
  const h=harness();
  assert.equal((await h.registry.capture(payment)).state,'pending_account');
  h.setUser(account);
  await h.registry.reconcileAccount(account);
  assert.equal(h.calls.filter(c=>c[0]==='provider').length,1);
  const applies=h.calls.filter(c=>c[0]==='apply_membership_payment');
  assert.equal(applies.length,1);
  assert.equal(applies[0][1].p_year,2027);
  await h.registry.capture(payment);
  assert.equal(h.calls.filter(c=>c[0]==='apply_membership_payment').length,1);
});
test('possible historic match is flagged; no auto claim',async()=>{
  const h=harness({match:'review',user:account});
  assert.equal((await h.registry.reconcileAccount(account)).state,'review');
  assert.equal(h.calls.length,1);
});
test('unlinked or incomplete profile cannot claim payment',async()=>{
  const h=harness({user:{...account,wixMemberId:''}});
  assert.equal((await h.registry.capture(payment)).state,'pending_account');
  assert.equal(h.calls.length,1);
});

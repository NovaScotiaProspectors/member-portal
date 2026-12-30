const test = require('node:test');
const assert = require('node:assert/strict');
const { preparePayment, paidYear, createMembershipRegistry } = require('../server/services/membershipRegistry');

const payment = {
  id: 'synthetic-1', email: 'test@example.invalid', plan: 'regular', customerId: 'synthetic-contact',
  payment: { id: 'synthetic-1', status: 'succeeded', type: 'online', currency: 'cad', amount: 3500,
    refund_status: 'none', refunds: [], dispute: null, discount: null, recurring: null,
    campaign_type: 'ticketing', campaign_category: 'membership',
    created: Date.parse('2026-12-20T16:00:00Z') / 1000,
    contact: 'synthetic-contact',
    buyer: { first_name: 'Test', last_name: 'Member', email: 'test@example.invalid' },
    items: [{ type: 'ticket', amount: 3500, currency: 'cad', questions: [
      { question: 'Full Name', type: 'name', answer: 'Test Member' },
      { question: 'Email', type: 'email', answer: 'test@example.invalid' },
      { question: 'Member ID', type: 'text', answer: 'synthetic' }
    ] }] }
};
const now = new Date('2026-12-28T12:00:00Z');
const prepare = p => preparePayment(p, { auto: true, now });

test('strict one-member payment fixture qualifies for reconciliation', () => {
  assert.equal(prepare(payment).p_candidate, true);
  assert.equal(preparePayment(payment,{now}).p_candidate, false);
});
for (const [label, patch] of [
  ['multi purchase',{items:[payment.payment.items[0],payment.payment.items[0]]}],
  ['bundled quantity',{items:[{...payment.payment.items[0],quantity:2}]}],
  ['refund',{refund_status:'full',refunds:[{amount:3500}]}],
  ['partial refund',{refund_status:'partial',refunds:[{amount:100}]}],
  ['missing refund status',{refund_status:undefined}],
  ['missing refund list',{refunds:undefined}],
  ['dispute',{dispute:{status:'open'}}],
  ['missing dispute',{dispute:undefined}],
  ['discount',{discount:{amount:100}}],
  ['recurring',{recurring:{id:'synthetic'}}],
  ['missing payment date',{created:undefined}],
  ['wrong currency',{currency:'usd'}],
  ['different amount',{amount:5000}],
  ['manual entry',{type:'manual'}],
  ['missing beneficiary',{items:[{type:'ticket',amount:3500,currency:'cad'}]}],
  ['different beneficiary',{items:[{...payment.payment.items[0],questions:[
    {question:'Full Name',type:'name',answer:'Other Person'},
    {question:'Email',type:'email',answer:'test@example.invalid'}
  ]}]}],
  ['duplicate beneficiary email',{items:[{...payment.payment.items[0],questions:[
    ...payment.payment.items[0].questions,{question:'Email',type:'email',answer:'other@example.invalid'}
  ]}]}],
  ['extra donation',{items:[payment.payment.items[0],{type:'donation',amount:100}]}],
  ['status not succeeded',{status:'pending'}],
  ['unrecognized shape',{items:undefined,lineItems:[{quantity:1,amount:3500}]}],
  ['future date',{created:Date.parse('2027-01-01T00:00:00Z')/1000}],
  ['mismatched ID',{id:'other'}],
]) {
  test(label+' stays in review', () => {
    const result = prepare({...payment,payment:{...payment.payment,...patch}});
    assert.equal(result.p_candidate,false);
    assert.equal(result.p_reason,'details_require_review');
  });
}
test('synthetic student membership qualifies with explicit matching identity', () => {
  const student = {...payment,plan:'student',payment:{...payment.payment,amount:1500,
    items:[{...payment.payment.items[0],amount:1500}]}};
  assert.equal(prepare(student).p_candidate,true);
});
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

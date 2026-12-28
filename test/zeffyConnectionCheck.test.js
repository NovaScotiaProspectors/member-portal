const test = require('node:test');
const assert = require('node:assert/strict');
const { checkZeffyConnection, zeffyVerificationConfig } = require('../server/routes/admin');
const id = '11111111-2222-4333-8444-555555555555';
test('verification only accepts isolated dev with reconciling and webhooks off', () => {
  const safe = { APP_BASE_URL:'https://nspa-portal-dev.onrender.com', MEMBERSHIP_REGISTRY_ENABLED:'on', MEMBERSHIP_REGISTRY_AUTO_RECONCILE:'off', ZEFFY_VERIFICATION_KEY:'fixture', ZEFFY_REGULAR_CAMPAIGN_ID:'fixture-campaign' };
  assert.deepEqual(zeffyVerificationConfig(safe), {apiKey:'fixture',campaignId:'fixture-campaign'});
  for (const patch of [{APP_BASE_URL:'https://nspa-member-portal.onrender.com'}, {MEMBERSHIP_REGISTRY_AUTO_RECONCILE:'on'}, {ZEFFY_API_KEY:'secret'}, {ZEFFY_WEBHOOK_SECRET:'secret'}, {ZEFFY_VERIFICATION_KEY:''}])
    assert.equal(zeffyVerificationConfig({...safe,...patch}),null);
});
test('checks a single receipt by GET only and returns no identifying information', async () => {
  const calls = [];
  const result = await checkZeffyConnection({apiKey:'synthetic',campaignId:'fixture-campaign',fetchImpl:async(url,opts)=>{
    calls.push({url,opts});
    return new Response(JSON.stringify(calls.length === 1 ? { data:[{id}] } : {id, status:'succeeded', campaign_id:'fixture-campaign', buyer:{email:'private@example.invalid'}}));
  }});
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.opts.method==='GET' && c.opts.redirect==='error' && c.opts.headers.Authorization==='Bearer synthetic'));
  assert.match(calls[0].url,/campaign=fixture-campaign&status=succeeded&limit=1/);
  assert.deepEqual(result,{ok:true,providerStatus:200,paymentSampleFound:true,paymentVerified:true,eligibleForAutomaticReview:false});
  assert.doesNotMatch(JSON.stringify(result),/private|synthetic|11111111/);
});
test('401 is reported as a redacted status only', async () => {
  assert.deepEqual(await checkZeffyConnection({apiKey:'synthetic',campaignId:'fixture',fetchImpl:async()=>new Response('private error',{status:401})}),{ok:false,providerStatus:401,reason:'payment_list_rejected'});
});
test('successful empty list indicates connectivity but no payment sample',async()=>{
  assert.deepEqual(await checkZeffyConnection({apiKey:'synthetic',campaignId:'fixture',fetchImpl:async()=>new Response(JSON.stringify({data:[]}))}),{ok:true,providerStatus:200,paymentSampleFound:false});
});

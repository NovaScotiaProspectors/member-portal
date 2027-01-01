const test = require('node:test');
const assert = require('node:assert/strict');
const { createZeffyService } = require('../server/services/zeffy');

test('verifies a completed membership payment through the Zeffy API', async () => {
  const calls = [];
  const service = createZeffyService({
    apiKey: 'private-key',
    campaigns: { regular: 'regular-campaign' },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({
        id: 'payment-1', status: 'succeeded', campaign: { id: 'regular-campaign' },
        contact: { id: 'contact-1', email: 'MEMBER@example.com' },
      }), { status: 200 });
    },
  });

  const result = await service.verifyCompletedWebhook({ type: 'payment.completed', data: { id: 'payment-1' } });
  assert.equal(result.ok, true);
  assert.equal(result.email, 'member@example.com');
  assert.equal(result.plan, 'regular');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer private-key');
});

test('does not trust a succeeded status supplied only by the webhook', async () => {
  const service = createZeffyService({
    apiKey: 'private-key',
    campaigns: { regular: 'regular-campaign' },
    fetchImpl: async () => new Response(JSON.stringify({
      id: 'payment-2', status: 'failed', campaign: { id: 'regular-campaign' },
      contact: { email: 'member@example.com' },
    }), { status: 200 }),
  });
  const result = await service.verifyCompletedWebhook({
    type: 'payment.completed',
    data: { id: 'payment-2', status: 'succeeded' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'payment_not_succeeded');
});

test('ignores successful payments from unrelated campaigns', async () => {
  const service = createZeffyService({
    apiKey: 'private-key',
    campaigns: { regular: 'regular-campaign' },
    fetchImpl: async () => new Response(JSON.stringify({
      id: 'payment-3', status: 'succeeded', campaign: { id: 'donation-campaign' },
      contact: { email: 'member@example.com' },
    }), { status: 200 }),
  });
  const result = await service.verifyCompletedWebhook({ type: 'payment.completed', data: { id: 'payment-3' } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_membership_campaign');
});

test('is not configured without an approved membership campaign', () => {
  assert.equal(createZeffyService({ apiKey: 'private-key' }).configured, false);
});

test('reads a scalar contact ID and buyer object from current Zeffy response', async () => {
  const service = createZeffyService({apiKey:'synthetic-key',campaigns:{regular:'regular-campaign'},
    fetchImpl:async()=>new Response(JSON.stringify({id:'test-payment',status:'succeeded',
      campaign_id:'regular-campaign',contact:'test-contact',
      buyer:{email:'Test@example.invalid',first_name:'Test',last_name:'Member'}}))});
  const result=await service.verifyCompletedWebhook({type:'payment.completed',data:{id:'test-payment'}});
  assert.equal(result.ok,true);
  assert.equal(result.email,'test@example.invalid');
  assert.equal(result.customerId,'test-contact');
});
test('rejects missing provider payment ID', async () => {
  const service=createZeffyService({apiKey:'synthetic-key',campaigns:{regular:'regular-campaign'},
    fetchImpl:async()=>new Response(JSON.stringify({status:'succeeded',campaign_id:'regular-campaign',
      buyer:{email:'test@example.invalid'}}))});
  assert.equal((await service.verifyCompletedWebhook({type:'payment.completed',data:{id:'test-payment'}})).reason,'payment_id_mismatch');
});
const {verifyZeffySignature}=require('../server/services/zeffy');
const crypto=require('node:crypto');
test('webhook signature validates raw bytes and timestamp, rejects tampering and replay',()=>{
  const body=Buffer.from('{"type":"payment.completed","data":{"id":"synthetic"}}');
  const secret='synthetic-secret', t=1766900000, now=t*1000;
  const header='t='+t+',v1='+crypto.createHmac('sha256',secret).update(t+'.').update(body).digest('hex');
  assert.equal(verifyZeffySignature(body,header,secret,now),true);
  assert.equal(verifyZeffySignature(Buffer.from(body+' '),header,secret,now),false);
  assert.equal(verifyZeffySignature(body,header,'wrong',now),false);
  assert.equal(verifyZeffySignature(body,header,secret,now+301000),false);
  assert.equal(verifyZeffySignature(body,header,secret,now-301000),false);
  assert.equal(verifyZeffySignature(body,'',secret,now),false);
  assert.equal(verifyZeffySignature(body,header+',v1='+'0'.repeat(64),secret,now),false);
});

test('membership payment list follows cursor, validates date and excludes foreign campaign', async () => {
  const urls = [];
  const service = createZeffyService({apiKey:'fake', campaigns:{regular:'campaign-a'}, fetchImpl: async url => {
    const q = new URL(url).searchParams;
    urls.push(q.get('starting_after'));
    return new Response(JSON.stringify({data:[{id: urls.length===1?'one':'two',campaign_id:'campaign-a',status:'succeeded',created:15}],has_more:urls.length===1,next_cursor:urls.length===1?'next':null}));
  }});
  const ids = [];
  for await (const id of service.membershipPaymentIds({from:10,through:20})) ids.push(id);
  assert.deepEqual(ids,['one','two']);
  assert.deepEqual(urls,[null,'next']);
  const bad = createZeffyService({apiKey:'fake', campaigns:{regular:'campaign-a'}, fetchImpl: async () => new Response(JSON.stringify({data:[{id:'foreign',campaign_id:'campaign-b',status:'succeeded',created:15}],has_more:false}))});
  await assert.rejects(async()=>{for await(const id of bad.membershipPaymentIds({from:10,through:20})) void id;},/Unexpected Zeffy payment/);
});

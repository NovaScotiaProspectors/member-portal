const test=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {registerMembershipRegistryAdmin}=require('../server/routes/membershipRegistryAdmin');
const root='/api/admin/membership-registry';
async function harness(fn,{enabled=true}={}){
  const app=express();app.use(express.json());const calls=[];const invalidated=[];
  app.use((req,res,next)=>{if(req.headers['x-test-user'])req.user={memberId:'fixture-staff',accountStatus:'active',admin:req.headers['x-test-user']==='admin'};next();});
  const requireAdminApi=(req,res,next)=>!req.user?res.sendStatus(401):!req.user.admin?res.sendStatus(403):next();
  const db={select:async(...a)=>{calls.push(a);return [];},rpc:async(name,args)=>{calls.push([name,args]);return {state:'applied',emails:['fixture@example.invalid']};}};
  registerMembershipRegistryAdmin(app,{requireAdminApi,enabled,db,invalidate:e=>invalidated.push(e)});
  const srv=app.listen(0,'127.0.0.1');await new Promise(r=>srv.once('listening',r));
  const req=(path='',body,role='admin',type='application/json')=>fetch('http://127.0.0.1:'+srv.address().port+root+path,{method:body===undefined?'GET':'POST',headers:{'x-test-user':role,'Content-Type':type},body:body===undefined?undefined:JSON.stringify(body)});
  try{await fn({req,calls,invalidated});}finally{await new Promise(r=>srv.close(r));}
}
test('registry is admin only and private',()=>harness(async({req,calls})=>{
  assert.equal((await req('',undefined,'')).status,401);
  assert.equal((await req('',undefined,'member')).status,403);
  assert.equal((await req('/create',{},'member')).status,403);
  assert.equal(calls.length,0);
  const r=await req();assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');
  assert.match(calls[0][1],/membership_terms/);
}));
test('registry feature off rejects read and writes',()=>harness(async({req,calls})=>{
  assert.equal((await req()).status,503);assert.equal((await req('/record',{})).status,503);assert.equal(calls.length,0);
},{enabled:false}));
test('record validates fee, method, date, quantity and staff attestation',()=>harness(async({req,calls})=>{
  const valid={method:'cash',reference:'fixture',paidDate:'2026-12-28',quantity:2,category:'regular',amountCents:7000,confirmed:true};
  for(const patch of [{amountCents:3500},{method:'zeffy'},{quantity:0},{paidDate:'2026-02-31'},{confirmed:false},{reference:''}]){
    assert.equal((await req('/record',{...valid,...patch})).status,400);
  }
  assert.equal((await req('/record',valid,'admin','text/plain')).status,415);
  assert.equal(calls.length,0);
  assert.equal((await req('/record',{...valid,p_actor:'forged'})).status,200);
  assert.equal(calls[0][1].p_actor,'fixture-staff');
  assert.equal(calls[0][0],'admin_membership_record');
}));
test('allocation requires unique recipients, confirmation and review note',()=>harness(async({req,calls,invalidated})=>{
  const valid={paymentId:1,year:2027,recipientIds:[2,3],note:'Verified fixture',confirmed:true};
  for(const patch of [{recipientIds:[2,2]},{recipientIds:[]},{confirmed:false},{note:''},{year:0}]){
    assert.equal((await req('/allocate',{...valid,...patch})).status,400);
  }
  assert.equal(calls.length,0);
  const r=await req('/allocate',valid);assert.equal(r.status,200);assert.deepEqual(await r.json(),{state:'applied'});assert.deepEqual(invalidated,['fixture@example.invalid']);
}));
test('link and closure require explicit confirmation',()=>harness(async({req,calls})=>{
  assert.equal((await req('/link',{registryId:1,memberId:'fixture'})).status,400);
  assert.equal((await req('/close',{paymentId:1,note:'verified'})).status,400);
  assert.equal(calls.length,0);
  assert.equal((await req('/link',{registryId:1,memberId:'fixture',confirmed:true})).status,200);
  assert.equal((await req('/close',{paymentId:1,note:'duplicate receipt',confirmed:true})).status,200);
}));

test('staff Zeffy entry requires canonical receipt, email and independent verification',()=>harness(async({req,calls})=>{
  const valid={method:'zeffy',reference:'AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB',paidDate:'2026-12-28',quantity:2,category:'regular',amountCents:7000,email:'payer@example.invalid',confirmed:true,zeffyVerified:true};
  for(const patch of [{reference:'receipt 1'},{email:''},{zeffyVerified:false},{amountCents:8000}]){
    assert.equal((await req('/record',{...valid,...patch})).status,400);
  }
  assert.equal((await req('/record',valid,'member')).status,403);
  assert.equal(calls.length,0);
  assert.equal((await req('/record',valid)).status,200);
  assert.equal(calls[0][1].p_reference,valid.reference.toLowerCase());
  assert.equal(calls[0][1].p_method,'zeffy');
}));

test('contact and transfer require confirmation, note and exact old identity',()=>harness(async({req,calls})=>{
  const contact={registryId:1,email:'new@example.invalid',previousEmail:'old@example.invalid',note:'Verified by staff',confirmed:true};
  const transfer={registryId:1,fromMemberId:'old',toMemberId:'new',note:'Verified by staff',confirmed:true};
  for(const patch of [{confirmed:false},{note:''},{email:'invalid'},{previousEmail:null}])assert.equal((await req('/contact',{...contact,...patch})).status,400);
  for(const patch of [{confirmed:false},{note:''},{fromMemberId:''},{toMemberId:'old'}])assert.equal((await req('/transfer',{...transfer,...patch})).status,400);
  assert.equal((await req('/contact',contact,'member')).status,403);
  assert.equal((await req('/transfer',transfer,'member')).status,403);
  assert.equal((await req('/contact',contact)).status,200);
  assert.equal(calls[0][0],'admin_registry_contact');
  assert.equal((await req('/sync-preview',{since:'2026-12-01'})).status,503);
}));

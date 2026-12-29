// ORCHESTRA-EVAL-PILOT regression tests (isolated, no production access).
// Cases are limited to failures actually observed in operations:
// sink 202 != processed, duplicate claim/reply, expiry, approval-wait vs anomaly.
import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';

async function setup(t){
  const h=await launch(); t.after(()=>h.app.close());
  const a=new RelayClient({url:h.base,token:h.auth.alice});
  const b=new RelayClient({url:h.base,token:h.auth.bob});
  const send=async(msg='pilot')=>(await a.send({to:'bob',message:msg,idempotency_key:key()})).request.id;
  return {h,a,b,send};
}

test('accepted notification is not processed work: state stays pending until claim+reply',async t=>{
  const {b,send}=await setup(t);
  const id=await send();
  const before=await b.get(id);
  assert.equal(before.state,'pending');
  assert.equal(before.receipt_id,null);
  const grant=await b.claim(id,key(),300);
  await b.reply(id,'done',grant.claim_token);
  const after=await b.get(id);
  assert.equal(after.state,'completed');
  assert.ok(after.receipt_id);
});

test('duplicate claim with a different key does not create a second handler; duplicate reply is rejected',async t=>{
  const {b,send}=await setup(t);
  const id=await send();
  const g1=await b.claim(id,key(),300);
  await assert.rejects(()=>b.claim(id,key(),300));
  await b.reply(id,'done',g1.claim_token);
  await assert.rejects(()=>b.reply(id,'done again',g1.claim_token));
  const after=await b.get(id);
  assert.equal(after.state,'completed');
});

test('expired request cannot be claimed or replied',async t=>{
  const {h,b,send}=await setup(t);
  const id=await send();
  h.clock.now+=25*3600*1000; // beyond default 24h TTL
  h.app.store.reconcile?.();
  const g=await b.get(id);
  assert.equal(g.state,'expired');
  await assert.rejects(()=>b.claim(id,key(),300));
});

test('open question (approval/info wait) is distinguishable from anomaly: only_if_ready claim is refused',async t=>{
  const {b,send}=await setup(t);
  const id=await send();
  const grant=await b.claim(id,key(),300);
  await b.update(id,{kind:'question',message:'approve?',idempotency_key:key(),claim_token:grant.claim_token});
  const g=await b.get(id);
  assert.ok(g.open_question_id);
  assert.notEqual(g.state,'completed');
  await assert.rejects(()=>b.claim(id,key(),300,{onlyIfReady:true}));
});

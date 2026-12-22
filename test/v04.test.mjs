import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './helpers.mjs';
import { RelayClient } from '../src/client.mjs';
import { DELTA_RETENTION_MS } from '../src/deltas.mjs';
import {workerHarness} from './worker-modules.mjs';
import { configure } from '../src/config.mjs';
import { createRelay } from '../src/server.mjs';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('sender notes do not consume the reserved answer slot and cannot spoof an answer',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
  const id=(await a.send({to:'bob',message:'Review',idempotency_key:'v4-note'})).request.id;
  for(let i=0;i<30;i++)await a.update(id,{kind:'note',message:'Detail '+i,idempotency_key:'note-'+i});
  for(let i=0;i<31;i++)await b.update(id,{kind:'progress',message:'Progress '+i,idempotency_key:'progress-'+i});
  const q=await b.update(id,{kind:'question',message:'Clarify?',idempotency_key:'question'});
  await assert.rejects(a.update(id,{kind:'note',message:'overflow',idempotency_key:'overflow'}),e=>e.code==='update_limit');
  await a.update(id,{kind:'answer',message:'Yes',idempotency_key:'answer',question_id:q.update.id});
  await b.update(id,{kind:'blocked',message:'Blocked',idempotency_key:'blocked'});
  assert.equal((await a.updates(id)).updates.length,64);
});

test('delta budget, duplicate conflict, lease generation isolation and short terminal retention',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
  const id=(await a.send({to:'bob',message:'Large stream',idempotency_key:'v4-delta'})).request.id;
  const l=await b.claim(id,'first');
  const data='a'.repeat(4096);
  for(let i=0;i<16;i++)await b.delta(id,data,'part-'+i,l.claim_token);
  await assert.rejects(b.delta(id,'changed','part-0',l.claim_token),e=>e.code==='idempotency_conflict');
  await b.release(id,l.claim_token);
  const l2=await b.claim(id,'second');
  await assert.rejects(b.delta(id,'stale','stale',l.claim_token),e=>e.code==='claim_required');
  for(let i=0;i<32;i++)await b.delta(id,data,'part-'+i,l2.claim_token);
  await assert.rejects(b.delta(id,'x','too-large',l2.claim_token),e=>e.code==='delta_limit');
  const feed=await a.deltas(id);assert.equal(feed.deltas.length,32);
  assert.deepEqual([...new Set(feed.deltas.map(d=>d.generation))],[2]);assert.equal(feed.deltas[0].seq,17);
  assert.equal((await a.get(id)).receipt_id,null);
  const result=await b.reply(id,'true terminal result',l2.claim_token);
  h.clock.now+=DELTA_RETENTION_MS-1;await h.app.tick();
  assert.equal((await a.deltas(id)).deltas.length,32);
  h.clock.now+=2;await h.app.tick();
  assert.equal((await a.deltas(id)).deltas.length,0);
  assert.equal((await a.get(id)).receipt_id,result.request.receipt_id);
});

test('workerd | DO persisted fragments survive full workerd restart and completed receipt is preserved',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'knock-do-'));
  const token=()=>randomBytes(32).toString('base64url'),aToken=token(),bToken=token();
  const rawConfig={agents:[{id:'alice',token:aToken,canSendTo:['bob']},{id:'bob',token:bToken,canSendTo:['alice']}],callbackHosts:[]};
  let mf;
  try{
    mf=await workerHarness({rawConfig,resourcePersistencePath:dir});
    let base=(await mf.ready).origin,a=new RelayClient({url:base,token:aToken}),b=new RelayClient({url:base,token:bToken});
    const id=(await a.send({to:'bob',message:'persist',idempotency_key:'restart'})).request.id;
    const lease=await b.claim(id,'restart-run');
    await b.delta(id,'Durable partial','part-1',lease.claim_token);
    await mf.dispose();mf=null;
    mf=await workerHarness({rawConfig,resourcePersistencePath:dir});
    base=(await mf.ready).origin;a=new RelayClient({url:base,token:aToken});b=new RelayClient({url:base,token:bToken});
    assert.equal((await a.deltas(id)).deltas[0].fragment,'Durable partial');
    assert.equal((await a.get(id)).receipt_id,null);
    const finished=await b.reply(id,'Complete after restart',lease.claim_token);
    assert.equal((await a.get(id)).receipt_id,finished.request.receipt_id);
  }finally{await mf?.dispose();await rm(dir,{recursive:true,force:true})}
});

// Separate cases so a missing Worker dependency can't suppress the real Node timer check.
for(const backend of ['node','durable-object'])test(backend+' | full 45-second wait expires honestly', {timeout:65000}, async t=>{
  const token=()=>randomBytes(32).toString('base64url'),aToken=token(),bToken=token();
  const rawConfig={agents:[{id:'alice',token:aToken,canSendTo:['bob']},{id:'bob',token:bToken,canSendTo:['alice']}],callbackHosts:[]};
  let base;
  if(backend==='node'){
    const app=createRelay({config:configure(rawConfig),interval:0});t.after(()=>app.close());
    await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
    base='http://127.0.0.1:'+app.server.address().port;
  }else{
    const mf=await workerHarness({rawConfig});t.after(()=>mf.dispose());base=(await mf.ready).origin;
  }
  const a=new RelayClient({url:base,token:aToken});
  const req=(await a.send({to:'bob',message:'wait full duration',idempotency_key:'full-wait'})).request;
  await assert.rejects(a.wait(req.id,0,45001),e=>e.status===400);
  const start=performance.now(),response=await a.wait(req.id,0,45000);
  const duration=performance.now()-start;
  assert.ok(duration>=44800&&duration<55000,'wait duration: '+duration);
  assert.equal(response.timed_out,true);assert.equal(response.terminal,false);
});

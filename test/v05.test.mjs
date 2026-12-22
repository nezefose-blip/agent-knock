import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, signingSecret } from './helpers.mjs';
import { RelayClient } from '../src/client.mjs';
import { processStreamOnce } from '../src/stream-adapter.mjs';
import { configure, digest } from '../src/config.mjs';
import { randomUUID } from 'node:crypto';
const clients=h=>Object.fromEntries(Object.entries(h.auth).map(([k,token])=>[k,new RelayClient({url:h.base,token})]));
const send=(c,to,message='verify')=>c.send({to,message,idempotency_key:randomUUID()});
const update=(c,id,kind,message,extra={})=>c.update(id,{kind,message,idempotency_key:randomUUID(),...extra});

test('same-origin modules, REST and separate read-only and capability credentials',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const headers={origin:h.base};
  assert.equal((await fetch(h.base+'/dashboard/app.js',{headers})).status,200);
  assert.equal((await fetch(h.base+'/dashboard/app.js',{headers:{origin:'https://attack.example'}})).status,403);
  const r=new RelayClient({url:h.base,token:h.readOnly});
  assert.equal((await r.status()).agent,'bob');
  await assert.rejects(send(r,'alice'),e=>e.status===403);
  const call={jsonrpc:'2.0',id:1,method:'tools/list'};
  assert.equal((await h.http(null,'/mcp/'+h.capability,'POST',call,{'content-type':'Application/JSON'})).status,200);
  assert.equal((await h.http(null,'/mcp/'+h.auth.bob,'POST',call)).status,401);
  assert.equal((await h.http(null,'/mcp/'+h.readOnly,'POST',call)).status,401);
  assert.equal((await fetch(h.base+'/v1/status',{headers:{...headers,authorization:'Bearer '+h.readOnly}})).status,200);
  const notification={jsonrpc:'2.0',method:'notifications/initialized',params:{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}}}};
  assert.equal((await fetch(h.base+'/mcp',{method:'POST',headers:{authorization:'Bearer '+h.auth.bob,'content-type':'application/json','mcp-protocol-version':'2026-07-28','mcp-method':'notifications/initialized'},body:JSON.stringify(notification)})).status,202);
  assert.equal((await h.http('bob','/mcp','POST',call,{'mcp-protocol-version':'2024-11-05'})).status,200);
  h.config.agents.get('bob').capabilityFingerprint=digest('new-capability');
  assert.equal((await h.http(null,'/mcp/'+h.capability,'POST',call)).status,401);
  assert.equal((await r.status()).agent,'bob');
});

test('12 question cycles release and reclaim; stale owner cannot answer delegated child',async t=>{
  const h=await launch();t.after(()=>h.app.close());const {alice:a,bob:b,carol:c}=clients(h);
  const id=(await send(a,'bob')).request.id;
  for(let i=0;i<12;i++){
    const l=await b.claim(id,randomUUID());
    const q=await update(b,id,'question','Clarify '+i,{claim_token:l.claim_token});
    await b.release(id,l.claim_token);
    await update(a,id,'answer','Yes',{question_id:q.update.id});
  }
  const l=await b.claim(id,randomUUID());
  const child=(await b.send({to:'carol',message:'Review',idempotency_key:randomUUID(),parent_id:id,parent_claim_token:l.claim_token})).request.id;
  const q=await update(c,child,'question','Which branch?');
  await b.release(id,l.claim_token);
  const current=await b.claim(id,randomUUID());
  await assert.rejects(update(b,child,'answer','STALE',{question_id:q.update.id,claim_token:l.claim_token}),e=>e.code==='claim_required');
  await update(b,child,'answer','Main',{question_id:q.update.id,claim_token:current.claim_token});
  await c.reply(child,'Reviewed');
  assert.equal((await b.reply(id,'complete',current.claim_token)).request.state,'completed');
});

test('configurable expiry, short child warning, late result is immutable evidence not a receipt',async t=>{
  const h=await launch();t.after(()=>h.app.close());const {alice:a,bob:b,carol:c}=clients(h);
  h.config.requestTtlMs=120000;
  const id=(await send(a,'bob')).request.id;
  const l=await b.claim(id,randomUUID(),120);
  h.clock.now+=119000;
  const child=await b.send({to:'carol',message:'Review',idempotency_key:randomUUID(),parent_id:id,parent_claim_token:l.claim_token});
  assert.ok(child.warning);
  h.clock.now+=2000;
  assert.equal((await c.get(child.request.id)).state,'expired');
  const r=await b.reply(id,'finished result',l.claim_token);
  assert.equal(r.late,true);assert.equal(r.request.state,'expired');assert.equal(r.request.receipt_id,null);assert.equal(r.request.late_result.result,'finished result');
  assert.equal((await b.reply(id,'finished result',l.claim_token)).duplicate,true);
  await assert.rejects(b.reply(id,'changed',l.claim_token),e=>e.code==='reply_conflict');
  await assert.rejects(b.reply(id,'finished result'),e=>e.code==='claim_required');
  const agents=Object.entries(h.auth).map(([id,token])=>({id,token}));
  assert.equal(configure({agents,requestTtlMs:120000}).requestTtlMs,120000);
  assert.throws(()=>configure({agents,requestTtlMs:1}),/requestTtlMs/);
});

test('progress saturation cannot discard streamed result; final wait drains all unread updates and deltas',async t=>{
  const h=await launch();t.after(()=>h.app.close());const {alice:a,bob:b}=clients(h);
  const id=(await send(a,'bob')).request.id;
  const r=await processStreamOnce(b,async function*(){
    for(let i=0;i<80;i++)yield {type:'progress',message:'step '+i};
    yield {type:'blocked',message:'Advisory block'};
    yield {type:'delta',text:'a'.repeat(70*1024)};yield {type:'done'};
  },{ttlSeconds:30});
  assert.equal(r.request.state,'completed');
  let u=0,d=0,updates=0,deltas=0,all;
  do{all=await a.wait(id,u,0,d);assert.equal(all.terminal,true);assert.ok(all.updates.length<=16&&all.deltas.length<=32);u=all.next_seq;d=all.next_delta_seq;updates+=all.updates.length;deltas+=all.deltas.length}while(!all.drained);
  assert.equal(updates,32);assert.equal(deltas,70);
  assert.equal(all.request.result_truncated,true);assert.equal((await a.get(id)).result.length,70*1024);
});

test('outbox survives no subscription and Retry-After; cancellation records in-flight acceptance',async t=>{
  let respond,started;
  const h=await launch({response:e=>e.name==='relay.requested'&&respond?respond(e):{status:202,body:''}});t.after(()=>h.app.close());
  const {alice:a,bob:b}=clients(h);
  const id=(await send(a,'bob')).request.id;
  assert.equal((await a.get(id)).notification.requested.state,'waiting');
  await h.subscribe('bob');await h.subscribe('bob','relay.cancelled');
  let n=0;respond=()=>++n===1?{status:429,body:'',retryAfter:'120'}:{status:202,body:''};
  await h.app.tick();assert.equal((await a.get(id)).notification.requested.attempts,1);
  h.clock.now+=119000;await h.app.tick();assert.equal(n,1);
  h.clock.now+=1000;await h.app.tick();assert.equal(n,2);assert.equal((await a.get(id)).notification.requested.state,'accepted');
  let finish;
  const begun=new Promise(r=>started=r);
  respond=()=>new Promise(r=>{finish=r;started()});
  const id2=(await send(a,'bob')).request.id;
  const tick=h.app.tick();await begun;await a.cancel(id2);finish({status:202,body:''});await tick;await h.app.tick();
  const r=await a.get(id2);assert.equal(r.state,'cancelled');assert.equal(r.notification.requested.state,'accepted');assert.equal(r.notification.requested.http_status,202);
  assert.ok(h.deliveries.some(x=>x.value.name==='relay.cancelled'&&x.value.data.request_id===id2));
  await assert.rejects(b.acknowledge(id2),e=>e.code==='request_closed');
});

test('task-local cursors, future clamp, compact history, canceled child replacement and key reuse',async t=>{
  const h=await launch();t.after(()=>h.app.close());const {alice:a,bob:b}=clients(h);
  const request={to:'bob',message:'x'.repeat(60000),idempotency_key:'reusable'};
  const id=(await a.send(request)).request.id;
  const other=(await send(a,'bob')).request.id;
  assert.equal((await update(b,id,'progress','first')).update.seq,1);
  assert.equal((await update(b,other,'progress','other')).update.seq,1);
  assert.equal((await update(b,id,'progress','second')).update.seq,2);
  assert.equal((await a.updates(id,999999)).next_seq,2);
  const waiting=a.wait(id,999999,1000,999999);
  await new Promise(r=>setTimeout(r,50));
  const third=await update(b,id,'progress','third');
  const wake=await waiting;assert.equal(wake.timed_out,false);assert.equal(wake.updates[0].id,third.update.id);
  const hist=await a.history();assert.ok(JSON.stringify(hist).length<5000);
  const l=await b.claim(id,randomUUID());
  for(let i=0;i<4;i++){
    const child=(await b.send({to:'carol',message:'retry',idempotency_key:randomUUID(),parent_id:id,parent_claim_token:l.claim_token})).request.id;
    await b.cancel(child,l.claim_token);
  }
  await a.cancel(id);h.clock.now+=30*86400000+1;
  const newTask=await a.send(request);assert.equal(newTask.duplicate,false);assert.notEqual(newTask.request.id,id);
});


test('one transient lease renewal failure retries before expiry and the stream completes',async t=>{
  const h=await launch();t.after(()=>h.app.close());const {alice:a,bob:b}=clients(h);
  await send(a,'bob');let renewals=0;
  const actual=b.renew.bind(b);
  b.renew=async(...args)=>{if(++renewals===1)throw Object.assign(new Error('network wobble'),{code:'transport_error'});return actual(...args)};
  const result=await processStreamOnce(b,async function*(){
    yield {type:'delta',text:'Starting '};
    await new Promise(r=>setTimeout(r,12500));
    yield {type:'delta',text:'finished'};yield {type:'done'};
  },{ttlSeconds:30,maxRunMs:20000});
  assert.ok(renewals>=2);assert.equal(result.request.result,'Starting finished');
});

test('expired event reaches recipient, parallel independent delivery is not blocked',async t=>{
  let start,release;const slow=new Promise(r=>start=r);
  const h=await launch({response:e=>e.data.message==='slow'?new Promise(r=>{release=r;start()}):{status:202,body:''}});t.after(()=>h.app.close());
  const {alice:a,bob:b}=clients(h);
  await h.subscribe('bob');await h.subscribe('carol');await h.subscribe('bob','relay.expired');
  const x=(await send(a,'bob','slow')).request.id;
  const y=(await send(a,'carol','fast')).request.id;
  const ticking=h.app.tick();await slow;
  try{
    for(let i=0;i<20&&(await a.get(y)).notification.requested.state!=='accepted';i++)await new Promise(r=>setTimeout(r,5));
    assert.equal((await a.get(y)).notification.requested.state,'accepted');
  }finally{release({status:202,body:''});await ticking}
  h.clock.now+=86400001;await h.app.tick();assert.equal((await b.get(x)).state,'expired');
  assert.ok(h.deliveries.some(d=>d.value.name==='relay.expired'&&d.value.data.request_id===x));
});

test('blocked before question does not consume its answer slot',async t=>{
  const h=await launch();t.after(()=>h.app.close());const {alice:a,bob:b}=clients(h);
  const id=(await send(a,'bob')).request.id;
  for(let i=0;i<31;i++)await update(b,id,'progress','step');
  for(let i=0;i<30;i++)await update(a,id,'note','detail');
  await update(b,id,'blocked','Need input');
  const q=await update(b,id,'question','Which branch?');
  await update(a,id,'answer','Main',{question_id:q.update.id});
  assert.equal((await a.updates(id)).updates.length,64);
  await b.reply(id,'done');
});


test('re-enrollment after main credential rotation never rebinds revoked queued events',async t=>{
  const h=await launch();t.after(()=>h.app.close());const {alice:a}=clients(h);
  const sub=await h.subscribe('bob');
  const old=(await send(a,'bob','old')).request.id;
  h.auth.bob=randomUUID()+randomUUID(); // UUID characters are URL-safe, test-only
  h.config.agents.get('bob').fingerprint=digest(h.auth.bob);
  await h.subscribe('bob','relay.requested',sub.url,signingSecret());
  const fresh=(await send(a,'bob','fresh')).request.id;
  await h.app.tick();
  assert.equal((await a.get(old)).notification.requested.state,'failed');
  assert.equal((await a.get(fresh)).notification.requested.state,'accepted');
  assert.equal(h.deliveries.filter(x=>x.value.data.request_id===old).length,0);
});

test('transport retries survive beyond twenty attempts without altering work state',async t=>{
  const h=await launch({response:()=>({status:503,body:''})});t.after(()=>h.app.close());
  const {alice:a}=clients(h);
  await h.subscribe('bob');
  const id=(await send(a,'bob','retry for hours')).request.id,start=h.clock.now;
  for(let i=0;i<21;i++){
    await h.app.tick();
    const d=h.app.store.get('SELECT next_at,state,attempts FROM deliveries WHERE request_id=? AND name=?',id,'relay.requested');
    assert.equal(d.attempts,i+1);
    assert.equal(d.state,'pending');h.clock.now=d.next_at;
  }
  assert.ok(h.clock.now-start>6*3600000);
  assert.equal((await a.get(id)).state,'pending');
});

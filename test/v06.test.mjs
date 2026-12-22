import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, signingSecret, key } from './helpers.mjs';
import { RelayClient } from '../src/client.mjs';
import { processStreamOnce } from '../src/stream-adapter.mjs';
import {workerHarness} from './worker-modules.mjs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const DAY=86400000, sleep=ms=>new Promise(r=>setTimeout(r,ms));
const clients=h=>Object.fromEntries(Object.entries(h.auth).map(([k,token])=>[k,new RelayClient({url:h.base,token})]));
const send=(c,to,message='verify')=>c.send({to,message,idempotency_key:randomUUID()});
const update=(c,id,kind,message,extra={})=>c.update(id,{kind,message,idempotency_key:randomUUID(),...extra});

test('8-day enrollment gap within 30-day request TTL; paced backlog in creation order; old doorbells superseded',async t=>{
  const h=await launch();t.after(()=>h.app.close());h.config.requestTtlMs=30*DAY;
  const {alice:a,bob:b}=clients(h);
  const one=(await send(a,'bob','first')).request.id;
  const two=(await send(a,'bob','second')).request.id;
  const done=(await send(a,'bob','already finished')).request.id;
  await update(b,done,'progress','old update');await b.reply(done,'completed');
  h.clock.now+=8*DAY;await h.app.tick();
  assert.equal((await a.get(one)).notification.requested.state,'waiting');
  await h.subscribe('bob');await h.app.tick();
  assert.deepEqual(h.deliveries.map(d=>d.value.data.request_id),[one]);
  h.clock.now+=250;await h.app.tick();
  assert.deepEqual(h.deliveries.map(d=>d.value.data.request_id),[one,two]);
  await h.subscribe('alice','relay.updated');await h.subscribe('alice','relay.completed');await h.app.tick();
  assert.ok(h.deliveries.some(d=>d.value.name==='relay.completed'&&d.value.data.request_id===done));
  assert.ok(!h.deliveries.some(d=>d.value.name==='relay.updated'&&d.value.data.request_id===done));
});

test('Node Host allowlist: rebinding rejected, TLS public Host and direct loopback both work',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  // fetch has a Host override on Node; use raw Node HTTP to preserve test Host.
  const {request}=await import('node:http');
  const get=(host,origin,path='/dashboard/app.js')=>new Promise((resolve,reject)=>{
    const r=request(h.base+path,{headers:{host,origin,authorization:'Bearer '+h.auth.alice}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode))});r.on('error',reject);r.end();
  });
  assert.equal(await get('rebind.example','http://rebind.example'),403);
  assert.equal(await get(new URL(h.base).host,h.base),200);
  h.config.publicOrigin='https://relay.example.com';
  assert.equal(await get('relay.example.com','https://relay.example.com'),200);
  assert.equal(await get('relay.example.com','https://relay.example.com','/v1/status'),200);
  assert.equal(await get(new URL(h.base).host,h.base),200);
  assert.equal(await get('relay.example.com','https://evil.example'),403);
});

test('30 large inbox requests are compact, claim still contains full authoritative body',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const {alice:a,bob:b}=clients(h);const message='x'.repeat(65000);
  for(let i=0;i<30;i++)await send(a,'bob',message);
  const inbox=await b.inbox(100);
  assert.equal(inbox.requests.length,30);assert.ok(JSON.stringify(inbox).length<50000);
  assert.ok(inbox.requests.every(r=>r.message_truncated&&r.message.length===256));
  const claim=await b.claim(inbox.requests[0].id,randomUUID());
  assert.equal(claim.request.message,message);
});

test('302 retries the original endpoint; a provider wait beyond task lifetime stops retries',async t=>{
  let count=0;
  const h=await launch({response:()=>++count===1?{status:302,body:'',location:'https://attacker.example'}:count===2?{status:429,body:'',retryAfter:'604800'}:{status:202,body:''}});
  t.after(()=>h.app.close());h.config.requestTtlMs=60000;
  const {alice:a}=clients(h);await h.subscribe('bob');
  const id=(await send(a,'bob')).request.id;
  await h.app.tick();
  const row=()=>h.app.store.get('SELECT * FROM deliveries WHERE request_id=? AND name=?',id,'relay.requested');
  assert.equal(row().state,'pending');assert.equal(row().http_status,302);
  h.clock.now=row().next_at;await h.app.tick();assert.equal(row().http_status,429);
  assert.equal(row().error,'retry_after_beyond_deadline');assert.equal(row().state,'failed');
  h.clock.now=row().deadline-1;await h.app.tick();assert.equal(count,2);
  assert.equal(new Set(h.deliveries.map(d=>d.url)).size,1);
});

test('workerd | real workerd front door classifies bad config and rejects unauth before instantiating ledger',async()=>{
  const bad=await workerHarness({rawConfig:{agents:[]}});let mf,dir;
  try{
    const base=(await bad.ready).origin;
    const r=await fetch(base+'/health');assert.equal(r.status,503);
    assert.equal((await r.json()).code,'config_invalid');
    await bad.dispose();
    dir=await mkdtemp(join(tmpdir(),'knock-front-'));
    const a=key(),b=key();
    mf=await workerHarness({resourcePersistencePath:dir,rawConfig:{agents:[{id:'a',token:a,canSendTo:['b']},{id:'b',token:b}]}});
    const url=(await mf.ready).origin;
    const files=async()=> (await readdir(dir,{recursive:true})).filter(x=>x.endsWith('.sqlite')&&!x.includes('metadata')).sort();
    const before=await files();
    const healthy=await (await fetch(url+'/health')).json();assert.equal(healthy.code,'config_ok');assert.equal(healthy.ledger_checked,false);
    for(let i=0;i<4;i++)assert.equal((await fetch(url+'/v1/requests',{method:'POST',body:'{}'})).status,401);
    assert.equal((await fetch(url+'/dashboard/app.js')).status,200);
    const after=await files();assert.deepEqual(after,before);
    const client=new RelayClient({url,token:a});await send(client,'b');
    const instantiated=await files();assert.ok(instantiated.length>before.length,'expected ledger SQLite after authorized request: '+instantiated);
  }finally{await bad.dispose().catch(()=>{});await mf?.dispose();if(dir)await rm(dir,{recursive:true,force:true})}
});

test('one lost delta response is retried with stable key; persistent delta failure still preserves final result',async t=>{
  const h=await launch();t.after(()=>h.app.close());const {alice:a,bob:b}=clients(h);
  let id=(await send(a,'bob')).request.id,n=0,actual=b.delta.bind(b);
  b.delta=async(...args)=>{if(++n===1){await actual(...args);throw Object.assign(Error('lost response'),{code:'transport_error'})}return actual(...args)};
  let r=await processStreamOnce(b,async function*(){yield {type:'delta',text:'x'.repeat(1024)};yield {type:'done'}});
  assert.equal(r.request.state,'completed');assert.equal(n,2);assert.equal((await a.deltas(id)).deltas.length,1);
  id=(await send(a,'bob')).request.id;n=0;b.delta=async()=>{n++;throw Object.assign(Error('offline'),{code:'transport_error'})};
  r=await processStreamOnce(b,async function*(){yield {type:'delta',text:'y'.repeat(1024)};yield {type:'done'}});
  assert.equal(r.request.result,'y'.repeat(1024));assert.equal(n,3);
});

test('expired both parties, cancelled late result arrives to sender, trace leaks only evidence flag',async t=>{
  const h=await launch();t.after(()=>h.app.close());h.config.requestTtlMs=60000;
  const {alice:a,bob:b,carol:c}=clients(h);
  await h.subscribe('alice','relay.expired');await h.subscribe('bob','relay.expired');await h.subscribe('bob','relay.late_result');
  const root=(await send(a,'bob')).request.id;
  const lease=await b.claim(root,randomUUID(),60);
  const child=(await b.send({to:'carol',message:'child',parent_id:root,parent_claim_token:lease.claim_token,idempotency_key:randomUUID()})).request.id;
  const cl=await c.claim(child,randomUUID(),60);
  await b.cancel(child,lease.claim_token);
  const late=await c.reply(child,'private completed child',cl.claim_token);
  assert.equal(late.late,true);assert.equal(late.request.receipt_id,null);
  await h.app.tick();assert.ok(h.deliveries.some(e=>e.value.name==='relay.late_result'&&e.value.data.request_id===child));
  const trace=await a.trace(root);assert.equal(trace.requests.find(r=>r.id===child).has_late_result,true);assert.ok(!JSON.stringify(trace).includes('private completed child'));
  await assert.rejects(a.get(child),e=>e.status===404);
  h.clock.now+=60001;await h.app.tick();
  const expired=h.deliveries.filter(e=>e.value.name==='relay.expired'&&e.value.data.request_id===root);
  assert.equal(expired.length,2);assert.ok(expired.some(e=>e.url.includes('/alice/')));assert.ok(expired.some(e=>e.url.includes('/bob/')));
});

test('runner completes already-dispatched output after cancellation, never issues a receipt',async t=>{
  const h=await launch();t.after(()=>h.app.close());const {alice:a,bob:b}=clients(h);
  const id=(await send(a,'bob')).request.id;
  const r=await processStreamOnce(b,async function*(_req,ctx){
    yield {type:'delta',text:'Before '};
    await a.cancel(id);
    // This simulates an external action already dispatched, not new work.
    yield {type:'delta',text:'x'.repeat(1024)};
    await sleep(100);
    assert.equal(ctx.signal.aborted,true);
    yield {type:'done'};
  });
  assert.equal(r.request.state,'cancelled');assert.equal(r.late,true);assert.equal(r.request.receipt_id,null);assert.match(r.request.late_result.result,/^Before /);
});

test('blocked cannot crowd out questions; note and progress have independent quotas',async t=>{
  const h=await launch();t.after(()=>h.app.close());const {alice:a,bob:b}=clients(h);
  const id=(await send(a,'bob')).request.id;
  for(let i=0;i<30;i++)await update(a,id,'note','note '+i);
  await assert.rejects(update(a,id,'note','overflow'),e=>e.code==='update_limit');
  for(let i=0;i<31;i++)await update(b,id,'progress','progress '+i);
  await update(b,id,'blocked','blocked one');
  await assert.rejects(update(b,id,'blocked','blocked two'),e=>e.code==='update_limit');
  const q=await update(b,id,'question','clarify');
  await update(a,id,'answer','yes',{question_id:q.update.id});
  assert.equal((await a.updates(id)).updates.length,64);
});

test('capability subscription stops after revocation; list/call and subscribe allowlists enforced',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const {alice:a}=clients(h),agent=h.config.agents.get('bob');
  agent.capabilityTools=['relay_get'];agent.capabilityEvents=['relay.requested'];
  const endpoint='/mcp/'+h.capability;
  const call=(method,params={})=>h.http(null,endpoint,'POST',{jsonrpc:'2.0',id:1,method,params});
  assert.deepEqual((await call('tools/list')).result.result.tools.map(x=>x.name),['relay_get']);
  assert.equal((await call('tools/call',{name:'relay_send',arguments:{to:'alice',message:'bad',idempotency_key:'bad'}})).result.result.isError,true);
  const url='https://relay.example.com/capability',secret=signingSecret();
  h.secrets.set(url,secret);
  const setup=name=>call('events/subscribe',{name,arguments:{},delivery:{mode:'webhook',url,secret}});
  assert.equal((await setup('relay.completed')).result.error.data.reason,'forbidden');
  assert.ok((await setup('relay.requested')).result.result.id);
  const before=(await send(a,'bob')).request.id;
  await h.app.tick();assert.equal((await a.get(before)).notification.requested.state,'accepted');
  delete agent.capabilityFingerprint;
  const after=(await send(a,'bob')).request.id;await h.app.tick();
  assert.equal((await a.get(after)).notification.requested.state,'waiting');
  assert.equal(h.deliveries.length,1);
  assert.equal((await call('tools/list')).status,401);
});

test('ledger identity pin refuses a different empty DB; future schema version fails closed',async()=>{
  const {Store}=await import('../src/store.mjs'),{nodeDatabase}=await import('../src/adapters/node-db.mjs'),{configure}=await import('../src/config.mjs');
  const folder=await mkdtemp(join(tmpdir(),'aknock-id-')),path=join(folder,'main.sqlite'),wrong=join(folder,'wrong.sqlite');
  const raw={agents:[{id:'a',token:key(),canSendTo:['b']},{id:'b',token:key()}]};
  let s;
  try{
    s=new Store(nodeDatabase(path),configure(raw));const id=s.ledgerId;assert.ok(id);s.close();s=null;
    s=new Store(nodeDatabase(path),configure({...raw,expectedLedgerId:id}));assert.equal(s.ledgerId,id);s.close();s=null;
    assert.throws(()=>new Store(nodeDatabase(wrong),configure({...raw,expectedLedgerId:id})),/Ledger identity mismatch/);
    const db=nodeDatabase(path);db.run('UPDATE ledger_schema SET version=999 WHERE version=(SELECT max(version) FROM ledger_schema)');db.close();
    const future=nodeDatabase(path);try{assert.throws(()=>new Store(future,configure(raw)),/Unsupported ledger schema/)}finally{future.close()}
  }finally{s?.close();await rm(folder,{recursive:true,force:true})}
});

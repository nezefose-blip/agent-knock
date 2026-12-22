import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
const ctl=fileURLToPath(new URL('../scripts/relayctl.mjs',import.meta.url));
const client=(url,token)=>new RelayClient({url,token});
const send=async a=>(await a.send({to:'bob',message:'local task',idempotency_key:key()})).request.id;
async function gateway(t){
 const fixture={code:202,payload:{accepted:true},headers:{'retry-after':'60'},calls:[]};
 const s=createServer(async(req,res)=>{for await(const _ of req){}fixture.calls.push([req.method,req.url]);res.writeHead(fixture.code,{'content-type':'application/json',...fixture.headers});res.end(JSON.stringify(fixture.payload))});
 await new Promise(r=>s.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>s.close(r)));
 fixture.url='http://127.0.0.1:'+s.address().port;return fixture;
}
async function cli(t,url,auth,actor,cmd,id){
 const dir=mkdtempSync(join(tmpdir(),'knock-local-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const config=join(dir,'config.json');writeFileSync(config,JSON.stringify({agents:[{id:actor,token:auth[actor]}]}),{mode:0o600});
 const p=spawn(process.execPath,[ctl,actor,cmd,id],{env:{PATH:process.env.PATH,LANG:'C.UTF-8',AGENT_KNOCK_URL:url,AGENT_KNOCK_CONFIG:config},timeout:10000});
 let b='';p.stdout.setEncoding('utf8').on('data',x=>b+=x);return new Promise((resolve,reject)=>{p.on('error',reject);p.on('close',code=>{try{resolve([code,JSON.parse(b)])}catch(e){reject(e)}})});
}
test('provisional success does not acknowledge, cancel or release work; manual commands do not report success or send again',async t=>{
 const h=await launch();t.after(()=>h.app.close());const g=await gateway(t),a=client(h.base,h.auth.alice),b=client(h.base,h.auth.bob),id=await send(a),held=await send(a),lease=await b.claim(held,key());
 const operations=[[client(g.url,h.auth.bob),'acknowledge',[id]],[client(g.url,h.auth.alice),'cancel',[id]],[client(g.url,h.auth.bob),'release',[held,lease.claim_token]]];
 const observed=await Promise.all(operations.map(([c,m,args])=>c[m](...args).then(()=>'success',e=>[e.code,e.status,e.retryAfterSeconds])));
 const cmd=await cli(t,g.url,h.auth,'bob','ack',id),stop=await cli(t,g.url,h.auth,'alice','cancel',id);
 t.diagnostic(JSON.stringify({SDK:observed,cliExit:[cmd[0],stop[0]],request:(await a.get(id)).state,leaseStillActive:(await b.get(held)).work_lease.active,calls:g.calls.length}));
 assert.deepEqual(observed,Array(3).fill(['invalid_response',202,60]));for(const [code,v] of [cmd,stop]){assert.equal(code,1);assert.deepEqual([v.error.code,v.error.status,v.error.retry_after_seconds],['invalid_response',202,60])}
 assert.equal((await a.get(id)).state,'pending');assert.equal((await b.get(held)).work_lease.active,true);assert.equal(g.calls.length,5);assert.ok(g.calls.every(x=>x[0]==='POST'));
});
test('mismatched lifecycle evidence or a provisional envelope cannot prove a transition even on successful HTTP',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h.base,h.auth.alice),b=client(h.base,h.auth.bob),g=await gateway(t),ga=client(g.url,h.auth.alice),gb=client(g.url,h.auth.bob);
 const id=await send(a),held=await send(a),ack=await b.acknowledge(id),grant=await b.claim(held,key()),rel=await b.release(held,grant.claim_token),end=await a.cancel(id);
 const cases=[
 [()=>gb.acknowledge(id,{expectedActor:'bob'}),ack,[o=>o.state='pending',o=>o.id=held,o=>o.recipient='carol',o=>o.acknowledged_at=null,o=>o.work_lease={active:true}]],
 [()=>ga.cancel(id,undefined,{expectedActor:'alice'}),end,[o=>o.root_id=held,o=>o.requests[0].state='acknowledged',o=>o.requests=[],o=>o.requests[0].sender='carol',o=>o.requests[0].receipt_id='receipt_bad']],
 [()=>gb.release(held,grant.claim_token,{expectedActor:'bob'}),rel,[o=>o.released=false,o=>o.request.id=id,o=>o.request.recipient='carol',o=>o.request.work_lease.active=true,o=>o.request.work_lease.generation=0]]
 ];
 for(const [doIt,good,changes] of cases){
  g.code=200;g.payload=good;assert.deepEqual(await doIt(),good);
  for(const change of changes){g.payload=structuredClone(good);change(g.payload);await assert.rejects(doIt(),e=>e.status===200&&e.code==='invalid_response')}
  g.code=202;g.payload=good;await assert.rejects(doIt(),e=>e.status===202&&e.code==='invalid_response');
 }assert.equal(g.calls.length,21);
});
async function lifecycle(t,url,auth){
 const a=client(url,auth.alice),b=client(url,auth.bob),c=client(url,auth.carol),id=await send(a),held=await send(a);
 const ack=await cli(t,url,auth,'bob','ack',id),dup=await b.acknowledge(id);assert.equal(ack[0],0);assert.equal(ack[1].acknowledged_at,dup.acknowledged_at);
 const grant=await b.claim(held,key()),released=await b.release(held,grant.claim_token,{expectedActor:'bob'});assert.equal(released.request.work_lease.active,false);
 const g2=await b.claim(held,key());assert.equal(g2.generation,2);await assert.rejects(b.release(held,grant.claim_token),e=>e.status===409);await b.release(held,g2.claim_token);
 const child=(await b.send({to:'carol',message:'subtree',parent_id:id,idempotency_key:key()})).request.id;
 await assert.rejects(c.cancel(child),e=>e.status===403);
 const childEnd=await b.cancel(child,undefined,{expectedActor:'bob'});assert.equal(childEnd.request.state,'cancelled');assert.equal(childEnd.affected_count,1);
 assert.equal((await b.cancel(child)).request.id,child);assert.equal((await a.get(id)).state,'acknowledged');
 const done=(await b.send({to:'carol',message:'already done',parent_id:id,idempotency_key:key()})).request.id;await c.reply(done,'pre-existing receipt');
 const end=await cli(t,url,auth,'alice','cancel',id),repeat=await a.cancel(id);assert.equal(end[0],0);assert.equal(end[1].root_id,id);assert.equal(repeat.requests.find(r=>r.id===id).state,'cancelled');assert.equal(repeat.requests.find(r=>r.id===done).state,'completed');
}
test('real Node lifecycle rows retain duplicate, child, receipt and generation semantics',async t=>{const h=await launch();t.after(()=>h.app.close());await lifecycle(t,h.base,h.auth)});
test('workerd | real local lifecycle rows confirm SDK and CLI acknowledgement, cancellation and release',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),auth={alice:key(),bob:key(),carol:key()};
 const m=await workerHarness({rawConfig:{agents:Object.entries(auth).map(([id,token])=>({id,token,canSendTo:Object.keys(auth).filter(x=>x!==id)})),maxHops:2}});t.after(()=>m.dispose());await lifecycle(t,(await m.ready).origin,auth)
});
test('a migrated same-timestamp trace can place the cancelled root later than the first page; do not reorder results or lose confirmation',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h.base,h.auth.alice),b=client(h.base,h.auth.bob),id=await send(a);
 for(let i=0;i<21;i++){const child=(await b.send({to:'carol',message:'child '+i,parent_id:id,idempotency_key:key()})).request.id;await b.cancel(child)}
 // Model the historical migration's created_at,id tie-break with the root after its descendants.
 const s=h.app.store;s.run('UPDATE request_order SET seq=(SELECT MAX(seq)+1 FROM request_order) WHERE id=?',id);
 const before=await a.trace(id,{limit:20});assert.equal(before.requests.length,20);assert.equal(before.has_more,true);assert.ok(!before.requests.some(x=>x.id===id));
 const z=await a.cancel(id),repeat=await a.cancel(id);for(const p of [z,repeat]){
  assert.equal(p.cancelled_target.id,id);assert.equal(p.cancelled_target.state,'cancelled');assert.deepEqual(p.requests.map(x=>x.id),before.requests.map(x=>x.id));assert.equal(p.next_after_id,before.next_after_id);
  assert.deepEqual(Object.keys(p.cancelled_target).sort(),['id','sender','recipient','parent_id','hops','state','completed_at','receipt_id'].sort());
 }
 const g=await gateway(t),ga=client(g.url,h.auth.alice);
 // A compatible older relay can still prove cancellation if the root is not first but present on the page.
 const root=(await a.trace(id,{limit:100})).requests.find(r=>r.id===id);g.code=200;g.payload={...z,requests:[z.requests[0],root]};delete g.payload.cancelled_target;
 assert.deepEqual(await ga.cancel(id),g.payload);
 // If an older truncated page really omits the root, report unknown, not a made-up cancellation.
 g.payload={...z};delete g.payload.cancelled_target;await assert.rejects(ga.cancel(id),e=>e.code==='invalid_response');
});

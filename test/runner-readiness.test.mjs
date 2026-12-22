import test from 'node:test';
import assert from 'node:assert/strict';
import {RelayClient,processOne} from '../src/client.mjs';
import {launch,key} from './helpers.mjs';
const client=(h,who)=>new RelayClient({url:h.base,token:h.auth[who]});
const task=async a=>(await a.send({to:'bob',message:'Count a synthetic word',idempotency_key:key()})).request.id;
const rendezvous=()=>{let n=0,open;const w=new Promise(r=>{open=r});return async v=>{if(++n===2)open();await w;return v}};
test('two pollers sharing a claim key: one newly granted handler, no executing a replayed grant',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob'),id=await task(a),next=await task(a),ik=key();
 const inbox=b.inbox.bind(b),claim=b.claim.bind(b),bothScanned=rendezvous(),bothClaimed=rendezvous();let attempts=0,executions=0;
 b.inbox=async(...p)=>bothScanned(await inbox(...p));b.claim=async(...p)=>{attempts++;return bothClaimed(await claim(...p))};
 const run=()=>processOne(b,async()=>{executions++;return 'one result'},{claimKey:ik});
 const results=await Promise.all([run(),run()]);const stored=await a.get(id);
 t.diagnostic('two synchronized same-key requests: '+attempts+' claim calls, '+executions+' handler starts, '+results.filter(Boolean).length+' positive SDK outcomes');
 assert.equal(stored.state,'completed');assert.equal(stored.result,'one result');assert.ok(stored.receipt_id);assert.equal(executions,1);assert.equal(results.filter(Boolean).length,1);assert.equal((await a.get(next)).state,'pending');
});
test('question appearing after inbox selection: no new grant, keep partial text until answered, then resume',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob'),id=await task(a);let q;
 const inbox=b.inbox.bind(b);b.inbox=async(...p)=>{const view=await inbox(...p);
   const lease=await b.claim(id,key());await b.delta(id,'draft',key(),lease.claim_token);
   q=(await b.update(id,{kind:'question',message:'Choose a colour',idempotency_key:key(),claim_token:lease.claim_token})).update.id;
   await b.release(id,lease.claim_token);return view;};
 let calls=0;const first=await processOne(b,async()=>{calls++;return 'premature'});
 const stored=await a.get(id),partial=await a.deltas(id);
 t.diagnostic('stale snapshot: '+calls+' handler starts, generation '+stored.work_lease.generation+', '+partial.deltas.length+' retained drafts');
 assert.equal(first,null);assert.equal(calls,0);assert.equal(stored.state,'acknowledged');assert.equal(stored.receipt_id,null);assert.equal(stored.open_question_id,q);assert.equal(stored.work_lease.generation,1);assert.equal(stored.work_lease.active,false);assert.deepEqual(partial.deltas.map(x=>x.fragment),['draft']);
 b.inbox=inbox;await a.update(id,{kind:'answer',message:'blue',question_id:q,idempotency_key:key()});
 const done=await processOne(b,async()=>{calls++;return 'blue'});assert.equal(calls,1);assert.ok(done.request.receipt_id);assert.equal(done.request.result,'blue');assert.equal(done.request.work_lease.generation,2);
});
test('legacy acknowledgement between inbox and claim: automatic worker stays out; explicit upgrade still works',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob'),id=await task(a);
 const inbox=b.inbox.bind(b);b.inbox=async(...p)=>{const x=await inbox(...p);await b.acknowledge(id);return x};
 let calls=0;const out=await processOne(b,async()=>{calls++;return 'not mine'});
 t.diagnostic('stale legacy acknowledgement: '+calls+' handler starts');
 assert.equal(calls,0);assert.equal(out,null);const r=await a.get(id);assert.equal(r.work_lease,null);assert.equal(r.receipt_id,null);
 const manual=await b.claim(id,key());assert.equal(manual.duplicate,false);assert.equal(manual.generation,1);
});
test('mixed-up or incomplete claim result cannot start a handler or produce a reply',async()=>{
 const now=new Date(Date.now()+60000).toISOString(),lease={duplicate:false,generation:1,expires_at:now,claim_token:'local-dummy-token',request:{id:'one',sender:'alice',recipient:'bob',state:'acknowledged',open_question_id:null,work_lease:{active:true,generation:1,expires_at:now}}};
 for(const modify of [s=>s.request.id='two',s=>s.request.recipient='alice',s=>s.request.work_lease.active=false,s=>s.generation=2,s=>s.expires_at='not a time',s=>s.claim_token=null,s=>delete s.duplicate,s=>s.request.open_question_id='pending_question']){
   const bad=structuredClone(lease);modify(bad);let handled=0,replies=0;
   const c={inbox:async()=>({requests:[{id:'one',state:'pending',sender:'alice',recipient:'bob'}]}),claim:async()=>bad,reply:async()=>{replies++;return {}}};
   await assert.rejects(processOne(c,async()=>{handled++;return 'should not run'}),e=>e.code==='invalid_response');assert.equal(handled,0);assert.equal(replies,0);
 }
});
test('guard is opt-in on the raw MCP endpoint; a runner never retries an old unsupported relay unguarded',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob'),id=await task(a);
 await b.acknowledge(id);
 const call=async extra=>(await h.rpc('bob','tools/call',{name:'relay_claim',arguments:{id,claim_key:key(),...extra}})).result;
 const guarded=await call({only_if_ready:true});assert.equal(guarded.isError,true);assert.equal(JSON.parse(guarded.content[0].text).code,'work_not_ready');
 const invalid=await call({only_if_ready:'false'});assert.equal(JSON.parse(invalid.content[0].text).code,'invalid_arguments');
 const manual=await call({});assert.equal(manual.isError,false);assert.equal(JSON.parse(manual.content[0].text).generation,1);
 let calls=0,starts=0;const rejecting={inbox:async()=>({requests:[{id:'item',state:'pending',sender:'alice',recipient:'bob'}]}),claim:async(_id,_key,_ttl,opts)=>{calls++;assert.equal(opts.onlyIfReady,true);throw Object.assign(Error('Unexpected fields'),{status:400,code:'invalid_arguments'})}};
 await assert.rejects(processOne(rejecting,async()=>{starts++;return 'unused'}),e=>e.code==='guard_unsupported');assert.deepEqual([calls,starts],[1,0]);
});

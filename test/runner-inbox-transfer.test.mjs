import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key} from './helpers.mjs';
import {RelayClient,processOne} from '../src/client.mjs';
const c=(h,id)=>new RelayClient({url:h.base,token:h.auth[id]});
const pick=({id,sender,recipient,state,work_lease,open_question_id})=>({id,sender,recipient,state,work_lease,open_question_id});
const msg='銀髪🌸\u0000'.repeat(260);
test('automatic pick: a full 100-task inbox needs no message/lineage projections; fresh grant still delivers the full chosen task',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=h.config.agents.get('alice'),b=c(h,'bob'),s=h.app.store,ids=[];
 for(let i=0;i<100;i++){
  if(i%25===0)h.clock.now+=61000;
  const row=s.send(a,{to:'bob',message:msg+i,idempotency_key:key()}).request;ids.push(row.id);
  if(i<99)s.acknowledge(h.config.agents.get('bob'),row.id);
 }
 const baseline=await b.inbox(100);
 // Count SQL result bytes at the SQLite-to-JS boundary, not storage engine CPU or disk I/O.
 let prefixBytes=0,observe=false;const all=s.all.bind(s);s.all=(...args)=>{const r=all(...args);if(observe)for(const x of r)prefixBytes+=x.message_prefix?.byteLength??0;return r};
 const inbox=b.inbox.bind(b);let page,scans=0,starts=0;b.inbox=async(...opts)=>{scans++;observe=true;try{return page=await inbox(...opts)}finally{observe=false}};
 const out=await processOne(b,async r=>{++starts;assert.equal(r.id,ids[99]);assert.equal(r.message,msg+99);return 'recorded'});
 assert.deepEqual([starts,scans,out.request.state],[1,1,'completed']);
 const size=x=>Buffer.byteLength(JSON.stringify(x),'utf8'),aBytes=size(baseline),bBytes=size(page);
 t.diagnostic('100 rows, canonical inbox JSON bytes '+aBytes+' -> '+bBytes+'; SQLite-to-JS preview bytes on runner scan '+prefixBytes);
 assert.deepEqual(page,{requests:baseline.requests.map(pick),has_more:baseline.has_more,next_after_id:baseline.next_after_id});
 assert.equal(prefixBytes,0);assert.ok(bBytes<aBytes/2);
});
test('selection-only pages keep ordering, oldest-first cursor and mixed readiness; direct callers still receive normal summary previews',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=c(h,'alice'),b=c(h,'bob'),cc=c(h,'carol');
 const send=async(client,to)=>(await client.send({to,message:msg,idempotency_key:key()})).request.id;
 const q=await send(a,'bob'),active=await send(cc,'bob'),released=await send(a,'bob'),legacy=await send(a,'bob'),fresh=await send(cc,'bob'),hidden=await send(cc,'alice');
 const qa=await b.claim(q,key());await b.update(q,{kind:'question',message:'Q',idempotency_key:key(),claim_token:qa.claim_token});await b.release(q,qa.claim_token);
 await b.claim(active,key());const grant=await b.claim(released,key());await b.release(released,grant.claim_token);await b.acknowledge(legacy);
 const ro=new RelayClient({url:h.base,token:h.readOnly}),opts={view:'selection'};
 const full=await b.inbox(100),view=await b.inbox(100,undefined,opts);
 assert.deepEqual(full.requests.map(x=>x.id),[q,active,released,legacy,fresh]);assert.ok(full.requests.every(r=>r.message&&r.path));
 assert.deepEqual(view.requests,full.requests.map(pick));assert.deepEqual(await ro.inbox(100,undefined,opts),view);
 let cursor,seen=[];do{const part=await b.inbox(2,cursor,opts);seen.push(...part.requests);cursor=part.next_after_id}while(cursor);
 assert.deepEqual(seen,view.requests);await assert.rejects(b.inbox(2,hidden,opts),e=>e.status===404);
 h.clock.now+=301000;const later=await b.inbox(100,undefined,opts);assert.equal(later.requests.find(x=>x.id===active).work_lease.active,false);
 const qId=view.requests[0].open_question_id;assert.ok(qId);assert.equal(later.requests[0].open_question_id,qId);
 assert.ok((await b.history()).requests[0].message);
 const duplicate=await h.http('bob','/v1/inbox?view=selection&view=unknown');assert.ok(duplicate.result.requests[0].message);
});
test('a server ignoring the optional view needs no fallback or extra request; full response is still accepted for selection',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=c(h,'alice'),b=c(h,'bob');const id=(await a.send({to:'bob',message:'full legacy row',idempotency_key:key()})).request.id;
 const normal=b.inbox.bind(b);let reads=0;b.inbox=async(limit,after,_opts)=>{reads++;return normal(limit,after)};
 const r=await processOne(b,async task=>{assert.equal(task.message,'full legacy row');return 'one'});assert.equal(r.request.id,id);assert.equal(reads,1);
});
test('workerd | actual compact runner inbox matches default row projection, and the claimed task still carries the complete message',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),aa=key(),bb=key();
 const mf=await workerHarness({rawConfig:{agents:[{id:'alice',token:aa,canSendTo:['bob']},{id:'bob',token:bb,canSendTo:[]}]}});t.after(()=>mf.dispose());
 const url=(await mf.ready).origin,a=new RelayClient({url,token:aa}),b=new RelayClient({url,token:bb});
 const id=(await a.send({to:'bob',message:msg,idempotency_key:key()})).request.id;
 const full=await b.inbox(),sel=await b.inbox(20,undefined,{view:'selection'});
 assert.deepEqual(sel.requests,[pick(full.requests[0])]);assert.ok(!('message' in sel.requests[0]));
 let seen=0;const out=await processOne(b,async r=>{seen++;assert.equal(r.message,msg);return 'confirmed'});
 assert.equal(seen,1);assert.equal(out.request.id,id);assert.ok(out.request.receipt_id);
});

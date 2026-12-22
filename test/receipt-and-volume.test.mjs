import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {RelayClient} from '../src/client.mjs';
import {launch,key} from './helpers.mjs';

async function proxy(t,fn){
 const visits=[];const server=createServer(async(req,res)=>{
   req.resume();const [status,body,headers={}]=await fn(req.method);visits.push(req.method);
   res.writeHead(status,{'content-type':'application/json',...headers});res.end(JSON.stringify(body));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 return {client:new RelayClient({url:'http://127.0.0.1:'+server.address().port,token:key()}),visits};
}
const good=(id,result)=>({id,state:'completed',receipt_id:'receipt_'+randomUUID(),result});
test('SDK never treats valid JSON without evidence as a completed reply; at most one readback, no re-POST',async t=>{
 const id=randomUUID(),result='exact🌸';let post=null,ledger={id,state:'pending',receipt_id:null};
 const f=await proxy(t,async method=>method==='POST'?[200,post]:[200,ledger]);
 for(const fake of [null,{},[],{ok:true},{request:good('different',result)},{request:good(id,'different')},{request:{id,state:'completed',result,receipt_id:null}},
   {late:true,request:good(id,result)},{request:{id,state:'cancelled',result:null,receipt_id:null,late_result:{result}}}]){
   post=fake?.request?{duplicate:false,...fake}:fake;const start=f.visits.length;
   await assert.rejects(f.client.reply(id,result),e=>e.code==='invalid_response');assert.deepEqual(f.visits.slice(start),['POST','GET']);
 }
 ledger=good(id,result);post=null;const confirmed=await f.client.reply(id,result);
 assert.equal(confirmed.confirmation,'ledger_readback');assert.deepEqual(confirmed.request,ledger);
});
test('SDK null JSON on 429 or 503 retains status and Retry-After, without follow-up',async t=>{
 for(const status of [429,503]){
  const f=await proxy(t,async()=>[status,null,{'retry-after':'90'}]);
  await assert.rejects(f.client.reply(randomUUID(),'ok'),e=>e.status===status&&e.retryAfterSeconds===90);
  assert.deepEqual(f.visits,['POST']);
 }
});
test('real late evidence remains distinguishable from normal completion and duplicates',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
 const send=async()=> (await a.send({to:'bob',message:'x',idempotency_key:key()})).request.id;
 const closed=await send(),l=await b.claim(closed,key());await a.cancel(closed);
 for(const duplicate of [false,true]){
   const out=await b.reply(closed,'delayed',l.claim_token);assert.equal(out.late,true);assert.equal(out.duplicate,duplicate);assert.equal(out.request.receipt_id,null);assert.equal(out.request.late_result.result,'delayed');
 }
 const id=await send();for(const duplicate of [false,true]){const out=await b.reply(id,'normal');assert.equal(out.duplicate,duplicate);assert.equal(out.request.result,'normal');assert.ok(out.request.receipt_id)}
});
test('large inbox / history only materialize bounded message prefixes from SQLite, with exact UTF-8 and cursors',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,a=h.config.agents.get('alice'),b=new RelayClient({url:h.base,token:h.auth.bob});
 const mids=[null,'\ufeff\u0000'+'x'.repeat(252)+'🌸終Z','🌸'.repeat(256),'🌸'.repeat(256)+'🌸','x'.repeat(255)+'🌸','x'.repeat(255)+'🌸Z','a\u0000b','\ufeffx'];
 const expected=new Map();for(let i=0;i<100;i++){
   if(i%20===0)h.clock.now+=61000;const msg=i<mids.length&&mids[i]!==null?mids[i]:'🌸'.repeat(16384);
   const out=s.send(a,{to:'bob',message:msg,idempotency_key:key()});expected.set(out.request.id,msg);
 }
 let bytes=0;const orig=s.all.bind(s);s.all=(...args)=>{const rows=orig(...args);for(const row of rows){if(typeof row.message==='string')bytes+=Buffer.byteLength(row.message);if(row.message_prefix!=null)bytes+=row.message_prefix.byteLength;}return rows};
 for(const method of ['history','inbox']){bytes=0;const page=await b[method](100);assert.equal(page.requests.length,100);
   for(const row of page.requests){const msg=expected.get(row.id);assert.equal(row.message,Array.from(msg).slice(0,256).join(''));assert.equal(row.message_truncated,Array.from(msg).length>256)}
   t.diagnostic(method+' SQLite→JS message bytes for 100 rows: '+bytes);assert.ok(bytes>0&&bytes<=1028*100);
 }
});
test('root trace batches lifecycle evidence while excluding bodies and allowing only the existing root participants',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,client=who=>new RelayClient({url:h.base,token:h.auth[who]}),a=client('alice'),b=client('bob'),c=client('carol');
 const root=(await a.send({to:'bob',message:'private-root',idempotency_key:key()})).request.id;
 const kids=[];for(let i=0;i<17;i++){
  const kid=(await b.send({to:'carol',message:'private child '+i,parent_id:root,idempotency_key:key()})).request.id;kids.push(kid);await b.cancel(kid);
  if(i===3)await c.reply(kid,'private-late');
 }
 let reads=0;for(const k of ['get','all']){const orig=s[k].bind(s);s[k]=(...args)=>{reads++;return orig(...args)}}
 const one=await a.trace(root,{limit:1});const first=reads;reads=0;
 const group=await a.trace(root,{limit:100});const all=reads;t.diagnostic('trace SQL reads for 1 / 18 rows: '+first+' / '+all);
 assert.deepEqual(group.requests.map(r=>r.id),[root,...kids]);assert.equal(group.requests.filter(r=>r.has_late_result).length,1);assert.ok(!JSON.stringify(group).includes('private'));
 assert.equal(group.requests.find(r=>r.id===kids[3]).has_late_result,true);assert.ok(group.requests.every(r=>r.notifications.length>0));assert.equal(one.next_after_id,root);
 const next=await a.trace(root,{limit:3,after_id:kids[1]});assert.deepEqual(next.requests.map(r=>r.id),kids.slice(2,5));
 await assert.rejects(c.trace(root),e=>e.status===404);await assert.rejects(a.trace(root,{after_id:randomUUID()}),e=>e.status===404);
 assert.equal(first,all);assert.ok(all<=5);
});

test('a contradictory success envelope with server backoff does not trigger even a GET',async t=>{
 const id=randomUUID();const f=await proxy(t,async()=>[200,{duplicate:false,request:good('another-id','hello')},{'retry-after':'30'}]);
 await assert.rejects(f.client.reply(id,'hello'),e=>e.code==='invalid_response'&&e.status===200&&e.retryAfterSeconds===30);
 assert.deepEqual(f.visits,['POST']);
});

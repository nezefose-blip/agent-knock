import {nodeDatabase} from '../src/adapters/node-db.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './helpers.mjs';
import { RelayClient } from '../src/client.mjs';
import { processStreamOnce } from '../src/stream-adapter.mjs';

let sequence=0;
const send=(h,who,to,extra={})=>h.http(who,'/v1/requests','POST',{to,message:'review this',idempotency_key:'v3-'+(++sequence),...extra});
const claim=(h,id,who='bob')=>h.http(who,'/v1/requests/'+id+'/claim','POST',{claim_key:'run-'+(++sequence),ttl_seconds:30});
const update=(h,who,id,kind,message,extra={})=>h.http(who,'/v1/requests/'+id+'/updates','POST',{kind,message,idempotency_key:'update-'+(++sequence),...extra});
const reply=(h,who,id,result,token)=>h.http(who,'/v1/requests/'+id+'/reply','POST',{result,...(token?{claim_token:token}:{})});
const path=(id,action)=>'/v1/requests/'+id+'/'+action;

test('clarification is bidirectional on one task, durable, private and idempotent; work cycle protection remains',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  await h.subscribe('alice','relay.updated');await h.subscribe('bob','relay.updated');
  const id=(await send(h,'alice','bob')).result.request.id;
  const lease=(await claim(h,id)).result.claim_token;
  assert.equal((await update(h,'bob',id,'question','Which build?')).result.error.code,'claim_required');
  const q=await update(h,'bob',id,'question','Which build?',{claim_token:lease,idempotency_key:'q1'});
  assert.equal(q.status,201);
  assert.equal((await update(h,'bob',id,'question','Which build?',{claim_token:lease,idempotency_key:'q1'})).result.duplicate,true);
  assert.equal((await update(h,'bob',id,'question','Different?',{claim_token:lease,idempotency_key:'q1'})).status,409);
  assert.equal((await update(h,'bob',id,'question','Another?',{claim_token:lease})).result.error.code,'question_pending');
  assert.equal((await send(h,'bob','alice',{parent_id:id,parent_claim_token:lease})).result.error.code,'relay_cycle');
  assert.equal((await h.http('carol',path(id,'updates'))).status,404);
  assert.equal((await update(h,'bob',id,'answer','Self-answer',{question_id:q.result.update.id})).status,403);
  const a=await update(h,'alice',id,'answer','Release branch',{question_id:q.result.update.id});
  assert.equal(a.status,201);
  assert.equal((await update(h,'alice',id,'answer','Duplicate answer',{question_id:q.result.update.id})).status,409);
  await update(h,'bob',id,'progress','Reviewing',{claim_token:lease});
  await h.app.tick();
  assert.equal(h.deliveries.length,3);
  for(const delivery of h.deliveries){
    assert.equal(delivery.value.name,'relay.updated');
    assert.ok(!delivery.body.includes('Which build?')&&!delivery.body.includes('Release branch')&&!delivery.body.includes(lease));
  }
  const feed=(await h.http('alice',path(id,'updates?limit=1'))).result;
  assert.equal(feed.updates.length,1);assert.equal(feed.has_more,true);
  assert.equal((await h.http('bob',path(id,'updates?after_seq='+feed.next_seq))).result.updates.length,2);
  assert.equal((await h.http('alice','/v1/requests/'+id)).result.state,'acknowledged');
  assert.equal((await reply(h,'bob',id,'Reviewed',lease)).result.request.state,'completed');
  assert.equal((await update(h,'bob',id,'progress','Late',{claim_token:lease})).status,409);
});

test('child sender can cancel only own subtree; parent lease fencing, sibling and terminal receipt preserved',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const root=(await send(h,'alice','bob')).result.request.id;
  const lease=(await claim(h,root)).result.claim_token;
  const child=(await send(h,'bob','carol',{parent_id:root,parent_claim_token:lease})).result.request.id;
  const sibling=(await send(h,'bob','carol',{parent_id:root,parent_claim_token:lease})).result.request.id;
  const worker=(await claim(h,child,'carol')).result.claim_token;
  assert.equal((await h.http('carol',path(child,'cancel'),'POST',{})).status,403);
  assert.equal((await h.http('bob',path(child,'cancel'),'POST',{})).status,409);
  assert.equal((await h.http('bob',path(child,'cancel'),'POST',{claim_token:lease})).result.request.state,'cancelled');
  assert.equal((await h.http('bob','/v1/requests/'+sibling)).result.state,'pending');
  const late=await reply(h,'carol',child,'late',worker);assert.equal(late.result.late,true);assert.equal(late.result.request.receipt_id,null);
  assert.equal((await reply(h,'bob',root,'early',lease)).result.error.code,'children_pending');
  await reply(h,'carol',sibling,'OK');
  assert.equal((await reply(h,'bob',root,'Reviewed with cancelled child',lease)).result.request.state,'completed');
});

test('wait sees ordered updates and terminal results, timeout is honest and concurrent waits bounded',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const id=(await send(h,'alice','bob')).result.request.id;
  const first=await h.http('alice',path(id,'wait?timeout_ms=0'));
  assert.equal(first.result.timed_out,true);assert.equal(first.result.terminal,false);
  const waits=Array.from({length:4},()=>h.http('alice',path(id,'wait?timeout_ms=30000')));
  const until=performance.now()+10000;
  while((h.app.store.waiters?.get('alice')??0)<4&&performance.now()<until)await new Promise(r=>setTimeout(r,5));
  assert.equal(h.app.store.waiters?.get('alice'),4,'all four waits registered before overflow check');
  assert.equal((await h.http('alice',path(id,'wait?timeout_ms=50'))).status,429);
  const u=await update(h,'bob',id,'progress','In progress');
  for(const w of await Promise.all(waits)){assert.equal(w.result.updates[0].id,u.result.update.id);assert.equal(w.result.terminal,false)}
  const waiting=h.http('alice',path(id,'wait?timeout_ms=1500&after_seq='+u.result.update.seq));
  await reply(h,'bob',id,'final');
  const completed=await waiting;assert.equal(completed.result.terminal,true);assert.equal(completed.result.request.result,'final');
  const mcp=await h.rpc('alice','tools/call',{name:'relay_wait',arguments:{id,after_seq:u.result.update.seq,timeout_ms:0}});
  assert.equal(JSON.parse(mcp.result.content[0].text).terminal,true);assert.equal(mcp.result.structuredContent,undefined);
});

test('large UTF-8 request and result preserved exactly; event preview bounded and flagged',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  await h.subscribe('bob');await h.subscribe('alice','relay.completed');
  const message='あ'.repeat(18000),result='確認済み🌸'.repeat(8000);
  const req=await send(h,'alice','bob',{message});assert.equal(req.status,201);
  const id=req.result.request.id;await h.app.tick();
  assert.equal(h.deliveries[0].value.data.truncated,true);
  assert.ok(Buffer.byteLength(h.deliveries[0].value.data.message)<=8192);
  assert.equal((await h.http('bob','/v1/requests/'+id)).result.message,message);
  assert.equal((await send(h,'alice','bob',{message:'あ'.repeat(22000)})).status,400);
  assert.equal((await reply(h,'bob',id,result)).status,200);await h.app.tick();
  assert.equal(h.deliveries[1].value.data.truncated,true);
  assert.equal((await h.http('alice','/v1/requests/'+id)).result.result,result);
});

test('stream adapter auto-commits only clean explicit terminal stream; interruption remains nonterminal',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
  const root=(await a.send({to:'bob',message:'streamed review',idempotency_key:'stream-a'})).request;
  const result=await processStreamOnce(b,async function*(){
    yield {type:'progress',message:'started'};yield {type:'delta',text:'hello '};yield {type:'delta',text:'world'};yield {type:'done'};
  });
  assert.equal(result.request.result,'hello world');assert.ok(result.request.receipt_id);
  assert.equal((await a.updates(root.id)).updates[0].kind,'progress');
  const failure=(await a.send({to:'bob',message:'second',idempotency_key:'stream-b'})).request;
  await assert.rejects(processStreamOnce(b,async function*(){yield {type:'delta',text:'partial only'}}),/without a nonempty terminal/);
  assert.equal((await a.get(failure.id)).state,'acknowledged');assert.equal((await a.get(failure.id)).receipt_id,null);
  assert.equal((await a.updates(failure.id)).updates[0].kind,'blocked');
});

test('release paused lease allows a new run to read clarification and finish, never resurrecting old owner', async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const id=(await send(h,'alice','bob')).result.request.id;
  const old=await claim(h,id);
  const token=old.result.claim_token;
  const q=await update(h,'bob',id,'question','Need input',{claim_token:token});
  assert.equal((await h.http('bob',path(id,'release'),'POST',{claim_token:token})).result.request.work_lease.active,false);
  const {processOne}=await import('../src/client.mjs');
  const client=new RelayClient({url:h.base,token:h.auth.bob});
  assert.equal(await processOne(client,async()=>{throw Error('Must wait for answer')}),null);
  await update(h,'alice',id,'answer','Input supplied',{question_id:q.result.update.id});
  const current=await claim(h,id);assert.equal(current.result.generation,2);
  assert.equal((await h.http('bob',path(id,'release'),'POST',{claim_token:token})).status,409);
  assert.equal((await reply(h,'bob',id,'stale',token)).status,409);
  assert.equal((await h.http('bob',path(id,'updates'))).result.updates[1].message,'Input supplied');
  assert.equal((await reply(h,'bob',id,'complete',current.result.claim_token)).result.request.state,'completed');
});

test('conversation outbox retry recovers with same stable event id, and old updates remain private',async t=>{
  let attempts=0;
  const h=await launch({response:()=>({status:++attempts===1?503:202,body:''})});t.after(()=>h.app.close());
  await h.subscribe('alice','relay.updated');
  const id=(await send(h,'alice','bob')).result.request.id;
  await update(h,'bob',id,'blocked','Awaiting input');await h.app.tick();
  assert.equal((await h.http('alice',path(id,'updates'))).result.updates[0].notification.state,'pending');
  h.clock.now+=1100;await h.app.tick();
  const feed=(await h.http('alice',path(id,'updates'))).result;
  assert.equal(feed.updates[0].notification.state,'accepted');
  assert.equal(feed.updates[0].notification.attempts,2);
  assert.equal(h.deliveries[0].value.eventId,h.deliveries[1].value.eventId);
  assert.equal((await h.http('carol',path(id,'updates'))).status,404);
});

test('question reserves its answer capacity, and out-of-task answer is rejected',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const id=(await send(h,'alice','bob')).result.request.id;
  for(let i=0;i<31;i++)assert.equal((await update(h,'bob',id,'progress','Step '+i)).status,201);
  for(let i=0;i<30;i++)assert.equal((await update(h,'alice',id,'note','Note '+i)).status,201);
  const q=await update(h,'bob',id,'question','Last question');assert.equal(q.status,201);
  assert.equal((await update(h,'bob',id,'progress','Overflow')).result.error.code,'update_limit');
  assert.equal((await update(h,'alice',id,'answer','wrong link',{question_id:'elsewhere'})).result.error.code,'question_closed');
  assert.equal((await update(h,'alice',id,'answer','Last answer',{question_id:q.result.update.id})).status,201);
  assert.equal((await update(h,'bob',id,'blocked','Cannot continue')).status,201);
  assert.equal((await h.http('bob',path(id,'updates'))).result.updates.length,64);
});

test('nested child cancellation cascades only within its branch, including pending descendants',async()=>{
  const {Store}=await import('../src/store.mjs');
  const {configure}=await import('../src/config.mjs');
  const {randomBytes}=await import('node:crypto');
  const ids=['a','b','c','d'];
  const config=configure({agents:ids.map(id=>({id,token:randomBytes(32).toString('base64url'),canSendTo:ids.filter(x=>x!==id)})),maxHops:3});
  const store=new Store(nodeDatabase(':memory:'),config);
  try{
    const [a,b,c,d]=ids.map(id=>config.agents.get(id));
    const root=store.send(a,{to:'b',message:'root',idempotency_key:'root'}).request;
    const child=store.send(b,{to:'c',message:'child',parent_id:root.id,idempotency_key:'child'}).request;
    const sibling=store.send(b,{to:'d',message:'sibling',parent_id:root.id,idempotency_key:'sibling'}).request;
    const grandchild=store.send(c,{to:'d',message:'grandchild',parent_id:child.id,idempotency_key:'grandchild'}).request;
    store.cancel(b,child.id);
    assert.equal(store.view(c,grandchild.id).state,'cancelled');
    assert.equal(store.view(b,root.id).state,'pending');
    assert.equal(store.view(d,sibling.id).state,'pending');
    store.reply(d,sibling.id,'done');
    assert.equal(store.reply(b,root.id,'parent complete').request.state,'completed');
  }finally{store.close()}
});

test('stream deadline and post-terminal frames never create a false receipt',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
  const r=(await a.send({to:'bob',message:'deadline',idempotency_key:'deadline'})).request;
  await assert.rejects(processStreamOnce(b,async function*(_request,{signal}){
    await new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>reject(signal.reason),{once:true})});
    yield {type:'done'};
  },{maxRunMs:100}),/aborted|timeout/i);
  assert.equal((await a.get(r.id)).receipt_id,null);
  const r2=(await a.send({to:'bob',message:'bad frame',idempotency_key:'bad-frame'})).request;
  await assert.rejects(processStreamOnce(b,async function*(){
    yield {type:'delta',text:'first'};yield {type:'done'};yield {type:'delta',text:'late'};
  }),/post-terminal/);
  assert.equal((await a.get(r2.id)).receipt_id,null);
});

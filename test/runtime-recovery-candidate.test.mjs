import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {RelayClient,RelayClientError,processOne} from '../src/client.mjs';
import {processStreamOnce} from '../src/stream-adapter.mjs';
import {configure} from '../src/config.mjs';
import {launch,key,signingSecret} from './helpers.mjs';
const result='青、'.repeat(16000);
async function fixture(t,mode){
 const h=await launch();t.after(()=>h.app.close());
 const alice=new RelayClient({url:h.base,token:h.auth.alice}),bob=new RelayClient({url:h.base,token:h.auth.bob});
 const id=(await alice.send({to:'bob',message:'確認',idempotency_key:key()})).request.id;
 const lease=await bob.claim(id,key()),events=[];
 const proxy=createServer(async(req,res)=>{
   events.push(req.method);
   if(req.method==='POST'){
     const chunks=[];for await(const chunk of req)chunks.push(chunk);
     if(mode==='commit')await bob.reply(id,JSON.parse(Buffer.concat(chunks)).result,lease.claim_token);
     if(mode==='other')await bob.reply(id,'別の結果',lease.claim_token);
     if(mode==='html-backoff'){res.writeHead(503,{'content-type':'text/html','retry-after':new Date(Date.now()+60000).toUTCString()});res.end('temporarily unavailable');return;}
     const status=mode==='limit'?429:mode==='backoff'?503:502;res.writeHead(status,{'content-type':'application/json',...(['limit','backoff'].includes(mode)?{'retry-after':'42'}:{})});res.end(JSON.stringify({error:{code:mode==='limit'?'rate_limit':'transport_error'}}));return;
   }
   res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(await bob.get(id)));
 });
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>proxy.close(resolve)));
 return {id,lease,events,bob:new RelayClient({url:'http://127.0.0.1:'+proxy.address().port,token:h.auth.bob}),alice};
}
test('one POST + one authorized GET recovers a committed reply after a synthetic 502, including long exact text',async t=>{
 const f=await fixture(t,'commit'),out=await f.bob.reply(f.id,result,f.lease.claim_token);
 assert.equal(out.confirmation,'ledger_readback');assert.equal(out.duplicate,null);assert.equal(out.request.result,result);
 assert.equal(out.request.receipt_id,(await f.alice.get(f.id)).receipt_id);assert.deepEqual(f.events,['POST','GET']);
});
for(const mode of ['uncommitted','other','limit','backoff','html-backoff'])test('ambiguous reply: '+mode+' never becomes an invented receipt or second POST',async t=>{
 const f=await fixture(t,mode);
 await assert.rejects(f.bob.reply(f.id,'desired',f.lease.claim_token),e=>e.status===(mode==='limit'?429:mode.endsWith('backoff')?503:502));
 assert.deepEqual(f.events,['limit','backoff','html-backoff'].includes(mode)?['POST']:['POST','GET']);
});
test('poller surfaces the original 429 instead of probing each waiting task',async()=>{
 let claims=0,runs=0;
 const err=new RelayClientError('limited',{status:429,code:'rate_limit',retryAfterSeconds:17});
 const c={inbox:async()=>({requests:['first','next','last'].map(id=>({id,state:'pending'}))}),claim:async()=>{claims++;throw err}};
 await assert.rejects(processOne(c,async()=>{runs++;return 'bad'}),e=>e===err&&e.retryAfterSeconds===17);
 assert.deepEqual({claims,runs},{claims:1,runs:0});
});
test('rate-limited optional stream preview does not retry ahead of Retry-After or prevent final receipt',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
 const id=(await a.send({to:'bob',message:'stream',idempotency_key:key()})).request.id;let calls=0;
 b.delta=async()=>{calls++;throw new RelayClientError('limited',{status:429,code:'rate_limit',retryAfterSeconds:60})};
 const out=await processStreamOnce(b,async function*(){yield {type:'delta',text:'hello '};yield {type:'delta',text:'world'};yield {type:'done'};});
 assert.equal(out.request.id,id);assert.equal(out.request.result,'hello world');assert.ok(out.request.receipt_id);
 assert.equal(calls,1);
});
test('paced backlog: one target is batched; another delivers now; future row and provider spacing are preserved',async t=>{
 const receipt='abcdef01-2345-4789-a123-456789abcdef';
 const h=await launch({response:()=>({status:202,body:JSON.stringify({id:receipt,state:'queued',duplicate:false})})});t.after(()=>h.app.close());
 const cfg=configure({sinkHosts:['bob.example.com','carol.example.com'],agents:[{id:'alice',token:h.auth.alice,canSendTo:['bob','carol']},...['bob','carol'].map(id=>({id,token:h.auth[id],notificationSink:{url:'https://'+id+'.example.com/v1/hooks/custom',secret:signingSecret(),museKnockToken:key(),events:['relay.requested']}}))]});
 for(const id of ['bob','carol'])h.config.agents.set(id,cfg.agents.get(id));h.config.sinkHosts=cfg.sinkHosts;
 const s=h.app.store,ids=[];
 const send=to=>s.send(h.config.agents.get('alice'),{to,message:'sample',idempotency_key:key()}).request.sink_notifications[0].id;
 for(let i=0;i<24;i++)ids.push(send('bob'));const other=send('carol');
 const futureAt=h.clock.now+90000;s.run('UPDATE deliveries SET next_at=? WHERE id=?',futureAt,ids.at(-1));
 const claim=s.claim.bind(s);let skipped=0;s.claim=c=>{const r=claim(c);if(c==='sink'&&r?.skipped)skipped++;return r;};
 await h.app.tick();assert.deepEqual(h.deliveries.map(x=>x.value.eventId),[ids[0],other]);assert.equal(skipped,1);
 assert.equal(s.get('SELECT next_at FROM deliveries WHERE id=?',ids.at(-1)).next_at,futureAt);
 h.clock.now+=19999;await h.app.tick();assert.equal(h.deliveries.length,2);
 h.clock.now++;await h.app.tick();assert.equal(h.deliveries.length,3);assert.equal(h.deliveries.at(-1).value.eventId,ids[1]);
});
test('renewal observes 12s Retry-After; the live lease later renews and the final result completes',async t=>{
 const start=1700000000000;t.mock.timers.enable({apis:['Date','setInterval'],now:start});
 const times=[];let ready,finish;const entered=new Promise(r=>{ready=r}),until=new Promise(r=>{finish=r});
 const grantExpiry=new Date(start+30000).toISOString();
 const fake={inbox:async()=>({requests:[{id:'task',state:'pending',sender:'alice',recipient:'bob'}]}),claim:async()=>({duplicate:false,generation:1,claim_token:'token',request:{id:'task',sender:'alice',recipient:'bob',state:'acknowledged',open_question_id:null,work_lease:{active:true,generation:1,expires_at:grantExpiry}},expires_at:grantExpiry}),
   renew:async()=>{times.push(Date.now()-start);if(times.length===1)throw new RelayClientError('limited',{status:429,retryAfterSeconds:12});const expires_at=new Date(Date.now()+30000).toISOString();return {expires_at,generation:1,request:{id:'task',sender:'alice',recipient:'bob',state:'acknowledged',work_lease:{active:true,generation:1,expires_at}}}},
   delta:async()=>({}),reply:async(id,value)=>({id,value})};
 const done=processStreamOnce(fake,async function*(){ready();await until;yield {type:'delta',text:'ok'};yield {type:'done'}},{ttlSeconds:30});
 await entered;const advance=async n=>{t.mock.timers.tick(n);await new Promise(r=>setImmediate(r))};
 await advance(10000);await advance(1000);await advance(10000);assert.deepEqual(times,[10000]);
 await advance(1000);assert.deepEqual(times,[10000,22000]);finish();assert.deepEqual(await done,{id:'task',value:'ok'});
});
test('rate-limited progress does not immediately issue more progress or blocked telemetry',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
 await a.send({to:'bob',message:'run',idempotency_key:key()});let calls=0;
 b.update=async()=>{calls++;throw new RelayClientError('limited',{status:429,retryAfterSeconds:60})};
 const final=await processStreamOnce(b,async function*(){yield {type:'progress',message:'one'};yield {type:'blocked',message:'two'};yield {type:'progress',message:'three'};yield {type:'delta',text:'done'};yield {type:'done'}});
 assert.equal(final.request.result,'done');assert.ok(final.request.receipt_id);assert.equal(calls,1);
});

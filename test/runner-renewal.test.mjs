import test from 'node:test';
import assert from 'node:assert/strict';
import {processStreamOnce} from '../src/stream-adapter.mjs';
import {RelayClientError} from '../src/client.mjs';

const base=1700000000000,stat=ms=>new Date(base+ms).toISOString(),turn=()=>new Promise(r=>setImmediate(r));
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}};
function setup(t,renew,get=async()=>({id:'r',sender:'s',recipient:'p',state:'acknowledged'})){
  t.mock.timers.enable({apis:['Date','setInterval'],now:base});
  const end=deferred(),entered=deferred(),calls={renew:0,reads:0,reply:0,updates:0,deltas:0};
  const request={id:'r',sender:'s',recipient:'p',state:'acknowledged',open_question_id:null,expires_at:stat(120000)};
  const grant=(ms=30000)=>({request:{...request,work_lease:{active:true,generation:1,expires_at:stat(ms)}},generation:1,expires_at:stat(ms)});
  let signal;
  const client={inbox:async()=>({requests:[{...request,state:'pending'}]}),claim:async()=>({...grant(),duplicate:false,claim_token:'fixture'}),
    renew:async()=>{calls.renew++;return renew(grant)},get:async()=>{calls.reads++;return get()},
    update:async()=>{calls.updates++},delta:async()=>{calls.deltas++},reply:async()=>{calls.reply++;return {confirmed:true}}};
  const run=processStreamOnce(client,async function*(_task,ctx){signal=ctx.signal;entered.resolve();await end.promise;yield {type:'delta',text:'local'};yield {type:'done'}},{ttlSeconds:30});
  const status=run.then(res=>({ok:true,res}),err=>({ok:false,err}));t.after(()=>end.resolve());
  return {status,entered:entered.promise,finish:()=>end.resolve(),signal:()=>signal,advance:async n=>{t.mock.timers.tick(n);await turn()},calls};
}
for(const [label,edit] of Object.entries({
  missing:()=>({}), wrong_id:x=>({...x,request:{...x.request,id:'other'}}), wrong_owner:x=>({...x,request:{...x.request,recipient:'other'}}),
  wrong_generation:x=>({...x,generation:2}), inactive:x=>({...x,request:{...x.request,work_lease:{...x.request.work_lease,active:false}}}),
  broken_deadline:x=>({...x,expires_at:'unknown'}), beyond_task:g=>({...g,expires_at:stat(121000),request:{...g.request,work_lease:{...g.request.work_lease,expires_at:stat(121000)}}}),
  past_last_deadline:g=>({...g,expires_at:stat(25000),request:{...g.request,work_lease:{...g.request.work_lease,expires_at:stat(25000)}}})
})){
 test('automatic stream refuses incoherent renewal: '+label,async t=>{
  const h=setup(t,g=>edit(g(40000)));await h.entered;await h.advance(10000);
  assert.equal(h.signal().aborted,true);h.finish();
  const r=await h.status;assert.equal(r.ok,false);assert.equal(r.err.code,'lease_unconfirmed');
  assert.equal(h.calls.renew,1);assert.equal(h.calls.reply,0);assert.equal(h.calls.deltas,0);assert.equal(h.calls.updates,0);
 });
}
test('after an upstream renewal wait spanning expiry, abort locally without get, telemetry or reply',async t=>{
 const h=setup(t,async()=>{throw new RelayClientError('busy',{status:429,retryAfterSeconds:60})});
 await h.entered;await h.advance(10000);assert.equal(h.signal().aborted,false);await h.advance(20000);assert.equal(h.signal().aborted,true);
 h.finish();assert.equal((await h.status).ok,false);assert.deepEqual(h.calls,{renew:1,reads:0,reply:0,updates:0,deltas:0});
});
test('a success received after the previous lease deadline never restarts a stopped stream',async t=>{
 const reply=deferred();let response;const h=setup(t,g=>{response=g(60000);return reply.promise;});
 await h.entered;await h.advance(10000);
 // Advancing the wall clock alone models a stalled event loop; no interval fired yet.
 t.mock.timers.setTime(base+30001);reply.resolve(response);await turn();assert.equal(h.signal().aborted,true);
 h.finish();assert.equal((await h.status).ok,false);assert.equal(h.calls.reply,0);assert.equal(h.calls.updates,0);
});
test('a coherent renewal really extends the original deadline without another handler start',async t=>{
 const h=setup(t,g=>g(70000));await h.entered;await h.advance(10000);await h.advance(20000);
 assert.equal(h.signal().aborted,false);h.finish();assert.equal((await h.status).ok,true);assert.equal(h.calls.reply,1);
});
test('collection crossing the lease deadline before a heartbeat tick does not commit a normal result',async t=>{
 const h=setup(t,g=>g(70000));await h.entered;t.mock.timers.setTime(base+30001);h.finish();const outcome=await h.status;
 assert.equal(outcome.ok,false);assert.equal(h.signal().aborted,true);assert.deepEqual(h.calls,{renew:0,reads:1,reply:0,updates:0,deltas:0});
});
test('an unrelated closed task is not late-result evidence for this stream',async t=>{
 const h=setup(t,g=>g(70000),async()=>({id:'another',sender:'s',recipient:'p',state:'cancelled'}));await h.entered;
 await h.advance(30001);h.finish();assert.equal((await h.status).ok,false);assert.equal(h.calls.reply,0);assert.equal(h.calls.deltas,0);
});
test('workerd | streaming SDK accepts actual SQLite renewal and commits one matching receipt', {timeout:30000},async t=>{
 const {randomBytes}=await import('node:crypto'),{workerHarness}=await import('./worker-modules.mjs'),{RelayClient}=await import('../src/client.mjs');
 const key=()=>randomBytes(32).toString('base64url'),alice=key(),bob=key(),mf=await workerHarness({rawConfig:{agents:[{id:'a',token:alice,canSendTo:['b']},{id:'b',token:bob,canSendTo:['a']}],callbackHosts:[]}});
 t.after(()=>mf.dispose());const url=(await mf.ready).origin,a=new RelayClient({url,token:alice}),b=new RelayClient({url,token:bob});
 const {request}=await a.send({to:'b',message:'worker fixture',idempotency_key:key()});const renewed=deferred(),actual=b.renew.bind(b);let calls=0;
 b.renew=async(...args)=>{assert.deepEqual(args[3],{view:'lease'});const grant=await actual(...args);assert.equal(grant.view,'lease');assert.ok(!('message' in grant.request));calls++;renewed.resolve(grant);return grant;};
 const result=await processStreamOnce(b,async function*(_r,{signal}){
   await Promise.race([renewed.promise,new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))]);
   assert.equal(signal.aborted,false);yield {type:'delta',text:'local workerd completed'};yield {type:'done'};
 },{ttlSeconds:30,maxRunMs:25000});
 assert.equal(calls,1);assert.equal(result.request.id,request.id);assert.equal(result.request.result,'local workerd completed');assert.ok(result.request.receipt_id);assert.equal((await a.get(request.id)).receipt_id,result.request.receipt_id);
});

test('gateway 502 renewal with a 12s wait: no 1s retries, resume at the instructed time only',async t=>{
 const times=[];const h=setup(t,g=>{times.push(Date.now()-base);if(times.length===1)throw new RelayClientError('gateway',{status:502,retryAfterSeconds:12});return g(70000)});
 await h.entered;await h.advance(10000);await h.advance(1000);await h.advance(10000);await h.advance(1000);h.finish();const r=await h.status;
 t.diagnostic('renewal attempts at ms '+times.join(', '));assert.ok(r.ok);assert.deepEqual(times,[10000,22000]);assert.equal(h.calls.reply,1);
});
test('504 renewal wait outlasting a lease never starts a new read or sends an unauthorized result',async t=>{
 const h=setup(t,()=>{throw new RelayClientError('gateway',{status:504,retryAfterSeconds:90})});await h.entered;
 await h.advance(10000);await h.advance(1000);await h.advance(19000);h.finish();assert.equal((await h.status).ok,false);
 assert.deepEqual(h.calls,{renew:1,reads:0,reply:0,updates:0,deltas:0});
});

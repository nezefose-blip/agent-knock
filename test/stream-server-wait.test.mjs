import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {processOne,RelayClient,RelayClientError} from '../src/client.mjs';
import {processStreamOnce} from '../src/stream-adapter.mjs';
import {launch,key} from './helpers.mjs';

// A real SDK and real local ledger, with only selected upstream responses
// supplied by a loopback-only gateway. Never derive a network origin from input.
async function gateway(t,answer){
 const h=await launch();t.after(()=>h.app.close());
 const log=[];const server=createServer(async(req,res)=>{
  try{
   const tag=req.method+' '+req.url;log.push(tag);const mock=answer(req.method,req.url);
   if(mock){req.resume();res.writeHead(mock[0],{'content-type':'application/json',...(mock[2]??{})});res.end(JSON.stringify(mock[1]));return}
   const parts=[];for await(const v of req)parts.push(v);
   const r=await fetch(h.base+req.url,{method:req.method,headers:{authorization:'Bearer '+h.auth.bob,...(parts.length?{'content-type':'application/json'}:{})},...(parts.length?{body:Buffer.concat(parts)}:{})});
   res.writeHead(r.status,{'content-type':'application/json'});res.end(await r.text());
  }catch{res.writeHead(500);res.end('{}')}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:'http://127.0.0.1:'+server.address().port,token:h.auth.bob});
 const id=(await a.send({to:'bob',message:'local fixture',idempotency_key:key()})).request.id;
 return {h,id,a,b,log,count:s=>log.filter(k=>k.endsWith(s)).length};
}
test('positive gateway waits limit optional preview + progress writes without changing the final receipt',async t=>{
 const f=await gateway(t,(_m,p)=>p.endsWith('/deltas')?[502,{error:{code:'temporary'}},{'retry-after':'60'}]:p.endsWith('/updates')?[504,{error:{code:'temporary'}},{'retry-after':'60'}]:null);
 const result='文'.repeat(600);
 const out=await processStreamOnce(f.b,async function*(){yield {type:'progress',message:'one'};yield {type:'blocked',message:'two'};yield {type:'progress',message:'three'};yield {type:'delta',text:result};yield {type:'done'}});
 const ledger=await f.a.get(f.id);
 t.diagnostic('writes for previews / progress+blocked / terminal reply: '+[f.count('/deltas'),f.count('/updates'),f.count('/reply')].join(' / '));
 assert.equal(ledger.result,result);assert.ok(ledger.receipt_id);assert.equal(out.request.receipt_id,ledger.receipt_id);
 assert.deepEqual([f.count('/deltas'),f.count('/updates'),f.count('/reply')],[1,1,1]);
});
test('a queued-task conflict with an explicit wait stops the pass; an ordinary conflict still skips only that task',async()=>{
 const held=new RelayClientError('wait for queue',{status:409,code:'work_not_ready',retryAfterSeconds:36});
 let claims=0,starts=0;const c={inbox:async()=>({requests:['a','b','c'].map(id=>({id,state:'pending'}))}),claim:async()=>{claims++;throw held}};
 await assert.rejects(processOne(c,async()=>{starts++}),e=>e===held);assert.equal(claims,1);assert.equal(starts,0);
 held.retryAfterSeconds=undefined;claims=0;assert.equal(await processOne(c,async()=>{starts++}),null);assert.equal(claims,3);assert.equal(starts,0);
});
test('a fence with Retry-After still stops streaming and makes no immediate verification read',async t=>{
 for(const [endpoint,status,code] of [['/deltas',403,'forbidden'],['/updates',409,'request_closed']]){
  const f=await gateway(t,(_m,p)=>p.endsWith(endpoint)?[status,{error:{code}},{'retry-after':'40'}]:null);
  let signal;const result=processStreamOnce(f.b,async function*(_r,ctx){
    signal=ctx.signal;if(endpoint==='/updates')yield {type:'progress',message:'local progress'};
    yield {type:'delta',text:'x'.repeat(1024)};yield {type:'done'};
  });
  await assert.rejects(result,e=>e.code===code);assert.ok(signal.aborted);assert.equal(f.count('/reply'),0);assert.equal(f.log.filter(x=>x==='GET /v1/requests/'+f.id).length,0);
 }
});
test('backoff during the one reply verification GET is reported with the write still ambiguous',async t=>{
 for(const [status,headers,seconds] of [[429,{'retry-after':'75'},75],[429,{},undefined],[504,{'retry-after':'42'},42]]){
  const f=await gateway(t,(m,p)=>m==='POST'&&p.endsWith('/reply')?[502,{error:{code:'ambiguous_write'}}]:m==='GET'?[status,{error:{code:'confirmation_paused'}},headers]:null);
  await assert.rejects(f.b.reply(f.id,'result'),e=>e.code==='reply_confirmation_deferred'&&e.status===status&&e.retryAfterSeconds===seconds&&e.replyError?.status===502&&e.replyError?.code==='ambiguous_write');
  assert.deepEqual(f.log,['POST /v1/requests/'+f.id+'/reply','GET /v1/requests/'+f.id]);assert.equal((await f.a.get(f.id)).state,'pending');
 }
});

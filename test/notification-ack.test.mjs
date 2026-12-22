import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import https from 'node:https';
import dns from 'node:dns/promises';
import {securePost} from '../src/adapters/node-post.mjs';
import {workerPost} from '../src/adapters/worker-post.mjs';
import {drainLane} from '../src/delivery.mjs';
import {launch,key,signingSecret} from './helpers.mjs';
import {configure} from '../src/config.mjs';
import {RelayClient} from '../src/client.mjs';
const url='https://receiver.example.com/v1/hooks/custom',hosts=new Set(['receiver.example.com']);
function mock(t,backend,kind,status=202){
 let calls=0;const receipt=randomUUID(),payload=JSON.stringify({id:receipt,state:'queued',duplicate:false}),tail=' '.repeat(9000);
 // A perfectly valid-looking prefix must not be mistaken for a full receipt.
 if(backend==='node'){
  t.mock.method(dns,'resolve4',async()=>['93.184.216.34']);
  t.mock.method(https,'request',(target,options,cb)=>{
   assert.equal(target.href,url);calls++;const req=new EventEmitter();
   req.end=()=>{
    if(kind==='no_headers'){queueMicrotask(()=>req.emit('error',Error('simulated pre-header failure')));return}
    const res=Readable.from((async function*(){yield payload;if(kind==='oversized')yield tail;if(kind==='interrupted')throw Error('simulated partial stream')})());
    Object.assign(res,{statusCode:status,headers:{}});cb(res);
   };return req;
  });
  syncBuiltinESMExports();t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()});
 }else{
  t.mock.method(globalThis,'fetch',async(target)=>{
   assert.equal(target,url);calls++;if(kind==='no_headers')throw Error('simulated pre-header failure');
   let part=0;return new Response(new ReadableStream({pull(c){
    if(part++===0)c.enqueue(Buffer.from(payload));else if(kind==='interrupted')c.error(Error('simulated partial stream'));
    else if(kind==='oversized'&&part===2)c.enqueue(Buffer.from(tail));else c.close();
   }}),{status});
  });
 }
 return {receipt,calls:()=>calls,post:(u,h,b,_channel,mode)=>(backend==='node'?securePost:workerPost)(u,h,b,hosts,mode)};
}
for(const backend of ['node','worker']){
 for(const kind of ['oversized','interrupted'])for(const receiptRequired of [false,true]){
  test(backend+' acknowledged '+(receiptRequired?'direct sink':'plain sink')+' '+kind+' body: no automatic second POST',async t=>{
   const h=await launch();t.after(()=>h.app.close());const m=mock(t,backend,kind);
   const s=h.app.store,cfg=configure({agents:[{id:'alice',token:h.auth.alice,canSendTo:['bob']},{id:'bob',token:h.auth.bob,notificationSink:{url,secret:signingSecret(),...(receiptRequired?{museKnockToken:key()}:{}),events:['relay.requested']}}],sinkHosts:[...hosts]});h.config.agents.set('bob',cfg.agents.get('bob'));
   const id=s.send(h.config.agents.get('alice'),{to:'bob',message:'test receipt',idempotency_key:key()}).request.sink_notifications[0].id;
   await drainLane(s,m.post,'sink');h.clock.now+=60000;await drainLane(s,m.post,'sink');
   const row=s.get('SELECT state,attempts,http_status,error,upstream_receipt_id FROM deliveries WHERE id=?',id);
   t.diagnostic(JSON.stringify({calls:m.calls(),state:row.state,attempts:row.attempts,error:row.error,http_status:row.http_status}));
   assert.equal(m.calls(),1);assert.deepEqual({...row},{state:'accepted',attempts:1,http_status:202,error:receiptRequired?'upstream_receipt_unrecognized':null,upstream_receipt_id:null});
  });
 }
 test(backend+' valid small receipt, missing HTTP headers, and mandatory challenge body remain distinct',async t=>{
  await t.test('complete receipt',async t=>{const m=mock(t,backend,'small');assert.equal(JSON.parse((await m.post(url,{},'test','sink','receipt')).body).id,m.receipt)});
  await t.test('no acknowledgement before headers',async t=>{const m=mock(t,backend,'no_headers');for(const mode of ['status','receipt'])await assert.rejects(m.post(url,{},'test','sink',mode));assert.equal(m.calls(),2)});
  await t.test('no partial enrollment evidence',async t=>{const m=mock(t,backend,'interrupted');await assert.rejects(m.post(url,{},'test'));});
 });
}
test('Node HTTP server and its default transport distinguish accepted notification from a missing direct receipt',async t=>{
 const h=await launch({post:undefined});t.after(()=>h.app.close());const m=mock(t,'node','interrupted');
 const cfg=configure({agents:[{id:'alice',token:h.auth.alice,canSendTo:['bob']},{id:'bob',token:h.auth.bob,notificationSink:{url,secret:signingSecret(),museKnockToken:key(),events:['relay.requested']}}],sinkHosts:[...hosts]});
 h.config.agents.set('bob',cfg.agents.get('bob'));h.config.sinkHosts.add('receiver.example.com');
 const a=new RelayClient({url:h.base,token:h.auth.alice}),id=(await a.send({to:'bob',message:'local Node acknowledgement',idempotency_key:key()})).request.id;
 await h.app.tick();h.clock.now+=60000;await h.app.tick();const view=await a.get(id),s=view.sink_notifications[0];
 assert.equal(m.calls(),1);assert.deepEqual([s.state,s.http_status,s.error,s.upstream_receipt_id,view.receipt_id],['accepted',202,'upstream_receipt_unrecognized',null,null]);
});
test('workerd | MCP HTTP acknowledgement and inconclusive direct receipt do not become transport retries',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs');const aKey=key(),bKey=key(),posted=[];
 const mf=await workerHarness({rawConfig:{agents:[{id:'a',token:aKey,canSendTo:['b']},{id:'b',token:bKey,canSendTo:['a'],notificationSink:{url,secret:signingSecret(),museKnockToken:key(),events:['relay.requested']}}],callbackHosts:['mcp.example.com'],sinkHosts:[...hosts]},
 outboundService:async req=>{
  const body=await req.json();if(body.type==='verification')return Response.json({challenge:body.challenge});
  posted.push(new URL(req.url).pathname);return new Response('x'.repeat(32768),{status:202});
 }});t.after(()=>mf.dispose());
 const origin=(await mf.ready).origin,a=new RelayClient({url:origin,token:aKey}),b=new RelayClient({url:origin,token:bKey});
 await b.rpc('events/subscribe',{name:'relay.requested',arguments:{},delivery:{mode:'webhook',url:'https://mcp.example.com/events/mcp',secret:signingSecret()}});
 const id=(await a.send({to:'b',message:'local ack',idempotency_key:key()})).request.id;
 let r;const until=Date.now()+8000;
 do{r=await a.get(id);if(r.notification.requested.state==='accepted'&&r.sink_notifications[0].state==='accepted')break;await new Promise(ok=>setTimeout(ok,60))}while(Date.now()<until);
 const n=r.notification.requested,s=r.sink_notifications[0];assert.deepEqual(posted.slice().sort(),['/events/mcp','/v1/hooks/custom']);
 assert.deepEqual([n.state,n.attempts,n.http_status,n.error],['accepted',1,202,null]);
 assert.deepEqual([s.state,s.attempts,s.http_status,s.error,s.upstream_receipt_id],['accepted',1,202,'upstream_receipt_unrecognized',null]);
 assert.equal(r.state,'pending');assert.equal(r.receipt_id,null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key,signingSecret} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
import {configure} from '../src/config.mjs';
import {appendUpdate} from '../src/conversation.mjs';
import {catalog} from '../src/mcp.mjs';
const receipt='abcdef01-2345-4789-a123-456789abcdef';
function sink(h,events=['relay.requested','relay.updated','relay.completed']){
 const c=configure({callbackHosts:['relay.example.com'],sinkHosts:['muse.example.com'],agents:[{id:'alice',token:h.auth.alice,canSendTo:['bob']},{id:'bob',token:h.auth.bob,notificationSink:{url:'https://muse.example.com/v1/hooks/custom',secret:signingSecret(),museKnockToken:key(),events}}]});
 h.config.agents.get('bob').notificationSink=c.agents.get('bob').notificationSink;h.config.sinkHosts=c.sinkHosts;
}
test('verified refresh survives same-row 410 and unsubscribe but not another accepted rotation',async t=>{
 const h=await launch({response:()=>({status:410})});t.after(()=>h.app.close());
 const s=h.app.store,a=h.config.agents.get('alice'),b={...h.config.agents.get('bob'),scope:'full'};
 await h.subscribe('bob');let old=s.activeSub('bob','relay.requested'),before=s.subscriptionRevision('bob',old.name);
 s.send(a,{to:'bob',message:'x',idempotency_key:key()});await h.app.tick();
 assert.equal(s.activeSub('bob',old.name),undefined);
 s.putSubscription({...old,expires_at:h.clock.now+60000},undefined,{before});
 old=s.activeSub('bob',old.name);before=s.subscriptionRevision('bob',old.name);
 s.unsubscribe(b,old.id);s.putSubscription(old,undefined,{before});
 assert.ok(s.activeSub('bob',old.name));
 assert.throws(()=>s.putSubscription(old,undefined,{before}),e=>e.code==='subscription_conflict');
});
test('direct sink recovery is explicit, paced, epoch-idempotent and receipt checked',async t=>{
 const h=await launch({response:()=>({status:202,body:JSON.stringify({id:receipt,state:'queued',duplicate:false})})});t.after(()=>h.app.close());sink(h);
 const a=new RelayClient({url:h.base,token:h.auth.alice}),s=h.app.store,agent=h.config.agents.get('alice');
 const r=(await a.send({to:'bob',message:'secret work',idempotency_key:key()})).request,id=r.sink_notifications[0].id;
 const r2=s.send(agent,{to:'bob',message:'another',idempotency_key:key()}).request;
 appendUpdate(s,agent,{id:r.id,kind:'note',message:'not a doorbell',idempotency_key:key()});
 assert.equal(s.get("SELECT count(*) AS n FROM deliveries WHERE channel='sink'").n,2);
 await h.app.tick();assert.equal(h.deliveries.length,1);
 await h.app.tick();assert.equal(h.deliveries.length,1);
 h.clock.now+=20000;await h.app.tick();assert.equal(h.deliveries.length,2);
 assert.equal((await a.get(r.id)).sink_notifications[0].upstream_receipt_id,receipt);
 assert.equal((await a.renotify(r.id,undefined,undefined,id)).duplicate,true);
 const replay={receipt_id:receipt,state:'expired',key:'verified-expired-1'};
 await assert.rejects(a.renotify(r.id,undefined,undefined,id,{...replay,state:'sent'}),e=>e.status===400);
 h.clock.now+=7200000;
 assert.equal((await a.renotify(r.id,undefined,undefined,id,replay)).replay_epoch,1);
 assert.equal((await a.renotify(r.id,undefined,undefined,id,replay)).duplicate,true);
 await h.app.tick();assert.equal(h.deliveries.at(-1).headers['idempotency-key'],id+'-r1');
 assert.equal(h.deliveries.at(-1).value.eventId,id);
 assert.equal(s.get('SELECT count(*) AS n FROM sink_replays').n,1);
 assert.ok(r2.id);
});
test('unrecognized receipt cannot become a secret-bearing view or be silently replayed',async t=>{
 const h=await launch({response:()=>({status:202,body:JSON.stringify({id:'secret-like-non-uuid'})})});t.after(()=>h.app.close());sink(h);
 const s=h.app.store,a=h.config.agents.get('alice'),r=s.send(a,{to:'bob',message:'x',idempotency_key:key()}).request;
 await h.app.tick();const n=s.view(a,r.id).sink_notifications[0];assert.equal(n.state,'accepted');assert.equal(n.upstream_receipt_id,null);assert.equal(n.error,'upstream_receipt_unrecognized');
});
test('revoked callback hostname is not implicitly restored by sink host allowance',async t=>{
 const h=await launch();t.after(()=>h.app.close());await h.subscribe('bob');const s=h.app.store,a=h.config.agents.get('alice');
 const r=s.send(a,{to:'bob',message:'private',idempotency_key:key()}).request;
 h.config.sinkHosts=new Set(['relay.example.com']);h.config.callbackHosts.clear();await h.app.tick();
 assert.equal(h.deliveries.length,0);assert.equal(s.view(a,r.id).notification.requested.state,'waiting');
 h.config.callbackHosts.add('relay.example.com');s.rebindWaiting();await h.app.tick();assert.equal(h.deliveries.length,1);
 assert.ok(catalog.every(e=>e.payloadSchema.properties.route));
});
test('Node scheduler keeps healthy sink ticking while MCP lane is blocked',async t=>{
 let release;const stalled=new Promise(r=>release=r);
 const h=await launch({response:e=>e.channel==='sink'?{status:202,body:JSON.stringify({id:receipt,state:'queued',duplicate:false})}:stalled});t.after(()=>h.app.close());sink(h);await h.subscribe('bob');
 const s=h.app.store,a=h.config.agents.get('alice');for(let i=0;i<5;i++)s.send(a,{to:'bob',message:'x',idempotency_key:key()});
 const tick=h.app.tick();
 try{for(let i=0;i<4;i++){h.clock.now+=20000;void h.app.tick();await new Promise(r=>setImmediate(r));}
 assert.equal(h.deliveries.filter(e=>e.value.channel==='sink').length,5);
 }finally{release({status:202});await tick}
});
test('workerd | alarm refills healthy sink independently of a stalled MCP callback',async t=>{
 const {createWorkerHarness}=await import('./worker-harness.mjs');
 let release;const stalled=new Promise(r=>release=r);let sinkCount=0,mcpCount=0;
 const secret=signingSecret(),raw={callbackHosts:['relay.example.com'],sinkHosts:['sink.example.com'],agents:[
  {id:'alice',token:key(),canSendTo:['bob']},{id:'bob',token:key(),notificationSink:{url:'https://sink.example.com/hook',secret:signingSecret(),events:['relay.requested']}}]};
 const mf=createWorkerHarness({rawConfig:raw,outboundService:async req=>{
  const body=await req.json();
  if(body.type==='verification')return Response.json({challenge:body.challenge});
  if(body.channel==='sink'){sinkCount++;return Response.json({ok:true},{status:202});}
  mcpCount++;await stalled;return Response.json({ok:true},{status:202});
 }});
 t.after(async()=>{release();await mf.dispose()});
 const base=(await mf.ready).origin,a=new RelayClient({url:base,token:raw.agents[0].token});
 const enrolled=await fetch(base+'/mcp',{method:'POST',headers:{authorization:'Bearer '+raw.agents[1].token,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'events/subscribe',params:{name:'relay.requested',arguments:{},delivery:{mode:'webhook',url:'https://relay.example.com/hook',secret}}})}).then(r=>r.json());
 assert.ok(enrolled.result);
 await Promise.all(Array.from({length:6},()=>a.send({to:'bob',message:'x',idempotency_key:key()})));
 const deadline=Date.now()+8000;
 while(sinkCount<6&&Date.now()<deadline)await new Promise(r=>setTimeout(r,50));
 assert.equal(sinkCount,6);assert.ok(mcpCount>0);release();
});
test('route grants restrict new requests but do not invalidate exact idempotent retries',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,a=h.config.agents.get('alice');
 h.config.routes=new Set(['review','support']);h.config.agents.get('bob').routes=new Set(['review']);
 const input={to:'bob',message:'x',idempotency_key:key(),route:'review'},r=s.send(a,input).request;
 assert.throws(()=>s.send(a,{...input,idempotency_key:key(),route:'support'}),e=>e.code==='invalid_arguments');
 h.config.routes.clear();assert.equal(s.send(a,input).request.id,r.id);
});

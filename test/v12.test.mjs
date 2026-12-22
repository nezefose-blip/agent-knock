import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key,signingSecret} from './helpers.mjs';
import {configure} from '../src/config.mjs';
import {RelayClient} from '../src/client.mjs';
import {verifySinkNotification} from '../src/sink.mjs';
const raw=()=>({routes:['review','support'],callbackHosts:['relay.example.com'],sinkHosts:['muse.example.com'],agents:[
 {id:'alice',token:key(),canSendTo:['bob']},
 {id:'bob',token:key(),notificationSink:{secret:signingSecret(),museKnockToken:key(),events:['relay.requested'],url:'https://muse.example.com/v1/hooks/custom'}}
]});
test('direct custom hook, fixed route, bounded receipt, 401 recovery, deadline cooldown',async t=>{
 const cfg=raw(), sink=cfg.agents[1].notificationSink, events=[];
 const h=await launch({response:e=>{events.push(e);return events.length<3?{status:401}:{status:202,body:JSON.stringify({id:'12345678-1234-4321-8123-123456789abc',state:'queued',duplicate:false,extra:'never copy'})}}});
 t.after(()=>h.app.close());Object.assign(h.config,configure({...cfg,agents:cfg.agents.map(a=>({...a,token:h.auth[a.id]}))}));
 const a=new RelayClient({url:h.base,token:h.auth.alice});
 const input={to:'bob',message:'hidden-content',route:'review',idempotency_key:key()};
 const {request:r}=await a.send(input);assert.equal(r.route,'review');
 await assert.rejects(a.send({...input,route:'support'}),e=>e.status===409);
 await assert.rejects(a.send({...input,idempotency_key:key(),route:'unknown'}),e=>e.status===400);
 const id=r.sink_notifications[0].id;
 h.clock.now=Date.parse(r.expires_at)-45000;
 const recover=()=>a.renotify(r.id,undefined,undefined,id);
 await h.app.tick();await recover();h.clock.now+=20000;await h.app.tick();
 await recover();h.clock.now+=20000;await h.app.tick();
 assert.equal(events.length,3);
 for(const {headers,body} of h.deliveries){
   assert.equal(headers.authorization,'Bearer '+sink.museKnockToken);
   assert.equal(headers['idempotency-key'],id);assert.equal(headers['x-event-type'],'relay_requested');
   assert.ok(!body.includes('hidden-content'));
   const opt={body,headers,target:'bob',allowedPeers:['alice'],secret:sink.secret,ledgerId:h.app.store.ledgerId,direction:'incoming',allowedEvents:['relay.requested'],now:+headers['webhook-timestamp']*1000};
   assert.equal(verifySinkNotification(opt).route,'review');
   for(const deny of [{direction:'outgoing'},{ledgerId:'wrong'},{allowedEvents:[]}])assert.throws(()=>verifySinkNotification({...opt,...deny}));
 }
 const v=await a.get(r.id);assert.equal(v.sink_notifications[0].upstream_receipt_id,'12345678-1234-4321-8123-123456789abc');assert.ok(!JSON.stringify(v).includes('never copy'));
});
test('dedicated hook host and credential required',()=>{
 for(const mutate of [c=>c.callbackHosts.push('muse.example.com'),c=>c.agents[1].notificationSink.museKnockToken=c.agents[0].token,c=>delete c.sinkHosts]){
  const c=raw();mutate(c);assert.throws(()=>configure(c));
 }
});
test('twenty stalled sinks cannot consume the MCP batch',async t=>{
 let release;const stalled=new Promise(r=>release=r);
 const h=await launch({response:e=>e.channel==='sink'?stalled:{status:202}});t.after(()=>h.app.close());
 const s=h.app.store,a=h.config.agents.get('alice'),b=h.config.agents.get('bob');
 b.notificationSink=configure(raw()).agents.get('bob').notificationSink;
 const send=()=>s.send(a,{to:'bob',idempotency_key:key(),message:'notice'});
 for(let i=0;i<20;i++)send();
 await h.subscribe('bob');const request=send().request;
 const pending=h.app.tick();
 try{await new Promise(r=>setImmediate(r));assert.equal(s.view(a,request.id).notification.requested.state,'accepted');assert.equal(h.deliveries.filter(x=>x.value.channel==='sink').length,1)}
 finally{release({status:202});await pending}
});
test('workerd | alarm posts authorized metadata to isolated MuseKnock endpoint',async t=>{
 const {createWorkerHarness}=await import('./worker-harness.mjs');
 const config=raw(),out=[];
 const mf=createWorkerHarness({rawConfig:config,outboundService:async req=>{
   out.push({url:req.url,token:req.headers.get('authorization'),id:req.headers.get('idempotency-key'),body:await req.json()});
   return Response.json({id:'87654321-1234-4321-8123-123456789abc',state:'queued',duplicate:false},{status:202});
 }});
 t.after(()=>mf.dispose());
 const a=new RelayClient({url:(await mf.ready).origin,token:config.agents[0].token});
 const {request}=await a.send({to:'bob',message:'private',route:'support',idempotency_key:key()});
 const until=Date.now()+12000;
 while(Date.now()<until&&(await a.get(request.id)).sink_notifications[0].state!=='accepted')await new Promise(r=>setTimeout(r,40));
 const hook=config.agents[1].notificationSink;
 assert.equal(out.length,1);assert.equal(out[0].url,hook.url);assert.ok(out[0].token==='Bearer '+hook.museKnockToken);
 assert.equal(out[0].body.data.route,'support');assert.equal(out[0].id,out[0].body.eventId);
 assert.equal((await a.get(request.id)).sink_notifications[0].upstream_receipt_id,'87654321-1234-4321-8123-123456789abc');
});
test('a stale challenge cannot silently reverse an accepted secret rotation',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const s=h.app.store;const {url}=await h.subscribe('bob');
 const old=s.activeSub('bob','relay.requested');const before=s.subscriptionRevision('bob',old.name);
 const rotated={...old,secret:signingSecret(),url};
 s.putSubscription(rotated,undefined,{before});
 assert.throws(()=>s.putSubscription(old,undefined,{before}),e=>e.code==='subscription_conflict');
 assert.ok(s.activeSub('bob',old.name).secret===rotated.secret);
});

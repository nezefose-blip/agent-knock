import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key,signingSecret} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
import {configure} from '../src/config.mjs';
import {drainLane} from '../src/delivery.mjs';

const note='A'.repeat(65536),whole='R'.repeat(131072);
const setupRaw=auth=>({maxHops:2,routes:['batch'],callbackHosts:['relay.example.com'],agents:Object.keys(auth).map(id=>({id,token:auth[id],canSendTo:Object.keys(auth).filter(x=>x!==id),
 notificationSink:{url:'https://relay.example.com/sink/'+id,secret:signingSecret(),events:['relay.updated','relay.completed']}}))});
const makeClient=(url,token)=>new RelayClient({url,token});
const enroll=(cli,event,who)=>cli.rpc('events/subscribe',{name:event,arguments:{},delivery:{mode:'webhook',url:'https://relay.example.com/callback/'+who+'/'+event,secret:signingSecret()}});
function measureRequestText(store){
 const counts={message:0,result:0};for(const method of ['get','all']){
  const old=store[method].bind(store);store[method]=(sql,...params)=>{const value=old(sql,...params);
   // Measure request table text crossing the SQLite adapter boundary, not the
   // independently stored event payload, network bytes or SQLite disk reads.
   if(/\bfrom\s+requests\b/i.test(sql))for(const r of (method==='get'?[value]:value))for(const k of ['message','result'])if(typeof r?.[k]==='string')counts[k]+=Buffer.byteLength(r[k]);
   return value;
  };
 }
 return ()=>{const result={...counts};counts.message=counts.result=0;return result};
}
test('appending and dispatching many updates does not load full parent, child or final result text',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,conf=configure(setupRaw(h.auth));
 h.config.routes=conf.routes;for(const [id,agent] of conf.agents)h.config.agents.set(id,agent);
 const [a,b,c]=['alice','bob','carol'].map(id=>makeClient(h.base,h.auth[id]));
 await enroll(c,'relay.updated','carol');await enroll(b,'relay.updated','bob');await enroll(b,'relay.completed','bob');
 const parent=(await a.send({to:'bob',message:note,idempotency_key:key()})).request.id;
 const owner=await b.claim(parent,key()),child=(await b.send({to:'carol',message:note,idempotency_key:key(),parent_id:parent,parent_claim_token:owner.claim_token,route:'batch'})).request.id;
 const holder=await c.claim(child,key()),read=measureRequestText(s),list=[],events=[];
 const put=(who,kind,token,idem,txt)=>who.update(child,{kind,message:txt,claim_token:token,idempotency_key:idem});
 for(let i=0;i<15;i++){for(const [who,kind,token] of [[b,'note',owner.claim_token],[c,'progress',holder.claim_token]]){
  const res=await put(who,kind,token,key(),kind+' '+i);assert.equal(res.duplicate,false);list.push(res.update.id);
 }}
 const update=read();
 const post=async(_url,_headers,body)=>{events.push(JSON.parse(body));return {status:202,body:''}};
 for(const lane of ['mcp','sink'])assert.equal(await drainLane(s,post,lane,100,2),30);
 const dispatch=read();assert.equal(events.length,60);
 for(const lane of ['mcp','sink']){
  const copy=events.filter(e=>(e.channel??'mcp')===lane);assert.equal(copy.length,30);
  assert.deepEqual(copy.map(e=>e.data.update_id).sort(),[...list].sort());
  for(const e of copy){assert.equal(e.name,'relay.updated');assert.equal(e.data.route,'batch');assert.equal(e.data.request_id,child);
   assert.equal(e.data.actor,e.data.kind==='note'?'bob':'carol');assert.equal(e.data.seq,list.indexOf(e.data.update_id)+1);
   if(lane==='sink'){assert.equal(e.data.target,e.data.kind==='note'?'carol':'bob');assert.equal(e.data.state,'acknowledged')}
   assert.equal(e.data.message,undefined);
  }
 }
 const rep=await c.reply(child,whole,holder.claim_token);read();events.length=0;
 for(const lane of ['mcp','sink'])assert.equal(await drainLane(s,post,lane,2,1),1);
 const finish=read();assert.equal(events.length,2);assert.equal(events[0].data.receipt_id,rep.request.receipt_id);
 assert.equal(events[0].data.result,whole.slice(0,8192));assert.equal(events[0].data.truncated,true);
 assert.equal(events[1].data.result,undefined);assert.equal(events[1].data.route,'batch');
 const detail=await b.get(child);assert.equal(detail.result,whole);assert.equal(detail.message,note);assert.equal(detail.notification.completed.state,'accepted');
 t.diagnostic(JSON.stringify({update,dispatch,finish}));for(const phase of [update,dispatch,finish])assert.deepEqual(phase,{message:0,result:0});
});
test('delegated update still requires the active parent lease, while duplicate updates preserve their original sequence',async t=>{
 const h=await launch();t.after(()=>h.app.close());const [a,b,c]=['alice','bob','carol'].map(id=>makeClient(h.base,h.auth[id]));
 const parent=(await a.send({to:'bob',message:'parent',idempotency_key:key()})).request.id,lease=await b.claim(parent,key());
 const child=(await b.send({to:'carol',parent_id:parent,parent_claim_token:lease.claim_token,message:'child',idempotency_key:key()})).request.id;
 const l=await c.claim(child,key()),q=(await c.update(child,{kind:'question',message:'Q?',claim_token:l.claim_token,idempotency_key:key()})).update;
 const answer={kind:'answer',question_id:q.id,message:'A',idempotency_key:key()};
 await assert.rejects(b.update(child,answer),e=>e.status===409);
 await assert.rejects(a.update(child,answer),e=>e.status===404);
 const first=await b.update(child,{...answer,claim_token:lease.claim_token});assert.equal(first.update.question_id,q.id);
 const dupe=await b.update(child,{...answer,claim_token:lease.claim_token});assert.equal(dupe.duplicate,true);assert.equal(dupe.update.seq,first.update.seq);
 const trail=(await c.updates(child)).updates;assert.deepEqual(trail.map(x=>x.id),[q.id,first.update.id]);
});
test('workerd | independent MCP and direct update notices preserve route and actor after dispatch projection',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs');const auth={a:key(),b:key(),c:key()},seen=[];
 const mf=await workerHarness({rawConfig:setupRaw(auth),outboundService:async req=>{const evt=await req.json();
  if(evt.type==='verification')return Response.json({challenge:evt.challenge});
  seen.push(evt);return new Response(null,{status:202});
 }});t.after(()=>mf.dispose());const url=(await mf.ready).origin,a=makeClient(url,auth.a),b=makeClient(url,auth.b);
 await enroll(a,'relay.updated','a');const id=(await a.send({to:'b',message:note,idempotency_key:key(),route:'batch'})).request.id;
 const l=await b.claim(id,key()),evt=(await b.update(id,{kind:'question',message:'which color?',claim_token:l.claim_token,idempotency_key:key()})).update;
 const until=Date.now()+15000;while(seen.length<2&&Date.now()<until)await new Promise(r=>setTimeout(r,40));
 assert.equal(seen.length,2);for(const n of seen){assert.equal(n.data.update_id,evt.id);assert.equal(n.data.actor,'b');assert.equal(n.data.route,'batch')}
 const sn=seen.find(x=>x.channel==='sink');assert.equal(sn.data.target,'a');assert.equal(sn.data.question_id,evt.id);
 assert.equal(seen.find(x=>x.channel!=='sink').data.question_id,undefined);assert.equal((await a.get(id)).message,note);
});

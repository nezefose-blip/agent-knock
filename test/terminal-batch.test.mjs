import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key,signingSecret} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
import {configure} from '../src/config.mjs';
const body='Private synthetic payload. '.padEnd(65536,'x');
assert.equal(Buffer.byteLength(body),65536);
function measure(s){
 const record={bytes:0,rows:0,wakes:0,states:[]};
 for(const name of ['get','all']){
  const orig=s.db[name].bind(s.db);s.db[name]=(...a)=>{
   const value=orig(...a);
   for(const row of name==='all'?value:value?[value]:[]){
    if(row.message===body){record.bytes+=Buffer.byteLength(row.message);record.rows++}
   }
   return value;
  };
 }
 s.onEnqueue=()=>{record.wakes++;assert.equal(s.effects,null);record.states.push(s.get("SELECT count(*) AS n FROM deliveries WHERE name IN ('relay.expired','relay.cancelled')").n)};
 return record;
}
function addSinks(h){
 const {agents}=configure({sinkHosts:['receiver.example.com'],agents:Object.entries(h.auth).map(([id,token])=>({id,token,canSendTo:Object.keys(h.auth).filter(x=>x!==id),notificationSink:{url:'https://receiver.example.com/'+id,secret:signingSecret(),events:['relay.expired','relay.cancelled']}}))});
 for(const [name,agent] of agents)h.config.agents.get(name).notificationSink=agent.notificationSink;
 h.config.routes.add('fixture');
}
const flags=(s,id,name)=>s.all("SELECT target,channel,payload,state FROM deliveries WHERE request_id=? AND name=? ORDER BY target,channel",id,name).map(r=>({...r,payload:JSON.parse(r.payload)}));
test('bulk expiry: a status read closes 30 full-size requests, preserves both participant notices and wakes once without reading their bodies',async t=>{
 const h=await launch();t.after(()=>h.app.close());addSinks(h);
 const s=h.app.store,ids=[];for(let i=0;i<30;i++)ids.push(s.send(h.config.agents.get('alice'),{to:'bob',message:body,idempotency_key:key(),route:'fixture'}).request.id);
 const future=s.send(h.config.agents.get('bob'),{to:'carol',message:'still open',idempotency_key:key()}).request.id;
 s.run("UPDATE requests SET expires_at=? WHERE recipient='bob'",h.clock.now);
 const m=measure(s);const res=await h.http('alice','/v1/status');assert.equal(res.status,200);assert.equal(res.result.counts.expired,30);
 const {bytes,rows,wakes}=m;t.diagnostic(JSON.stringify({bytes,rows,wakes}));
 for(const id of ids){
  const ev=flags(s,id,'relay.expired');assert.equal(ev.length,4);
  assert.deepEqual(ev.map(x=>x.target+':'+x.channel),['alice:mcp','alice:sink','bob:mcp','bob:sink']);
  for(const x of ev){const d=x.payload.data;assert.equal(d.state,'expired');assert.equal(d.route,'fixture');assert.equal(d.request_id,id);assert.equal(d.sender,'alice');assert.equal(d.recipient,'bob');assert.ok(!('message'in d)&&!('result'in d));assert.equal(x.state,x.channel==='mcp'?'waiting':'pending')}
 }
 assert.equal(s.raw(future).state,'pending');await h.http('alice','/v1/status');assert.equal(m.wakes,wakes);
 assert.ok(m.states.every(n=>n===120));assert.deepEqual({bytes,rows,wakes},{bytes:0,rows:0,wakes:1});
});
test('cascade cancellation reads no message body and emits exactly one wake for distinct root/child notices',async t=>{
 const h=await launch();t.after(()=>h.app.close());addSinks(h);const s=h.app.store,a=h.config.agents.get('alice'),b=h.config.agents.get('bob');
 const root=s.send(a,{to:'bob',message:body,idempotency_key:key(),route:'fixture'}).request.id;const ids=[root];
 for(let i=0;i<3;i++)ids.push(s.send(b,{to:'carol',message:body,idempotency_key:key(),parent_id:root,route:'fixture'}).request.id);
 const m=measure(s),res=await h.http('alice','/v1/requests/'+root+'/cancel','POST',{});assert.equal(res.status,200);assert.equal(res.result.affected_count,4);assert.ok(res.result.requests.every(r=>r.state==='cancelled'));
 const {bytes,rows,wakes}=m;t.diagnostic(JSON.stringify({bytes,rows,wakes}));
 for(const [k,id] of ids.entries()){const ev=flags(s,id,'relay.cancelled');assert.equal(ev.length,2);for(const x of ev){assert.equal(x.target,k?'carol':'bob');assert.equal(x.payload.data.state,'cancelled');assert.equal(x.payload.data.route,'fixture');if(x.channel==='mcp'){assert.equal(x.payload.data.root_id,root);assert.equal(x.payload.data.parent_id,k?root:null);assert.equal(x.payload.data.hops,k?2:1)}}}
 assert.deepEqual({bytes,rows,wakes},{bytes:0,rows:0,wakes:1});assert.deepEqual(m.states,[8]);
 const again=await h.http('alice','/v1/requests/'+root+'/cancel','POST',{});assert.equal(again.status,200);assert.equal(m.wakes,1);
});
test('an interrupted batch rolls back every terminal fact, emits no wake, and the next commit arms delivery once',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,a=h.config.agents.get('alice');
 for(let i=0;i<2;i++)s.send(a,{to:'bob',message:'fixture',idempotency_key:key()});s.run('UPDATE requests SET expires_at=?',h.clock.now);
 let wakes=0,observed=0;const original=s.run.bind(s);s.onEnqueue=()=>{wakes++;observed=s.get("SELECT count(*) n FROM deliveries WHERE name='relay.expired'").n};
 let inserts=0;s.run=(sql,...params)=>{if(sql.startsWith('INSERT INTO deliveries')&&++inserts===3)throw Error('synthetic transaction interruption');return original(sql,...params)};
 assert.throws(()=>s.expire(),/synthetic transaction interruption/);assert.equal(wakes,0);assert.equal(s.get("SELECT count(*) n FROM requests WHERE state='pending'").n,2);assert.equal(s.get("SELECT count(*) n FROM deliveries WHERE name='relay.expired'").n,0);
 s.run=original;s.expire();s.expire();assert.equal(observed,4);assert.equal(wakes,1);
});
test('only outbox scheduling is coalesced, not other after-commit callbacks or later commits',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,events=[];s.onEnqueue=()=>events.push('wake');const ordinary=()=>events.push('callback');
 s.tx(()=>{s.afterCommit(ordinary);s.queued();s.queued();s.afterCommit(ordinary)});s.tx(()=>s.queued());
 assert.deepEqual(events,['callback','wake','callback','wake']);
});
test('workerd | cancelling one tree still delivers a separate event for every recipient through the local outbox',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs');const ids=['a','b','c'],tokens=Object.fromEntries(ids.map(n=>[n,key()]));const delivered=[];
 const mf=await workerHarness({rawConfig:{maxHops:2,agents:ids.map(id=>({id,token:tokens[id],canSendTo:ids.filter(x=>x!==id)})),callbackHosts:['receiver.example.com']},
 outboundService:async req=>{const v=await req.json();if(v.type==='verification')return Response.json({challenge:v.challenge});delivered.push(v);return new Response(null,{status:202})}});
 t.after(()=>mf.dispose());const url=(await mf.ready).origin;const [a,b,c]=ids.map(id=>new RelayClient({url,token:tokens[id]}));
 for(const [name,cli] of [['b',b],['c',c]])await cli.rpc('events/subscribe',{name:'relay.cancelled',arguments:{},delivery:{mode:'webhook',url:'https://receiver.example.com/'+name,secret:signingSecret()}});
 const root=(await a.send({to:'b',message:'root',idempotency_key:key()})).request.id;const children=[];for(let j=0;j<3;j++)children.push((await b.send({to:'c',parent_id:root,message:'child',idempotency_key:key()})).request.id);
 const res=await a.cancel(root);assert.equal(res.affected_count,4);
 const until=Date.now()+15000;while(delivered.length<4&&Date.now()<until)await new Promise(r=>setTimeout(r,50));
 assert.equal(delivered.length,4);assert.deepEqual(delivered.map(v=>v.data.request_id).sort(),[root,...children].sort());assert.ok(delivered.every(v=>v.name==='relay.cancelled'&&v.data.state==='cancelled'&&v.data.root_id===root));
});

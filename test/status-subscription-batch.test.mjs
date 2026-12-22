import test from 'node:test';
import assert from 'node:assert/strict';
import {configure} from '../src/config.mjs';
import {Store,EVENTS,REQUEST_EVENT} from '../src/store.mjs';
import {nodeDatabase} from '../src/adapters/node-db.mjs';
import {createHandler} from '../src/http.mjs';
import {workerHarness} from './worker-modules.mjs';
import {key,signingSecret} from './helpers.mjs';
const rawConfig=()=>{
 const peers=Array.from({length:99},(_,i)=>'agent-'+String(99-i).padStart(2,'0'));
 const agents=[{id:'me',token:key(),canSendTo:peers},...peers.map(id=>({id,token:key()}))];
 agents[1].notificationSink={url:'https://relay.example.com/sink',secret:signingSecret(),events:[REQUEST_EVENT]};
 return {agents,callbackHosts:['relay.example.com']};
};
const local=(t)=>{
 const raw=rawConfig(),cfg=configure(raw),time={now:Date.now()},s=new Store(nodeDatabase(':memory:'),cfg,()=>time.now);t.after(()=>s.close());
 const handle=createHandler({store:s,post:()=>{throw Error('no outbound transport')}});
 const api=async(path,body)=>{const r=await handle(new Request('https://fixture.invalid'+path,{method:body?'POST':'GET',headers:{authorization:'Bearer '+raw.agents[0].token,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}));assert.equal(r.status,200);return r.json()};
 return {raw,cfg,s,time,api,actor:cfg.agents.get('me')};
};
function subscribe(s,agent,name,id,expiry){
 s.putSubscription({id,agent:agent.id,name,fingerprint:agent.fingerprint,auth_scope:'full',auth_fingerprint:agent.fingerprint,url:'https://relay.example.com/'+id,secret:signingSecret(),expires_at:expiry});
}
function reference(s,actor){
 return {subscriptions:EVENTS.map(name=>{const v=s.activeSub(actor.id,name);return {name,active:!!v,refresh_before:v?new Date(v.expires_at).toISOString():null}}),
 peers:actor.canSendTo.map(id=>({id,webhook_active:!!s.activeSub(id,REQUEST_EVENT)}))};
}
function watch(s){const sql=[];for(const name of ['get','all']){
 const orig=s.db[name].bind(s.db);s.db[name]=(q,...args)=>{sql.push({q,args:args.length});return orig(q,...args)}
 }return sql;
}
const subs=sql=>sql.filter(({q})=>/\b(?:FROM|JOIN) subscriptions\b/i.test(q));
const counts=sql=>sql.filter(({q})=>/\bFROM deliveries d JOIN requests r\b/i.test(q));

test('status and peers batch the allowed 99 peers with six current slots and preserve output order',async t=>{
 const {cfg,s,time,api,actor}=local(t),expiry=time.now+60000;
 subscribe(s,actor,EVENTS[1],'own',expiry);
 for(const [i,id] of actor.canSendTo.entries())if(i%4===0)subscribe(s,cfg.agents.get(id),REQUEST_EVENT,'peer-'+i,expiry);
 const expected=reference(s,actor),sql=watch(s),status=await api('/v1/status');
 assert.deepEqual(status.subscriptions,expected.subscriptions);assert.deepEqual(status.peers,expected.peers);
 const measured={status:subs(sql).length,notifications:counts(sql).length};
 assert.ok(sql.every(r=>r.args<=100));sql.length=0;
 assert.deepEqual((await api('/v1/peers')).peers,expected.peers);measured.peers=subs(sql).length;
 t.diagnostic(JSON.stringify(measured));assert.deepEqual(measured,{status:1,notifications:1,peers:1});
 assert.ok(!subs(sql).some(({q})=>/select\s+\*|\bprevious_secret\b|\bsecret\b/i.test(q)));
});
test('availability uses the authoritative newest enrollment, including inactive/expired rows, with no stale cache',async t=>{
 const {cfg,s,time,api,actor}=local(t),id=actor.canSendTo[0],p=cfg.agents.get(id);
 subscribe(s,p,REQUEST_EVENT,'old',time.now+90000);
 s.unsubscribe(p,'old');subscribe(s,p,REQUEST_EVENT,'current',time.now+50000);
 // Historical record remains but cannot replace the newest accepted row.
 s.run("UPDATE subscriptions SET active=1 WHERE id='old'");
 assert.equal((await api('/v1/peers')).peers[0].webhook_active,true);
 time.now+=50000;assert.equal((await api('/v1/status')).peers[0].webhook_active,false);
 s.run("UPDATE subscriptions SET expires_at=?,active=0 WHERE id='current'",time.now+90000);
 assert.equal((await api('/v1/peers')).peers[0].webhook_active,false);
 s.run("UPDATE subscriptions SET active=1 WHERE id='current'");
 assert.deepEqual((await api('/v1/status')).peers,reference(s,actor).peers);
 const result=await api('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'relay_peers',arguments:{}}});
 assert.deepEqual(result.result.structuredContent.peers,reference(s,actor).peers);
 const other=cfg.agents.get(actor.canSendTo[2]);assert.deepEqual(s.status(other).peers,[]);
});
test('status keeps independent scoped MCP and direct sink totals, absent sink key, and zero-filled MCP counters',async t=>{
 const {api,actor,s,cfg}=local(t);s.send(actor,{to:actor.canSendTo[0],message:'local',idempotency_key:key()});
 const first=await api('/v1/status');
 assert.equal(first.counts.pending,1);assert.equal(first.notifications.waiting,1);assert.equal(first.notifications.accepted,0);
 assert.deepEqual(first.sink_notifications,{pending:1});
 const outsider=s.status(cfg.agents.get(actor.canSendTo[2]));
 assert.equal(outsider.counts.pending,0);assert.equal(outsider.notifications.waiting,0);assert.ok(!('sink_notifications'in outsider));
});
test('workerd | full-size peer/status snapshot runs on actual Durable Object SQLite',async t=>{
 const raw=rawConfig(),mf=await workerHarness({rawConfig:raw});t.after(()=>mf.dispose());
 const base=(await mf.ready).origin,allowed=raw.agents[0].canSendTo;
 const read=async path=>{const r=await fetch(base+path,{headers:{authorization:'Bearer '+raw.agents[0].token}});assert.equal(r.status,200);return r.json()};
 const status=await read('/v1/status'),peers=await read('/v1/peers');
 assert.deepEqual(status.subscriptions.map(v=>v.name),EVENTS);assert.ok(status.subscriptions.every(v=>!v.active&&v.refresh_before===null));
 assert.deepEqual(peers.peers,allowed.map(id=>({id,webhook_active:false})));assert.deepEqual(status.peers,peers.peers);
});
test('current scope changes alter the next lookup; only requested peers appear, preserving duplicates',async t=>{
 const {cfg,s,time,actor}=local(t),[x,y,z]=actor.canSendTo;
 subscribe(s,cfg.agents.get(x),REQUEST_EVENT,'yes',time.now+90000);
 subscribe(s,cfg.agents.get(z),REQUEST_EVENT,'outside',time.now+90000);
 actor.canSendTo=[y,x,y];const original=reference(s,actor);
 assert.deepEqual(s.status(actor).peers,original.peers);
 cfg.callbackHosts.clear();
 assert.deepEqual(s.status(actor).peers,[{id:y,webhook_active:false},{id:x,webhook_active:false},{id:y,webhook_active:false}]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key,signingSecret} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
import {configure} from '../src/config.mjs';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile),receipt='abcdef01-2345-4789-a123-456789abcdef';
const request=(s,a)=>s.send(a,{to:'bob',message:'work',idempotency_key:key()}).request;
function direct(h,events=['relay.requested']){
 const cfg=configure({callbackHosts:['relay.example.com'],sinkHosts:['muse.example.com'],agents:[{id:'alice',token:h.auth.alice,canSendTo:['bob']},{id:'bob',token:h.auth.bob,notificationSink:{url:'https://muse.example.com/v1/hooks/custom',secret:signingSecret(),museKnockToken:key(),events}}]});
 h.config.agents.get('bob').notificationSink=cfg.agents.get('bob').notificationSink;h.config.sinkHosts=cfg.sinkHosts;
}
const clients=h=>['alice','bob'].map(a=>new RelayClient({url:h.base,token:h.auth[a]}));
function params(url,secret=signingSecret(),ttlMs=60000){return {name:'relay.requested',arguments:{},delivery:{mode:'webhook',url,secret},ttlMs}}
async function rawRPC(h,p,cap=false){
 const res=await fetch(h.base+(cap?'/mcp/'+h.capability:'/mcp'),{method:'POST',headers:{'content-type':'application/json',...(!cap?{authorization:'Bearer '+h.auth.bob}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'events/subscribe',params:p})});
 return {status:res.status,retry:res.headers.get('retry-after'),body:await res.json()};
}
test('actual JSON-RPC conflict is retryable; full ownership cannot be downgraded; replaced host cannot revive',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,a=h.config.agents.get('alice');
 const url='https://relay.example.com/old',p=params(url,signingSecret(),600000);
 const old=(await rawRPC(h,p)).body.result;assert.ok(old.id);
 const alt=await rawRPC(h,params('https://relay.example.com/new'));assert.equal(alt.status,429);assert.equal(alt.retry,'600');assert.equal(alt.body.error.code,-32029);assert.equal(alt.body.error.data.reason,'subscription_conflict');
 const cap=await rawRPC(h,p,true);assert.equal(cap.status,429);assert.equal(cap.retry,'600');assert.equal(cap.body.error.data.conflict_kind,'full_owner');assert.equal(s.activeSub('bob',p.name).auth_scope,'full');
 // Replacement after allowlist removal: old expiry is later than the new expiry.
 h.config.callbackHosts=new Set(['new.example.com']);
 const next=(await rawRPC(h,params('https://new.example.com/new'))).body.result;assert.ok(next.id);
 h.config.callbackHosts.add('relay.example.com');assert.equal(s.activeSub('bob',p.name).id,next.id);
 assert.equal(s.get('SELECT active FROM subscriptions WHERE id=?',old.id).active,0);
 request(s,a);await h.app.tick();assert.equal(h.deliveries.at(-1).url,'https://new.example.com/new');
});
test('in-flight JSON-RPC verification survives 410; losing accepted race receives retryable wire error',async t=>{
 let gate,entered=[],release=[];const h=await launch({post:async(url,headers,body)=>{
  const v=JSON.parse(body);if(v.type!=='verification')return {status:410};
  if(gate){await new Promise(r=>{release.push(r);entered.shift()?.()})}
  return {status:200,body:JSON.stringify({challenge:v.challenge})};
 }});t.after(()=>{release.forEach(r=>r());return h.app.close()});
 const p=params('https://relay.example.com/a'),s=h.app.store,a=h.config.agents.get('alice');
 assert.ok((await rawRPC(h,p)).body.result);gate=true;
 const reached=()=>new Promise(r=>entered.push(r));let e=reached(),next=rawRPC(h,{...p,delivery:{...p.delivery,secret:signingSecret()}});await e;
 request(s,a);await h.app.tick();assert.equal(s.activeSub('bob',p.name),undefined);release.shift()();assert.ok((await next).body.result);
 e=reached();const one=rawRPC(h,p);await e;e=reached();const two=rawRPC(h,{...p,delivery:{...p.delivery,secret:signingSecret()}});await e;
 release.shift()();assert.ok((await one).body.result);release.shift()();const loser=await two;assert.equal(loser.status,429);assert.equal(loser.retry,'1');assert.equal(loser.body.error.data.reason,'subscription_conflict');
});
test('expired replay age and hard epoch cap; CLI replay and idempotency',async t=>{
 const h=await launch({response:()=>({status:202,body:JSON.stringify({id:receipt,state:'queued',duplicate:false})})});t.after(()=>h.app.close());direct(h);
 const [a]=clients(h),r=(await a.send({to:'bob',message:'work',idempotency_key:key()})).request,id=r.sink_notifications[0].id;await h.app.tick();
 const replay=(k)=>a.renotify(r.id,undefined,undefined,id,{receipt_id:receipt,state:'expired',key:k});
 await assert.rejects(replay('early'),e=>e.code==='replay_too_early');
 const dir=await mkdtemp(join(tmpdir(),'aknock-cli-'));t.after(()=>rm(dir,{recursive:true,force:true}));const config=join(dir,'config.json');
 await writeFile(config,JSON.stringify({agents:[{id:'alice',token:h.auth.alice}]}),{mode:0o600});
 const cli=async(...args)=>JSON.parse((await run(process.execPath,['scripts/relayctl.mjs','alice',...args],{env:{...process.env,AGENT_KNOCK_CONFIG:config,AGENT_KNOCK_URL:h.base}})).stdout);
 h.clock.now+=3600000;assert.equal((await cli('replay-sink',r.id,id,receipt,'expired','epoch-one')).replay_epoch,1);
 assert.equal((await replay('epoch-one')).duplicate,true);await h.app.tick();
 for(let epoch=2;epoch<=3;epoch++){h.clock.now+=3600000;assert.equal((await replay('epoch-'+epoch)).replay_epoch,epoch);await h.app.tick()}
 h.clock.now+=3600000;await assert.rejects(replay('too-many'),e=>e.code==='replay_limit');
 assert.deepEqual(h.deliveries.map(d=>d.headers['idempotency-key']),[id,id+'-r1',id+'-r2',id+'-r3']);
});
test('unknown/rotated receipt fallback needs full recipient, age and matching stored evidence',async t=>{
 let body='{}';const h=await launch({response:()=>({status:202,body})});t.after(()=>h.app.close());direct(h);
 const [a,b]=clients(h),r=(await a.send({to:'bob',message:'work',idempotency_key:key()})).request,id=r.sink_notifications[0].id;await h.app.tick();
 const replay=(c,receipt_id,k)=>c.renotify(r.id,undefined,undefined,id,{receipt_id,state:'unknown',key:k});
 await assert.rejects(replay(b,null,'early'),e=>e.code==='replay_too_early');h.clock.now+=4200000;
 await assert.rejects(replay(a,null,'bad'),e=>e.status===403);assert.equal((await replay(b,null,'missing')).replay_epoch,1);
 body=JSON.stringify({id:receipt,state:'queued',duplicate:false});await h.app.tick();direct(h);h.clock.now+=4200000;
 await assert.rejects(replay(b,null,'wrong'),e=>e.status===409);assert.equal((await replay(b,receipt,'rotated')).replay_epoch,2);
 await h.app.tick();assert.equal((await a.get(r.id)).sink_notifications[0].state,'accepted');
});
test('retry ages across saturated direct-hook pacing; urgent deadline beats fresh long-lived traffic',async t=>{
 let fail=true;const h=await launch({response:e=>{if(fail){fail=false;return {status:500}}return {status:202,body:JSON.stringify({id:receipt,state:'queued',duplicate:false})}}});t.after(()=>h.app.close());direct(h);
 const s=h.app.store,a=h.config.agents.get('alice'),first=request(s,a),id=first.sink_notifications[0].id;await h.app.tick();
 for(let i=0;i<10;i++){h.clock.now+=20000;request(s,a);request(s,a);await h.app.tick()}
 assert.equal(s.get('SELECT attempts FROM deliveries WHERE id=?',id).attempts,2);
 const urgent=request(s,a),uid=urgent.sink_notifications[0].id;
 s.run('UPDATE deliveries SET deadline=? WHERE id=?',h.clock.now+60000,uid);
 h.clock.now+=20000;await h.app.tick();assert.equal(s.get('SELECT attempts FROM deliveries WHERE id=?',uid).attempts,1);
});
test('extended 4xx recovery, real cooldown, history/trace paging through client and CLI',async t=>{
 const h=await launch({response:()=>({status:422})});t.after(()=>h.app.close());direct(h);const [a,b]=clients(h),s=h.app.store,agent=h.config.agents.get('alice');
 await h.subscribe('bob');const r=request(s,agent);await h.app.tick();
 const delivery=s.view(agent,r.id).notification.requested.id;
 await a.renotify(r.id,undefined,undefined,delivery);await h.app.tick();
 await assert.rejects(a.renotify(r.id,undefined,undefined,delivery),e=>e.status===429&&e.retryAfterSeconds>0);
 const other=request(s,agent),page=await a.history(1);assert.equal(page.requests[0].id,other.id);assert.ok(page.requests[0].sink_notifications);assert.equal((await a.history(1,page.next_after_id)).requests[0].id,r.id);
 assert.equal((await b.inbox(1)).requests[0].id,r.id);
 assert.equal((await a.trace(r.id,{after_id:undefined,limit:1})).requests[0].id,r.id);
 const dir=await mkdtemp(join(tmpdir(),'aknock-cli-'));t.after(()=>rm(dir,{recursive:true,force:true}));const config=join(dir,'config.json');await writeFile(config,JSON.stringify({agents:[{id:'alice',token:h.auth.alice}]}),{mode:0o600});
 const cli=async(...args)=>JSON.parse((await run(process.execPath,['scripts/relayctl.mjs','alice',...args],{env:{...process.env,AGENT_KNOCK_CONFIG:config,AGENT_KNOCK_URL:h.base}})).stdout);
 assert.equal((await cli('history','1',page.next_after_id)).requests[0].id,r.id);assert.equal((await cli('trace',r.id,'1')).requests[0].id,r.id);
});
test('exactly full emergency recovery window excludes the same event from budget',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,a=h.config.agents.get('alice'),ids=[];
 for(let i=0;i<100;i++){if(i%25===0)h.clock.now+=60000;ids.push(request(s,a).notification.requested.id)}
 const now=h.clock.now;for(const id of ids)s.run('INSERT INTO manual_recovery VALUES(?,?,?)',id,a.id,now-5000);
 s.takeRecovery(a,ids[0],now+5000,'relay.requested');
 assert.throws(()=>s.takeRecovery(a,ids[0],now+5000,'relay.requested'),e=>e.code==='recovery_cooldown');
});
test('REST trace default cap and next cursor walk all historical children without duplicates',async t=>{
 const h=await launch();t.after(()=>h.app.close());const [a]=clients(h),s=h.app.store,b=h.config.agents.get('bob'),root=request(s,h.config.agents.get('alice'));
 for(let i=0;i<25;i++){const child=s.send(b,{to:'carol',message:'child',idempotency_key:key(),parent_id:root.id}).request;s.cancel(b,child.id)}
 const first=await a.trace(root.id);assert.equal(first.requests.length,20);assert.equal(first.has_more,true);
 const rest=await a.trace(root.id,{limit:20,after_id:first.next_after_id});assert.equal(rest.has_more,false);
 assert.equal(new Set([...first.requests,...rest.requests].map(r=>r.id)).size,26);
});
test('paced direct sink failure still enforces manual recovery cooldown',async t=>{
 const h=await launch({response:()=>({status:401})});t.after(()=>h.app.close());direct(h);const [a]=clients(h),s=h.app.store,r=request(s,h.config.agents.get('alice')),id=r.sink_notifications[0].id;
 await h.app.tick();await a.renotify(r.id,undefined,undefined,id);h.clock.now+=20000;await h.app.tick();
 await assert.rejects(a.renotify(r.id,undefined,undefined,id),e=>e.status===429&&e.retryAfterSeconds===40);
 h.clock.now+=40000;assert.equal((await a.renotify(r.id,undefined,undefined,id)).recovery,'requeued');
});
test('alternate URL one day early needs just one retry and ownership metadata is operator-only',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const op=key();const {digest}=await import('../src/config.mjs');h.config.operatorFingerprint=digest(op);
 const p=params('https://relay.example.com/old',signingSecret(),604800000);
 const first=await rawRPC(h,p,true);assert.ok(first.body.result.id);
 const endpoint=h.base+'/v1/operator/subscription-ownership';
 const read=token=>fetch(endpoint,{headers:token?{authorization:'Bearer '+token}:{}});
 for(const token of [null,h.auth.bob,h.readOnly,h.capability])assert.equal((await read(token)).status,401);
 const data=await (await read(op)).json();
 assert.deepEqual(data.subscriptions,[{agent:'bob',event:p.name,auth_scope:'capability',acceptance_seq:1,active:true,refresh_before:first.body.result.refreshBefore}]);
 h.clock.now+=6*86400000;
 const next=params('https://relay.example.com/new');
 const conflict=await rawRPC(h,next,true);
 assert.equal(conflict.status,429);assert.equal(conflict.retry,'86400');
 assert.equal(conflict.body.error.data.refresh_before,first.body.result.refreshBefore);
 assert.equal(conflict.body.error.data.retry_after_seconds,86400);
 h.clock.now+=86400000-1;assert.equal((await rawRPC(h,next,true)).retry,'1');
 h.clock.now++;assert.ok((await rawRPC(h,next,true)).body.result.id);
});

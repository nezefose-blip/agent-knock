import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {request as httpRequest} from 'node:http';
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {launch} from './helpers.mjs';
import {createRelay} from '../src/server.mjs';
import {RelayClient} from '../src/client.mjs';
const deferred=()=>Promise.withResolvers();
async function until(f){for(let n=0;n<250;n++){if(f())return;await delay(4)}throw Error('fixture failed to reach expected state')}
function folder(t){const d=mkdtempSync(join(tmpdir(),'knock-drain-'));t.after(()=>rmSync(d,{recursive:true,force:true}));return join(d,'fixture.sqlite')}
const accepted={status:202,body:''};
async function seed(h,n=1){const a=new RelayClient({url:h.base,token:h.auth.alice}),out=[];for(let i=0;i<n;i++)out.push((await a.send({to:'bob',message:'item '+i,idempotency_key:'item-'+i})).request.id);return out}
async function restart(h,file,post){const app=createRelay({config:h.config,dbPath:file,now:()=>h.clock.now,interval:0,post});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+app.server.address().port;return{app,alice:new RelayClient({url:base,token:h.auth.alice}),bob:new RelayClient({url:base,token:h.auth.bob})}}
test('shutdown releases already parked REST and MCP waits without claiming timeout or losing the cursor',async t=>{
 const file=folder(t),h=await launch({dbPath:file});const [id]=await seed(h);const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
 const u=await b.update(id,{kind:'progress',message:'saved before shutdown',idempotency_key:'initial'});const cursor=u.update.seq;
 const headers={authorization:'Bearer '+h.auth.alice,'content-type':'application/json'},options={after_seq:cursor,timeout_ms:3000,id};
 const start=Date.now();const rest=fetch(h.base+'/v1/requests/'+id+'/wait?after_seq='+cursor+'&timeout_ms=3000',{headers}).then(async r=>({status:r.status,data:await r.json()}));
 const wire=fetch(h.base+'/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'relay_wait',arguments:options}})}).then(r=>r.json());
 let stopped;try{await until(()=>h.app.store.waiters?.get('alice')===2);stopped=h.app.close();const [res,mcp]=await Promise.all([rest,wire]);await stopped;
   t.diagnostic('REST status='+res.status+'; interrupted instead of waiting for deadline='+(res.data.error?.code==='server_draining')+'; observed ms='+Math.round(Date.now()-start));assert.equal(res.status,503);assert.equal(res.data.error.code,'server_draining');assert.equal(res.data.terminal,undefined);
   assert.equal(mcp.result.isError,true);assert.equal(JSON.parse(mcp.result.content[0].text).code,'server_draining');assert.equal(h.app.store.watchers.size,0);assert.equal(h.app.store.waiters.size,0);
 }finally{await (stopped??h.app.close())}
 const fresh=await restart(h,file,async()=>accepted);try{const u2=await fresh.bob.update(id,{kind:'progress',message:'after restart',idempotency_key:'after'});const w=await fresh.alice.wait(id,cursor,0);
   assert.deepEqual(w.updates.map(r=>r.id),[u2.update.id]);assert.equal(w.next_seq,cursor+1);assert.equal(w.terminal,false);assert.equal((await fresh.alice.get(id)).receipt_id,null);
 }finally{await fresh.app.close()}
});
test('a draining relay finishes four in-flight notifications and leaves six unclaimed until restart',async t=>{
 const file=folder(t),gate=deferred(),sent=[];const h=await launch({dbPath:file,response:async event=>{sent.push(event.eventId);await gate.promise;return accepted}});
 const ids=await seed(h,10),q=await h.subscribe('bob');assert.ok(q.r.result);h.clock.now+=3000;
 const original=ids.map(id=>h.app.store.view(h.config.agents.get('alice'),id).notification.requested.id);
 const tick=h.app.tick();let stop;try{await until(()=>sent.length===4);stop=h.app.close();gate.resolve();await Promise.all([tick,stop]);t.diagnostic('callback calls before process restart='+sent.length);assert.equal(sent.length,4);}
 finally{gate.resolve();await (stop??h.app.close())}
 const resent=[],fresh=await restart(h,file,async(_u,_h,b)=>{resent.push(JSON.parse(b).eventId);return accepted});
 try{const states=async()=>Promise.all(ids.map(id=>fresh.alice.get(id).then(r=>r.notification.requested)));const before=await states();
   assert.equal(before.filter(r=>r.state==='pending'&&r.attempts===0).length,6);assert.equal(before.filter(r=>r.state==='accepted'&&r.attempts===1).length,4);
   await fresh.app.tick();assert.equal(resent.length,6);assert.equal(new Set([...sent,...resent]).size,10);assert.deepEqual(new Set([...sent,...resent]),new Set(original));
   assert.ok((await states()).every(r=>r.state==='accepted'&&r.attempts===1));
 }finally{await fresh.app.close()}
});
test('duplicate close calls join the same drain and close SQLite once after accepted in-flight work',async t=>{
 const gate=deferred(),begun=deferred();const h=await launch({response:async()=>{begun.resolve();await gate.promise;return accepted}});
 await h.subscribe('bob');await seed(h);const watched=t.mock.method(h.app.store,'close');const ticking=h.app.tick();await begun.promise;
 const p=h.app.close(),q=h.app.close();const same=p===q;try{assert.equal(watched.mock.callCount(),0)}finally{gate.resolve();await Promise.all([ticking,p,q])}
 t.diagnostic('same close promise='+same+'; SQLite close count='+watched.mock.callCount());assert.equal(same,true);assert.equal(watched.mock.callCount(),1);await h.app.close();assert.equal(watched.mock.callCount(),1);
});
test('failure to commit an accepted HTTP outcome is not recorded as a failed network transfer',async t=>{
 const h=await launch();t.after(()=>h.app.close());await h.subscribe('bob');const [id]=await seed(h);
 const s=h.app.store,original=s.finish.bind(s),events=[];let failed=false;
 s.finish=(j,r)=>{events.push({accepted:r.accepted,error:r.error});if(!failed){failed=true;throw Error('synthetic unavailable local commit')}return original(j,r)};
 const event=()=>s.view(h.config.agents.get('alice'),id).notification.requested;
 await h.app.tick();const first=event();t.diagnostic('finish calls='+events.length+'; state='+first.state+'; error='+first.error);assert.equal(h.deliveries.length,1);assert.equal(events.length,1);assert.equal(first.state,'sending');assert.equal(first.error,null);
 const lease=s.get('SELECT lease_until FROM deliveries WHERE id=?',first.id).lease_until;h.clock.now=lease-1;await h.app.tick();assert.equal(h.deliveries.length,1);
 h.clock.now=lease;await h.app.tick();assert.equal(h.deliveries.length,2);assert.equal(h.deliveries[0].value.eventId,first.id);assert.equal(h.deliveries[1].value.eventId,first.id);assert.equal(event().state,'accepted');assert.equal(event().attempts,2);
});
test('a failed local write waits for sibling deliveries already started and does not take a fresh job',async t=>{
 const control=deferred(),start=deferred();let n=0;const h=await launch({response:async()=>{if(++n===1){await start.promise;return accepted}await control.promise;return accepted}});
 await h.subscribe('bob');const ids=await seed(h,5);const s=h.app.store,first=s.view(h.config.agents.get('alice'),ids[0]).notification.requested.id,finish=s.finish.bind(s),attempted=deferred();s.finish=(j,r)=>{if(j.id===first){attempted.resolve();throw Error('synthetic persistent local write failure')}return finish(j,r)};
 let settled=false;const tick=h.app.tick().then(()=>{settled=true});
 try{await until(()=>n===4);start.resolve();await attempted.promise;await new Promise(r=>setImmediate(r));const early=settled;control.resolve();await tick;
   t.diagnostic('lane finished while sibling attempts still held='+early+'; total starts='+n);
   assert.equal(early,false);assert.equal(n,4);
   const rows=ids.map(id=>s.view(h.config.agents.get('alice'),id).notification.requested);
   assert.equal(rows.filter(r=>r.state==='accepted').length,3);assert.equal(rows.filter(r=>r.state==='pending').length,1);assert.equal(rows.filter(r=>r.state==='sending').length,1);
 }finally{control.resolve();start.resolve();await tick;await h.app.close()}
});
test('a valid HTTP mutation already receiving its body commits once across graceful shutdown',async t=>{
 const file=folder(t),h=await launch({dbPath:file}),arrival=deferred(),done=deferred();h.app.server.once('request',()=>arrival.resolve());
 const data=JSON.stringify({to:'bob',message:'complete in-flight request',idempotency_key:'in-flight-stable'});
 const req=httpRequest(h.base+'/v1/requests',{method:'POST',headers:{authorization:'Bearer '+h.auth.alice,'content-type':'application/json','content-length':Buffer.byteLength(data)}},res=>{
   let body='';res.setEncoding('utf8');res.on('data',c=>body+=c);res.on('end',()=>done.resolve({status:res.statusCode,data:JSON.parse(body)}));res.on('error',done.reject)
 });req.on('error',done.reject);req.write(data.slice(0,12));await arrival.promise;const stopped=h.app.close();req.end(data.slice(12));
 let id;try{const r=await done.promise;assert.equal(r.status,201);assert.equal(r.data.duplicate,false);id=r.data.request.id}finally{await stopped}
 const fresh=await restart(h,file,async()=>accepted);try{const r=await fresh.alice.send(JSON.parse(data));assert.equal(r.duplicate,true);assert.equal(r.request.id,id);assert.equal((await fresh.alice.get(id)).message,'complete in-flight request')}finally{await fresh.app.close()}
});
test('the shipped Node entry point handles SIGTERM during a 45-second wait without dropping a durable request',{timeout:8000},async t=>{
 const file=folder(t),cfg=join(file,'..','config.json'),raw={agents:[{id:'alice',token:'a'.repeat(48),canSendTo:['bob']},{id:'bob',token:'b'.repeat(48),canSendTo:['alice']}]};
 writeFileSync(cfg,JSON.stringify(raw),{mode:0o600});const main=fileURLToPath(new URL('../src/main.mjs',import.meta.url)),observed=new URL('../src/store.mjs',import.meta.url).href;
 // A test-only readiness observer reports ephemeral port and parked wait; no
 // server behavior, transport result, signal, ledger, or timer is replaced.
 const observe=`import {Server} from 'node:net';import {Store} from ${JSON.stringify(observed)};
 const l=Server.prototype.listen;Server.prototype.listen=function(...a){this.once('listening',()=>process.send({port:this.address().port}));return l.apply(this,a)};
 const w=Store.prototype.watch;Store.prototype.watch=function(...a){const p=w.apply(this,a);process.send({wait:true});return p};`;
 const child=fork(main,[],{execArgv:['--import','data:text/javascript,'+encodeURIComponent(observe)],env:{...process.env,AGENT_KNOCK_CONFIG:cfg,AGENT_KNOCK_DB:file,PORT:'0',HOST:'127.0.0.1'},stdio:['ignore','ignore','pipe','ipc']});
 const ready=deferred(),waiting=deferred(),exited=deferred();child.on('message',x=>{if(x.port)ready.resolve(x.port);if(x.wait)waiting.resolve()});child.once('exit',(code,signal)=>exited.resolve({code,signal}));child.once('error',e=>{ready.reject(e);waiting.reject(e)});
 const guard=setTimeout(()=>{child.kill('SIGKILL');ready.reject(Error('local relay did not start'));waiting.reject(Error('local wait not reached'))},4500);
 try{
   const base='http://127.0.0.1:'+await ready.promise,alice=new RelayClient({url:base,token:raw.agents[0].token});const id=(await alice.send({to:'bob',message:'SIGTERM integration',idempotency_key:'sigterm'})).request.id;
   const poll=fetch(base+'/v1/requests/'+id+'/wait?timeout_ms=45000',{headers:{authorization:'Bearer '+raw.agents[0].token}});poll.catch(()=>{});await waiting.promise;child.kill('SIGTERM');
   const resp=await poll;assert.equal(resp.status,503);assert.equal((await resp.json()).error.code,'server_draining');assert.deepEqual(await exited.promise,{code:0,signal:null});
   const {configure}=await import('../src/config.mjs');const next=createRelay({config:configure(raw),dbPath:file,interval:0,post:async()=>accepted});try{assert.equal(next.store.raw(id).state,'pending');assert.equal(next.store.raw(id).message,'SIGTERM integration');assert.equal(next.store.raw(id).receipt_id,null)}finally{await next.close()}
 }finally{clearTimeout(guard);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exited.promise}
});

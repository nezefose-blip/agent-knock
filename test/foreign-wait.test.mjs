import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {launch,key} from './helpers.mjs';
import {Store} from '../src/store.mjs';
import {nodeDatabase} from '../src/adapters/node-db.mjs';
import {appendUpdate,waitForUpdate} from '../src/conversation.mjs';
import {appendDelta} from '../src/deltas.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
async function fixture(t,interval=0){
 const dir=mkdtempSync(join(tmpdir(),'knock-wait-db-')),db=join(dir,'fixture.sqlite');
 const h=await launch({dbPath:db,interval}),s=h.app.store,x=new Store(nodeDatabase(db),h.config,()=>h.clock.now);
 t.after(async()=>{x.close();await h.app.close();rmSync(dir,{recursive:true,force:true})});
 const a=h.config.agents.get('alice'),b=h.config.agents.get('bob');
 const make=()=>s.send(a,{to:'bob',message:'fixture',idempotency_key:key()}).request.id;
 const wait=(id,delta=0,abort)=>waitForUpdate(s,a,{id,timeout_ms:1100,delta_after_seq:delta},abort?.signal);
 return {h,s,x,a,b,db,make,wait};
}
test('one pre-existing maintenance tick releases a real HTTP wait after a separate Node process commits a reply',async t=>{
 const {h,s,db,make}=await fixture(t),id=make();await h.app.tick();
 const received=h.http('alice','/v1/requests/'+id+'/wait?timeout_ms=2000');const end=performance.now()+1100;
 while(!s.watchers.has(id)&&performance.now()<end)await sleep(5);assert.ok(s.watchers.has(id));
 // Only synthetic identities and a disposable local database enter the child process.
 execFileSync(process.execPath,['--input-type=module','-e',`
  import {Store} from './src/store.mjs';import {nodeDatabase} from './src/adapters/node-db.mjs';import {configure} from './src/config.mjs';
  import {readFileSync} from 'node:fs';
  const {db,id,agents}=JSON.parse(readFileSync(0,'utf8')),cfg=configure({agents,callbackHosts:['relay.example.com']});
  const s=new Store(nodeDatabase(db),cfg);try{s.reply(cfg.agents.get('bob'),id,'completed on second connection')}finally{s.close()}
 `],{cwd:root,input:JSON.stringify({db,id,agents:Object.entries(h.auth).map(([id,token])=>({id,token,canSendTo:Object.keys(h.auth).filter(k=>k!==id)}))}),env:{PATH:process.env.PATH, LANG:'C.UTF-8'}});
 const start=performance.now();await h.app.tick();const armed=s.watchers.has(id);
 const r=await received;t.diagnostic('after foreign commit: waiter still asleep after first tick='+armed+'; ms to HTTP response='+Math.round(performance.now()-start));
 assert.equal(r.status,200);assert.equal(r.result.request.result,'completed on second connection');assert.ok(r.result.drained);
 assert.equal(armed,false);
});
test('only foreign changes relevant to waiting cursors wake the request; unrelated and rolled-back writes do not',async t=>{
 const {h,s,x,a,b,make,wait}=await fixture(t),i=make(),j=make();await h.app.tick();
 let watches=0;const original=s.watch.bind(s);s.watch=(...args)=>{watches++;return original(...args)};
 const p=wait(i);assert.ok(s.watchers.has(i));await h.app.tick();await h.app.tick();assert.equal(watches,1);
 assert.throws(()=>x.tx(()=>{x.run("UPDATE requests SET message='rolled-back' WHERE id=?",i);throw Error('rollback test')}));
 appendUpdate(x,a,{id:j,kind:'note',message:'other request',idempotency_key:key()});
 await h.app.tick();assert.ok(s.watchers.has(i));assert.equal(watches,1);
 appendUpdate(x,b,{id:i,kind:'progress',message:'ready',idempotency_key:key()});
 await h.app.tick();const still=s.watchers.has(i);const r=await p;
 assert.equal(r.timed_out,false);assert.deepEqual(r.updates.map(x=>x.message),['ready']);assert.equal(still,false);
});
test('discarded draft high-water does not wake an idle wait but a retained new generation fragment does',async t=>{
 const {h,s,x,b,make,wait}=await fixture(t),id=make();const l=x.claimWork(b,id,key());await h.app.tick();
 const p=wait(id);
 appendDelta(x,b,{id,claim_token:l.claim_token,fragment:'discarded preview',idempotency_key:key()});
 x.releaseWork(b,id,l.claim_token);const fresh=x.claimWork(b,id,key());
 await h.app.tick();assert.ok(s.watchers.has(id));
 const d=appendDelta(x,b,{id,claim_token:fresh.claim_token,fragment:'current preview',idempotency_key:key()});await h.app.tick();
 const still=s.watchers.has(id),r=await p;assert.equal(still,false);assert.equal(r.next_delta_seq,d.delta.seq);
 assert.deepEqual(r.deltas.map(x=>x.fragment),['current preview']);
});
test('quiet ticks add no waiter query and an interrupted foreign-change query retries once',async t=>{
 const {h,s,x,b,make,wait}=await fixture(t),id=make();await h.app.tick();
 const p=wait(id),all=s.db.all.bind(s.db);let count=0,fail=true;
 s.db.all=(q,...args)=>{
  if(q.includes('AS updates,')&&q.includes('AS delta')){count++;if(fail){fail=false;throw Error('temporary local read unavailable')}}
  return all(q,...args);
 };
 s.hasDueWork();s.hasDueWork();assert.equal(count,0);assert.ok(s.watchers.has(id));
 x.reply(b,id,'done after retry');assert.throws(()=>s.hasDueWork(),/temporary local/);assert.ok(s.watchers.has(id));
 s.hasDueWork();assert.equal(count,2);assert.equal(s.watchers.size,0);assert.equal((await p).request.result,'done after retry');
 s.hasDueWork();assert.equal(count,2);
});
test('an enabled ordinary Node scheduler wakes a wait on a different connection without client retries or manual ticks',async t=>{
 const {s,x,b,make,wait}=await fixture(t,50),id=make();let sawRelease=false;
 const scan=s.wakeAfterForeignCommit.bind(s);s.wakeAfterForeignCommit=()=>{
  const before=s.watchers.has(id);scan();if(before&&!s.watchers.has(id))sawRelease=true;
 };
 const p=wait(id);assert.ok(s.watchers.has(id));x.reply(b,id,'unattended');const r=await p;
 assert.equal(sawRelease,true);assert.equal(r.request.result,'unattended');assert.equal(r.drained,true);
});

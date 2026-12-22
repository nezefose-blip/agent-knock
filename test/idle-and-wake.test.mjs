import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nodeDatabase} from '../src/adapters/node-db.mjs';
import {Store} from '../src/store.mjs';
import {launch,key} from './helpers.mjs';
const recordGrants=(s,c)=>{
 const a=c.agents.get('alice'),b=c.agents.get('bob'),id=s.send(a,{to:'bob',message:'offline',idempotency_key:key()}).request.id;
 const l=s.claimWork(b,id,key());s.releaseWork(b,id,l.claim_token);
 const fresh=s.claimWork(b,id,key());s.reply(b,id,'finished',fresh.claim_token);return id;
};
test('empty, future-only and settled Node ticks need no write transactions; work enqueued later is not lost',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store;const tx=s.db.tx.bind(s.db);let count=0;s.db.tx=f=>{count++;return tx(f)};
 for(let i=0;i<10;i++)await h.app.tick();t.diagnostic('10 empty ticks: '+count+' write transactions');assert.equal(count,0);
 const a=h.config.agents.get('alice'),id=s.send(a,{to:'bob',message:'queued before enrollment',idempotency_key:key()}).request.id;
 count=0;await h.app.tick();assert.equal(count,0);assert.equal(h.deliveries.length,0);
 await h.subscribe('bob');await h.app.tick();assert.equal(h.deliveries.filter(x=>x.value.data?.request_id===id).length,1);
 count=0;await h.app.tick();assert.equal(count,0);
 h.clock.now+=60001;await h.app.tick();assert.equal(s.get('SELECT count(*) AS n FROM subscription_buckets').n,0);
});
test('old closed grants schedule their actual 60-second prune on quiet ledger and restart; latest and open grants survive',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'knock-idle-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const file=join(dir,'ledger.sqlite');
 const h=await launch({dbPath:file});t.after(()=>h.app.close());const s=h.app.store,start=h.clock.now,id=recordGrants(s,h.config);
 const a=h.config.agents.get('alice'),b=h.config.agents.get('bob'),open=s.send(a,{to:'bob',message:'open',idempotency_key:key()}).request.id;
 const one=s.claimWork(b,open,key());s.releaseWork(b,open,one.claim_token);s.claimWork(b,open,key());
 await h.app.tick();const due=s.nextWakeAt();t.diagnostic('next wake after terminal close: '+(due-start)+' ms');assert.equal(due,start+60000);
 const other=new Store(nodeDatabase(file),h.config,()=>h.clock.now);t.after(()=>other.close());assert.equal(other.nextWakeAt(),start+60000);
 const grants=id=>s.all('SELECT generation FROM work_claims WHERE request_id=? ORDER BY generation',id).map(r=>r.generation);
 h.clock.now=start+59999;await h.app.tick();assert.deepEqual(grants(id),[1,2]);h.clock.now++;await h.app.tick();
 assert.deepEqual(grants(id),[2]);assert.deepEqual(grants(open),[1,2]);assert.ok(s.nextWakeAt()>h.clock.now);assert.ok(other.nextWakeAt()>h.clock.now);
});
test('an idle runtime notices work committed by a different SQLite connection, including superseded grants',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'knock-foreign-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const file=join(dir,'ledger.sqlite');
 const h=await launch({dbPath:file});t.after(()=>h.app.close());const s=h.app.store;await h.app.tick();
 const other=new Store(nodeDatabase(file),h.config,()=>h.clock.now);const id=recordGrants(other,h.config);other.close();
 // A transient failed foreign-change probe must not mark that revision seen.
 const read=s.oldestSupersededClosedGrant.bind(s);let fail=true;s.oldestSupersededClosedGrant=(...args)=>{if(fail){fail=false;throw Error('local simulated busy')}return read(...args)};
 assert.throws(()=>s.nextWakeAt(),/simulated busy/);
 assert.equal(s.nextWakeAt(),h.clock.now+60000);h.clock.now+=60000;await h.app.tick();
 assert.equal(s.get('SELECT count(*) AS n FROM work_claims WHERE request_id=?',id).n,1);
});
test('quiet check still handles due request expiry, terminal delta retention and abandoned delivery lease',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,a=h.config.agents.get('alice'),b=h.config.agents.get('bob');await h.subscribe('bob');
 const id=s.send(a,{to:'bob',message:'expire',idempotency_key:key()}).request.id;
 const job=s.claim('mcp');assert.equal(job.request_id,id);await h.app.tick();assert.equal(h.deliveries.length,0);
 h.clock.now+=30000;await h.app.tick();assert.equal(h.deliveries.length,1);
 const id2=s.send(a,{to:'bob',message:'preview',idempotency_key:key()}).request.id;
 const l=s.claimWork(b,id2,key());const x=await h.http('bob','/v1/requests/'+id2+'/deltas','POST',{claim_token:l.claim_token,idempotency_key:key(),fragment:'partial'});assert.equal(x.status,201);
 s.reply(b,id2,'finished',l.claim_token);const cutoff=s.get('SELECT purge_at FROM delta_cleanup WHERE request_id=?',id2).purge_at;h.clock.now=cutoff-1;await h.app.tick();
 assert.equal(s.get('SELECT count(*) AS n FROM stream_deltas WHERE request_id=?',id2).n,1);h.clock.now=cutoff;await h.app.tick();assert.equal(s.get('SELECT count(*) AS n FROM stream_deltas WHERE request_id=?',id2).n,0);
 assert.equal(s.raw(id).state,'expired');
});
test('Worker reconcile and alarm schedule and prune without another incoming request (mock alarm storage; real handler methods)',async t=>{
 const {registerHooks}=await import('node:module');
 const hooks=registerHooks({resolve(name,parent,next){return name==='cloudflare:workers'?{url:'data:text/javascript,export class DurableObject {}',shortCircuit:true}:next(name,parent)}});
 let RelayLedger;try{({RelayLedger}=await import('../src/worker.mjs'))}finally{hooks.deregister()}
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,start=h.clock.now;t.mock.method(Date,'now',()=>h.clock.now);
 const id=recordGrants(s,h.config);let alarm=null;const pending=[];const events=[];
 const obj=Object.assign(Object.create(RelayLedger.prototype),{store:s,processing:new Map(),post:async()=>{throw Error('unexpected external post')},
   ctx:{storage:{async getAlarm(){return alarm},async setAlarm(ts){events.push(ts);alarm=ts},async deleteAlarm(){alarm=null}},waitUntil(p){pending.push(p)}}});
 await obj.reconcile();assert.equal(alarm,start+60000);
 h.clock.now=alarm;await obj.alarm();await Promise.all(pending);
 assert.ok(events.includes(start+60000));assert.equal(s.get('SELECT count(*) AS n FROM work_claims WHERE request_id=?',id).n,1);
 assert.ok(alarm==null||alarm>h.clock.now);assert.equal(h.deliveries.length,0);
});
test('multiple retention deadlines advance and do not extend old grants; no empty wake loop',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,start=h.clock.now;
 const id1=recordGrants(s,h.config);h.clock.now+=17000;const id2=recordGrants(s,h.config);await h.app.tick();
 const n=id=>s.get('SELECT count(*) AS n FROM work_claims WHERE request_id=?',id).n;
 assert.equal(s.nextWakeAt(),start+60000);h.clock.now=start+60000;await h.app.tick();assert.equal(n(id1),1);assert.equal(n(id2),2);
 assert.equal(s.nextWakeAt(),start+77000);h.clock.now=start+77000;await h.app.tick();assert.equal(n(id2),1);assert.ok(s.nextWakeAt()>h.clock.now);assert.equal(s.hasDueWork(),false);
});

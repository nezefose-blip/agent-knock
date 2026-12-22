// Real loopback readers/writers; no service credentials, remote sends or deployments.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';

const clients=(base,auth)=>['alice','bob'].map(k=>new RelayClient({url:base,token:auth[k]}));
async function open(a,b){
  const id=(await a.send({to:'bob',message:'synthetic draft',idempotency_key:key()})).request.id;
  return {id,claim:(await b.claim(id,key())).claim_token};
}
function profile(h){
  const db=h.app.store.db,get=db.get.bind(db),totals={scans:0,rows:0};
  db.get=(sql,...args)=>{const r=get(sql,...args);if(/sum\s*\(bytes\)/i.test(sql)&&/FROM stream_deltas/i.test(sql)){totals.scans++;totals.rows+=r.n}return r};
  return totals;
}
test('two interleaved live streams do not rescan their growing drafts for each new fragment',async t=>{
  const h=await launch();t.after(()=>h.app.close());const [a,b]=clients(h.base,h.auth),drafts=[await open(a,b),await open(a,b)],p=profile(h);
  for(let i=0;i<128;i++)for(const d of drafts)assert.equal((await b.delta(d.id,'鶴','part-'+i,d.claim)).delta.seq,i+1);
  for(const d of drafts){
    const duplicate=await b.delta(d.id,'鶴','part-127',d.claim);assert.equal(duplicate.duplicate,true);assert.equal(duplicate.delta.seq,128);
    assert.equal((await a.deltas(d.id,127)).deltas[0].fragment,'鶴');
  }
  t.diagnostic('budget aggregate SELECTs='+p.scans+', prior fragment rows in their results='+p.rows);
  assert.ok(p.scans<=2);assert.equal(p.rows,0);
});
test('shared SQLite writers recover authoritative bytes after another writer, a rolled-back transaction, and a new lease generation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'agentknock-shared-budget-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const dbPath=join(dir,'data.sqlite'),h1=await launch({dbPath});t.after(()=>h1.app.close());
  const h2=await launch({dbPath,config:h1.config});t.after(()=>h2.app.close());
  const [a,b]=clients(h1.base,h1.auth),[,c]=clients(h2.base,h1.auth),d=await open(a,b),buf='🌙'.repeat(1024);
  for(let i=0;i<30;i++)await b.delta(d.id,buf,'before-'+i,d.claim);
  assert.equal((await c.delta(d.id,'x','external',d.claim)).delta.seq,31);
  // Force the SQL transaction to roll back after the whole application callback
  // has run. Its contents and its post-commit memory must not survive.
  const db=h1.app.store.db,tx=db.tx.bind(db);
  db.tx=fn=>tx(()=>{fn();throw Error('test-only rollback')});
  try{await assert.rejects(b.delta(d.id,buf,'rolled-back',d.claim))}finally{db.tx=tx}
  assert.equal((await a.deltas(d.id,30)).next_delta_seq,31);
  // Reuse the rolled-back cursor on a different connection with different
  // byte length: a prematurely published hint would now have matching markers.
  assert.equal((await c.delta(d.id,'xx','external-after-rollback',d.claim)).delta.seq,32);
  assert.equal((await b.delta(d.id,buf,'fits',d.claim)).delta.seq,33);
  assert.equal((await c.delta(d.id,'x'.repeat(4093),'last-fitting',d.claim)).delta.seq,34);
  for(const writer of [c,b])await assert.rejects(writer.delta(d.id,'x',key(),d.claim),e=>e.code==='delta_limit');
  await c.release(d.id,d.claim);const next=await c.claim(d.id,key());
  await assert.rejects(b.delta(d.id,'x',key(),d.claim),e=>e.code==='claim_required');
  assert.equal((await b.delta(d.id,'new',key(),next.claim_token)).delta.seq,35);
  assert.deepEqual((await a.deltas(d.id)).deltas.map(r=>[r.seq,r.fragment]),[[35,'new']]);
});
test('bounded hints evict a cold draft and rebuild its exact UTF-8 totals before accepting the last fitting fragment',async t=>{
  const h=await launch();t.after(()=>h.app.close());const [a,b]=clients(h.base,h.auth);
  const cold=await open(a,b),buf='🌙'.repeat(1024);
  for(let i=0;i<31;i++)await b.delta(cold.id,buf,'full-'+i,cold.claim);
  // Simulate normal elapsed time in this fixed-clock, offline test to keep
  // every request under the unchanged per-sender and per-agent limits.
  for(let i=0;i<32;i++){h.clock.now+=2100;const other=await open(a,b);await b.delta(other.id,'x','one',other.claim)}
  const p=profile(h);await b.delta(cold.id,buf,'last',cold.claim);assert.deepEqual(p,{scans:1,rows:31});
  await assert.rejects(b.delta(cold.id,'x',key(),cold.claim),e=>e.code==='delta_limit');
  assert.deepEqual(p,{scans:1,rows:31});
});
test('warm draft counters still enforce the 2048-fragment bound and idempotency exactly at the boundary',async t=>{
  const h=await launch();t.after(()=>h.app.close());const [a,b]=clients(h.base,h.auth),d=await open(a,b);
  for(let i=0;i<2048;i++)await b.delta(d.id,'x','id-'+i,d.claim);
  assert.equal((await b.delta(d.id,'x','id-2047',d.claim)).duplicate,true);
  await assert.rejects(b.delta(d.id,'y','id-2047',d.claim),e=>e.code==='idempotency_conflict');
  await assert.rejects(b.delta(d.id,'x','one-more',d.claim),e=>e.code==='delta_limit');
  assert.equal((await a.deltas(d.id,2047)).deltas.length,1);
});
test('workerd | persisted near-full draft is counted after a real restart and reset on takeover without rewinding the public cursor',async t=>{
  const {workerHarness}=await import('./worker-modules.mjs'),auth={alice:key(),bob:key()};
  const rawConfig={agents:[{id:'alice',token:auth.alice,canSendTo:['bob']},{id:'bob',token:auth.bob,canSendTo:['alice']}],callbackHosts:[]};
  const dir=mkdtempSync(join(tmpdir(),'agentknock-workerd-budget-'));let mf;t.after(async()=>{await mf?.dispose();rmSync(dir,{recursive:true,force:true})});
  const start=async()=>{mf=await workerHarness({rawConfig,resourcePersistencePath:dir});return clients((await mf.ready).origin,auth)};
  let [a,b]=await start();const d=await open(a,b),chunk='🌙'.repeat(1024);
  for(let i=0;i<31;i++)await b.delta(d.id,chunk,'part-'+i,d.claim);
  await mf.dispose();mf=null;[a,b]=await start();
  assert.equal((await b.delta(d.id,chunk,'last',d.claim)).delta.seq,32);
  await assert.rejects(b.delta(d.id,'x','one-too-many',d.claim),e=>e.code==='delta_limit');
  await b.release(d.id,d.claim);const l=await b.claim(d.id,key());
  assert.equal((await b.delta(d.id,chunk,'last',l.claim_token)).delta.seq,33);
  assert.deepEqual((await a.deltas(d.id)).deltas.map(r=>[r.seq,r.generation]),[[33,2]]);
});

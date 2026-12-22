import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {launch,key,harnessOpts} from './helpers.mjs';
import {Store} from '../src/store.mjs';
import {DatabaseSync} from 'node:sqlite';
import {nodeDatabase} from '../src/adapters/node-db.mjs';
import {DELTA_RETENTION_MS,appendDelta} from '../src/deltas.mjs';

test('an idle authenticated detail read is a read, not a writer transaction; an actually expired task emits each notice once',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store;
 const a=h.config.agents.get('alice'), id=s.send(a,{to:'bob',message:'sample',idempotency_key:key()}).request.id;
 const tx=s.db.tx.bind(s.db);let writes=0;s.db.tx=f=>{writes++;return tx(f)};
 const read=()=>h.http('alice','/v1/requests/'+id);
 for(let i=0;i<10;i++)assert.equal((await read()).result.state,'pending');
 t.diagnostic('ten quiet HTTP detail reads: '+writes+' write transactions');assert.equal(writes,0);
 s.run('UPDATE requests SET expires_at=? WHERE id=?',h.clock.now,id);
 assert.equal((await read()).result.state,'expired');assert.equal(writes,1);
 assert.equal((await read()).result.state,'expired');assert.equal(writes,1);
 assert.equal(s.get("SELECT count(*) AS n FROM deliveries WHERE request_id=? AND name='relay.expired' AND channel='mcp'",id).n,2);
});
test('new expiry markers use original deadline; startup repairs a missing historic marker and never lengthens retention',t=>{
 const dir=mkdtempSync(join(tmpdir(),'agentknock-retain-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'ledger.sqlite'),cfg=harnessOpts().config,agents=cfg.agents;let now=Date.now();
 let s=new Store(nodeDatabase(file),cfg,()=>now);t.after(()=>s.close());
 const make=()=>{
   const id=s.send(agents.get('alice'),{to:'bob',message:'short',idempotency_key:key()}).request.id;
   const c=s.claimWork(agents.get('bob'),id,key());appendDelta(s,agents.get('bob'),{id,fragment:'hi',idempotency_key:key(),claim_token:c.claim_token});return id;
 };
 const old=make(),other=make(),alive=make();const expected=now+DELTA_RETENTION_MS;
 s.run('UPDATE requests SET expires_at=? WHERE id IN (?,?)',now,old,other);now+=2001;s.expire();
 const purge=id=>s.get('SELECT purge_at FROM delta_cleanup WHERE request_id=?',id)?.purge_at;
 assert.equal(purge(old),expected);assert.equal(purge(other),expected);assert.equal(purge(alive),undefined);
 s.run('DELETE FROM delta_cleanup WHERE request_id=?',old);s.run('UPDATE delta_cleanup SET purge_at=purge_at-500 WHERE request_id=?',other);s.close();s=new Store(nodeDatabase(file),cfg,()=>now);
 assert.equal(purge(old),expected);assert.equal(purge(other),expected-500);assert.equal(purge(alive),undefined);
 now=expected-1;s.cleanupDeltas();assert.equal(s.get('SELECT count(*) AS n FROM stream_deltas WHERE request_id=?',old).n,1);
 now=expected;s.cleanupDeltas();assert.equal(s.get('SELECT count(*) AS n FROM stream_deltas WHERE request_id=?',old).n,0);
});

test('an external writer reservation does not suppress a quiet HTTP detail read in WAL mode',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'agentknock-read-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));
 const file=join(dir,'ledger.sqlite'),h=await launch({dbPath:file});t.after(()=>h.app.close());const s=h.app.store;
 const id=s.send(h.config.agents.get('alice'),{to:'bob',message:'previous commit',idempotency_key:key()}).request.id;
 s.db.exec('PRAGMA busy_timeout=1');const writer=new DatabaseSync(file);
 try{
  writer.exec('BEGIN IMMEDIATE');writer.prepare('UPDATE requests SET message=? WHERE id=?').run('not committed',id);
  const out=await h.http('alice','/v1/requests/'+id);
  t.diagnostic('HTTP while another connection holds a write reservation: '+out.status);
  assert.equal(out.status,200);assert.equal(out.result.message,'previous commit');
 }finally{writer.exec('ROLLBACK');writer.close()}
});

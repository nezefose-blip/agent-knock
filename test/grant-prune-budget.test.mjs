import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {launch,key} from './helpers.mjs';
import {Store} from '../src/store.mjs';
import {nodeDatabase} from '../src/adapters/node-db.mjs';

const globalSweep=sql=>/^DELETE FROM work_claims WHERE created_at<=/.test(sql);
function countSweeps(s){
  const run=s.run.bind(s);let n=0;s.run=(q,...args)=>{if(globalSweep(q))n++;return run(q,...args)};return ()=>n;
}
function twoClaims(s,c,close=true){
  const a=c.agents.get('alice'),b=c.agents.get('bob');
  const id=s.send(a,{to:'bob',message:'two leases',idempotency_key:key()}).request.id;
  const first=s.claimWork(b,id,key());s.releaseWork(b,id,first.claim_token);
  const second=s.claimWork(b,id,key());if(close)s.reply(b,id,'closed',second.claim_token);
  return id;
}
// A retained final generation is intentional. Populate real indexed tables
// without thousands of timers, real deliveries or clock-dependent setup calls.
function history(s,n){
  const cutoff=s.now()-86400000;
  s.tx(()=>{
    s.run(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<?)
      INSERT INTO requests(id,sender,recipient,idem,body_hash,message,root_id,hops,path,state,created_at,expires_at,completed_at,result,receipt_id)
      SELECT 'archive-'||i,'alice','bob','archive-'||i,'synthetic','history','archive-'||i,0,'["alice","bob"]','completed',?,?,?,'done','receipt-'||i FROM seq`,n,cutoff,cutoff+60000,cutoff+1000);
    s.run('INSERT INTO request_order(id,seq) SELECT id,row_number() OVER(ORDER BY id) FROM requests');
    s.run("INSERT INTO work_claims(request_id,generation,claim_key,token,fingerprint,created_at,expires_at) SELECT id,1,'test-only','synthetic','synthetic',?,? FROM requests",cutoff,cutoff+30000);
  });
}
test('ordinary delivery of a fresh request does not sweep retained final grants from unrelated closed requests',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store;history(s,5000);
 const n=countSweeps(s);const a=h.config.agents.get('alice');await h.subscribe('bob');
 const times=[];
 for(let i=0;i<8;i++){
   const id=s.send(a,{to:'bob',message:'ordinary',idempotency_key:key()}).request.id;
   const started=performance.now();await h.app.tick();times.push(performance.now()-started);
   assert.ok(h.deliveries.some(v=>v.value.data?.request_id===id));
 }
 times.sort((a,b)=>a-b);t.diagnostic('8 actual relay ticks / 5,000 retained grants: global sweeps '+n()+', median '+((times[3]+times[4])/2).toFixed(3)+' ms');
 assert.equal(n(),0);assert.equal(s.get('SELECT count(*) AS n FROM work_claims').n,5000);
});
test('future work does not force grant pruning; the due transaction runs once across both delivery lanes',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,start=h.clock.now;await h.subscribe('bob');
 const id=twoClaims(s,h.config),open=twoClaims(s,h.config,false),n=countSweeps(s);
 const rows=id=>s.all('SELECT generation FROM work_claims WHERE request_id=? ORDER BY generation',id).map(r=>r.generation);
 h.clock.now=start+59999;await h.app.tick();assert.deepEqual(rows(id),[1,2]);assert.equal(n(),0);
 h.clock.now++;await h.app.tick();assert.deepEqual(rows(id),[2]);assert.deepEqual(rows(open),[1,2]);assert.equal(n(),1);
});
test('direct maintenance observes a foreign commit without a precheck and retries a rolled-back prune',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'knock-prune-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'ledger.sqlite'),h=await launch({dbPath:file});t.after(()=>h.app.close());const s=h.app.store;
 const other=new Store(nodeDatabase(file),h.config,()=>h.clock.now);t.after(()=>other.close());
 const id=twoClaims(other,h.config);assert.equal(s.grantWake,null);
 h.clock.now+=60000;
 const n=countSweeps(s),prev=s.run.bind(s);let fail=true;
 s.run=(sql,...args)=>{if(fail&&sql.startsWith('DELETE FROM delta_cleanup')){fail=false;throw Error('simulated interrupted retention transaction')}return prev(sql,...args)};
 const generations=()=>s.all('SELECT generation FROM work_claims WHERE request_id=? ORDER BY generation',id).map(x=>x.generation);
 assert.throws(()=>s.cleanupDeltas(),/interrupted/);assert.deepEqual(generations(),[1,2]);assert.equal(n(),1);
 s.cleanupDeltas();assert.deepEqual(generations(),[2]);assert.equal(n(),2);
 s.cleanupDeltas();assert.equal(n(),2);
});

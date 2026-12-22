import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,chmodSync,copyFileSync,readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {nodeDatabase} from '../src/adapters/node-db.mjs';
import {Store} from '../src/store.mjs';
import {configure} from '../src/config.mjs';
const secretMarker='unrelated-private-fixture-body';
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'akn-gates-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const src=join(dir,'before.sqlite'),dst=join(dir,'after.sqlite'),cfg=configure({agents:[{id:'alice',token:'a'.repeat(48),canSendTo:['bob']},{id:'bob',token:'b'.repeat(48)}]});
 const db=nodeDatabase(src),s=new Store(db,cfg),id=s.ledgerId;
 db.close();chmodSync(src,0o600);
 const clone=()=>{copyFileSync(src,dst);chmodSync(dst,0o600)};
 const edit=(file,sql)=>{const db=new DatabaseSync(file);try{db.exec(sql)}finally{db.close()}};
 const run=(mode,...args)=>{const p=spawnSync(process.execPath,['muse/update-check.mjs',mode,id,...args],{encoding:'utf8'});assert.equal(p.signal,null);assert.ok(!p.stdout.includes(secretMarker));assert.ok(!p.stderr.includes(secretMarker));assert.equal(p.stderr,'');return {code:p.status,data:JSON.parse(p.stdout)}};
 return {src,dst,run,clone,edit};
}
test('CLI: identical busy snapshots cannot pass comparison or rehearsal; read-only original stays identical',t=>{
 const {src,dst,run,clone,edit}=fixture(t);
 edit(src,`INSERT INTO requests(id,sender,recipient,idem,body_hash,message,root_id,hops,path,state,created_at,expires_at) VALUES('r','alice','bob','k','h','${secretMarker}','r',1,'["alice","bob"]','pending',1,9999999999999)`);
 const before=readFileSync(src);clone();
 assert.equal(run('inspect',src).code,2);
 assert.equal(run('compare',src,dst).code,2);
 assert.equal(run('rehearse',src,dst+'.new').code,2);
 assert.deepEqual(readFileSync(src),before);
});
test('CLI: unchanged application rows do not hide removal of a unique index',t=>{
 const {src,dst,run,clone,edit}=fixture(t);clone();
 assert.equal(run('compare',src,dst).code,0);
 edit(dst,'DROP INDEX one_lifecycle_delivery');
 assert.equal(run('compare',src,dst).code,2);
});
test('CLI: high-water mark changes on an app table are not dismissed as internal metadata',t=>{
 const {src,dst,run,clone,edit}=fixture(t);clone();
 edit(dst,"INSERT INTO sqlite_sequence(name,seq) VALUES('subscription_recent_overflow',22)");
 assert.equal(run('compare',src,dst).code,2);
});
test('CLI: provider-owned tables and their counters/indexes remain outside comparison',t=>{
 const {src,dst,run,clone,edit}=fixture(t);clone();
 edit(dst,"CREATE TABLE _cf_fixture(seq INTEGER PRIMARY KEY AUTOINCREMENT,data TEXT); CREATE INDEX idx_fixture_managed ON _cf_fixture(data); INSERT INTO _cf_fixture(data) VALUES('provider')");
 assert.equal(run('compare',src,dst).code,0);
});
test('CLI: after a real local claim+reply, a completed lease alone is not live work',t=>{
 const {src,run}=fixture(t);
 const cfg=configure({agents:[{id:'alice',token:'a'.repeat(48),canSendTo:['bob']},{id:'bob',token:'b'.repeat(48)}]});
 const db=nodeDatabase(src),s=new Store(db,cfg),alice=cfg.agents.get('alice'),bob=cfg.agents.get('bob');
 const req=s.send(alice,{to:'bob',message:secretMarker,idempotency_key:'test-task'}).request;
 const l=s.claimWork(bob,req.id,'test-claim',900);
 db.close();const active=run('inspect',src);
 assert.equal(active.code,2);assert.equal(active.data.activeLeases,1);
 const db2=nodeDatabase(src),s2=new Store(db2,cfg);assert.equal(s2.reply(bob,req.id,'ok',l.claim_token).request.state,'completed');db2.close();
 const terminal=run('inspect',src);
 assert.equal(terminal.code,0);assert.equal(terminal.data.activeLeases,0);assert.equal(terminal.data.requests.completed,1);
});

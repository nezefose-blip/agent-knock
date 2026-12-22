import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,chmodSync,copyFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {nodeDatabase} from '../src/adapters/node-db.mjs';
import {Store} from '../src/store.mjs';
import {configure} from '../src/config.mjs';
import {inspect,compare,rehearse} from '../muse/update-check.mjs';
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'akn-update-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'before.sqlite'),db=nodeDatabase(file);
 const s=new Store(db,configure({agents:[{id:'muse',token:'m'.repeat(48),canSendTo:['chatgpt']},{id:'chatgpt',token:'c'.repeat(48)}]}));
 const id=s.ledgerId;db.close();chmodSync(file,0o600);
 return {dir,file,id};
}
test('offline migration rehearsal leaves original bytes intact, compares complete application tables and detects row changes',async t=>{
 const {dir,file,id}=fixture(t), db=new DatabaseSync(file);
 db.exec('DELETE FROM ledger_schema WHERE version=10');db.close();
 const original=readFileSync(file);
 const dest=join(dir,'copy.sqlite');
 assert.equal(inspect(file,id).version,9);
 assert.equal(inspect(file,id).quiet,true);
 assert.equal((await rehearse(file,dest,id)).ok,true);
 assert.deepEqual(readFileSync(file),original);
 assert.equal(inspect(dest,id).version,10);
 const clone=join(dir,'clone.sqlite');copyFileSync(dest,clone);chmodSync(clone,0o600);
 assert.equal(compare(dest,clone,id).ok,true);
 const changed=new DatabaseSync(clone);
 changed.exec('UPDATE ledger_schema SET applied_at=applied_at+1 WHERE version=10');changed.close();
 assert.equal(compare(dest,clone,id).ok,false);
 assert.equal(compare(dest,clone,id,{original:file}).ok,true);
 const changed2=new DatabaseSync(clone);changed2.exec("INSERT INTO sink_pacing VALUES('opaque-endpoint',123)");changed2.close();
 assert.deepEqual(compare(dest,clone,id).changes,[{table:'sink_pacing',kind:'rows_changed',before:0,after:1}]);
 assert.throws(()=>inspect(file,'00000000-0000-0000-0000-000000000000'),/identity/);
 await assert.rejects(rehearse(file,dest,id),/new output/);
});
test('offline check detects pending work, retains the recorded future hold on migration and rejects public backup permissions',async t=>{
 const {dir,file,id}=fixture(t);
 const db=new DatabaseSync(file);
 db.exec("DELETE FROM ledger_schema WHERE version=10; INSERT INTO sink_pacing VALUES('opaque-endpoint',9999999999999)");
 db.prepare("INSERT INTO requests(id,sender,recipient,idem,body_hash,message,root_id,hops,path,state,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run('example','muse','chatgpt','key','hash','private message','example',1,'["muse","chatgpt"]','pending',1,9999999999999);db.close();
 assert.equal(inspect(file,id).quiet,false);
 const report=await rehearse(file,join(dir,'copy.sqlite'),id,1000);
 assert.equal(report.ok,false);
 assert.ok(!report.changes.some(c=>c.table==='sink_pacing'));
 const migrated=new DatabaseSync(join(dir,'copy.sqlite'),{readOnly:true});try{assert.equal(migrated.prepare('SELECT next_at FROM sink_pacing').get().next_at,9999999999999)}finally{migrated.close()}
 assert.ok(!JSON.stringify(report).includes('opaque-endpoint'));
 chmodSync(file,0o644);assert.throws(()=>inspect(file,id),/private/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,copyFileSync,readFileSync,chmodSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {nodeDatabase} from '../src/adapters/node-db.mjs';
import {Store} from '../src/store.mjs';
import {configure} from '../src/config.mjs';
import {appendUpdate} from '../src/conversation.mjs';
const marker='only-in-synthetic-export';
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'knock-fk-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'a.sqlite'),second=join(dir,'b.sqlite'),out=join(dir,'rehearsed.sqlite');
 const cfg=configure({agents:[{id:'alice',token:'a'.repeat(48),canSendTo:['bob']},{id:'bob',token:'b'.repeat(48)}]});
 const store=new Store(nodeDatabase(file),cfg),id=store.ledgerId,a=cfg.agents.get('alice'),b=cfg.agents.get('bob');
 const task=store.send(a,{to:'bob',message:marker,idempotency_key:'task'}).request.id;
 const q=appendUpdate(store,b,{id:task,kind:'question',message:'Q',idempotency_key:'q'}).update.id;
 const ans=appendUpdate(store,a,{id:task,kind:'answer',question_id:q,message:marker,idempotency_key:'a'}).update.id;
 store.reply(b,task,'done');store.close();chmodSync(file,0o600);
 const clone=()=>{copyFileSync(file,second);chmodSync(second,0o600)};
 // Model an incomplete historical import, never a running app or a real export.
 const adjust=(path,fn)=>{const db=new DatabaseSync(path,{enableForeignKeyConstraints:false});try{return fn(db)}finally{db.close()}};
 const audit=path=>{const db=new DatabaseSync(pathToFileURL(path).href+'?immutable=1',{readOnly:true});try{return {quick:db.prepare('PRAGMA quick_check').get().quick_check,errors:db.prepare('PRAGMA foreign_key_check').all().length}}finally{db.close()}};
 const run=(mode,...files)=>{const p=spawnSync(process.execPath,['muse/update-check.mjs',mode,id,...files],{encoding:'utf8'});
  assert.equal(p.signal,null);assert.ok(!(p.stdout+p.stderr).includes(marker));return {code:p.status,stdout:p.stdout,stderr:p.stderr}};
 return {dir,file,second,out,task,q,ans,clone,adjust,audit,run};
}
test('offline inspect, compare of twins, and rehearsal do not approve a structurally sound export with an answer referring to a missing question',t=>{
 const f=fixture(t);f.adjust(f.file,d=>d.prepare('UPDATE conversation_updates SET question_id=? WHERE id=?').run('absent-from-import',f.ans));f.clone();
 assert.deepEqual(f.audit(f.file),{quick:'ok',errors:1});const original=readFileSync(f.file);
 const rs=[f.run('inspect',f.file),f.run('compare',f.file,f.second),f.run('rehearse',f.file,f.out)];
 t.diagnostic('quick_check=ok; inspect/compare/rehearse exit='+rs.map(x=>x.code).join('/')+'; new rehearsal file='+existsSync(f.out));
 assert.deepEqual(rs.map(x=>x.code),[1,1,1]);assert.ok(rs.every(x=>x.stdout===''&&/update check failed/.test(x.stderr)));
 assert.equal(existsSync(f.out),false);assert.deepEqual(readFileSync(f.file),original);assert.deepEqual(readFileSync(f.second),original);
});
test('after and optional original inputs each receive the same read-only preflight; no private row or table name is emitted',t=>{
 const f=fixture(t);f.clone();
 f.adjust(f.second,d=>d.prepare('UPDATE conversation_updates SET request_id=? WHERE id=?').run('missing-task',f.ans));
 const broken=readFileSync(f.second);
 const post=f.run('compare',f.file,f.second);assert.equal(post.code,1);assert.equal(post.stdout,'');assert.ok(!post.stderr.includes('conversation_updates'));
 // A genuine older schema prefix is permitted in the optional old export.
 // Only the private synthetic old export also contains the broken reference.
 f.adjust(f.second,d=>d.exec('DELETE FROM ledger_schema WHERE version=10'));const oldBytes=readFileSync(f.second);
 const orig=f.run('compare',f.file,f.file,f.second);assert.equal(orig.code,1);assert.equal(orig.stdout,'');assert.ok(!orig.stderr.includes('missing-task'));
 assert.deepEqual(readFileSync(f.second),oldBytes);assert.notDeepEqual(broken,oldBytes);
});
test('scope: runtime-owned source and valid answer, nullable parent and receipt pass, even with unrelated provider-internal rows outside the application ownership check',t=>{
 const f=fixture(t);
 f.adjust(f.file,d=>d.exec(`CREATE TABLE _cf_parent(id INTEGER PRIMARY KEY); CREATE TABLE _cf_child(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES _cf_parent(id)); INSERT INTO _cf_child VALUES(1,99)`));
 f.clone();const orig=readFileSync(f.file);
 assert.deepEqual(f.audit(f.file),{quick:'ok',errors:1});const ins=f.run('inspect',f.file);assert.equal(ins.code,0);assert.equal(JSON.parse(ins.stdout).quiet,true);
 const comp=f.run('compare',f.file,f.second);assert.equal(comp.code,0);assert.deepEqual(JSON.parse(comp.stdout).changes,[]);
 const reh=f.run('rehearse',f.file,f.out);assert.equal(reh.code,0);assert.equal(JSON.parse(reh.stdout).ok,true);assert.deepEqual(readFileSync(f.file),orig);
});

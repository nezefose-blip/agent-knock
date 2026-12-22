import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,writeFileSync,existsSync,rmSync,chmodSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {spawnSync,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {configure} from '../src/config.mjs';
import {Store} from '../src/store.mjs';
import {nodeDatabase} from '../src/adapters/node-db.mjs';
import {createRelay} from '../src/server.mjs';
import {RelayClient} from '../src/client.mjs';
import {key} from './helpers.mjs';
const fixture=fileURLToPath(new URL('./fixtures/v15-source.tar.gz',import.meta.url)),main=fileURLToPath(new URL('../src/main.mjs',import.meta.url));
function env(t){const dir=mkdtempSync(join(tmpdir(),'knock-boot-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return{dir,raw:{agents:[{id:'alice',token:key(),canSendTo:['bob']},{id:'bob',token:key(),canSendTo:['alice']}]}}}
function cli(dir,raw,file){
 const conf=join(dir,'synthetic-config.json');writeFileSync(conf,JSON.stringify(raw),{mode:0o600});
 return spawnSync(process.execPath,[main],{cwd:dir,env:{...process.env,AGENT_KNOCK_CONFIG:conf,AGENT_KNOCK_DB:file,HOST:'127.0.0.1',PORT:'0'},timeout:1800,encoding:'utf8'});
}
function inspect(file,fn){const db=new DatabaseSync(file,{readOnly:true});try{return fn(db)}finally{db.close()}}
const schema=db=>db.prepare('SELECT max(version) AS v FROM ledger_schema').get().v;
async function old(t){const {dir,raw}=env(t),file=join(dir,'台帳 #?%.sqlite');
 execFileSync('tar',['-xzf',fixture,'-C',dir,'src']);
 const {Store:S}=await import(pathToFileURL(join(dir,'src/store.mjs')));
 const {nodeDatabase}=await import(pathToFileURL(join(dir,'src/adapters/node-db.mjs')));
 const {configure:prior}=await import(pathToFileURL(join(dir,'src/config.mjs')));
 const config=prior(raw),s=new S(nodeDatabase(file),config),a=config.agents.get('alice'),b=config.agents.get('bob');
 const id=s.send(a,{to:'bob',message:'fixture only',idempotency_key:'pinned-fixture'}).request.id,receipt=s.reply(b,id,'OK').request.receipt_id,ledger=s.ledgerId;
 const hold=s.now()+1800000;s.run("INSERT INTO sink_pacing VALUES('local-fixture',?)",hold);s.close();
 // Prefer an unambiguous standalone, checkpointed copy; a legitimate private operator may use DELETE mode before the relay starts.
 const db=new DatabaseSync(file);db.exec('PRAGMA journal_mode=DELETE');db.close();chmodSync(file,0o640);
 assert.equal(inspect(file,schema),9);
 return{dir,raw,file,id,receipt,ledger,hold};
}
test('wrong pin on an exact v0.15 ledger cannot migrate the other installation just by starting Node',async t=>{
 const x=await old(t),bytes=readFileSync(x.file),mode=statSync(x.file).mode&0o777;
 const child=cli(x.dir,{...x.raw,expectedLedgerId:randomUUID()},x.file);assert.equal(child.status,1);assert.match(child.stderr,/Ledger identity mismatch/);
 const now=inspect(x.file,d=>[schema(d),d.prepare('SELECT next_at FROM sink_pacing').get().next_at,d.prepare('PRAGMA journal_mode').get().journal_mode]);t.diagnostic('after wrong-pin startup: schema='+now[0]+', pacing unchanged='+(now[1]===x.hold)+', journal='+now[2]+', original bytes unchanged='+bytes.equals(readFileSync(x.file)));
 assert.equal(now[0],9);assert.equal(now[1],x.hold);assert.equal(now[2],'delete');assert.equal(bytes.equals(readFileSync(x.file)),true);assert.equal(statSync(x.file).mode&0o777,mode);
});
test('missing pinned file and missing parent never create a new installation',t=>{
 const {dir,raw}=env(t),pinned={...raw,expectedLedgerId:randomUUID()};
 for(const f of [join(dir,'missing #%.sqlite'),join(dir,'not-here','relay.sqlite')]){const r=cli(dir,pinned,f);assert.equal(r.status,1);assert.match(r.stderr,/pinned database|Ledger identity mismatch/);t.diagnostic('missing target created: '+existsSync(f));assert.equal(existsSync(f),false)}
 assert.equal(existsSync(join(dir,'not-here')),false);
});
test('unknown future schema is rejected before common tables, file attributes or application records are changed',t=>{
 const {dir,raw}=env(t),f=join(dir,'future.sqlite'),db=new DatabaseSync(f);
 db.exec("CREATE TABLE ledger_schema(version INTEGER PRIMARY KEY,applied_at INTEGER,ledger_id TEXT);CREATE TABLE future_record(value TEXT);INSERT INTO future_record VALUES('example')");db.prepare('INSERT INTO ledger_schema VALUES(999,0,?)').run(randomUUID());db.close();
 chmodSync(f,0o640);const bytes=readFileSync(f),r=cli(dir,raw,f);assert.equal(r.status,1);assert.match(r.stderr,/Unsupported ledger schema/);
 const tables=inspect(f,d=>d.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get().n);t.diagnostic('future schema tables following refusal: '+tables);assert.equal(tables,2);assert.equal(bytes.equals(readFileSync(f)),true);assert.equal(statSync(f).mode&0o777,0o640);
});
test('pin validates the entire ledger identity history, not only the newest row',async t=>{
 const x=await old(t),db=new DatabaseSync(x.file);db.prepare('UPDATE ledger_schema SET ledger_id=? WHERE version=1').run(randomUUID());db.close();
 const bytes=readFileSync(x.file),r=cli(x.dir,{...x.raw,expectedLedgerId:x.ledger},x.file);assert.equal(r.status,1);assert.match(r.stderr,/Ledger identity mismatch/);assert.equal(bytes.equals(readFileSync(x.file)),true);assert.equal(inspect(x.file,schema),9);
});
test('valid pinned upgrade still migrates exact v0.15, preserves receipt and ID, and accepts new requests after restart',async t=>{
 const x=await old(t),config=configure({...x.raw,expectedLedgerId:x.ledger});
 for(let n=0;n<2;n++){const h=createRelay({config,dbPath:x.file,interval:0});try{
   await new Promise(r=>h.server.listen(0,'127.0.0.1',r));const sdk=new RelayClient({url:'http://127.0.0.1:'+h.server.address().port,token:x.raw.agents[0].token});
   assert.equal((await sdk.status()).ledger_id,x.ledger);assert.equal((await sdk.get(x.id)).receipt_id,x.receipt);
   assert.equal(h.store.get("SELECT next_at FROM sink_pacing WHERE endpoint='local-fixture'").next_at,x.hold);
   assert.equal(h.store.get('SELECT max(version) AS v FROM ledger_schema').v,10);assert.equal(h.store.get('PRAGMA journal_mode').journal_mode,'wal');
   const p=await sdk.send({to:'bob',message:'post-upgrade',idempotency_key:'after-upgrade'});assert.equal(p.duplicate,n===1);
 }finally{await h.close()}}
});
test('actual Worker object constructor performs only reads on a mismatched pin (simulated DO storage)',async t=>{
 const {registerHooks}=await import('node:module');const hooks=registerHooks({resolve(name,parent,next){return name==='cloudflare:workers'?{url:'data:text/javascript,export class DurableObject {}',shortCircuit:true}:next(name,parent)}});
 let RelayLedger;try{({RelayLedger}=await import('../src/worker.mjs'))}finally{hooks.deregister()}
 const {raw}=env(t),expected=randomUUID(),other=randomUUID(),executed=[];
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec('CREATE TABLE ledger_schema(version INTEGER PRIMARY KEY,applied_at INTEGER,ledger_id TEXT)');db.prepare('INSERT INTO ledger_schema VALUES(9,0,?)').run(other);
 const storage={sql:{exec(q,...args){executed.push(q.trim().split(/\s+/)[0].toUpperCase());const rows=db.prepare(q).all(...args);return{toArray:()=>rows,one:()=>rows[0]}}},transactionSync(fn){executed.push('TRANSACTION');return fn()}};
 assert.throws(()=>new RelayLedger({storage,waitUntil(){throw Error('no reconciliation should be scheduled')}},{AGENT_KNOCK_CONFIG:JSON.stringify({...raw,expectedLedgerId:expected})}),/Ledger identity mismatch/);
 assert.ok(executed.length);assert.ok(executed.every(q=>q==='SELECT'));assert.equal(schema(db),9);
});
test('an identity change between preflight and the migration transaction never creates a common table',t=>{
 const {dir,raw}=env(t),f=join(dir,'recheck.sqlite'),expected=randomUUID(),db=nodeDatabase(f);
 db.exec('CREATE TABLE ledger_schema(version INTEGER PRIMARY KEY,applied_at INTEGER,ledger_id TEXT)');db.run('INSERT INTO ledger_schema VALUES(9,0,?)',expected);
 const tx=db.tx;db.tx=fn=>{db.run('UPDATE ledger_schema SET ledger_id=?',randomUUID());return tx(fn)};
 assert.throws(()=>new Store(db,configure({...raw,expectedLedgerId:expected})),/Ledger identity mismatch/);
 assert.equal(inspect(f,d=>d.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get().n),1);
});
test('failed migration rolls back common bootstrap DDL, not just the migration entries',t=>{
 const {dir,raw}=env(t),f=join(dir,'incomplete.sqlite'),expected=randomUUID(),db=nodeDatabase(f);
 db.exec('CREATE TABLE ledger_schema(version INTEGER PRIMARY KEY,applied_at INTEGER,ledger_id TEXT)');db.run('INSERT INTO ledger_schema VALUES(9,0,?)',expected);
 assert.throws(()=>new Store(db,configure({...raw,expectedLedgerId:expected})),/acceptance_seq/);
 assert.deepEqual(inspect(f,d=>d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x=>x.name)),['ledger_schema']);
 assert.equal(inspect(f,schema),9);
});
test('pinned Node startup accepts exact archived v0.8–v0.15 layouts while preserving saved work',async t=>{
 for(const era of ['08','09','10','11','12','13','15']){
   const {dir,raw}=env(t),f=join(dir,'ledger.sqlite'),archive=fileURLToPath(new URL('./fixtures/v'+era+'-source.tar.gz',import.meta.url));execFileSync('tar',['-xzf',archive,'-C',dir,'src']);
   const prior=await import(pathToFileURL(join(dir,'src/store.mjs'))),oldDb=await import(pathToFileURL(join(dir,'src/adapters/node-db.mjs'))),oldCfg=await import(pathToFileURL(join(dir,'src/config.mjs')));
   const oc=oldCfg.configure(raw);const s=new prior.Store(oldDb.nodeDatabase(f),oc);const id=s.send(oc.agents.get('alice'),{to:'bob',message:'legacy',idempotency_key:'stable'}).request.id;
   const receipt=s.reply(oc.agents.get('bob'),id,'exact receipt').request.receipt_id,expected=s.ledgerId;
   const pending=s.send(oc.agents.get('alice'),{to:'bob',message:'pending work',idempotency_key:'pending-key'}).request.id;
   const event=s.view(oc.agents.get('alice'),pending).notification.requested.id,grant=s.claimWork(oc.agents.get('bob'),pending,'working-lease',900);
   const oldSchema=s.get('SELECT max(version) AS v FROM ledger_schema').v;s.close();
   const h=createRelay({config:configure({...raw,expectedLedgerId:expected}),dbPath:pathToFileURL(f),interval:0});try{
     assert.equal(h.store.ledgerId,expected);assert.equal(h.store.get('SELECT max(version) AS n FROM ledger_schema').n,10);assert.equal(h.store.raw(id).receipt_id,receipt);assert.equal(h.store.raw(id).result,'exact receipt');assert.equal(h.store.raw(id).state,'completed');
     assert.equal(h.store.view(h.store.cfg.agents.get('alice'),pending).notification.requested.id,event);
     const resumed=h.store.reply(h.store.cfg.agents.get('bob'),pending,'finished after restart',grant.claim_token);assert.equal(resumed.request.state,'completed');
   }finally{await h.close()}
   t.diagnostic('archived v0.'+Number(era)+' schema '+oldSchema+' -> 10; original ledger ID and receipt retained');
 }
});

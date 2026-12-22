// Offline only. Do not start a Worker/server or send any callback from a copy.
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { statSync, lstatSync, existsSync, chmodSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { nodeDatabase } from '../src/adapters/node-db.mjs';
import { migrate, SCHEMA_VERSION } from '../src/schema.mjs';

const quote = s => '"' + s.replaceAll('"','""') + '"';
const hash = s => createHash('sha256').update(s).digest('hex');
const json = x => JSON.stringify(x, (_, v) => typeof v === 'bigint' ? {integer:String(v)} : v instanceof Uint8Array ? {blob:Buffer.from(v).toString('base64')} : v);
function secureFile(file) {
  const p=resolve(file), st=lstatSync(p);
  if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o077)||(statSync(dirname(p)).mode&0o077)||realpathSync(p)!==p)
    throw Error('Use a regular private 0600 file in a private 0700 directory, no symlinks');
  for(const suffix of ['-wal','-shm','-journal']) if(existsSync(p+suffix))throw Error('Use a consistent standalone SQLite export, not an active database');
  return p;
}
function open(file){
  const db=new DatabaseSync(pathToFileURL(secureFile(file)).href+"?immutable=1",{readOnly:true});
  try{
    if(db.prepare('PRAGMA quick_check').all().some(r=>Object.values(r)[0]!=='ok'))throw Error('Invalid SQLite export');
    // quick_check verifies SQLite storage, not declared FK relationships.
    // Even two byte-identical exports can share the same missing parent.
    // Check only application-owned child tables; provider internals remain
    // outside our contract. Return no violating table, row ID or body.
    const broken=db.prepare('SELECT 1 FROM pragma_foreign_key_check(?) LIMIT 1');
    for(const table of tables(db))if(broken.get(table))throw Error('Invalid SQLite export: application foreign-key reference is missing');
    return db;
  }catch(e){db.close();throw e}
}
function read(db,sql){const st=db.prepare(sql);st.setReadBigInts(true);return st.all()}
function metadata(db,expected){
  const schema=read(db,'SELECT version,ledger_id FROM ledger_schema ORDER BY version');
  if(!schema.length||schema.some(r=>r.ledger_id!==expected))throw Error('Ledger identity mismatch');
  return {schema:schema.map(r=>Number(r.version)),version:Number(schema.at(-1).version)};
}
const tables=db=>read(db,"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(r=>r.name).filter(n=>!n.startsWith('sqlite_')&&!n.startsWith('_cf_'));
function describe(db,table,columns){
  const cols=columns??read(db,'PRAGMA table_info('+quote(table)+')').map(r=>r.name);
  const st=db.prepare('SELECT '+cols.map(quote).join(',')+' FROM '+quote(table));
  st.setReadBigInts(true);
  // Keep only fixed-size fingerprints in JS, not every private record body.
  const hashes=[];
  for(const r of st.iterate())hashes.push(hash(json(cols.map(c=>r[c]))));
  const h=createHash('sha256');
  for(const v of hashes.sort())h.update(v);
  return {cols,count:hashes.length,digest:h.digest('hex')};
}
function counts(db,table){
  return Object.fromEntries(read(db,'SELECT state,count(*) AS n FROM '+quote(table)+' GROUP BY state').map(r=>[r.state,Number(r.n)]));
}
function quietState(db,now){
  const requests=counts(db,'requests'),deliveries=counts(db,'deliveries');
  // Successful replies fence all generations immediately. Keep cancelled /
  // expired cases conservative: their last claimant can still record late evidence.
  const activeLeases=Number(db.prepare(`SELECT count(*) AS n FROM work_claims c
    JOIN requests r ON r.id=c.request_id WHERE c.expires_at>? AND r.state!='completed'
    AND c.generation=(SELECT max(generation) FROM work_claims WHERE request_id=r.id)`).get(now).n);
  return {requests,deliveries,activeLeases,quiet:!((requests.pending??0)+(requests.acknowledged??0)+(deliveries.pending??0)+(deliveries.sending??0)+activeLeases)};
}
export function inspect(file,expected,now=Date.now()){
  const db=open(file);
  try{return {...metadata(db,expected),...quietState(db,now)}}finally{db.close()}
}
// Compare the stored application definitions conservatively (including partial
// index predicates). Do not return definitions, which can contain literals.
function appDefinitions(db){
  return read(db,'SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name')
    .filter(r=>![r.name,r.tbl_name].some(n=>/^(sqlite_|_cf_)/i.test(n)));
}
function appSequences(db,appTables){
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get())return [];
  return read(db,'SELECT name,seq FROM sqlite_sequence ORDER BY name,seq').filter(r=>appTables.has(r.name));
}
export function compare(before,after,expected,{migration=false,original,now=Date.now()}={}){
  const a=open(before);let b,base;
  try{
    b=open(after);
    const x=metadata(a,expected),y=metadata(b,expected);
    const at=tables(a),bt=tables(b),changes=[],shape=[];
    const quiet={before:quietState(a,now).quiet,after:quietState(b,now).quiet};
    // In a true version-changing rehearsal, DDL changes are expected; the
    // rehearsed result is then the exact DDL reference for the post-update export.
    if(!migration||x.version===y.version){
      if(json(appDefinitions(a))!==json(appDefinitions(b)))changes.push({kind:'application_schema_changed'});
      if(json(appSequences(a,new Set(at)))!==json(appSequences(b,new Set(bt))))changes.push({kind:'autoincrement_changed'});
    }
    for(const table of new Set([...at,...bt])){
      if(table==='ledger_schema')continue;
      if(!at.includes(table)){const d=describe(b,table);shape.push({table,kind:'added_table'});if(!migration||d.count)changes.push({table,kind:'added_table',after:d.count});continue}
      if(!bt.includes(table)){changes.push({table,kind:'removed_table'});continue}
      const aa=describe(a,table),bbCols=read(b,'PRAGMA table_info('+quote(table)+')').map(r=>r.name);
      if(json(aa.cols)!==json(bbCols)){
        shape.push({table,kind:'columns_changed'});
        if(!migration||aa.cols.some(c=>!bbCols.includes(c))){changes.push({table,kind:'columns_changed'});continue}
      }
      const projected=describe(b,table,aa.cols);
      if(aa.digest!==projected.digest||aa.count!==projected.count)changes.push({table,kind:'rows_changed',before:aa.count,after:projected.count});
    }
    const schemaOK=migration?y.version===SCHEMA_VERSION&&x.schema.every((v,i)=>y.schema[i]===v):json(x.schema)===json(y.schema);
    // Existing schema rows must retain their applied_at; independent rehearsals
    // may differ only on the timestamp of newly applied schema rows.
    const historic=read(a,'SELECT version,applied_at,ledger_id FROM ledger_schema ORDER BY version');
    const actual=read(b,'SELECT version,applied_at,ledger_id FROM ledger_schema ORDER BY version');
    let historyOK=migration?json(historic)===json(actual.slice(0,historic.length)):json(historic)===json(actual);
    if(original&&!migration){
      base=open(original);const prior=metadata(base,expected);quiet.original=quietState(base,now).quiet;
      const old=read(base,'SELECT version,applied_at,ledger_id FROM ledger_schema ORDER BY version');
      historyOK=prior.version<x.version&&json(old)===json(historic.slice(0,old.length))&&json(old)===json(actual.slice(0,old.length));
    }
    return {ok:schemaOK&&historyOK&&!changes.length&&Object.values(quiet).every(Boolean),from:x.version,to:y.version,quiet,changes,shape};
  }finally{a.close();b?.close();base?.close()}
}
export async function rehearse(source,dest,expected,now=Date.now()){
  const src=open(source);const out=resolve(dest);
  try{
    metadata(src,expected);
    if(existsSync(out)||realpathSync(dirname(out))!==dirname(out)||(statSync(dirname(out)).mode&0o077))throw Error('Choose a new output in a private directory');
    process.umask(0o077);
    await backup(src,out);chmodSync(out,0o600);
  }finally{src.close()}
  const db=nodeDatabase(out);
  try{if(migrate(db,now)!==expected)throw Error('Ledger identity changed')}finally{db.close()}
  return compare(source,out,expected,{migration:true,now});
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const [mode,expected,source,dest,original,...extra]=process.argv.slice(2);
    if(extra.length||!(/^[0-9a-f-]{36}$/i.test(expected??''))||!source)throw Error('Invalid ledger ID or input');
    let report;
    if(mode==='inspect'&&!dest&&!original)report=inspect(source,expected);
    else if(mode==='rehearse'&&dest&&!original)report=await rehearse(source,dest,expected);
    else if(mode==='compare'&&dest)report=compare(source,dest,expected,{original});
    else throw Error('Usage: inspect LEDGER EXPORT | rehearse LEDGER EXPORT NEW_COPY | compare LEDGER BEFORE AFTER [ORIGINAL_EXPORT]');
    console.log(JSON.stringify(report,null,2));
    if(report.ok===false||report.quiet===false)process.exitCode=2;
  }catch{console.error('Offline update check failed; inspect private inputs and schema locally (no database details emitted).');process.exitCode=1}
}

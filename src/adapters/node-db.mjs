import { DatabaseSync } from 'node:sqlite';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

export function nodeDatabase(file,{mustExist=false,beforeWrite}={}) {
  // A wrong path must not create an empty installation. Encode literal ?/#/%
  // in filesystem names rather than interpreting them as SQLite URI options.
  let name=file;
  if(mustExist&&file!==':memory:'){
    const u=pathToFileURL(resolve(file instanceof URL?fileURLToPath(file):file));u.searchParams.set('mode','rw');name=u.href;
  }
  let db;
  try{db=new DatabaseSync(name)}catch(e){
    if(mustExist&&e.errcode===14)throw Error('Configured pinned database cannot be opened; no new database created',{cause:e});
    throw e;
  }
  // Connection-local only. Changing journal mode is a persistent operation;
  // delay that and any permission adjustment until identity/schema checks pass.
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const otherVersion=db.prepare('PRAGMA data_version');
  return {
    // Changes from other connections (not this one); used only to invalidate
    // the derived maintenance deadline. SQLite remains the source of truth.
    beginUse(){beforeWrite?.();db.exec('PRAGMA journal_mode=WAL')},
    otherCommitVersion: () => otherVersion.get().data_version,
    exec: sql => db.exec(sql),
    get: (sql,...args) => db.prepare(sql).get(...args),
    all: (sql,...args) => db.prepare(sql).all(...args),
    run: (sql,...args) => db.prepare(sql).run(...args),
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    close: () => {if(db.isOpen)db.close()}
  };
}

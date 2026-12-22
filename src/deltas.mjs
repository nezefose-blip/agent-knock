import { requireThat, key, fields } from './errors.mjs';
import { RESULT_LIMIT } from './conversation.mjs';

export const DELTA_RETENTION_MS = 86400000;
export const DELTA_CHUNK_LIMIT = 4096;
export const deltaSchema = `
  CREATE TABLE IF NOT EXISTS stream_deltas(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL REFERENCES requests(id),
    generation INTEGER NOT NULL,
    idem TEXT NOT NULL,
    fragment TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(request_id,generation,idem)
  );
  CREATE INDEX IF NOT EXISTS deltas_request ON stream_deltas(request_id,seq);
  CREATE TABLE IF NOT EXISTS delta_cleanup(
    request_id TEXT PRIMARY KEY REFERENCES requests(id),
    purge_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS delta_purge ON delta_cleanup(purge_at);
`;
const safe = ({idem,bytes,local_seq,...row}) => ({...row,seq:local_seq??row.seq,bytes,created_at:new Date(row.created_at).toISOString()});

export function readDeltas(store,agent,id,after=0,limit=64){
  store.visible(agent,id,true);
  requireThat(Number.isSafeInteger(after)&&after>=0,'invalid_arguments','Invalid delta cursor');
  requireThat(Number.isInteger(limit)&&limit>=1&&limit<=64,'invalid_arguments','Invalid delta page limit');
  after=Math.min(after,(store.get('SELECT last_seq AS n FROM delta_cursors WHERE request_id=?',id)?.n??0));
  const rows=store.all('SELECT * FROM stream_deltas WHERE request_id=? AND local_seq>? ORDER BY local_seq LIMIT ?',id,after,limit+1);
  const deltas=rows.slice(0,limit).map(safe);
  return {deltas,next_delta_seq:deltas.at(-1)?.seq??after,delta_has_more:rows.length>limit};
}
// A bounded hint, not a quota authority. Successful appends advance the
// durable high-water mark in the same transaction. Replacing a lease clears
// its draft and changes generation; retention purge is terminal-only. Validate
// both markers under the write transaction before using any remembered total.
// On eviction/restart or a second connection's append, rebuild from SQL.
const draftBudgets=new WeakMap();
const HOT_DRAFTS=32;
function rememberBudget(store,id,values){
  let entries=draftBudgets.get(store);
  if(!entries){entries=new Map();draftBudgets.set(store,entries)}
  entries.delete(id);entries.set(id,values);
  if(entries.size>HOT_DRAFTS)entries.delete(entries.keys().next().value);
}

export function appendDelta(store,agent,input){
  fields(input,['id','fragment','idempotency_key','claim_token']);
  const id=key(input.id),idem=key(input.idempotency_key,'idempotency key'),fragment=input.fragment;
  const bytes=typeof fragment==='string'?Buffer.byteLength(fragment,'utf8'):0;
  // Whitespace-only deltas are valid; reject broken Unicode rather than normalizing it.
  requireThat(typeof fragment==='string'&&fragment.isWellFormed()&&bytes>0&&bytes<=DELTA_CHUNK_LIMIT,'invalid_arguments','Delta must be 1–4096 UTF-8 bytes');
  return store.tx(()=>{
    const r=store.visible(agent,id,true);
    requireThat(r.recipient===agent.id,'forbidden','Only the recipient can append stream deltas',403);
    requireThat(['pending','acknowledged'].includes(r.state),'request_closed','Request is closed',409);
    const claim=store.currentWorkClaim(id);
    requireThat(claim&&typeof input.claim_token==='string','claim_required','Stream deltas require an active work lease',409);
    store.validateWorkClaim(agent,r,input.claim_token,claim);
    requireThat(store.cfg.agents.get(r.sender)?.canSendTo.includes(r.recipient),'forbidden','Peer authorization was revoked',403);
    const generation=claim.generation;
    const previous=store.get('SELECT * FROM stream_deltas WHERE request_id=? AND generation=? AND idem=?',id,generation,idem);
    if(previous){
      requireThat(previous.fragment===fragment,'idempotency_conflict','Delta key reused with different text',409);
      return {delta:safe(previous),duplicate:true};
    }
    const last=store.get('SELECT last_seq FROM delta_cursors WHERE request_id=?',id)?.last_seq??0;
    const hint=draftBudgets.get(store)?.get(id);
    const total=hint?.generation===generation&&hint.last===last?hint:
      store.get('SELECT coalesce(sum(bytes),0) AS bytes,count(*) AS n FROM stream_deltas WHERE request_id=?',id);
    requireThat(total.bytes+bytes<=RESULT_LIMIT&&total.n<2048,'delta_limit','Partial output budget exhausted (128 KiB / 2048 fragments per current claim generation)',409);
    const cursor=last+1;
    store.run('INSERT INTO delta_cursors VALUES(?,?) ON CONFLICT(request_id) DO UPDATE SET last_seq=excluded.last_seq',id,cursor);
    store.run('INSERT INTO stream_deltas(request_id,generation,idem,fragment,bytes,created_at,local_seq) VALUES(?,?,?,?,?,?,?)',id,generation,idem,fragment,bytes,store.now(),cursor);
    const row=store.get('SELECT * FROM stream_deltas WHERE request_id=? AND generation=? AND idem=?',id,generation,idem);
    store.afterCommit(()=>rememberBudget(store,id,{generation,last:cursor,n:total.n+1,bytes:total.bytes+bytes}));
    store.notify(id);
    if(total.n===0)store.queued(); // arm cleanup once for this task, not for every fragment
    return {delta:safe(row),duplicate:false};
  });
}

import { randomUUID } from 'node:crypto';
import { readDeltas } from './deltas.mjs';
import { requireThat, key, text, fields } from './errors.mjs';

export const UPDATE_EVENT = 'relay.updated';
export const MESSAGE_LIMIT = 65536;
export const RESULT_LIMIT = 131072;
const OPEN = ['pending', 'acknowledged'];

export const conversationSchema = `
  CREATE TABLE IF NOT EXISTS conversation_updates(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    request_id TEXT NOT NULL REFERENCES requests(id),
    actor TEXT NOT NULL,
    idem TEXT NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    question_id TEXT REFERENCES conversation_updates(id),
    created_at INTEGER NOT NULL,
    UNIQUE(request_id,actor,idem)
  );
  CREATE INDEX IF NOT EXISTS updates_by_request ON conversation_updates(request_id,seq);
  CREATE UNIQUE INDEX IF NOT EXISTS one_answer ON conversation_updates(question_id) WHERE kind='answer';
`;

function publicUpdate(row) {
  const { idem, delivery_id, delivery_state, attempts, http_status, error, sink_id, sink_state,sink_attempts,sink_http_status,sink_error,upstream_receipt_id,replay_epoch,sink_accepted_at,local_seq, ...safe } = row;
  if(local_seq!==undefined)safe.seq=local_seq;
  return { ...safe, created_at: new Date(row.created_at).toISOString(), notification:delivery_state?{id:delivery_id,state:delivery_state,attempts,http_status,error}:null,...(sink_state?{sink_notification:{id:sink_id,state:sink_state,attempts:sink_attempts,http_status:sink_http_status,error:sink_error,upstream_receipt_id,replay_epoch,accepted_at:sink_accepted_at==null?null:new Date(sink_accepted_at).toISOString()}}:{}) };
}

export function readUpdates(store, agent, id, after = 0, limit = 64) {
  store.visible(agent, id,true);
  requireThat(Number.isSafeInteger(after) && after >= 0, 'invalid_arguments', 'Invalid after_seq');
  requireThat(Number.isInteger(limit) && limit >= 1 && limit <= 64, 'invalid_arguments', 'Limit must be 1–64');
  // Conversation rows are append-only; public cursors are local ranks rather
  // than the interleaved SQLite sequence. Slice this request before fetching
  // notification detail. Total and rows share one snapshot, even on an empty
  // page or while another connection is appending; totals need no text.
  const rows=store.all(`WITH page AS MATERIALIZED (
    SELECT seq,id,request_id,actor,kind,message,question_id,created_at
    FROM conversation_updates WHERE request_id=? ORDER BY seq LIMIT ? OFFSET ?
  ), total AS (SELECT count(*) AS n FROM conversation_updates WHERE request_id=?)
  SELECT u.*,total.n AS total_updates,
    d.id AS delivery_id,d.state AS delivery_state,d.attempts,d.http_status,d.error,
    s.id AS sink_id,s.state AS sink_state,s.attempts AS sink_attempts,s.http_status AS sink_http_status,
    s.error AS sink_error,s.upstream_receipt_id,s.replay_epoch,s.accepted_at AS sink_accepted_at
  FROM total LEFT JOIN page u ON 1 LEFT JOIN deliveries d ON d.update_id=u.id
  LEFT JOIN deliveries s ON s.sink_update_id=u.id ORDER BY u.seq`,id,limit,after,id);
  const total=rows[0].total_updates;
  const updates=rows[0].id===null?[]:rows.map(({total_updates,...r},i)=>publicUpdate({...r,local_seq:after+i+1}));
  const next=updates.at(-1)?.seq??Math.min(after,total);
  return {updates,next_seq:next,has_more:next<total};
}

export function appendUpdate(store, agent, input) {
  fields(input, ['id', 'kind', 'message', 'idempotency_key', 'question_id', 'claim_token']);
  const id = key(input.id), idem = key(input.idempotency_key, 'idempotency key');
  const kind = input.kind, message = text(input.message, 'update', 8192);
  requireThat(['question', 'answer', 'progress', 'blocked', 'note'].includes(kind), 'invalid_arguments', 'Unknown update kind');
  const questionId = kind === 'answer' ? key(input.question_id, 'question ID') : null;
  requireThat(kind === 'answer' || input.question_id == null, 'invalid_arguments', 'Only answers reference a question');
  return store.tx(() => {
    // Only the immutable event envelope and lifecycle state are used here.
    // Participation and lazy expiration are checked by the same projected read.
    const r = store.projectedRow(agent,id,'r.id,r.sender,r.recipient,r.parent_id,r.state,r.route,r.expires_at');
    const isAnswer = kind === 'answer';
    const senderUpdate = isAnswer || kind === 'note';
    requireThat(senderUpdate ? r.sender === agent.id : r.recipient === agent.id, 'forbidden', 'Only recipient asks/reports; only sender answers or adds notes', 403);
    requireThat(store.cfg.agents.get(r.sender)?.canSendTo.includes(r.recipient), 'forbidden', 'Peer authorization was revoked', 403);
    const previous = store.get('SELECT * FROM conversation_updates WHERE request_id=? AND actor=? AND idem=?', id, agent.id, idem);
    if (previous) {
      requireThat(previous.kind === kind && previous.message === message && previous.question_id === questionId, 'idempotency_conflict', 'Update key reused with different content', 409);
      return { update: publicUpdate({...previous,local_seq:store.get('SELECT count(*) AS n FROM conversation_updates WHERE request_id=? AND seq<=?',id,previous.seq).n}), duplicate: true };
    }
    requireThat(OPEN.includes(r.state), 'request_closed', 'Request is closed', 409);
    if (!senderUpdate) store.validateWorkClaim(agent, r, input.claim_token);
    else if(r.parent_id){
      const parent=store.get('SELECT id,recipient,state FROM requests WHERE id=?',r.parent_id);
      requireThat(parent?.recipient===agent.id&&OPEN.includes(parent.state),'parent_closed','Parent request is closed',409);
      store.validateWorkClaim(agent,parent,input.claim_token);
    }else requireThat(input.claim_token == null, 'invalid_arguments', 'Root sender does not use a work claim token');

    const total = store.get('SELECT count(*) AS n FROM conversation_updates WHERE request_id=?', id).n;
    // Reserve one slot for an answer if a question is open.
    const pending = store.get(`SELECT q.id FROM conversation_updates q
      WHERE q.request_id=? AND q.kind='question' AND NOT EXISTS
        (SELECT 1 FROM conversation_updates a WHERE a.question_id=q.id AND a.kind='answer')`, id);
    // Routine updates never consume the emergency question/answer/blocked slots.
    const hasBlocked=!!store.get("SELECT id FROM conversation_updates WHERE request_id=? AND kind='blocked' LIMIT 1",id);
    const countKind=k=>store.get('SELECT count(*) AS n FROM conversation_updates WHERE request_id=? AND kind=?',id,k).n;
    const routine=kind==='progress'||kind==='note';
    if(routine)requireThat(countKind(kind)<(kind==='progress'?31:30),'update_limit','Routine kind quota exhausted',409);
    const capacity=routine?61:kind==='question'?63:kind==='blocked'?(pending?63:!hasBlocked&&total===63?64:62):64;
    requireThat(total < capacity && (isAnswer || !pending || total<63), 'update_limit', 'Update budget reserved for clarification and blocked reports', 409);
    if (kind === 'question') requireThat(!pending, 'question_pending', 'Answer the outstanding question first', 409);
    if (isAnswer) requireThat(pending?.id === questionId, 'question_closed', 'Question is absent, answered, or belongs to another task', 409);

    const updateId = randomUUID();
    store.run('INSERT INTO conversation_updates(id,request_id,actor,idem,kind,message,question_id,created_at) VALUES(?,?,?,?,?,?,?,?)',
      updateId, id, agent.id, idem, kind, message, questionId, store.now());
    const update = store.get('SELECT * FROM conversation_updates WHERE id=?', updateId);
    update.local_seq=total+1;
    store.enqueueEvent(r,UPDATE_EVENT,senderUpdate?r.recipient:r.sender,
      {request_id:id,sender:r.sender,recipient:r.recipient,update_id:update.id,seq:update.local_seq,kind,actor:agent.id,...(questionId?{question_id:questionId}:{})},updateId);
    store.notify(id);
    return { update: publicUpdate(update), duplicate: false };
  });
}

// Cap serialized UTF-8, not merely row count: JSON escaping can multiply
// input bytes. Keep full small values, and explicitly flag previews.
const WAIT_BUDGET=64*1024;
const jsonBytes=v=>Buffer.byteLength(JSON.stringify(v),'utf8');
function waitPage(store,agent,id,updates,deltas,terminal,timed_out,after,deltaAfter){
  const request=store.view(agent,id,1536);
  const page={request,updates:[],next_seq:after,has_more:updates.has_more,deltas:[],next_delta_seq:deltaAfter,delta_has_more:deltas.delta_has_more,terminal,drained:false,timed_out};
  // Prioritize updates; finite (64/task). No cursor is advanced for an omitted
  // entry. A maximum-sized escaped update fits with request metadata.
  // Size each serialized row once. The only other changes before the
  // next row are a preceding comma, an integer cursor and possibly a flag.
  let bytes=jsonBytes(page);
  function fill(rows,field,cursor,more){
    for(const row of rows){
      const extra=jsonBytes(row)+(page[field].length?1:0);
      if(bytes+extra>WAIT_BUDGET-256){if(!page[more])bytes--;page[more]=true;break}
      bytes+=extra+String(row.seq).length-String(page[cursor]).length;
      page[field].push(row);page[cursor]=row.seq;
    }
  }
  fill(updates.updates,'updates','next_seq','has_more');
  fill(deltas.deltas,'deltas','next_delta_seq','delta_has_more');
  page.drained=terminal&&!page.has_more&&!page.delta_has_more;
  return page;
}
// Bounded long-poll. No indefinite waits or agent-side execution.
export async function waitForUpdate(store, agent, { id, after_seq = 0, delta_after_seq = 0, timeout_ms = 5000 }, signal) {
  requireThat(Number.isInteger(timeout_ms) && timeout_ms >= 0 && timeout_ms <= 45000, 'invalid_arguments', 'Wait timeout must be 0–45000 ms');
  store.visible(agent, id,true);
  // Normalize once, not on every wake; otherwise a future cursor would chase new writes.
  requireThat(Number.isSafeInteger(after_seq)&&after_seq>=0&&Number.isSafeInteger(delta_after_seq)&&delta_after_seq>=0,'invalid_arguments','Invalid cursor');
  after_seq=Math.min(after_seq,store.get('SELECT count(*) AS n FROM conversation_updates WHERE request_id=?',id).n);
  delta_after_seq=Math.min(delta_after_seq,store.get('SELECT last_seq AS n FROM delta_cursors WHERE request_id=?',id)?.n??0);
  store.waiters ??= new Map();
  const count = store.waiters.get(agent.id) ?? 0;
  const total = [...store.waiters.values()].reduce((a,b)=>a+b,0);
  requireThat(count < 4 && total < 32, 'wait_limit', 'Too many simultaneous waits', 429);
  store.waiters.set(agent.id, count + 1);
  const deadline = performance.now() + timeout_ms;
  try {
    while (true) {
      const r = store.visible(agent, id,true);
      const terminal = !OPEN.includes(r.state);
      const updates = readUpdates(store, agent, id, after_seq, 16);
      const deltas=readDeltas(store,agent,id,delta_after_seq,32);
      const timed_out = performance.now() >= deadline;
      if (terminal || updates.updates.length || deltas.deltas.length || timed_out || signal?.aborted) {
        return waitPage(store,agent,id,updates,deltas,terminal,timed_out&&!terminal&&!updates.updates.length&&!deltas.deltas.length,after_seq,delta_after_seq);
      }
      // Never turn an interrupted idle wait into a successful timeout or a
      // completed task. Already committed updates/terminal pages were handled above.
      requireThat(!store.waitsClosing,'server_draining','Server is stopping; resume this wait with its previous cursors after restart',503);
      // Local commits notify immediately. Other Node SQLite connections use the
      // existing maintenance revision check, never an extra timer per waiter.
      await store.watch(id,Math.min(Math.max(0, r.expires_at-store.now()),Math.max(0,deadline-performance.now())),signal,after_seq,delta_after_seq);
    }
  } finally {
    const n = store.waiters.get(agent.id) - 1;
    if (n) store.waiters.set(agent.id,n); else store.waiters.delete(agent.id);
  }
}

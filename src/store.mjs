import { randomUUID, randomBytes } from 'node:crypto';
import { validateCallback } from './webhook.mjs';
import { migrate, checkLedger, PRIORITY, paceRows } from './schema.mjs';
import { digest, equal } from './config.mjs';
import {sliceText} from './text-page.mjs';
import { RelayError, requireThat, text, key, fields } from './errors.mjs';

import { deltaSchema, DELTA_RETENTION_MS } from './deltas.mjs';
import { conversationSchema, UPDATE_EVENT, MESSAGE_LIMIT, RESULT_LIMIT } from './conversation.mjs';

export const REQUEST_EVENT='relay.requested', RESULT_EVENT='relay.completed';
export const CANCEL_EVENT='relay.cancelled', EXPIRE_EVENT='relay.expired', LATE_EVENT='relay.late_result';
export const EVENTS=[REQUEST_EVENT,RESULT_EVENT,UPDATE_EVENT,CANCEL_EVENT,EXPIRE_EVENT,LATE_EVENT];
const RESULT_DELIVERY_WINDOW=30*86400000;
const DIAGNOSTIC_TTL=7*86400000, FAILURE_LIMIT=64, SUCCESS_LIMIT=16;
const SUBSCRIPTION_RATE=30, SUBSCRIPTION_WINDOW=60000, OVERFLOW_LIMIT=8;
const RECOVERY_COOLDOWN=60000, RECOVERY_RATE=30, REFRESH_GRACE=86400000;
const SINK_REPLAY_LIMIT=3, SINK_EXPIRED_AGE=3600000, SINK_UNKNOWN_AGE=4200000, RETRY_AGE=120000;
// Higher urgency may bypass delayed or missing notifications; durable sequence is authoritative.

export const enrollmentPacingKey=(id,name)=>'enroll:'+digest(JSON.stringify([id,name]));
const newId=()=>randomUUID();
const iso=t=>new Date(t).toISOString();
// Expired/cancelled notifications have no message or result. Copy only the
// immutable event envelope out of SQLite, never unneeded bodies or claim data.
const terminalFields='r.id,r.sender,r.recipient,r.root_id,r.parent_id,r.hops,r.route,r.expires_at';
const safeRequest=r=>r&&({
  id:r.id, sender:r.sender, recipient:r.recipient, message:r.message,...(r.route?{route:r.route}:{}),
  parent_id:r.parent_id, root_id:r.root_id, hops:r.hops, path:JSON.parse(r.path),
  state:r.state, created_at:iso(r.created_at), expires_at:iso(r.expires_at),
  acknowledged_at:r.acknowledged_at==null?null:iso(r.acknowledged_at),
  result:r.result, completed_at:r.completed_at==null?null:iso(r.completed_at), receipt_id:r.receipt_id
});
const lifecycleNotifications=(r,deliveries)=>({requested:deliveries.find(d=>d.name===REQUEST_EVENT)??null,completed:deliveries.find(d=>d.name===RESULT_EVENT)??null,cancelled:deliveries.find(d=>d.name===CANCEL_EVENT)??null,expired:deliveries.find(d=>d.name===EXPIRE_EVENT&&d.target===r.recipient)??null,expired_sender:deliveries.find(d=>d.name===EXPIRE_EVENT&&d.target===r.sender)??null,late_result:deliveries.find(d=>d.name===LATE_EVENT)??null});
// Static SQL fragment shared by status snapshots and ordinary winner selection.
const latestSubscriptionOrder='acceptance_seq DESC,active DESC,expires_at DESC,id DESC';
const prefixDecoder=new TextDecoder('utf-8',{ignoreBOM:true});
const listPreview=message=>{
  // Do not allocate one cell per code point for the rest of a long message.
  let end=0,count=0;
  for(const ch of message){if(count++===256)break; end+=ch.length}
  const preview=message.slice(0,end);return {message:preview,message_truncated:end<message.length};
};
export class Store {
  constructor(db, config, now=Date.now,{onEnqueue=()=>{}}={}){
    this.db=db; this.cfg=config; this.now=now; this.onEnqueue=onEnqueue; this.watchers=new Map(); this.effects=null;
    try{
      checkLedger(db,config.expectedLedgerId); // before the Node WAL / file-mode transition as well
      db.beginUse?.();
      this.ledgerId=migrate(db,this.now(),{expectedLedgerId:config.expectedLedgerId,bootstrap:()=>db.exec(`
      CREATE TABLE IF NOT EXISTS requests(
        id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, idem TEXT NOT NULL, body_hash TEXT NOT NULL,
        message TEXT NOT NULL, parent_id TEXT REFERENCES requests(id), root_id TEXT NOT NULL, hops INTEGER NOT NULL, path TEXT NOT NULL,
        state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, acknowledged_at INTEGER,
        result TEXT, completed_at INTEGER, receipt_id TEXT,
        UNIQUE(sender,idem)
      );
      CREATE INDEX IF NOT EXISTS inbox_idx ON requests(recipient,state,created_at);
      CREATE INDEX IF NOT EXISTS root_idx ON requests(root_id);
      CREATE INDEX IF NOT EXISTS parent_idx ON requests(parent_id);
      CREATE INDEX IF NOT EXISTS sender_idx ON requests(sender,created_at);
      CREATE INDEX IF NOT EXISTS expiry_idx ON requests(state,expires_at);
      CREATE TABLE IF NOT EXISTS subscriptions(
        id TEXT PRIMARY KEY, agent TEXT NOT NULL, fingerprint TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL,
        secret TEXT NOT NULL, previous_secret TEXT, rotate_until INTEGER, expires_at INTEGER NOT NULL, active INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sub_lookup ON subscriptions(agent,name,active,expires_at);
      CREATE TABLE IF NOT EXISTS work_claims(
        request_id TEXT NOT NULL REFERENCES requests(id), generation INTEGER NOT NULL,
        claim_key TEXT NOT NULL, token TEXT NOT NULL, fingerprint TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY(request_id,generation), UNIQUE(request_id,claim_key)
      );
      CREATE INDEX IF NOT EXISTS claims_created_idx ON work_claims(created_at);
      CREATE TABLE IF NOT EXISTS late_results(
        request_id TEXT PRIMARY KEY REFERENCES requests(id),
        result TEXT NOT NULL, generation INTEGER, recorded_at INTEGER NOT NULL
      );
      ${conversationSchema}
      ${deltaSchema}
    `)});
    }catch(e){db.close();throw e}
    this.tx(()=>{this.rebindWaiting();
      // A previous/legacy database can contain expired stream rows with no
      // retention marker. Repair once on open, not on every status/list read.
      this.run(`INSERT OR IGNORE INTO delta_cleanup(request_id,purge_at)
        SELECT r.id,r.expires_at+? FROM requests r WHERE r.state='expired'
        AND NOT EXISTS(SELECT 1 FROM delta_cleanup c WHERE c.request_id=r.id)
        AND EXISTS(SELECT 1 FROM stream_deltas d WHERE d.request_id=r.id)`,DELTA_RETENTION_MS);
      for(const a of this.cfg.agents.values())if(a.notificationSink?.museKnockToken)this.run("UPDATE deliveries SET error='upstream_receipt_unrecognized' WHERE target=? AND sink_epoch=? AND channel='sink' AND state='accepted' AND upstream_receipt_id IS NULL AND error IS NULL",a.id,a.notificationSink.epoch);for(const row of this.all("SELECT DISTINCT agent FROM subscription_renewal_observations"))if(!this.cfg.agents.has(row.agent))this.run("DELETE FROM subscription_renewal_observations WHERE agent=?",row.agent)});
    this.grantWake=null;
    this.refreshGrantWake(true);
  }
  get(sql,...args){return this.db.get(sql,...args)}
  all(sql,...args){return this.db.all(sql,...args)}
  run(sql,...args){return this.db.run(sql,...args)}
  tx(fn){
    const effects={callbacks:[],wakeQueued:false};this.effects=effects;
    let result;
    try {result=this.db.tx(fn)} finally {this.effects=null}
    for(const effect of effects.callbacks)effect();
    return result;
  }
  afterCommit(fn){if(this.effects)this.effects.callbacks.push(fn);else fn()}
  notify(id){this.afterCommit(()=>{for(const entry of this.watchers.get(id)??[])entry.wake()})}
  // A transaction may insert many distinct events, but a single wake after its
  // successful commit is sufficient. No wake may escape a rolled-back write.
  queued(){
    if(this.effects?.wakeQueued)return;
    if(this.effects)this.effects.wakeQueued=true;
    this.afterCommit(()=>this.onEnqueue());
  }
  watch(id,ms,signal,afterUpdate=0,afterDelta=0){
    return new Promise(resolve=>{
      const set=this.watchers.get(id)??new Set();this.watchers.set(id,set);
      let timer;
      const entry={afterUpdate,afterDelta,wake:()=>{
        clearTimeout(timer);set.delete(entry);if(!set.size)this.watchers.delete(id);
        signal?.removeEventListener('abort',entry.wake);resolve();
      }};
      set.add(entry);timer=setTimeout(entry.wake,Math.max(0,ms));
      signal?.addEventListener('abort',entry.wake,{once:true});if(signal?.aborted)entry.wake();
    });
  }
  wakeAfterForeignCommit(){
    if(!this.watchers.size)return;
    // At most 32 distinct IDs (the existing active wait budget). One query on
    // a *changed* SQLite connection revision; no message bodies or new timer.
    // Compare actual retained rows, not the persistent delta high-water: a
    // reassignment may already have discarded the draft that advanced it.
    const ids=[...this.watchers.keys()];
    const rows=this.all(`SELECT r.id,r.state,
      (SELECT count(*) FROM conversation_updates u WHERE u.request_id=r.id) AS updates,
      (SELECT max(d.local_seq) FROM stream_deltas d WHERE d.request_id=r.id) AS delta
      FROM requests r WHERE r.id IN (${ids.map(()=>'?').join(',')})`,...ids);
    for(const r of rows)for(const e of this.watchers.get(r.id)??[]){
      if(!['pending','acknowledged'].includes(r.state)||r.updates>e.afterUpdate||(r.delta??0)>e.afterDelta)e.wake();
    }
  }
  interruptWaitsForShutdown(){
    this.waitsClosing=true;
    for(const set of this.watchers.values())for(const e of set)e.wake();
  }
  close(){this.db.close()}
  expire(){
    if(!this.effects){
      // Do not promote a quiet read to a SQLite writer transaction. Recheck
      // under the write transaction when the index probe finds due work.
      if(!this.get("SELECT 1 FROM requests WHERE state IN ('pending','acknowledged') AND expires_at<=? LIMIT 1",this.now()))return;
      return this.tx(()=>this.expire());
    }
    const now=this.now();
    const expired=this.all(`SELECT ${terminalFields} FROM requests r WHERE state IN ('pending','acknowledged') AND expires_at<=?`,now);
    if(!expired.length)return;
    this.run("UPDATE requests SET state='expired' WHERE state IN ('pending','acknowledged') AND expires_at<=?",now);
    for(const r of expired){
      this.closeNotifications(r.id,'request_expired');
      this.retainDeltas(r.id,r.expires_at);
      r.state='expired';for(const who of [r.recipient,r.sender])this.enqueue(r,EXPIRE_EVENT,who);
      this.notify(r.id);
    }
  }
  oldestSupersededClosedGrant(id){
    // The time is only a scheduling hint: expiration deletes still check
    // terminal state and generation inside SQLite. No tokens are selected.
    const r=this.get(`SELECT min(c.created_at) AS t FROM work_claims c
      WHERE ${id?'c.request_id=? AND ':''}EXISTS(SELECT 1 FROM requests r WHERE r.id=c.request_id AND r.state IN ('completed','expired','cancelled'))
      AND EXISTS(SELECT 1 FROM work_claims n WHERE n.request_id=c.request_id AND n.generation>c.generation)`,...(id?[id]:[]));
    return r.t==null?null:r.t+60000;
  }
  refreshGrantWake(force=false){
    // A Durable Object owns its SQLite storage exclusively. A Node database
    // can have another writer, so detect foreign commits and recompute.
    const version=this.db.otherCommitVersion?.();
    if(force||this.grantDbVersion!==version){
      const due=this.oldestSupersededClosedGrant();
      // Only Node exposes SQLite's connection-local foreign commit revision.
      // A failed check leaves that revision unconsumed for the next tick.
      if(!force&&version!==undefined)this.wakeAfterForeignCommit();
      this.grantDbVersion=version;this.grantWake=due;
    }
  }
  hasDueWork(){
    this.refreshGrantWake();const now=this.now();
    if(this.grantWake!==null&&this.grantWake<=now)return true;
    // One read-only existence check, never a persisted schedule/cache of
    // pending deliveries. A new commit is visible by the next ordinary tick.
    return !!this.get(`SELECT 1 FROM requests WHERE state IN ('pending','acknowledged') AND expires_at<=?
      UNION ALL SELECT 1 FROM deliveries WHERE state='pending' AND next_at<=?
      UNION ALL SELECT 1 FROM deliveries WHERE state='sending' AND lease_until<=?
      UNION ALL SELECT 1 FROM deliveries WHERE state IN ('waiting','pending') AND deadline<=?
      UNION ALL SELECT 1 FROM delta_cleanup WHERE purge_at<=?
      UNION ALL SELECT 1 FROM subscription_attempt_groups WHERE last_at<=?
      UNION ALL SELECT 1 FROM subscription_recent_overflow WHERE last_at<=?
      UNION ALL SELECT 1 FROM subscription_buckets WHERE updated_at<=? AND (limited_at IS NULL OR limited_at<=?)
      UNION ALL SELECT 1 FROM subscription_rate WHERE window_start<=? LIMIT 1`,
      now,now,now,now,now,now-DIAGNOSTIC_TTL,now-DIAGNOSTIC_TTL,now-SUBSCRIPTION_WINDOW,now-SUBSCRIPTION_WINDOW,now-SUBSCRIPTION_WINDOW);
  }
  retainDeltas(id,terminalAt=this.now()){
    // Only the latest grant is retained on closed tasks for late-evidence fencing.
    this.run('DELETE FROM work_claims WHERE request_id=? AND generation<(SELECT max(generation) FROM work_claims WHERE request_id=?) AND created_at<=?',id,id,this.now()-60000);
    const due=this.oldestSupersededClosedGrant(id);
    if(due!==null)this.afterCommit(()=>{this.grantWake=this.grantWake===null?due:Math.min(this.grantWake,due)});
    this.run('INSERT OR IGNORE INTO delta_cleanup(request_id,purge_at) SELECT ?,? WHERE EXISTS (SELECT 1 FROM stream_deltas WHERE request_id=?)',id,terminalAt+DELTA_RETENTION_MS,id);
  }
  cleanupDeltas(){
    return this.tx(()=>{
      // Acquire the SQLite writer lock before refreshing the (connection-local)
      // due hint. A standalone drain must also see a foreign terminal commit,
      // even if a scheduler did not run hasDueWork/nextWakeAt first.
      this.refreshGrantWake();
      this.expire();const now=this.now();
      this.pruneSubscriptionAttempts(now);
      // Most old grants are the last generation, kept as evidence. Do not
      // traverse all of them in both lanes of each unrelated delivery.
      if(this.grantWake!==null&&this.grantWake<=now){
        this.run(`DELETE FROM work_claims WHERE created_at<=? AND EXISTS(SELECT 1 FROM requests r WHERE r.id=work_claims.request_id AND r.state IN ('completed','expired','cancelled')) AND generation<(SELECT max(c.generation) FROM work_claims c WHERE c.request_id=work_claims.request_id)`,now-60000);
        const due=this.oldestSupersededClosedGrant();this.afterCommit(()=>{this.grantWake=due});
      }
      this.run('DELETE FROM stream_deltas WHERE request_id IN (SELECT request_id FROM delta_cleanup WHERE purge_at<=?)',now);
      this.run('DELETE FROM delta_cleanup WHERE purge_at<=?',now);
    });
  }
  nextWakeAt(busy=[]){
    this.refreshGrantWake();
    const times=this.grantWake===null?[]:[this.grantWake];
    const row=this.get(`SELECT min(CASE state WHEN 'sending' THEN lease_until ELSE
      CASE WHEN state='waiting' OR (state='pending' AND channel IN (?,?)) OR EXISTS(SELECT 1 FROM deliveries p WHERE p.request_id=d.request_id AND p.channel=d.channel AND
        p.state='sending') THEN deadline
      ELSE min(next_at,deadline) END END) AS t FROM deliveries d WHERE state IN ('pending','sending','waiting')`,busy[0]??'',busy[1]??'');
    if(row.t!=null)times.push(busy.length?Math.max(this.now()+500,row.t):row.t);
    const cleanup=this.get('SELECT min(purge_at) AS t FROM delta_cleanup');
    if(cleanup.t!=null)times.push(cleanup.t);
    const diagnostics=this.get('SELECT min(last_at) AS t FROM subscription_attempt_groups');
    if(diagnostics.t!=null)times.push(diagnostics.t+DIAGNOSTIC_TTL);
    const overflow=this.get('SELECT min(last_at) AS t FROM subscription_recent_overflow');
    if(overflow.t!=null)times.push(overflow.t+DIAGNOSTIC_TTL);
    const rate=this.get('SELECT min(max(updated_at,coalesce(limited_at,updated_at))) AS t FROM subscription_buckets');
    if(rate.t!=null)times.push(rate.t+SUBSCRIPTION_WINDOW);
    const legacyRate=this.get('SELECT min(window_start) AS t FROM subscription_rate');
    if(legacyRate.t!=null)times.push(legacyRate.t+SUBSCRIPTION_WINDOW);
    const expiry=this.get("SELECT min(r.expires_at) AS t FROM requests r WHERE r.state IN ('pending','acknowledged')");
    if(expiry.t!=null)times.push(expiry.t);
    return times.length?Math.min(...times):null;
  }
  raw(id){return this.get('SELECT * FROM requests WHERE id=?',id)}
  visible(agent,id,onlyHeader=false){
    key(id);this.expire();const r=onlyHeader?this.get('SELECT id,sender,recipient,root_id,parent_id,state,expires_at FROM requests WHERE id=?',id):this.raw(id);
    requireThat(r&&(r.sender===agent.id||r.recipient===agent.id),'not_found','Request not found',404);return r
  }
  currentWorkClaim(id){
    return this.get('SELECT * FROM work_claims WHERE request_id=? ORDER BY generation DESC LIMIT 1',id);
  }
  latestLeaseMetadata(id){
    return this.get('SELECT generation,expires_at,fingerprint FROM work_claims WHERE request_id=? ORDER BY generation DESC LIMIT 1',id);
  }
  leaseSummary(r){
    const claim=this.latestLeaseMetadata(r.id);
    if(!claim)return null;
    return {generation:claim.generation,expires_at:iso(claim.expires_at),active:['pending','acknowledged'].includes(r.state)&&claim.expires_at>this.now()&&claim.fingerprint===this.cfg.agents.get(r.recipient)?.fingerprint};
  }
  openQuestion(r){
    if (!['pending','acknowledged'].includes(r.state))return null;
    return this.get(`SELECT q.id FROM conversation_updates q WHERE q.request_id=? AND q.kind='question'
      AND NOT EXISTS (SELECT 1 FROM conversation_updates a WHERE a.question_id=q.id AND a.kind='answer')`,r.id)?.id??null;
  }
  // A code point occupies at most four raw UTF-8 bytes, and escaped JSON
  // never costs LESS than raw UTF-8. This prefix contains every skipped
  // point plus an entire page and a lookahead scalar. Decoding an incomplete
  // suffix is harmless: it is beyond the visible page. Use BLOB slices to
  // preserve embedded NULs; TextDecoder retains a literal leading BOM.
  projectedRow(agent,id,projection,...args){
    key(id);this.expire();
    // Only fixed internal projection expressions enter this query. Enforce
    // participation in the same indexed lookup as the BLOB projection.
    const row=this.get('SELECT '+projection+' FROM requests r WHERE r.id=? AND (r.sender=? OR r.recipient=?)',...args,id,agent.id,agent.id);
    requireThat(row,'not_found','Request not found',404);return row;
  }
  textPage(agent,id,field,offset,budget){
    const cap=Math.min(2147483647,4*offset+budget+4);
    const projection=field==='message'?'substr(CAST(r.message AS BLOB),1,?) AS text_prefix':
      field==='result'?'substr(CAST(r.result AS BLOB),1,?) AS text_prefix':
      field==='late_result'?'(SELECT substr(CAST(l.result AS BLOB),1,?) FROM late_results l WHERE l.request_id=r.id) AS text_prefix':null;
    requireThat(projection,'invalid_arguments','Unknown text field');
    const bytes=this.projectedRow(agent,id,projection,cap).text_prefix;
    return {id,field,...sliceText(bytes==null?null:prefixDecoder.decode(bytes),offset,budget)};
  }
  view(agent,id,previewBudget=null){
    let r,messagePage,resultPage;
    if(previewBudget===null)r=this.visible(agent,id);
    else{
      const cap=previewBudget+4,bytes=this.projectedRow(agent,id,`r.id,r.sender,r.recipient,r.route,r.parent_id,r.root_id,r.hops,r.path,r.state,r.created_at,r.expires_at,
        r.acknowledged_at,r.completed_at,r.receipt_id,substr(CAST(r.message AS BLOB),1,?) AS message_prefix,
        substr(CAST(r.result AS BLOB),1,?) AS result_prefix`,cap,cap);
      messagePage=sliceText(prefixDecoder.decode(bytes.message_prefix),0,previewBudget);
      resultPage=sliceText(bytes.result_prefix==null?null:prefixDecoder.decode(bytes.result_prefix),0,previewBudget);
      r={...bytes,message:messagePage.text,result:resultPage.text};
    }
    const deliveries=this.all("SELECT name,id,target,state,attempts,http_status,error,accepted_at FROM deliveries WHERE request_id=? AND channel='mcp' AND update_id IS NULL ORDER BY seq",r.id)
      .map(d=>({...d,accepted_at:d.accepted_at==null?null:iso(d.accepted_at)}));
    let late;
    if(previewBudget===null)late=this.get('SELECT result,generation,recorded_at FROM late_results WHERE request_id=?',id);
    else{
      const l=this.get('SELECT substr(CAST(result AS BLOB),1,?) AS result_prefix,generation,recorded_at FROM late_results WHERE request_id=?',previewBudget+4,id);
      if(l){const page=sliceText(prefixDecoder.decode(l.result_prefix),0,previewBudget);late={result:page.text,generation:l.generation,recorded_at:l.recorded_at,result_truncated:page.has_more}}
    }
    const sinks=this.all("SELECT name,id,target,state,attempts,http_status,error,upstream_receipt_id,replay_epoch,accepted_at FROM deliveries WHERE request_id=? AND channel='sink' AND sink_update_id IS NULL ORDER BY seq",id).map(d=>({...d,accepted_at:d.accepted_at==null?null:iso(d.accepted_at)}));
    return {...safeRequest(r),...(messagePage?{message_truncated:messagePage.has_more,result_truncated:resultPage.has_more}:{}),...(sinks.length?{sink_notifications:sinks}:{}),late_result:late?{...late,recorded_at:iso(late.recorded_at)}:null,work_lease:this.leaseSummary(r),open_question_id:this.openQuestion(r),notification:lifecycleNotifications(r,deliveries)};
  }
  inbox(agent,limit=20){
    requireThat(Number.isInteger(limit)&&limit>=1&&limit<=100,'invalid_arguments','limit must be between 1 and 100');
    this.expire();return this.all("SELECT * FROM requests WHERE recipient=? AND state IN ('pending','acknowledged') ORDER BY created_at,id LIMIT ?",agent.id,limit).map(r=>({...this.summary(r),work_lease:this.leaseSummary(r),open_question_id:this.openQuestion(r)}))
  }
  summary(r){
    const {message,result,...safe}=safeRequest(r);
    return {...safe,...listPreview(message),has_result:result!==null,
      has_late_result:!!this.get('SELECT request_id FROM late_results WHERE request_id=?',r.id)};
  }
  history(agent,limit=20){
    requireThat(Number.isInteger(limit)&&limit>=1&&limit<=100,'invalid_arguments','limit must be between 1 and 100');
    this.expire();
    return this.all('SELECT * FROM requests WHERE sender=? OR recipient=? ORDER BY created_at DESC,id DESC LIMIT ?',agent.id,agent.id,limit).map(r=>{
      const {message,result,late_result,...metadata}=this.view(agent,r.id);
      return {...metadata,...this.summary(r)};
    });
  }
  historyMetadata(agent,id){const v=this.view(agent,id);return {notification:v.notification,...(v.sink_notifications?{sink_notifications:v.sink_notifications}:{})}}
  listPage(agent,kind,limit=20,afterId,selection=false){
    requireThat(Number.isInteger(limit)&&limit>=1&&limit<=100,'invalid_arguments','limit must be between 1 and 100');
    this.expire();
    const inbox=kind==='inbox',cursor=afterId===undefined?null:this.visible(agent,afterId,true);
    if(cursor&&inbox)requireThat(cursor.recipient===agent.id,'not_found','Request not found',404);
    const direction=inbox?'ASC':'DESC',cmp=inbox?'>':'<';
    const args=inbox?[agent.id]:[agent.id,agent.id];
    if(cursor)args.push(this.get('SELECT seq FROM request_order WHERE id=?',cursor.id).seq);
    args.push(limit+1);
    // Fetch only the selected identities' summary fields. No stored result,
    // late-result body, claim token or event payload is needed by a list.
    // Prefix in bytes rather than SQLite text substr(), which stops at an embedded
    // NUL. 257 Unicode scalars need at most 1028 bytes. Any truncated UTF-8
    // suffix is beyond the visible 256 characters; preserve a literal BOM.
    // Iterating candidates needs no body preview, ancestry or late-result
    // lookup. Keep the same query, ordering, eligibility metadata and cursor.
    const compact=inbox&&selection;
    const detail=compact?'':`substr(CAST(r.message AS BLOB),1,1028) AS message_prefix,r.route,r.parent_id,r.root_id,r.hops,r.path,
      r.created_at,r.expires_at,r.acknowledged_at,r.completed_at,r.receipt_id,r.result IS NOT NULL AS has_result,
      EXISTS(SELECT 1 FROM late_results l WHERE l.request_id=r.id) AS has_late,`;
    const rows=this.all(`SELECT r.id,r.sender,r.recipient,r.state,${detail}
      c.generation,c.expires_at AS claim_expiry,c.fingerprint AS claim_fp,
      CASE WHEN r.state IN ('pending','acknowledged') THEN
        (SELECT q.id FROM conversation_updates q WHERE q.request_id=r.id AND q.kind='question'
         AND NOT EXISTS(SELECT 1 FROM conversation_updates a WHERE a.question_id=q.id AND a.kind='answer')) END AS question
      FROM requests r JOIN request_order o ON o.id=r.id
      LEFT JOIN work_claims c ON c.request_id=r.id AND c.generation=(SELECT max(generation) FROM work_claims WHERE request_id=r.id)
      WHERE ${inbox?"recipient=? AND state IN ('pending','acknowledged')":"(sender=? OR recipient=?)"} ${cursor?`AND o.seq${cmp}?`:''} ORDER BY o.seq ${direction} LIMIT ?`,...args);
    const selected=rows.slice(0,limit),ids=selected.map(r=>r.id);
    const mcp=new Map(),sink=new Map();
    if(!inbox&&ids.length){
      const qs=ids.map(()=>'?').join(',');
      // At most 100 bind parameters, even for the maximum page.
      const collect=(map,rows)=>{for(const {request_id,...d} of rows){if(!map.has(request_id))map.set(request_id,[]);
        map.get(request_id).push({...d,accepted_at:d.accepted_at==null?null:iso(d.accepted_at)})}};
      collect(mcp,this.all(`SELECT request_id,name,id,target,state,attempts,http_status,error,accepted_at FROM deliveries
        WHERE request_id IN (${qs}) AND channel='mcp' AND update_id IS NULL ORDER BY seq`,...ids));
      collect(sink,this.all(`SELECT request_id,name,id,target,state,attempts,http_status,error,upstream_receipt_id,replay_epoch,accepted_at FROM deliveries
        WHERE request_id IN (${qs}) AND channel='sink' AND sink_update_id IS NULL ORDER BY seq`,...ids));
    }
    const now=this.now();
    return {requests:selected.map(r=>{
      const open=['pending','acknowledged'].includes(r.state);
      const readiness={work_lease:r.generation==null?null:{generation:r.generation,expires_at:iso(r.claim_expiry),
        active:open&&r.claim_expiry>now&&r.claim_fp===this.cfg.agents.get(r.recipient)?.fingerprint},open_question_id:r.question};
      if(compact)return {id:r.id,sender:r.sender,recipient:r.recipient,state:r.state,...readiness};
      const {message,result,...safe}=safeRequest(r);
      return {...safe,...listPreview(prefixDecoder.decode(r.message_prefix)),has_result:!!r.has_result,has_late_result:!!r.has_late,
        ...readiness,...(!inbox?{notification:lifecycleNotifications(r,mcp.get(r.id)??[]),
          ...(sink.has(r.id)?{sink_notifications:sink.get(r.id)}:{})}:{})};
    }),has_more:rows.length>limit,next_after_id:rows.length>limit?selected.at(-1).id:null};
  }
  // Select only the *latest* record for each requested slot, then apply
  // exactly the current configuration/expiry checks. Filtering records first
  // could silently revive an older inactive/replaced subscription.
  subscriptionAvailability(agent,includeOwn=false){
    const peerIds=[...new Set(agent.canSendTo)];
    if(!includeOwn&&!peerIds.length)return {peers:[]};
    const rows=this.all(`WITH slots(agent,name) AS (
        SELECT ?,value FROM json_each(?) UNION ALL SELECT value,? FROM json_each(?)
      ) SELECT s.agent,s.name,s.active,s.acceptance_seq,s.expires_at,s.url,s.fingerprint,s.auth_scope,s.auth_fingerprint
      FROM slots w JOIN subscriptions s ON s.id=(
        SELECT l.id FROM subscriptions l WHERE l.agent=w.agent AND l.name=w.name
        ORDER BY ${latestSubscriptionOrder} LIMIT 1
      )`,agent.id,JSON.stringify(includeOwn?EVENTS:[]),REQUEST_EVENT,JSON.stringify(peerIds));
    const now=this.now(),own=new Map(),activePeers=new Set();
    for(const s of rows){
      if(s.acceptance_seq==null||!s.active||s.expires_at<=now||!this.validSubscription(s))continue;
      if(s.agent===agent.id)own.set(s.name,s.expires_at);else activePeers.add(s.agent);
    }
    return {...(includeOwn?{subscriptions:EVENTS.map(name=>({name,active:own.has(name),refresh_before:own.has(name)?iso(own.get(name)):null}))}:{}),
      peers:agent.canSendTo.map(id=>({id,webhook_active:activePeers.has(id)}))};
  }
  status(agent){
    this.expire();
    const counts=Object.fromEntries(['pending','acknowledged','completed','expired','cancelled'].map(x=>[x,0]));
    for(const r of this.all('SELECT state,count(*) AS n FROM requests WHERE sender=? OR recipient=? GROUP BY state',agent.id,agent.id))counts[r.state]=r.n;
    const notifications=Object.fromEntries(['pending','sending','waiting','accepted','failed','superseded'].map(x=>[x,0]));
    const sinkCounts={};
    const totals=this.all(`SELECT d.channel,d.state,count(*) AS n FROM deliveries d JOIN requests r ON r.id=d.request_id
      WHERE d.channel IN ('mcp','sink') AND (r.sender=? OR r.recipient=?) GROUP BY d.channel,d.state`,agent.id,agent.id);
    for(const r of totals){if(r.channel==='mcp')notifications[r.state]=r.n;else sinkCounts[r.state]=r.n}
    return {agent:agent.id,ledger_id:this.ledgerId,counts,notifications,...(Object.keys(sinkCounts).length?{sink_notifications:sinkCounts}:{}),
      ...this.subscriptionAvailability(agent,true),as_of:iso(this.now())};
  }
  validateWorkClaim(agent,r,token,claim=this.currentWorkClaim(r.id)){
    if(!claim){requireThat(token==null,'claim_not_found','This request has no work lease',409);return}
    requireThat(typeof token==='string'&&token.length<=128&&equal(token,claim.token)&&claim.fingerprint===agent.fingerprint&&claim.expires_at>this.now(),'claim_required','A current, unexpired work claim token is required',409);
  }
  rateWindow(sql,params,limit,message){
    const now=this.now(),row=this.get(sql,...params,now-60000);
    if(row.n>=limit)throw new RelayError('rate_limit',message,429,Math.ceil((row.oldest+60000-now)/1000));
  }
  claimWork(agent,id,claimKey,ttlSeconds=300,onlyIfReady=false,previewBudget=null){
    requireThat(typeof onlyIfReady==='boolean','invalid_arguments','only_if_ready must be a boolean');
    key(claimKey,'claim key');requireThat(Number.isInteger(ttlSeconds)&&ttlSeconds>=30&&ttlSeconds<=900,'invalid_arguments','Lease must be between 30 and 900 seconds');
    return this.tx(()=>{
      const r=this.visible(agent,id,true);requireThat(r.recipient===agent.id,'forbidden','Only recipient can claim',403);
      requireThat(['pending','acknowledged'].includes(r.state),'request_closed','Request is closed',409);
      const now=this.now(),previous=this.latestLeaseMetadata(id);
      const prior=this.get('SELECT * FROM work_claims WHERE request_id=? AND claim_key=?',id,claimKey);
      if(prior){
        requireThat(prior.generation===previous.generation&&prior.expires_at>now&&prior.fingerprint===agent.fingerprint,'claim_expired','This claim attempt is no longer active; use a new key only for a new execution',409);
        return {request:this.view(agent,id,previewBudget),claim_token:prior.token,generation:prior.generation,expires_at:iso(prior.expires_at),duplicate:true};
      }
      // A lease upgrades legacy acknowledgment; all subsequent writes are fenced.
      requireThat(!previous||previous.expires_at<=now||previous.fingerprint!==agent.fingerprint,'already_claimed','Another execution owns the current lease',409);
      // Readiness in the inbox was just a snapshot. In the same transaction
      // as the new grant, never clear generation drafts for a paused question
      // or take over legacy acknowledged work on behalf of an automatic runner.
      if(onlyIfReady)requireThat((r.state==='pending'||previous)&&!this.openQuestion(r),'work_not_ready','Request is waiting for an answer or managed by a legacy executor',409);
      const generation=(previous?.generation??0)+1;
      this.rateWindow('SELECT count(*) AS n,min(c.created_at) AS oldest FROM work_claims c JOIN requests r ON r.id=c.request_id WHERE r.recipient=? AND c.created_at>?',[agent.id],120,'120 successful new claims per recipient per minute; retry later');
      this.rateWindow('SELECT count(*) AS n,min(created_at) AS oldest FROM work_claims WHERE request_id=? AND created_at>?',[id],30,'Thirty successful new claims per request per minute; retry later');
      const token=randomBytes(32).toString('base64url'),expires=Math.min(r.expires_at,now+ttlSeconds*1000);
      this.run('DELETE FROM stream_deltas WHERE request_id=?',id); // previous generations are superseded; cursor high-water is retained
      this.run('INSERT INTO work_claims(request_id,generation,claim_key,token,fingerprint,created_at,expires_at) VALUES(?,?,?,?,?,?,?)',id,generation,claimKey,token,agent.fingerprint,now,expires);
      this.run("UPDATE requests SET state='acknowledged',acknowledged_at=coalesce(acknowledged_at,?) WHERE id=?",now,id);
      return {request:this.view(agent,id,previewBudget),claim_token:token,generation,expires_at:iso(expires),duplicate:false};
    });
  }
  renewWork(agent,id,token,ttlSeconds=300,responseView=null){
    requireThat(Number.isInteger(ttlSeconds)&&ttlSeconds>=30&&ttlSeconds<=900,'invalid_arguments','Lease must be between 30 and 900 seconds');
    return this.tx(()=>{
      const r=this.visible(agent,id,true);requireThat(r.recipient===agent.id,'forbidden','Only recipient can renew',403);
      requireThat(r.state==='acknowledged','request_closed','Request is not acknowledged',409);
      const c=typeof token==='string'?this.currentWorkClaim(id):null;
      requireThat(c,'claim_not_found','No work lease',409);this.validateWorkClaim(agent,r,token,c);
      const expires=Math.min(r.expires_at,Math.max(c.expires_at,this.now()+ttlSeconds*1000));
      this.run('UPDATE work_claims SET expires_at=? WHERE request_id=? AND generation=?',expires,id,c.generation);
      if(responseView==='lease'){
        // Read the actual post-write state under the same transaction. No
        // message/result or claim token is needed in the returned proof.
        const row=this.visible(agent,id,true);
        return {view:'lease',request:{id:row.id,sender:row.sender,recipient:row.recipient,state:row.state,
          expires_at:iso(row.expires_at),work_lease:this.leaseSummary(row)},generation:c.generation,expires_at:iso(expires)};
      }
      return {request:this.view(agent,id,responseView),generation:c.generation,expires_at:iso(expires)};
    });
  }
  releaseWork(agent,id,token,previewBudget=null){
    return this.tx(()=>{
      const r=this.visible(agent,id,true);
      requireThat(r.recipient===agent.id,'forbidden','Only recipient can release',403);
      requireThat(r.state==='acknowledged','request_closed','Request is not open',409);
      const claim=this.currentWorkClaim(id);
      requireThat(claim&&typeof token==='string'&&token.length<=128&&equal(token,claim.token)&&claim.fingerprint===agent.fingerprint,'claim_required','Current claim token required',409);
      // An expired/released lease is never resurrected by the original key.
      this.run('UPDATE work_claims SET expires_at=? WHERE request_id=? AND generation=?',Math.min(claim.expires_at,this.now()),id,claim.generation);
      return {request:this.view(agent,id,previewBudget),released:true};
    });
  }
  trace(agent,id,{limit,afterId}={}){
    const r=this.visible(agent,id,true);
    requireThat(r.root_id===id,'invalid_arguments','Trace requires the root request ID');
    let cursor=null;
    if(afterId!==undefined){cursor=this.get('SELECT r.root_id,o.seq FROM requests r JOIN request_order o ON o.id=r.id WHERE r.id=?',key(afterId,'trace cursor'));requireThat(cursor&&cursor.root_id===id,'not_found','Trace cursor not found',404)}
    if(limit!==undefined)requireThat(Number.isInteger(limit)&&limit>=1&&limit<=100,'invalid_arguments','Invalid trace page limit');
    const params=[id];if(cursor)params.push(cursor.seq);
    if(limit!==undefined)params.push(limit+1);
    const rows=this.all(`SELECT r.id,r.sender,r.recipient,r.parent_id,r.hops,r.state,r.created_at,r.acknowledged_at,r.completed_at,r.receipt_id,
      EXISTS(SELECT 1 FROM late_results l WHERE l.request_id=r.id) AS has_late
      FROM requests r JOIN request_order o ON o.id=r.id WHERE r.root_id=? ${cursor?'AND o.seq>?':''} ORDER BY o.seq ${limit!==undefined?'LIMIT ?':''}`,...params);
    const selected=limit===undefined?rows:rows.slice(0,limit),notices=new Map();
    // Even the internal all-rows trace respects the 100-bind Worker SQL limit.
    for(let start=0;start<selected.length;start+=100){
      const ids=selected.slice(start,start+100).map(row=>row.id);
      for(const {request_id,...d} of this.all(`SELECT request_id,name,target,state,attempts,http_status,error FROM deliveries
          WHERE request_id IN (${ids.map(()=>'?').join(',')}) AND update_id IS NULL AND sink_update_id IS NULL ORDER BY seq`,...ids)){
        if(!notices.has(request_id))notices.set(request_id,[]);notices.get(request_id).push(d);
      }
    }
    return {root_id:id,requests:selected.map(({has_late,...row})=>({...row,created_at:iso(row.created_at),acknowledged_at:row.acknowledged_at==null?null:iso(row.acknowledged_at),completed_at:row.completed_at==null?null:iso(row.completed_at),has_late_result:!!has_late,notifications:notices.get(row.id)??[]})),...(limit===undefined?{}:{next_after_id:selected.at(-1)?.id??null,has_more:rows.length>limit})};
  }

  cancellationTrace(agent,id){
    const page=this.trace(agent,id,{limit:20});
    // Migration from ledgers without insertion order broke same-time ties
    // by ID, so a root is not necessarily on the first trace page. Preserve
    // its ordering, pagination and visibility; supply only missing evidence.
    if(page.has_more&&!page.requests.some(r=>r.id===id)){
      page.cancelled_target=this.get(`SELECT id,sender,recipient,parent_id,hops,state,completed_at,receipt_id
        FROM requests WHERE id=? AND state='cancelled'`,id);
    }
    return page;
  }
  cancel(agent,id,claimToken,{compact=false,previewBudget=null}={}){
    return this.tx(()=>{
      const r=this.visible(agent,id,true);
      requireThat(r.sender===agent.id,'forbidden','Only the original sender can cancel this subtree',403);
      if(r.state==='cancelled')return r.parent_id||compact?{request:this.view(agent,id,previewBudget)}:this.cancellationTrace(agent,id);
      requireThat(['pending','acknowledged'].includes(r.state),'request_closed','Request is closed',409);
      if(r.parent_id){
        const parent=this.visible(agent,r.parent_id,true);
        requireThat(parent.recipient===agent.id && ['pending','acknowledged'].includes(parent.state),'parent_closed','Parent request is closed',409);
        this.validateWorkClaim(agent,parent,claimToken);
      }else requireThat(claimToken==null,'invalid_arguments','Root cancellation does not require a claim');
      const impacted=this.all(`WITH RECURSIVE subtree(id) AS (SELECT id FROM requests WHERE id=? UNION ALL SELECT r.id FROM requests r JOIN subtree s ON r.parent_id=s.id) SELECT ${terminalFields} FROM subtree t JOIN requests r ON r.id=t.id WHERE r.state IN ('pending','acknowledged')`,id);
      // A recursive subtree, not every request sharing the root ID.
      this.run(`WITH RECURSIVE subtree(id) AS (
        SELECT id FROM requests WHERE id=? UNION ALL
        SELECT r.id FROM requests r JOIN subtree s ON r.parent_id=s.id
      )
      UPDATE requests SET state='cancelled' WHERE id IN (SELECT id FROM subtree) AND state IN ('pending','acknowledged')`,id);
      for(const item of impacted){
        this.closeNotifications(item.id,'request_cancelled');
        item.state='cancelled';if(this.cfg.agents.has(item.recipient))this.enqueue(item,CANCEL_EVENT,item.recipient);
        this.retainDeltas(item.id);this.notify(item.id)
      }
      this.queued();
      return r.parent_id||compact?{request:this.view(agent,id,previewBudget),affected_count:impacted.length}:{...this.cancellationTrace(agent,id),affected_count:impacted.length};
    });
  }
  validSubscription(s){
    const a=this.cfg.agents.get(s?.agent);
    if(!a||s.fingerprint!==a.fingerprint)return false;
    try{validateCallback(s.url,this.cfg.callbackHosts)}catch{return false}
    return s.auth_scope==='full'?s.auth_fingerprint===a.fingerprint:
      s.auth_scope==='capability'&&s.auth_fingerprint===a.capabilityFingerprint&&
      a.capabilityEvents.includes(s.name);
  }
  latestSub(agent,name){
    // Accepted order is authoritative even if a newer row is inactive, expired,
    // or disallowed. Never fall back to a superseded historical endpoint.
    return this.get(`SELECT * FROM subscriptions WHERE agent=? AND name=? ORDER BY ${latestSubscriptionOrder} LIMIT 1`,agent,name);
  }
  activeSub(agent,name){
    const s=this.latestSub(agent,name);
    if(s?.acceptance_seq!=null&&s.active&&s.expires_at>this.now()&&this.validSubscription(s))return s;
  }
  checkSubscriptionReplacement(s){
    const prior=this.latestSub(s.agent,s.name);
    // A live full credential cannot be displaced by a capability, even if its
    // host was temporarily removed. Full owners can explicitly unsubscribe.
    const full=s.auth_scope==='capability'&&prior?.active&&prior.expires_at>this.now()&&prior.auth_scope==='full'&&prior.auth_fingerprint===s.fingerprint&&prior.fingerprint===s.fingerprint;
    const existing=full?prior:this.activeSub(s.agent,s.name);
    if(existing&&(full||existing.id!==s.id)){
      const e=new RelayError('subscription_conflict','Retry after current enrollment expires',429,(existing.expires_at-this.now())/1000);
      e.refreshBefore=iso(existing.expires_at);
      e.conflictKind=full?'full_owner':'different_url';
      throw e;
    }
  }
  operatorPacing(agentId){
    const a=this.cfg.agents.get(agentId);
    requireThat(a,'invalid_arguments','Specify one configured agent');
    const now=this.now(),stamp=t=>t>now?iso(t):null;
    // One bounded snapshot (six catalog events, one optional configured sink).
    // Include slots with no enrollment, but never list URLs, digests or keys.
    const events=[];
    for(const name of EVENTS){
      const enroll=this.waitUntilKey(enrollmentPacingKey(agentId,name)),sub=this.latestSub(agentId,name);
      const endpoint=sub?this.endpointNotBefore(sub.url):0,until=Math.max(enroll,endpoint);
      if(until<=now)continue;
      const expires=sub?.active&&sub.acceptance_seq!=null&&this.validSubscription(sub)?sub.expires_at:null;
      events.push({name,enrollment_not_before:stamp(enroll),callback_not_before:stamp(endpoint),
        subscription_expires_at:expires===null?null:iso(expires),
        same_secret_grace_ends_at:expires===null?null:iso(expires+REFRESH_GRACE),
        wait_reaches_expiry:expires===null?null:until>=expires,
        wait_reaches_grace_end:expires===null?null:until>=expires+REFRESH_GRACE});
    }
    return {agent:agentId,as_of:iso(now),events,
      direct_sink_not_before:a.notificationSink?stamp(this.endpointNotBefore(a.notificationSink.url)):null};
  }
  subscriptionOwnership(){
    return this.all('SELECT DISTINCT agent,name FROM subscriptions ORDER BY agent,name')
      .filter(r=>this.cfg.agents.has(r.agent)&&EVENTS.includes(r.name)).map(({agent,name})=>{
        const s=this.latestSub(agent,name);
        return {agent,event:name,auth_scope:s.auth_scope,acceptance_seq:s.acceptance_seq,
          active:!!this.activeSub(agent,name),refresh_before:s.expires_at>0?iso(s.expires_at):null};
      });
  }
  // Each identity has its own non-evicting failure/success partitions. Unknown
  // event names are never copied. Repeated inputs are coalesced; capacity
  // overflow has a fixed bucket rather than overwriting existing evidence.
  pruneSubscriptionAttempts(now=this.now()){
    this.run('DELETE FROM subscription_attempt_groups WHERE last_at<=?',now-DIAGNOSTIC_TTL);
    this.run('DELETE FROM subscription_rate WHERE window_start<=?',now-SUBSCRIPTION_WINDOW);
    this.run('DELETE FROM subscription_buckets WHERE updated_at<=? AND (limited_at IS NULL OR limited_at<=?)',now-SUBSCRIPTION_WINDOW,now-SUBSCRIPTION_WINDOW);
    this.run('DELETE FROM subscription_recent_overflow WHERE last_at<=?',now-DIAGNOSTIC_TTL);
  }
  refreshableSub(agent,name,url){
    const s=this.latestSub(agent,name);return s?.active&&s.url===url&&s.expires_at>this.now()-REFRESH_GRACE&&this.validSubscription(s)?s:undefined;
  }
  takeSubscriptionAttempt(agent,refresh=false){
    return this.tx(()=>{
      const now=this.now(),scope=(agent.scope==='capability'?'capability':'full')+(refresh?':refresh':'');
      // One token per two seconds; integer milliseconds of credit.
      const row=this.get('SELECT * FROM subscription_buckets WHERE agent=? AND scope=?',agent.id,scope);
      const cost=SUBSCRIPTION_WINDOW/SUBSCRIPTION_RATE;
      const tokens=Math.min(SUBSCRIPTION_WINDOW,(row?.tokens??SUBSCRIPTION_WINDOW)+Math.max(0,now-(row?.updated_at??now)));
      if(tokens<cost){
        if(row.limited_at==null||row.limited_at<=now-SUBSCRIPTION_WINDOW){
          this.run('UPDATE subscription_buckets SET limited_at=? WHERE agent=? AND scope=?',now,agent.id,scope);
          this.recordSubscriptionAttempt(agent.id,null,null,'subscription_rate_limited');
        }
        return Math.max(1,Math.ceil((cost-tokens)/1000));
      }
      this.run('INSERT INTO subscription_buckets VALUES(?,?,?,?,NULL) ON CONFLICT(agent,scope) DO UPDATE SET tokens=excluded.tokens,updated_at=excluded.updated_at',agent.id,scope,tokens-cost,now);
      this.queued();return 0;
    });
  }
  recordSubscriptionAttempt(agent,event,hostname,reason){
    if(!this.cfg.operatorFingerprint)return;
    if(!this.effects)return this.tx(()=>this.recordSubscriptionAttempt(agent,event,hostname,reason));
    const now=this.now();this.pruneSubscriptionAttempts(now);
    event=EVENTS.includes(event)?event:'';hostname=hostname??'';
    const success=reason==='accepted';
    const already=this.get('SELECT 1 AS present FROM subscription_attempt_groups WHERE agent=? AND event=? AND hostname=? AND reason=?',agent,event,hostname,reason);
    if(!already&&reason!=='subscription_rate_limited'){
      const count=this.get(`SELECT count(*) AS n FROM subscription_attempt_groups WHERE agent=? AND ${success?"reason='accepted'":"reason NOT IN ('accepted','failure_capacity','success_capacity','subscription_rate_limited')"}`,agent).n;
      if(count>=(success?SUCCESS_LIMIT:FAILURE_LIMIT)){
        // Keep aggregate overflow counts plus a bounded rotating last-eight
        // failure detail cache. A flood cannot evict retained evidence.
        if(!success){
          const previous=this.get('SELECT * FROM subscription_recent_overflow WHERE agent=? AND event=? AND hostname=? AND reason=?',agent,event,hostname,reason);
          if(previous)this.run('DELETE FROM subscription_recent_overflow WHERE seq=?',previous.seq);
          this.run('INSERT INTO subscription_recent_overflow(agent,event,hostname,reason,first_at,last_at,count) VALUES(?,?,?,?,?,?,?)',agent,event,hostname,reason,previous?.first_at??now,now,Math.min((previous?.count??0)+1,2147483647));
          const partition=reason==='callback_host_not_allowed'?"reason='callback_host_not_allowed'":"reason!='callback_host_not_allowed'";
          this.run(`DELETE FROM subscription_recent_overflow WHERE agent=? AND ${partition} AND seq NOT IN (SELECT seq FROM subscription_recent_overflow WHERE agent=? AND ${partition} ORDER BY seq DESC LIMIT ?)`,agent,agent,OVERFLOW_LIMIT);
        }
        event='';hostname='';reason=success?'success_capacity':'failure_capacity';
      }else if(!success){
        // Promote a surviving overflow detail when an old retained group expires.
        // Preserve its first timestamp/count and avoid duplicate detail rows.
        const previous=this.get('SELECT * FROM subscription_recent_overflow WHERE agent=? AND event=? AND hostname=? AND reason=?',agent,event,hostname,reason);
        if(previous){
          this.run('DELETE FROM subscription_recent_overflow WHERE seq=?',previous.seq);
          this.run('INSERT INTO subscription_attempt_groups VALUES(?,?,?,?,?,?,?)',agent,event,hostname,reason,previous.first_at,now,Math.min(previous.count+1,2147483647));
          this.queued();return;
        }
      }
    }
    this.run(`INSERT INTO subscription_attempt_groups VALUES(?,?,?,?,?,?,1)
      ON CONFLICT(agent,event,hostname,reason) DO UPDATE SET last_at=excluded.last_at,count=min(count+1,2147483647)`,agent,event,hostname,reason,now,now);
    this.queued();
  }
  subscriptionAttempts(){
    return this.all(`SELECT agent,event,hostname,reason,first_at,last_at,count,0 AS overflow FROM subscription_attempt_groups WHERE last_at>?
      UNION ALL SELECT agent,event,hostname,reason,first_at,last_at,count,1 AS overflow FROM subscription_recent_overflow WHERE last_at>?
      ORDER BY last_at DESC,first_at DESC,agent,event,hostname,reason`,this.now()-DIAGNOSTIC_TTL,this.now()-DIAGNOSTIC_TTL)
      .map(r=>({agent:r.agent||null,event:r.event||null,hostname:r.hostname||null,reason:r.reason,count:r.count,first_at:iso(r.first_at),last_at:iso(r.last_at),...(r.overflow?{overflow:true}:{})}));
  }
  subscriptionRenewals(){
    return this.all('SELECT * FROM subscription_renewal_observations ORDER BY agent,event').filter(r=>this.cfg.agents.has(r.agent)).map(r=>({
      agent:r.agent,event:r.event,accepted_at:iso(r.accepted_at),refresh_before:iso(r.refresh_before),
      previous_active:r.previous_active==null?null:!!r.previous_active,same_credential_epoch:r.same_credential_epoch==null?null:!!r.same_credential_epoch,previous_existed:!!r.previous_existed,same_url:r.same_url==null?null:!!r.same_url,same_secret:r.same_secret==null?null:!!r.same_secret,
      known_refresh:!!r.known_refresh,used_expiry_grace:!!r.used_expiry_grace,delta_ms:r.delta_ms,requested_ttl_ms:r.requested_ttl_ms
    }));
  }
  // Rebind on restart/config repair without a new provider challenge. Never
  // rebind a different identity epoch or a revoked/unverified subscription.
  rebindWaiting(only){
    const now=this.now(),subscriptions=only?[only]:this.all("SELECT * FROM subscriptions WHERE active=1 AND expires_at>?",now);
    for(const sub of subscriptions){
      if(this.activeSub(sub.agent,sub.name)?.id!==sub.id)continue;
      const rows=this.all(`SELECT id,deadline FROM deliveries WHERE target=? AND target_epoch=? AND name=? AND channel='mcp' AND state='waiting' AND deadline>? ORDER BY ${PRIORITY},created_at,seq`,sub.agent,sub.fingerprint,sub.name,now);
      paceRows(rows,now,(row,at)=>this.run("UPDATE deliveries SET state='pending',sub_id=?,next_at=min(deadline,max(?,coalesce(retry_ready_at,0))),error=NULL WHERE id=?",sub.id,at,row.id));
      if(rows.length)this.queued();
    }
  }
  subscriptionRevision(agent,name){
    return JSON.stringify(this.all('SELECT id,acceptance_seq FROM subscriptions WHERE agent=? AND name=? ORDER BY id',agent,name));
  }
  putSubscription(s,diagnosticHostname,observation){
    return this.tx(()=>{
      requireThat(this.validSubscription(s),'unauthorized','Subscription credential revoked',401);
      this.checkSubscriptionReplacement(s);
      const old=this.get('SELECT * FROM subscriptions WHERE id=?',s.id),now=this.now();
      // Existing v0.10 records lack acceptance order. Prefer an active current
      // record, then the most recently expiring legacy record; new enrollments
      // have a monotonic acceptance sequence even when the clock ties.
      const prior=observation?.priorId?this.get('SELECT * FROM subscriptions WHERE id=? AND agent=? AND name=?',observation.priorId,s.agent,s.name):this.latestSub(s.agent,s.name);
      if(observation?.before!==undefined)requireThat(observation.before===this.subscriptionRevision(s.agent,s.name),'subscription_conflict','Subscription changed during verification; retry',429,1);
      const seq=(this.get('SELECT max(acceptance_seq) AS n FROM subscriptions WHERE agent=? AND name=?',s.agent,s.name).n??0)+1;
      const sameEpoch=old?.id===prior?.id&&old?.fingerprint===s.fingerprint&&old?.auth_fingerprint===s.auth_fingerprint&&old?.auth_scope===s.auth_scope&&old.expires_at>now-REFRESH_GRACE;
      const previous=sameEpoch?(old.secret!==s.secret?old.secret:(old.rotate_until>now?old.previous_secret:null)):null;
      this.run(`INSERT INTO subscriptions(id,agent,fingerprint,name,url,secret,previous_secret,rotate_until,expires_at,active,auth_scope,auth_fingerprint)
        VALUES(?,?,?,?,?,?,?,?,?,1,?,?)
        ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint,secret=excluded.secret,previous_secret=excluded.previous_secret,rotate_until=excluded.rotate_until,expires_at=excluded.expires_at,active=1,auth_scope=excluded.auth_scope,auth_fingerprint=excluded.auth_fingerprint`,
        s.id,s.agent,s.fingerprint,s.name,s.url,s.secret,previous,previous?(old?.secret!==s.secret?now+600000:old.rotate_until):null,s.expires_at,s.auth_scope,s.auth_fingerprint);
      this.run('UPDATE subscriptions SET acceptance_seq=? WHERE id=?',seq,s.id);
      this.run('UPDATE subscriptions SET active=0 WHERE agent=? AND name=? AND id!=?',s.agent,s.name,s.id);
      if(this.cfg.operatorFingerprint&&observation){
        this.run(`INSERT INTO subscription_renewal_observations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(agent,event) DO UPDATE SET accepted_at=excluded.accepted_at,refresh_before=excluded.refresh_before,previous_existed=excluded.previous_existed,same_url=excluded.same_url,same_secret=excluded.same_secret,known_refresh=excluded.known_refresh,used_expiry_grace=excluded.used_expiry_grace,delta_ms=excluded.delta_ms,requested_ttl_ms=excluded.requested_ttl_ms,previous_active=excluded.previous_active,same_credential_epoch=excluded.same_credential_epoch`,s.agent,s.name,now,s.expires_at,prior?1:0,prior?Number(prior.url===s.url):null,prior?Number(equal(prior.secret,s.secret)):null,Number(observation.knownRefresh),Number(observation.usedExpiryGrace),prior?now-prior.expires_at:null,observation.requestedTtlMs,prior?.active??null,prior?Number(prior.fingerprint===s.fingerprint&&prior.auth_fingerprint===s.auth_fingerprint&&prior.auth_scope===s.auth_scope):null);
      }
      this.run("UPDATE deliveries SET state='failed',error='credential_revoked' WHERE target=? AND target_epoch!=? AND state IN ('pending','waiting')",s.agent,s.fingerprint);
      this.rebindWaiting(s);
      if(diagnosticHostname!==undefined)this.recordSubscriptionAttempt(s.agent,s.name,diagnosticHostname,'accepted');
      this.queued();
      return {id:s.id,refreshBefore:iso(s.expires_at),cursor:null,truncated:false};
    })
  }
  unsubscribe(agent,id){
    key(id);const s=this.get('SELECT * FROM subscriptions WHERE id=? AND agent=? AND fingerprint=?',id,agent.id,agent.fingerprint);
    if(s){
      requireThat(agent.scope!=='capability'||s.auth_scope==='capability'&&s.auth_fingerprint===agent.capabilityFingerprint,'forbidden','Cannot unsubscribe a different credential',403);
      this.tx(()=>{
        this.run('UPDATE subscriptions SET active=0 WHERE id=?',id);
        this.run("UPDATE deliveries SET state='waiting',error='unsubscribed',next_at=deadline WHERE sub_id=? AND state='pending'",id);
        this.queued();
      });
    }
    return {};
  }
  closeNotifications(id,reason){
    this.run("UPDATE deliveries SET state='superseded',error=? WHERE request_id=? AND name IN (?,?) AND state IN ('pending','waiting')",reason,id,REQUEST_EVENT,UPDATE_EVENT);
  }
  enqueueEvent(r,name,agent,data,updateId=null,eventAt=this.now(),includeSink=true){
    const a=this.cfg.agents.get(agent);if(!a)return;
    const sub=this.activeSub(agent,name),id='evt_'+newId(),now=this.now();
    const deadline=name===REQUEST_EVENT||name===UPDATE_EVENT?r.expires_at:Math.max(r.expires_at,eventAt+RESULT_DELIVERY_WINDOW);
    // Keep the existing MCP event schema stable; question_id is sink metadata only.
    const {question_id:_,...mcpData}=data;
    const payload=JSON.stringify({eventId:id,name,timestamp:iso(eventAt),data:r.route?{...mcpData,route:r.route}:mcpData,cursor:null});
    this.run("INSERT INTO deliveries(id,request_id,target,target_epoch,sub_id,update_id,name,payload,state,created_at,next_at,deadline) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      id,r.id,agent,a.fingerprint,sub?.id??null,updateId,name,payload,sub?'pending':'waiting',eventAt,sub?now:deadline,deadline);
    // A configured, event-specific sink is independent of MCP enrollment.
    // No message/result/update text passes through this secondary channel.
    const sink=includeSink&&a.notificationSink;
    if(sink&&sink.events.includes(name)&&(name!==UPDATE_EVENT||sink.updateKinds.includes(data.kind))){
      const sinkId='evt_'+newId();
      const meta={ledger_id:this.ledgerId,...(r.route?{route:r.route}:{}),request_id:r.id,sender:r.sender,recipient:r.recipient,target:agent,state:r.state,
        ...(updateId?{update_id:updateId,kind:data.kind,actor:data.actor,seq:data.seq,...((data.question_id||data.kind==='question')?{question_id:data.question_id??updateId}:{})}:{}),
        summary:({'relay.requested':'Request available','relay.updated':'Conversation updated','relay.completed':'Receipt available','relay.cancelled':'Request cancelled','relay.expired':'Request expired','relay.late_result':'Late result available'})[name]};
      const sinkPayload=JSON.stringify({eventId:sinkId,name,channel:'sink',timestamp:iso(eventAt),data:meta,cursor:null});
      this.run("INSERT INTO deliveries(id,request_id,target,target_epoch,name,payload,state,created_at,next_at,deadline,channel,sink_epoch,sink_update_id) VALUES(?,?,?,?,?,?,'pending',?,?,?,'sink',?,?)",sinkId,r.id,agent,a.fingerprint,name,sinkPayload,eventAt,now,deadline,sink.epoch,updateId);
    }
    this.queued();
  }
  enqueue(r,name,agent,eventAt=this.now(),includeSink=true){
    const value=name===REQUEST_EVENT?r.message:name===RESULT_EVENT?r.result:'';
    const truncated=Buffer.byteLength(value,'utf8')>8192;
    let preview=value;if(truncated){preview='';let bytes=0;for(const ch of value){bytes+=Buffer.byteLength(ch);if(bytes>8192)break;preview+=ch}}
    const data={request_id:r.id,sender:r.sender,recipient:r.recipient,root_id:r.root_id,parent_id:r.parent_id,hops:r.hops,
      ...(name===REQUEST_EVENT?{message:preview}:name===RESULT_EVENT?{result:preview,receipt_id:r.receipt_id}:{state:r.state,...(name===LATE_EVENT?{has_late_result:true}:{})}),...(truncated?{truncated:true}:{})};
    this.enqueueEvent(r,name,agent,data,null,eventAt,includeSink);
  }
  send(agent,input,previewBudget=null){
    fields(input,['to','message','idempotency_key','parent_id','parent_claim_token','route']);
    const to=key(input.to,'recipient'), message=text(input.message,'message',MESSAGE_LIMIT), idem=key(input.idempotency_key,'idempotency key');
    const parentId=input.parent_id==null?null:key(input.parent_id,'parent id');
    requireThat(parentId||input.parent_claim_token==null,'invalid_arguments','parent_claim_token requires parent_id');
    requireThat(agent.canSendTo.includes(to),'forbidden','Recipient is not allowed',403);
    const route=input.route;
    const hash=digest(JSON.stringify(route?[to,message,parentId,route]:[to,message,parentId]));
    return this.tx(()=>{
      this.expire();
      const prior=this.get('SELECT id,state,created_at,body_hash FROM requests WHERE sender=? AND idem=?',agent.id,idem);
      if(prior&&(!['pending','acknowledged'].includes(prior.state)&&this.now()-prior.created_at>=30*86400000))this.run('UPDATE requests SET idem=? WHERE id=?','expired-key:'+prior.id,prior.id);
      else if(prior){requireThat(prior.body_hash===hash,'idempotency_conflict','Idempotency key was used with different data',409);return {request:this.view(agent,prior.id,previewBudget),duplicate:true}}
      requireThat(route===undefined||(this.cfg.routes.has(route)&&(!this.cfg.agents.get(to).routes||this.cfg.agents.get(to).routes.has(route))),'invalid_arguments','Unknown route');
      this.expire();
      this.rateWindow('SELECT count(*) AS n,min(created_at) AS oldest FROM requests WHERE sender=? AND created_at>?',[agent.id],30,'Thirty new requests per minute per sender');
      requireThat(this.get("SELECT count(*) AS n FROM requests WHERE recipient=? AND state IN ('pending','acknowledged')",to).n<100,'inbox_full','Recipient has 100 active requests',429,30);
      let hops=1,path=[agent.id,to],root,expires=this.now()+this.cfg.requestTtlMs;
      if(parentId){
        const p=this.get('SELECT id,recipient,state,hops,path,root_id,expires_at FROM requests WHERE id=?',parentId);
        requireThat(p&&p.recipient===agent.id,'not_found','Parent request not found',404);
        requireThat(['pending','acknowledged'].includes(p.state),'parent_closed','Parent request is closed',409);
        this.validateWorkClaim(agent,p,input.parent_claim_token);
        const rootState=p.root_id===p.id?p.state:this.get('SELECT state FROM requests WHERE id=?',p.root_id)?.state;
        requireThat(['pending','acknowledged'].includes(rootState),'parent_closed','Root request is closed',409);
        hops=p.hops+1;path=[...JSON.parse(p.path),to];root=p.root_id;expires=Math.min(expires,p.expires_at);
        requireThat(hops<=this.cfg.maxHops,'hop_limit','Maximum relay hops reached',409);
        requireThat(new Set(path).size===path.length,'relay_cycle','Cannot revisit an agent in the relay chain',409);
        const children=this.get("SELECT count(*) AS n FROM requests WHERE parent_id=? AND state!='cancelled'",parentId).n;
        requireThat(children<3,'fanout_limit','Maximum three children per request',409);
      }
      const id=newId(),now=this.now();
      this.run("INSERT INTO requests(id,sender,recipient,idem,body_hash,message,parent_id,root_id,hops,path,state,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?)",id,agent.id,to,idem,hash,message,parentId,root??id,hops,JSON.stringify(path),now,expires);
      if(route)this.run('UPDATE requests SET route=? WHERE id=?',route,id);
      this.run('INSERT INTO request_order VALUES(?,(SELECT coalesce(max(seq),0)+1 FROM request_order))',id);
      // Construct the event from the exact values just inserted in this transaction.
      // The public response still reads authoritative state and delivery rows.
      this.enqueue({id,sender:agent.id,recipient:to,message,route,parent_id:parentId,root_id:root??id,hops,state:'pending',expires_at:expires},REQUEST_EVENT,to);
      return {request:this.view(agent,id,previewBudget),duplicate:false,...(expires-now<300000?{warning:'Request expires in less than five minutes'}:{})};
    });
  }
  renotifyMissing(agent,id,claimToken,event=REQUEST_EVENT,deliveryId,replay){
    return this.tx(()=>{
      const r=this.visible(agent,id);
      requireThat(this.cfg.agents.get(r.sender)?.canSendTo.includes(r.recipient)&&this.cfg.agents.has(r.recipient),'forbidden','Peer authorization revoked',403);
      if(deliveryId!==undefined){
        const existing=this.get('SELECT * FROM deliveries WHERE request_id=? AND id=?',id,key(deliveryId,'delivery id'));
        requireThat(existing,'not_found','Delivery not found',404);
        if(existing.name===REQUEST_EVENT&&!(replay!==undefined&&existing.channel==='sink'&&existing.target===agent.id)){
          requireThat(r.sender===agent.id,'forbidden','Only original sender can restore a request notice',403);
          requireThat(['pending','acknowledged'].includes(r.state),'request_closed','Request is closed',409);
          if(r.parent_id){const parent=this.raw(r.parent_id);
            requireThat(parent?.recipient===agent.id&&['pending','acknowledged'].includes(parent.state),'parent_closed','Parent request is closed',409);
            this.validateWorkClaim(agent,parent,claimToken);
          }else requireThat(claimToken==null,'invalid_arguments','Root sender does not use a work lease');
        }else{
          requireThat(existing.target===agent.id,'forbidden','Only intended participant can recover this notice',403);
          requireThat(claimToken==null,'invalid_arguments','Own notification recovery does not use a lease');
          if([REQUEST_EVENT,UPDATE_EVENT].includes(existing.name))requireThat(['pending','acknowledged'].includes(r.state),'request_closed','Request is closed',409);
        }
        return this.recoverExisting(agent,r,existing,replay);
      }
      let target,at;
      if(event===REQUEST_EVENT){
        requireThat(r.sender===agent.id,'forbidden','Only original sender can restore a request notice',403);
        requireThat(['pending','acknowledged'].includes(r.state),'request_closed','Request is closed',409);
        if(r.parent_id){const parent=this.raw(r.parent_id);
          requireThat(parent?.recipient===agent.id&&['pending','acknowledged'].includes(parent.state),'parent_closed','Parent request is closed',409);
          this.validateWorkClaim(agent,parent,claimToken);
        }else requireThat(claimToken==null,'invalid_arguments','Root sender does not use a work lease');
        target=r.recipient;at=r.created_at;
      }else{
        // Terminal facts may be restored only to the authenticated participant's
        // own subscription. No guessing a historical credential epoch.
        requireThat(claimToken==null,'invalid_arguments','Terminal recovery does not use a lease');
        target=agent.id;
        if(event===EXPIRE_EVENT){requireThat(r.state==='expired','request_not_expired','Request is not expired',409);at=r.expires_at}
        else if(event===LATE_EVENT){requireThat(agent.id===r.sender,'forbidden','Only sender receives late evidence',403);const late=this.get('SELECT recorded_at FROM late_results WHERE request_id=?',id);requireThat(late,'late_result_missing','No late evidence',409);at=late.recorded_at}
        else if(event===CANCEL_EVENT){requireThat(agent.id===r.recipient&&r.state==='cancelled','forbidden','Only cancelled recipient can recover a cancellation notice',403);const existing=this.get("SELECT * FROM deliveries WHERE request_id=? AND name=? AND target=? AND channel='mcp'",id,event,target);requireThat(existing,'not_found','No recorded cancellation notice',404);return this.recoverExisting(agent,r,existing);}
        else if(event===RESULT_EVENT){requireThat(agent.id===r.sender,'forbidden','Only sender receives receipts',403);requireThat(r.state==='completed','request_not_completed','Request not completed',409);at=r.completed_at}
        else requireThat(false,'invalid_arguments','Unsupported recovery event');
      }
      const deadline=event===REQUEST_EVENT?r.expires_at:Math.max(r.expires_at,at+RESULT_DELIVERY_WINDOW);
      requireThat(deadline>this.now(),'delivery_window_expired','Historical notification window expired',409);
      const existing=this.get("SELECT * FROM deliveries WHERE request_id=? AND name=? AND target=? AND channel='mcp'",id,event,target);
      if(existing)return this.recoverExisting(agent,r,existing);
      this.checkRecoveryBudget(agent,event===REQUEST_EVENT&&deadline-this.now()<=120000?100:RECOVERY_RATE);
      this.enqueue(r,event,target,at,false);
      const created=this.get("SELECT id FROM deliveries WHERE request_id=? AND name=? AND target=? AND channel='mcp'",id,event,target);
      this.run('INSERT INTO manual_recovery VALUES(?,?,?)',created.id,agent.id,this.now());
      this.run("UPDATE deliveries SET error='manual_retry' WHERE id=? AND state='pending'",created.id);
      return {request:this.view(agent,id),duplicate:false,recovery:'created',event_id:created.id};
    });
  }
  recoverExisting(agent,r,existing,replay){
    requireThat(existing.deadline>this.now(),'delivery_window_expired','Historical notification window expired',409);
    const epoch=this.cfg.agents.get(existing.target)?.fingerprint;
    const credentialFailure=['credential_revoked','acl_revoked','credential_or_acl_revoked','sink_configuration_changed'].includes(existing.error);
    if(replay!==undefined){
      fields(replay,['receipt_id','state','key']);key(replay.key,'replay key');
      requireThat(existing.channel==='sink'&&['expired','suppressed','unknown'].includes(replay.state),'invalid_arguments','Only expired, suppressed or explicitly unknown sink receipts may be replayed');
      requireThat(replay.receipt_id==null||typeof replay.receipt_id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(replay.receipt_id),'invalid_arguments','Invalid receipt ID');
      const receipt=replay.receipt_id??'';
      const prior=this.get('SELECT * FROM sink_replays WHERE delivery_id=? AND replay_key=?',existing.id,replay.key);
      if(prior){
        requireThat(prior.receipt_id===receipt&&prior.upstream_state===replay.state,'idempotency_conflict','Replay key already used',409);
        return {request:this.view(agent,r.id),duplicate:true,recovery:'replayed',event_id:existing.id,replay_epoch:prior.epoch};
      }
      const sink=this.cfg.agents.get(existing.target)?.notificationSink,now=this.now();
      requireThat(existing.state==='accepted'&&existing.accepted_at!=null&&sink?.museKnockToken&&epoch&&sink.events.includes(existing.name)&&(existing.name!==UPDATE_EVENT||sink.updateKinds.includes(JSON.parse(existing.payload).data.kind)),'recovery_not_allowed','Current accepted delivery and configured direct sink required',409);
      const sameSink=sink.epoch===existing.sink_epoch;
      const uncertain=!existing.upstream_receipt_id||!sameSink||existing.target_epoch!==epoch;
      // Unverifiable/rotated receipts are a deliberate recipient-side recovery,
      // never a way for a sender to force new doorbells after credentials rotate.
      if(uncertain){
        requireThat(agent.id===existing.target&&agent.scope==='full','forbidden','Only full target identity can authorize uncertain replay',403);
        requireThat(replay.state==='unknown'&&receipt===(existing.upstream_receipt_id??''),'recovery_not_allowed','Attest unknown state and match any recorded receipt',409);
      }else requireThat(replay.state!=='unknown'&&receipt===existing.upstream_receipt_id,'recovery_not_allowed','Current receipt ID required',409);
      const age=uncertain?SINK_UNKNOWN_AGE:replay.state==='expired'?SINK_EXPIRED_AGE:60000;
      requireThat(now-existing.accepted_at>=age,'replay_too_early','Accepted delivery is too recent for this replay state',409);
      requireThat(existing.replay_epoch<SINK_REPLAY_LIMIT,'replay_limit','Maximum three replay epochs per delivery',409);
      this.takeRecovery(agent,existing.id,existing.deadline,existing.name);
      const next=existing.replay_epoch+1;
      this.run('INSERT INTO sink_replays VALUES(?,?,?,?,?,?)',existing.id,next,receipt,replay.state,replay.key,now);
      this.run("UPDATE deliveries SET replay_epoch=?,upstream_receipt_id=NULL,state='pending',next_at=?,retry_ready_at=NULL,error='manual_retry',attempts=0,accepted_at=NULL,http_status=NULL,sink_epoch=?,target_epoch=? WHERE id=?",next,now,sink.epoch,epoch,existing.id);
      this.queued();return {request:this.view(agent,r.id),duplicate:false,recovery:'replayed',event_id:existing.id,replay_epoch:next};
    }
    const recoverable=(existing.state==='failed'&&(/^http_4[0-9]{2}$/.test(existing.error??'')||credentialFailure||existing.error==='upstream_receipt_unrecognized'))||
      (existing.state==='waiting'&&existing.target_epoch!==epoch);
    if(!recoverable)return {request:this.view(agent,r.id),duplicate:true,recovery:existing.state,event_id:existing.id,
      ...(existing.state==='failed'&&existing.error==='retry_after_beyond_deadline'?
        {can_retry:false,reason:existing.error,delivery_deadline:iso(existing.deadline)}:{})};
    const sink=existing.channel==='sink'?this.cfg.agents.get(existing.target)?.notificationSink:null;
    const sub=existing.channel==='sink'?null:this.activeSub(existing.target,existing.name);
    // Explicit authorization from current sender/target above is required even
    // for a previous 404 that predates credential rotation. Never replay accepted.
    requireThat(epoch&&(existing.channel==='sink'?sink?.events.includes(existing.name)&&(existing.name!==UPDATE_EVENT||sink.updateKinds.includes(JSON.parse(existing.payload).data.kind)):!!sub),'recovery_not_allowed','Current verified subscription or configured sink required',409);
    this.takeRecovery(agent,existing.id,existing.deadline,existing.name);
    this.run("UPDATE deliveries SET state='pending',next_at=?,retry_ready_at=?,sub_id=?,target_epoch=?,sink_epoch=?,error='manual_retry' WHERE id=?",this.now(),this.now(),sub?.id??null,epoch,sink?.epoch??null,existing.id);this.queued();
    return {request:this.view(agent,r.id),duplicate:false,recovery:'requeued',event_id:existing.id};
  }
  checkRecoveryBudget(agent,limit=RECOVERY_RATE,excludeEvent=null){
    const now=this.now(),row=this.get('SELECT count(*) AS n,min(last_at) AS oldest FROM manual_recovery WHERE agent=? AND last_at>? AND (? IS NULL OR event_id!=?)',agent.id,now-60000,excludeEvent,excludeEvent);
    if(row.n>=limit)throw new RelayError('rate_limit','Manual recovery budget exhausted; retry later',429,Math.ceil((row.oldest+60000-now)/1000));
  }
  takeRecovery(agent,eventId,deadline,name){
    const row=this.get('SELECT last_at FROM manual_recovery WHERE event_id=?',eventId),now=this.now();
    const cooldown=row?Math.min(RECOVERY_COOLDOWN,Math.max(1000,Math.floor((deadline-row.last_at)/10))):0;
    if(row&&row.last_at+cooldown>now)throw new RelayError('recovery_cooldown','Manual recovery is cooling down',429,Math.ceil((row.last_at+cooldown-now)/1000));
    const urgent=[REQUEST_EVENT,UPDATE_EVENT].includes(name)&&deadline-now<=120000;
    const kind=urgent&&name===UPDATE_EVENT?this.get("SELECT json_extract(payload,'$.data.kind') AS kind FROM deliveries WHERE id=?",eventId)?.kind:null;
    const reserved=['question','answer','blocked'].includes(kind);
    this.checkRecoveryBudget(agent,reserved?130:urgent?100:RECOVERY_RATE,eventId);
    this.run('INSERT INTO manual_recovery VALUES(?,?,?) ON CONFLICT(event_id) DO UPDATE SET agent=excluded.agent,last_at=excluded.last_at',eventId,agent.id,now);
  }
  acknowledge(agent,id,previewBudget=null){
    return this.tx(()=>{const r=this.visible(agent,id,true);requireThat(r.recipient===agent.id,'forbidden','Only recipient can acknowledge',403);
      requireThat(['pending','acknowledged'].includes(r.state),'request_closed','Request is closed',409);
      requireThat(!this.latestLeaseMetadata(id),'claim_required','Use the claim API for a leased task',409);
      if(r.state==='pending')this.run("UPDATE requests SET state='acknowledged',acknowledged_at=? WHERE id=?",this.now(),id);
      return this.view(agent,id,previewBudget);});
  }
  reply(agent,id,result,claimToken,previewBudget=null){
    text(result,'result',RESULT_LIMIT);
    return this.tx(()=>{const r=this.projectedRow(agent,id,terminalFields+',r.state');requireThat(r.recipient===agent.id,'forbidden','Only recipient can reply',403);
      // Do not pull the original request/large stored result into JS to check a duplicate.
      // Binary equality compares the entire well-formed UTF-8 including embedded NUL.
      if(r.state==='completed'){requireThat(this.get('SELECT CAST(result AS BLOB)=CAST(? AS BLOB) AS same FROM requests WHERE id=?',result,id)?.same===1,'reply_conflict','Different result already recorded',409);return {request:this.view(agent,id,previewBudget),duplicate:true}}
      if(['expired','cancelled'].includes(r.state)){
        const c=this.currentWorkClaim(id);
        // Only the most recent owner may preserve evidence. Never revive an expired task.
        if(c)requireThat(typeof claimToken==='string'&&equal(claimToken,c.token)&&c.fingerprint===agent.fingerprint,'claim_required','Latest work claim required for late result',409);
        else requireThat(claimToken==null,'claim_not_found','This request has no work lease',409);
        const late=this.get('SELECT CAST(result AS BLOB)=CAST(? AS BLOB) AS same FROM late_results WHERE request_id=?',result,id);
        if(late)requireThat(late.same===1,'reply_conflict','Different late result already recorded',409);
        else{this.run('INSERT INTO late_results VALUES(?,?,?,?)',id,result,c?.generation??null,this.now());this.enqueue(r,LATE_EVENT,r.sender)}
        this.notify(id);
        return {request:this.view(agent,id,previewBudget),duplicate:!!late,late:true};
      }
      requireThat(['pending','acknowledged'].includes(r.state),'request_closed','Request is closed',409);
      this.validateWorkClaim(agent,r,claimToken);
      requireThat(!this.get("SELECT id FROM requests WHERE parent_id=? AND state IN ('pending','acknowledged') LIMIT 1",id),'children_pending','Complete or cancel outstanding child requests first',409);
      const now=this.now(),receipt='receipt_'+newId();
      this.run("UPDATE requests SET state='completed',acknowledged_at=coalesce(acknowledged_at,?),result=?,receipt_id=?,completed_at=? WHERE id=?",now,result,receipt,now,id);
      this.closeNotifications(id,'request_completed');
      this.retainDeltas(id);this.enqueue({...r,state:'completed',result,receipt_id:receipt},RESULT_EVENT,r.sender);this.notify(id);this.queued();
      return {request:this.view(agent,id,previewBudget),duplicate:false};
    })
  }
  waitUntilKey(key){
    return this.get('SELECT next_at FROM sink_pacing WHERE endpoint=?',key)?.next_at??0;
  }
  endpointNotBefore(url){return this.waitUntilKey(digest(url))}
  extendWaitKey(key,at){
    // Keys are opaque endpoint digests or bounded identity/event enrollment slots.
    // Only expired holds are discarded. Never store or log a raw URL here.
    this.run('DELETE FROM sink_pacing WHERE next_at<=?',this.now());
    this.run('INSERT INTO sink_pacing VALUES(?,?) ON CONFLICT(endpoint) DO UPDATE SET next_at=max(next_at,excluded.next_at)',key,at);
  }
  claim(channel=null){
    return this.tx(()=>{
      const now=this.now();this.expire();
      this.run("UPDATE deliveries SET state='pending',lease=NULL,lease_until=NULL WHERE state='sending' AND lease_until<=? AND deadline>?",now,now);
      this.run("UPDATE deliveries SET state='failed',error='delivery_window_expired',lease=NULL,lease_until=NULL WHERE state='sending' AND lease_until<=?",now);
      this.run("UPDATE deliveries SET state='failed',error='delivery_window_expired' WHERE state IN ('waiting','pending') AND deadline<=?",now);
      // Do not overlap network calls for one request. Other requests still use
      // four-way concurrency. A missing subscription must not block another event.
      const job=this.get(`SELECT d.* FROM deliveries d WHERE d.state='pending' AND (? IS NULL OR d.channel=?) AND d.next_at<=?
        AND NOT EXISTS(SELECT 1 FROM deliveries p WHERE p.request_id=d.request_id AND p.channel=d.channel AND p.state='sending')
        ORDER BY CASE WHEN d.deadline<=? THEN 0 WHEN d.attempts=0 OR coalesce(d.retry_ready_at,d.next_at)<=? THEN 1 ELSE 2 END, CASE WHEN d.deadline<=? THEN d.deadline WHEN d.attempts=0 THEN d.created_at WHEN coalesce(d.retry_ready_at,d.next_at)<=? THEN coalesce(d.retry_ready_at,d.next_at) ELSE 0 END, (${PRIORITY})+CASE WHEN EXISTS(SELECT 1 FROM manual_recovery m WHERE m.event_id=d.id AND m.last_at>?) AND (d.attempts>0 OR d.name!='relay.requested') AND d.deadline>? THEN 1 ELSE 0 END,
          CASE WHEN EXISTS(SELECT 1 FROM manual_recovery m WHERE m.event_id=d.id AND m.last_at>?) AND (d.attempts>0 OR d.name!='relay.requested') AND d.deadline>? THEN 1 ELSE 0 END,d.next_at,d.created_at,d.seq LIMIT 1`,channel,channel,now,now+120000,now-RETRY_AGE,now+120000,now-RETRY_AGE,now-60000,now+60000,now-60000,now+60000);
      if(!job)return null;
      // The immutable delivery payload is already in job. Eligibility needs
      // the current participant identities and state, not the task bodies.
      const r=this.get('SELECT sender,recipient,state FROM requests WHERE id=?',job.request_id),a=this.cfg.agents.get(job.target);
      if(a?.fingerprint!==job.target_epoch||!this.cfg.agents.get(r.sender)?.canSendTo.includes(r.recipient)||!this.cfg.agents.has(r.recipient)){
        this.run("UPDATE deliveries SET state='failed',error=? WHERE id=?",a?.fingerprint!==job.target_epoch?"credential_revoked":"acl_revoked",job.id);return {skipped:true}
      }
      if([REQUEST_EVENT,UPDATE_EVENT].includes(job.name)&&!['pending','acknowledged'].includes(r.state)){
        this.run("UPDATE deliveries SET state='superseded',error='request_closed' WHERE id=?",job.id);return {skipped:true}
      }
      const sink=job.channel==='sink'?a.notificationSink:null;
      if(job.channel==='sink'&&(!sink||sink.epoch!==job.sink_epoch||!sink.events.includes(job.name)||(job.name===UPDATE_EVENT&&!sink.updateKinds.includes(JSON.parse(job.payload).data.kind)))){
        this.run("UPDATE deliveries SET state='failed',error='sink_configuration_changed' WHERE id=?",job.id);return {skipped:true};
      }
      const sub=job.channel==='sink'?{id:'sink_'+job.target,url:sink.url,secret:sink.secret,museKnockToken:sink.museKnockToken}:this.activeSub(job.target,job.name);
      if(!sub){
        this.run("UPDATE deliveries SET state='waiting',error='no_active_subscription',next_at=deadline WHERE id=?",job.id);
        return {skipped:true};
      }
      const notBefore=this.endpointNotBefore(sub.url);
      if(notBefore>now){
        // Only advance due work sharing this routing identity. For MCP the
        // active URL is chosen by target + event; other event names may differ.
        const clause=job.channel==='sink'?'sink_epoch=?':'name=?';
        this.run(`UPDATE deliveries SET next_at=min(?,deadline) WHERE id IN
          (SELECT id FROM deliveries WHERE target=? AND target_epoch=? AND channel=? AND ${clause}
           AND state='pending' AND next_at<=? AND deadline>? ORDER BY seq LIMIT 128)`,
          notBefore,job.target,job.target_epoch,job.channel,job.channel==='sink'?job.sink_epoch:job.name,now,now);
        return {skipped:true};
      }
      if(sink?.museKnockToken)this.run('INSERT INTO sink_pacing VALUES(?,?) ON CONFLICT(endpoint) DO UPDATE SET next_at=max(next_at,excluded.next_at)',digest(sub.url),now+20000);
      const lease=newId();
      this.run("UPDATE deliveries SET sub_id=?,state='sending',attempts=attempts+1,lease=?,lease_until=? WHERE id=?",job.channel==='sink'?null:sub.id,lease,now+30000,job.id);
      return {...job,sub_id:sub.id,attempts:job.attempts+1,lease,sub};
    })
  }
  finish(job,{accepted,status,error,retry,retryAfterMs,receiptId}){
    return this.tx(()=>{
      const now=this.now(),r=this.get('SELECT state FROM requests WHERE id=?',job.request_id);
      const closed=[REQUEST_EVENT,UPDATE_EVENT].includes(job.name)&&!['pending','acknowledged'].includes(r.state);
      const backoff=Math.min(3600000,1000*(2**Math.min(12,job.attempts-1)));
      const jitter=Number.parseInt(digest(job.id+job.attempts).slice(0,6),16)%Math.max(1,Math.floor(backoff/10));
      const remaining=job.deadline-now;
      const waitMs=retry&&retryAfterMs>0?retryAfterMs:0;
      const notBefore=Math.min(8640000000000000,now+waitMs);
      if(waitMs)this.extendWaitKey(digest(job.sub.url),Math.max(notBefore,job.sub.museKnockToken?now+20000:now));
      const deadlineConflict=waitMs>0&&notBefore>=job.deadline;
      // Local backoff may be shortened by time remaining; a provider floor must not be.
      const next=deadlineConflict?job.deadline:Math.max(notBefore,now+Math.min(backoff+jitter,Math.max(1000,Math.floor(remaining/2))));
      const credentialStillValid=this.cfg.agents.get(job.target)?.fingerprint===job.target_epoch;
      const state=accepted?'accepted':closed?'superseded':retry&&credentialStillValid&&remaining>1000&&!deadlineConflict&&next<job.deadline?'pending':'failed';
      if(state==='failed'&&deadlineConflict)error='retry_after_beyond_deadline';
      const changed=this.run("UPDATE deliveries SET state=?,next_at=?,retry_ready_at=?,lease=NULL,lease_until=NULL,http_status=?,error=?,accepted_at=? WHERE id=? AND lease=? AND state='sending'",state,next,state==='pending'?next:null,status??null,error??null,accepted?now:null,job.id,job.lease);
      if(changed.changes===1&&accepted&&job.sub.museKnockToken&&!receiptId)this.run("UPDATE deliveries SET error='upstream_receipt_unrecognized' WHERE id=?",job.id);
      if(changed.changes===1&&accepted&&receiptId&&job.channel==='sink')this.run('UPDATE deliveries SET upstream_receipt_id=? WHERE id=?',receiptId,job.id);
      if(job.channel!=='sink'&&status===410&&changed.changes===1)this.run('UPDATE subscriptions SET active=0 WHERE id=? AND secret=? AND fingerprint=? AND auth_fingerprint=? AND expires_at=? AND acceptance_seq IS ?',job.sub_id,job.sub.secret,job.sub.fingerprint,job.sub.auth_fingerprint,job.sub.expires_at,job.sub.acceptance_seq??null);
    });
  }
}

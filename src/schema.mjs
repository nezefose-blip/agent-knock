// Schema migration is shared by Node SQLite and workerd transactionSync.
// Never change a deployed instance's identity to perform a migration.
import { randomUUID } from 'node:crypto';
export const SCHEMA_VERSION=10;
const DAY=86400000;
export const PRIORITY="CASE WHEN name='relay.late_result' THEN 0 WHEN name IN ('relay.completed','relay.cancelled','relay.expired') THEN 1 WHEN name='relay.requested' THEN 2 WHEN json_extract(payload,'$.data.kind') IN ('question','answer','blocked') THEN 3 ELSE 4 END";
// Compress a recovery batch to the first quarter of the shortest remaining
// window. No row is deliberately scheduled at the edge of expiry.
export function paceRows(rows,now,apply){
  const groups=new Map();
  for(const r of rows){const key=r.target??'';if(!groups.has(key))groups.set(key,[]);groups.get(key).push(r)}
  for(const batch of groups.values()){
    const shortest=batch.reduce((min,r)=>Math.min(min,r.deadline-now),Infinity);
    const spacing=Math.min(250,Math.max(0,Math.floor(shortest/4/Math.max(1,batch.length-1))));
    batch.forEach((r,i)=>apply(r,now+i*spacing));
  }
}
// Read-only preflight, safe even on a ledger this application must not open.
export function checkLedger(db,expected){
  const has=db.get("SELECT 1 AS yes FROM sqlite_master WHERE type='table' AND name='ledger_schema'");
  const latest=has&&db.get('SELECT version,ledger_id FROM ledger_schema ORDER BY version DESC LIMIT 1');
  if(latest&&latest.version>SCHEMA_VERSION)throw Error('Unsupported ledger schema');
  if(expected&&(!latest||latest.ledger_id!==expected||db.get('SELECT 1 AS mismatch FROM ledger_schema WHERE ledger_id IS NOT ? LIMIT 1',expected)))
    throw Error('Ledger identity mismatch; refusing empty or wrong database');
}
export function migrate(db,now,{expectedLedgerId=null,bootstrap}={}){
  return db.tx(()=>{
    // Re-check inside the transaction before any DDL. The base tables and
    // migration must commit together, including when a prior migration fails.
    checkLedger(db,expectedLedgerId);
    bootstrap?.();
    db.exec('CREATE TABLE IF NOT EXISTS ledger_schema(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, ledger_id TEXT NOT NULL)');
    const version=db.get('SELECT max(version) AS n FROM ledger_schema').n??0;
    if(version>SCHEMA_VERSION)throw Error('Unsupported ledger schema');
    if(version===SCHEMA_VERSION)return db.get('SELECT ledger_id FROM ledger_schema WHERE version=?',version).ledger_id;
    if(version===9){const id=db.get('SELECT ledger_id FROM ledger_schema WHERE version=9').ledger_id;secureLegacySubscriptions(db,now,id);return id}
    if(version===8){const id=db.get('SELECT ledger_id FROM ledger_schema WHERE version=8').ledger_id;addRetryFairness(db,now,id);return id}
    if(version===7){const id=db.get('SELECT ledger_id FROM ledger_schema WHERE version=7').ledger_id;addSinkRecovery(db,now,id);return id}
    if(version===6){const id=db.get('SELECT ledger_id FROM ledger_schema WHERE version=6').ledger_id;addRoutes(db,now,id);return id}
    if(version===5){const ledgerId=db.get("SELECT ledger_id FROM ledger_schema WHERE version=5").ledger_id;addObservability(db,now,ledgerId);return ledgerId;}
    if(version===4){const ledgerId=db.get("SELECT ledger_id FROM ledger_schema WHERE version=4").ledger_id;addHardening(db,now,ledgerId);addObservability(db,now,ledgerId);return ledgerId;}
    if(version===3){const ledgerId=db.get("SELECT ledger_id FROM ledger_schema WHERE version=3").ledger_id;addRecovery(db,now,ledgerId);addHardening(db,now,ledgerId);addObservability(db,now,ledgerId);return ledgerId;}
    if(version===2){
      const ledgerId=db.get('SELECT ledger_id FROM ledger_schema WHERE version=2').ledger_id;
      addAggregatedDiagnostics(db,now,ledgerId);
      addRecovery(db,now,ledgerId);
      addHardening(db,now,ledgerId);
      addObservability(db,now,ledgerId);
      return ledgerId;
    }
    if(version===1){
      const ledgerId=db.get('SELECT ledger_id FROM ledger_schema WHERE version=1').ledger_id;
      addSubscriptionDiagnostics(db,now,ledgerId);
      addAggregatedDiagnostics(db,now,ledgerId);
      addRecovery(db,now,ledgerId);
      addHardening(db,now,ledgerId);
      addObservability(db,now,ledgerId);
      return ledgerId;
    }
    const hasTable=name=>!!db.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?",name);
    // Existing v0.5 rows have no subscription credential provenance. Require a
    // verified refresh instead of assuming a revoked capability is still valid.
    const cols=db.all('PRAGMA table_info(subscriptions)').map(x=>x.name);
    if(!cols.includes('auth_scope')){
      db.exec("ALTER TABLE subscriptions ADD COLUMN auth_scope TEXT NOT NULL DEFAULT 'legacy'; ALTER TABLE subscriptions ADD COLUMN auth_fingerprint TEXT; UPDATE subscriptions SET active=0");
    }
    // Preserve event IDs, actual response evidence, claim attempts and order by
    // durable timestamp. Old payloads already contain the original event time.
    const legacy=[];
    for(const table of ['deliveries','update_deliveries']){
      if(!hasTable(table))continue;
      for(const r of db.all(`SELECT d.*,s.agent AS target,s.fingerprint AS target_epoch FROM ${table} d JOIN subscriptions s ON s.id=d.sub_id`)){
        const payload=JSON.parse(r.payload);
        const created=Date.parse(payload.timestamp);
        legacy.push({...r,created_at:Number.isFinite(created)?created:now,update_id:r.update_id??null});
      }
      db.exec(`DROP TABLE ${table}`);
    }
    db.exec(`
      CREATE TABLE deliveries(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        request_id TEXT NOT NULL REFERENCES requests(id), target TEXT NOT NULL,
        target_epoch TEXT NOT NULL, sub_id TEXT REFERENCES subscriptions(id),
        update_id TEXT UNIQUE REFERENCES conversation_updates(id),
        name TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, next_at INTEGER NOT NULL,
        deadline INTEGER NOT NULL, lease TEXT, lease_until INTEGER,
        http_status INTEGER, error TEXT, accepted_at INTEGER
      );
      CREATE UNIQUE INDEX one_lifecycle_delivery ON deliveries(request_id,name,target) WHERE update_id IS NULL;
      CREATE INDEX deliveries_due_idx ON deliveries(state,next_at,seq);
      CREATE INDEX deliveries_request_idx ON deliveries(request_id,state,seq);
      CREATE INDEX deliveries_target_idx ON deliveries(target,name,state);
      CREATE TABLE IF NOT EXISTS delta_cursors(request_id TEXT PRIMARY KEY REFERENCES requests(id), last_seq INTEGER NOT NULL)
    `);
    legacy.sort((a,b)=>a.created_at-b.created_at||a.id.localeCompare(b.id));
    for(const r of legacy){
      const request=db.get('SELECT state,expires_at,completed_at FROM requests WHERE id=?',r.request_id);
      const nonterminal=['relay.requested','relay.updated'].includes(r.name);
      const deadline=nonterminal?request.expires_at:Math.max(request.expires_at,r.created_at+30*DAY);
      let state=r.state,error=r.error;
      if(['waiting','pending','sending'].includes(state)){
        state=nonterminal&&!['pending','acknowledged'].includes(request.state)?'superseded':'waiting';
        error=state==='waiting'?'subscription_reverification_required':'request_closed';
      }
      // Recover old subscription-window expiry where the work is still open.
      if(state==='failed'&&r.error==='subscription_wait_expired'&&deadline>now&&(!nonterminal||['pending','acknowledged'].includes(request.state))){state='waiting';error='subscription_reverification_required'}
      db.run('INSERT INTO deliveries(id,request_id,target,target_epoch,sub_id,update_id,name,payload,state,attempts,created_at,next_at,deadline,http_status,error,accepted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        r.id,r.request_id,r.target,r.target_epoch,r.sub_id,r.update_id,r.name,r.payload,state,r.attempts,r.created_at,state==='waiting'?deadline:r.next_at,deadline,r.http_status,error,r.accepted_at);
    }
    const deltaCols=db.all('PRAGMA table_info(stream_deltas)').map(x=>x.name);
    if(!deltaCols.includes('local_seq')){
      db.exec('ALTER TABLE stream_deltas ADD COLUMN local_seq INTEGER');
      db.exec(`WITH numbered AS (SELECT seq,row_number() OVER(PARTITION BY request_id ORDER BY seq) AS n FROM stream_deltas) UPDATE stream_deltas SET local_seq=(SELECT n FROM numbered WHERE numbered.seq=stream_deltas.seq)`);
      db.exec('INSERT INTO delta_cursors SELECT request_id,max(local_seq) FROM stream_deltas GROUP BY request_id');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS delta_local_cursor ON stream_deltas(request_id,local_seq)');
    const ledgerId=randomUUID();
    db.run('INSERT INTO ledger_schema VALUES(?,?,?)',1,now,ledgerId);
    addSubscriptionDiagnostics(db,now,ledgerId);
    addAggregatedDiagnostics(db,now,ledgerId);
    addRecovery(db,now,ledgerId);
      addHardening(db,now,ledgerId);
      addObservability(db,now,ledgerId);
    return ledgerId;
  });
}

// Additive migration: never rotate credentials or touch the active v0.6 subscriptions.
function addSubscriptionDiagnostics(db,now,ledgerId){
  db.exec(`CREATE TABLE IF NOT EXISTS subscription_attempts(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, hostname TEXT, reason TEXT NOT NULL, attempted_at INTEGER NOT NULL
  )`);
  db.run('INSERT INTO ledger_schema VALUES(?,?,?)',2,now,ledgerId);
}

// Preserve old diagnostic evidence without inventing an identity/event. The
// legacy partition is read-only and expires naturally; core work is unchanged.
function addAggregatedDiagnostics(db,now,ledgerId){
  db.exec(`CREATE TABLE subscription_attempt_groups(
    agent TEXT NOT NULL, event TEXT NOT NULL, hostname TEXT NOT NULL, reason TEXT NOT NULL,
    first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY(agent,event,hostname,reason)
  );
  CREATE INDEX subscription_attempt_expiry ON subscription_attempt_groups(last_at);
  CREATE TABLE subscription_rate(
    agent TEXT NOT NULL, scope TEXT NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY(agent,scope)
  )`);
  db.run(`INSERT INTO subscription_attempt_groups
    SELECT '', '', coalesce(hostname,''), reason, min(attempted_at), max(attempted_at), count(*)
    FROM subscription_attempts WHERE attempted_at>? GROUP BY coalesce(hostname,''),reason`,now-7*DAY);
  db.exec('DROP TABLE subscription_attempts');
  // Revive only known transient attempt-limit failures, never accepted notices
  // or records without a known credential epoch. claim() rechecks live ACLs.
  db.run(`UPDATE deliveries SET state='pending',next_at=CASE WHEN http_status BETWEEN 300 AND 599 THEN max(?,next_at) ELSE ? END,error='retry_policy_recovered'
    WHERE state='failed' AND attempts>=20 AND deadline>? AND
    (error='transport_error' OR error='delivery_window_or_attempt_limit' OR
      (error='http_'||http_status AND (http_status BETWEEN 300 AND 399 OR http_status IN (408,429) OR http_status BETWEEN 500 AND 599)))
    AND (name NOT IN ('relay.requested','relay.updated') OR EXISTS(
      SELECT 1 FROM requests r WHERE r.id=deliveries.request_id AND r.state IN ('pending','acknowledged')))`,now,now,now);
  db.run('INSERT INTO ledger_schema VALUES(?,?,?)',3,now,ledgerId);
}


// Preserve subscription provenance, receipts and event IDs. Only advance
// a recovered local retry with no recorded upstream failure status. A source ledger
// that kept a later due time is evidence, not permission to shorten it.
function addRecovery(db,now,ledgerId){
  db.exec(`CREATE TABLE subscription_recent_overflow(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL,event TEXT NOT NULL,
    hostname TEXT NOT NULL,reason TEXT NOT NULL,first_at INTEGER NOT NULL,last_at INTEGER NOT NULL,count INTEGER NOT NULL,
    UNIQUE(agent,event,hostname,reason)
  ); CREATE INDEX subscription_overflow_agent ON subscription_recent_overflow(agent,seq)`);
  const rows=db.all(`SELECT id,deadline,target FROM deliveries WHERE state='pending' AND deadline>? AND error='retry_policy_recovered' AND coalesce(http_status,0) NOT BETWEEN 300 AND 599 ORDER BY target,${PRIORITY},seq`,now);
  paceRows(rows,now,(row,at)=>db.run("UPDATE deliveries SET next_at=? WHERE id=?",at,row.id));
  db.run('INSERT INTO ledger_schema VALUES(?,?,?)',4,now,ledgerId);
}

function addHardening(db,now,ledgerId){
  db.exec(`CREATE TABLE manual_recovery(event_id TEXT PRIMARY KEY REFERENCES deliveries(id), agent TEXT NOT NULL, last_at INTEGER NOT NULL);
  CREATE INDEX manual_recovery_agent ON manual_recovery(agent,last_at);
  CREATE TABLE subscription_buckets(agent TEXT NOT NULL,scope TEXT NOT NULL,tokens INTEGER NOT NULL,updated_at INTEGER NOT NULL,limited_at INTEGER,PRIMARY KEY(agent,scope))`);
  // Preserve an unexpired old rate window conservatively (no fresh burst).
  db.run('INSERT INTO subscription_buckets SELECT agent,scope,max(0,30-count)*2000,?,CASE WHEN count>30 THEN ? ELSE NULL END FROM subscription_rate WHERE window_start>?',now,now,now-60000);
  // v0.9 could place a deferred retry at deadline-1. Only advance known
  // local transient retries or unattempted paced rows; never shorten a recorded upstream retry.
  const rows=db.all(`SELECT id,deadline,target,next_at FROM deliveries WHERE state='pending' AND deadline>? AND next_at>? AND next_at>=deadline-1000 AND ((error='retry_policy_recovered' AND coalesce(http_status,0) NOT BETWEEN 300 AND 599) OR (attempts=0 AND error IS NULL)) ORDER BY target,${PRIORITY},seq`,now,now);
  paceRows(rows,now,(r,at)=>db.run('UPDATE deliveries SET next_at=? WHERE id=?',Math.min(r.next_at,at),r.id));
  db.run('INSERT INTO ledger_schema VALUES(?,?,?)',5,now,ledgerId);
}

// Additive channel metadata: existing MCP rows and subscription credentials
// are unchanged. New sink rows share the outbox, retries and delivery leases.
function addObservability(db,now,ledgerId){
  db.exec(`ALTER TABLE subscriptions ADD COLUMN acceptance_seq INTEGER;
    CREATE TABLE request_order(id TEXT PRIMARY KEY REFERENCES requests(id), seq INTEGER NOT NULL UNIQUE);
    INSERT INTO request_order SELECT id,row_number() OVER(ORDER BY created_at,id) FROM requests;
    CREATE TABLE subscription_renewal_observations(
      agent TEXT NOT NULL,event TEXT NOT NULL,accepted_at INTEGER NOT NULL,
      refresh_before INTEGER NOT NULL,previous_existed INTEGER NOT NULL,
      same_url INTEGER,same_secret INTEGER,known_refresh INTEGER NOT NULL,
      used_expiry_grace INTEGER NOT NULL,delta_ms INTEGER,requested_ttl_ms INTEGER,
      PRIMARY KEY(agent,event)
    );
    ALTER TABLE deliveries ADD COLUMN channel TEXT NOT NULL DEFAULT 'mcp';
    ALTER TABLE deliveries ADD COLUMN sink_epoch TEXT;
    ALTER TABLE deliveries ADD COLUMN sink_update_id TEXT REFERENCES conversation_updates(id);
    DROP INDEX one_lifecycle_delivery;
    CREATE UNIQUE INDEX one_lifecycle_delivery ON deliveries(request_id,name,target,channel) WHERE update_id IS NULL AND sink_update_id IS NULL;
    CREATE UNIQUE INDEX one_sink_update_delivery ON deliveries(sink_update_id) WHERE sink_update_id IS NOT NULL;
    CREATE INDEX deliveries_channel_request ON deliveries(request_id,channel,state);
    CREATE INDEX subscriptions_acceptance ON subscriptions(agent,name,acceptance_seq);
  `);
  db.run('INSERT INTO ledger_schema VALUES(?,?,?)',6,now,ledgerId);
  addRoutes(db,now,ledgerId);
}
function addRoutes(db,now,id){
  db.exec(`ALTER TABLE requests ADD COLUMN route TEXT;
    ALTER TABLE deliveries ADD COLUMN upstream_receipt_id TEXT;
    ALTER TABLE subscription_renewal_observations ADD COLUMN previous_active INTEGER;
    ALTER TABLE subscription_renewal_observations ADD COLUMN same_credential_epoch INTEGER;`);
  db.run('INSERT INTO ledger_schema VALUES(?,?,?)',7,now,id);
  addSinkRecovery(db,now,id);
}

function addSinkRecovery(db,now,id){
  db.exec(`ALTER TABLE deliveries ADD COLUMN replay_epoch INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE sink_replays(delivery_id TEXT NOT NULL REFERENCES deliveries(id),epoch INTEGER NOT NULL,receipt_id TEXT NOT NULL,upstream_state TEXT NOT NULL,replay_key TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(delivery_id,epoch),UNIQUE(delivery_id,replay_key));
    CREATE TABLE sink_pacing(endpoint TEXT PRIMARY KEY,next_at INTEGER NOT NULL);
    UPDATE deliveries SET upstream_receipt_id=NULL,error=CASE WHEN state='accepted' THEN 'upstream_receipt_unrecognized' ELSE error END WHERE upstream_receipt_id IS NOT NULL AND
      (length(upstream_receipt_id)!=36 OR substr(upstream_receipt_id,9,1)!='-' OR substr(upstream_receipt_id,14,1)!='-' OR substr(upstream_receipt_id,19,1)!='-' OR substr(upstream_receipt_id,24,1)!='-' OR length(replace(upstream_receipt_id,'-',''))!=32 OR lower(replace(upstream_receipt_id,'-','')) GLOB '*[^0-9a-f]*');`);
  db.run('INSERT INTO ledger_schema VALUES(?,?,?)',8,now,id);
  addRetryFairness(db,now,id);
}

function addRetryFairness(db,now,id){
  db.exec(`ALTER TABLE deliveries ADD COLUMN retry_ready_at INTEGER;
    UPDATE deliveries SET retry_ready_at=next_at WHERE attempts>0 AND state IN ('pending','sending');
    CREATE INDEX deliveries_retry_ready ON deliveries(channel,state,retry_ready_at);
  `);
  db.run('INSERT INTO ledger_schema VALUES(?,?,?)',9,now,id);
  secureLegacySubscriptions(db,now,id);
}

// Legacy rows without an acceptance order cannot be ranked by expiration or
// active flag. Preserve singletons; fence ambiguous groups until re-enrolled.
function secureLegacySubscriptions(db,now,id){
  db.exec(`UPDATE subscriptions SET acceptance_seq=1 WHERE acceptance_seq IS NULL
    AND 1=(SELECT count(*) FROM subscriptions s WHERE s.agent=subscriptions.agent AND s.name=subscriptions.name);
    UPDATE subscriptions SET active=0 WHERE acceptance_seq IS NULL;`);
  // Preserve every recorded endpoint not-before time; do not shorten a hold during upgrade.
  db.run('INSERT INTO ledger_schema VALUES(?,?,?)',10,now,id);
}

// Exact-release upgrade check with local SQLite and actual workerd persistence.
// Usage: node scripts/check-v08-upgrade.mjs /path/to/extracted/v0.8
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {RelayClient} from '../src/client.mjs';
import {checkSignature} from '../test/helpers.mjs';

if(!process.argv[2])throw Error('Provide exact previous source directory (with dependencies)');
const backends=process.argv[3]?[process.argv[3]]:['Node','workerd'];
if(backends.some(x=>!['Node','workerd'].includes(x))||process.argv.length>4)throw Error('Expected backend Node or workerd');
const old=resolve(process.argv[2]),next=resolve('.'),oldVersion=(await import(pathToFileURL(join(old,'src/version.mjs')))).VERSION;
const load=(dir,path)=>import(pathToFileURL(join(dir,path)));
const token=()=>randomBytes(32).toString('base64url'),raw={agents:[
  {id:'alice',token:token(),canSendTo:['bob']},
  {id:'bob',token:token(),capabilityToken:token(),capabilityEvents:['relay.requested','relay.updated']}
],callbackHosts:['callback.example.com']};
const secret='whsec_'+randomBytes(32).toString('base64'),operatorToken=token(),tmp=mkdtempSync(join(tmpdir(),'aknock-v09-upgrade-'));
const waitFor=async f=>{for(let i=0;i<100;i++){if(await f())return;await sleep(50)}throw Error('Expected delivery not reached')};
async function open(root,backend,storage,config){
  const post=async(url,headers,body)=>{
    assert.equal(new URL(url).hostname,'callback.example.com');
    checkSignature(secret,headers,body);
    const event=JSON.parse(body);
    return {status:200,body:event.type==='verification'?JSON.stringify({challenge:event.challenge}):''};
  };
  let base,close;
  if(backend==='Node'){
    const {createRelay}=await load(root,'src/server.mjs'),{configure}=await load(root,'src/config.mjs');
    const app=createRelay({config:configure(config),dbPath:storage,post,interval:50});
    await new Promise(r=>app.server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+app.server.address().port;close=()=>app.close();
  }else{
    const {createWorkerHarness}=await load(root,'test/worker-harness.mjs');
    const mf=createWorkerHarness({rawConfig:config,resourcePersistencePath:storage,outboundService:async req=>{
      const r=await post(req.url,Object.fromEntries(req.headers),await req.text());return new Response(r.body,{status:r.status});
    }});base=(await mf.ready).origin;close=()=>mf.dispose();
  }
  const a=new RelayClient({url:base,token:config.agents[0].token}),b=new RelayClient({url:base,token:config.agents[1].token});
  const subscribe=async name=>{
    const r=await fetch(base+'/mcp/'+config.agents[1].capabilityToken,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'events/subscribe',params:{name,arguments:{},delivery:{mode:'webhook',url:'https://callback.example.com/'+name,secret}}})});
    const body=await r.json();assert.ok(body.result?.id,JSON.stringify(body));return body.result;
  };
  return {base,a,b,subscribe,close};
}
// Both prior versions can contain deferred transient retries at the deadline.
try{
if(backends.includes('Node')){
 const Old=(await load(old,'src/store.mjs')).Store,oldDB=(await load(old,'src/adapters/node-db.mjs')).nodeDatabase;
 const oldCfg=(await load(old,'src/config.mjs')).configure({...raw,requestTtlMs:30*86400000});
 const path=join(tmp,'retry.sqlite'),previous=new Old(oldDB(path),oldCfg),a=oldCfg.agents.get('alice');
 const id=previous.send(a,{to:'bob',message:'retry',idempotency_key:'retry'}).request.id;
 const event=previous.get('SELECT id FROM deliveries WHERE request_id=?',id).id;
 if(['0.10.0','0.11.0','0.12.0','0.13.0','0.15.0'].includes(oldVersion))previous.run("UPDATE deliveries SET state='pending',attempts=1,http_status=429,error='http_429',next_at=? WHERE request_id=?",Date.now()+500,id);
 previous.run("UPDATE deliveries SET state='pending',attempts=1,http_status=429,error='http_429',next_at=deadline WHERE request_id=? AND ? NOT IN ('0.10.0','0.11.0','0.12.0','0.13.0','0.15.0')",id,oldVersion);
 const recorded=previous.get('SELECT next_at FROM deliveries WHERE id=?',event).next_at;previous.close();
 const Next=(await load(next,'src/store.mjs')).Store,newDB=(await load(next,'src/adapters/node-db.mjs')).nodeDatabase;
 const cfg=(await load(next,'src/config.mjs')).configure(raw),current=new Next(newDB(path),cfg);
 const restored=current.get('SELECT * FROM deliveries WHERE request_id=?',id);
 assert.equal(restored.id,event);assert.equal(restored.attempts,1);assert.equal(restored.state,'pending');assert.equal(restored.next_at,recorded);current.close();
 const rollbackDB=oldDB(path);try{assert.throws(()=>new Old(rollbackDB,oldCfg),/Unsupported ledger schema/)}finally{rollbackDB.close()}
 console.log('PASS exact '+oldVersion+' recorded retry time retained; schema rollback refused.');
}
// Reproduce near-deadline v0.9 pacing with a large mixed-priority batch.
if(backends.includes('Node')&&oldVersion==='0.9.0'){
  const Old=(await load(old,'src/store.mjs')).Store,oldDB=(await load(old,'src/adapters/node-db.mjs')).nodeDatabase;
  const cfg=(await load(old,'src/config.mjs')).configure({...raw,requestTtlMs:30*86400000});
  const path=join(tmp,'pacing.sqlite');let now=Date.now();const previous=new Old(oldDB(path),cfg,()=>now),a=cfg.agents.get('alice'),b=cfg.agents.get('bob');
  const ids=[];
  for(let i=0;i<100;i++){if(i%25===0)now+=60000;ids.push(previous.send(a,{to:'bob',message:'deferred '+i,idempotency_key:'deferred-'+i}).request.id)}
  const lateId=ids.pop();previous.cancel(a,lateId);previous.reply(b,lateId,'late evidence');
  // Force the observed old pacing edge, including never-attempted rebinds.
  for(const id of ids){previous.run("UPDATE deliveries SET state='pending',attempts=1,http_status=429,error='http_429',deadline=?,next_at=? WHERE request_id=?",now+10000,now+9999,id)}
  previous.run("UPDATE deliveries SET state='pending',attempts=0,error=NULL,deadline=?,next_at=? WHERE request_id=? AND name='relay.late_result'",now+10000,now+9999,lateId);
  const eventIds=previous.all("SELECT id FROM deliveries WHERE state='pending' ORDER BY id").map(r=>r.id);previous.close();
  const Next=(await load(next,'src/store.mjs')).Store,newDB=(await load(next,'src/adapters/node-db.mjs')).nodeDatabase;
  const nc=(await load(next,'src/config.mjs')).configure(raw),current=new Next(newDB(path),nc,()=>now);
  const rows=current.all("SELECT id,next_at,deadline,name FROM deliveries WHERE state='pending' ORDER BY id");
  assert.deepEqual(rows.map(r=>r.id),eventIds);assert.ok(rows.every(r=>r.name==='relay.late_result'||r.next_at===now+9999));
  assert.equal(rows.find(r=>r.name==='relay.late_result').next_at,now);
  current.close();console.log('PASS exact v0.9 near-deadline mixed recovery batch: stable IDs, fresh urgent row due immediately; 99 recorded 429 waits unchanged.');
}
 for(const backend of backends){
  const path=join(tmp,backend==='Node'?'old.sqlite':'workerd');let h=await open(old,backend,path,{...raw,operatorToken});
  try{
    const requested=await h.subscribe('relay.requested'),updated=await h.subscribe('relay.updated');
    const original=(await h.a.send({to:'bob',message:'old completed',idempotency_key:'old-1'})).request.id;
    await waitFor(async()=> (await h.a.get(original)).notification.requested.state==='accepted');
    const receipt=(await h.b.reply(original,'old result')).request.receipt_id;
    const id=(await h.a.send({to:'bob',message:'old work',idempotency_key:'old-2'})).request.id;
    await waitFor(async()=> (await h.a.get(id)).notification.requested.state==='accepted');
    const event=(await h.a.get(id)).notification.requested.id,lease=await h.b.claim(id,'old-lease');
    await h.b.update(id,{kind:'progress',message:'old progress',claim_token:lease.claim_token,idempotency_key:'old-progress'});
    await h.b.delta(id,'old delta','old-delta',lease.claim_token);
    const oldObservations=['0.11.0','0.12.0','0.13.0','0.15.0'].includes(oldVersion)?(await fetch(h.base+'/v1/operator/subscription-renewals',{headers:{authorization:'Bearer '+operatorToken}}).then(r=>r.json())).renewals:[];
    const previous=await h.b.status(),config={...raw,operatorToken,expectedLedgerId:previous.ledger_id};
    await h.close();h=null;
    // Reproduce omitted-grant restart and a waiting notice under v0.8.
    const omitted={...config,agents:config.agents.map(a=>a.id==='bob'?{...a,capabilityEvents:[]}:a)};
    h=await open(old,backend,path,omitted);
    const waiting=(await h.a.send({to:'bob',message:'await grant repair',idempotency_key:'waiting'})).request.id;
    const waitingEvent=(await h.a.get(waiting)).notification.requested.id;
    assert.equal((await h.a.get(waiting)).notification.requested.state,'waiting');
    await h.close();h=null;h=await open(next,backend,path,config);
    const after=await h.b.status();
    assert.equal(after.ledger_id,previous.ledger_id);assert.deepEqual(after.subscriptions,previous.subscriptions);
    await waitFor(async()=> (await h.a.get(waiting)).notification.requested.state==='accepted');
    assert.equal((await h.a.get(waiting)).notification.requested.id,waitingEvent);
    assert.equal((await h.a.get(original)).receipt_id,receipt);assert.equal((await h.a.get(id)).notification.requested.id,event);
    assert.equal((await h.a.get(id)).work_lease.active,true);
    assert.equal((await h.a.updates(id)).updates[0].message,'old progress');assert.equal((await h.a.deltas(id)).deltas[0].fragment,'old delta');
    // Verify actual post-upgrade delivery using prior enrollment, before refresh.
    const newTask=(await h.a.send({to:'bob',message:'new work',idempotency_key:'new-1'})).request.id;
    await waitFor(async()=> (await h.a.get(newTask)).notification.requested.state==='accepted');
    if(['0.10.0','0.11.0','0.12.0','0.13.0','0.15.0'].includes(oldVersion)){
      const observations=await fetch(h.base+'/v1/operator/subscription-renewals',{headers:{authorization:'Bearer '+operatorToken}}).then(r=>r.json());
      assert.deepEqual(observations.renewals,['0.12.0','0.13.0','0.15.0'].includes(oldVersion)?oldObservations:oldObservations.map(r=>({...r,previous_active:null,same_credential_epoch:null}))); // migration never invents history
    }
    assert.equal((await h.subscribe('relay.requested')).id,requested.id);assert.equal((await h.subscribe('relay.updated')).id,updated.id);
    if(['0.10.0','0.11.0','0.12.0','0.13.0','0.15.0'].includes(oldVersion)){
      const observations=await fetch(h.base+'/v1/operator/subscription-renewals',{headers:{authorization:'Bearer '+operatorToken}}).then(r=>r.json());
      assert.equal(observations.renewals.length,2);
      assert.ok(observations.renewals.every(r=>r.previous_existed&&r.same_url&&r.same_secret&&r.known_refresh&&!r.used_expiry_grace&&r.delta_ms<0));
    }
    const result=(await h.b.reply(id,'finished',lease.claim_token)).request.receipt_id;
    await h.close();h=null;h=await open(next,backend,path,config);
    assert.equal((await h.a.get(id)).receipt_id,result);
    const diagnosis=await fetch(h.base+'/v1/operator/subscription-attempts',{headers:{authorization:'Bearer '+operatorToken}}).then(r=>r.json());
    assert.equal(diagnosis.attempts.length,2);assert.ok(diagnosis.attempts.every(r=>r.reason==='accepted'&&r.count===2&&r.agent==='bob'));
    console.log('PASS '+backend+': exact '+oldVersion+'→current migration and config repair preserves ledger identity, subscriptions, receipt, outbox ID, lease, conversation and delta; refresh remains idempotent; diagnostics survive second restart.');
  }finally{await h?.close()}
 }
}finally{rmSync(tmp,{recursive:true,force:true})}

// Exact-release upgrade check with local SQLite and actual workerd persistence.
// Usage: node scripts/check-v07-upgrade.mjs /path/to/extracted/v0.7
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {RelayClient} from '../src/client.mjs';
import {checkSignature} from '../test/helpers.mjs';

if(!process.argv[2])throw Error('Provide exact v0.7 source directory (with dependencies)');
const old=resolve(process.argv[2]),next=resolve('.');
const load=(dir,path)=>import(pathToFileURL(join(dir,path)));
const token=()=>randomBytes(32).toString('base64url'),raw={agents:[
  {id:'alice',token:token(),canSendTo:['bob']},
  {id:'bob',token:token(),capabilityToken:token(),capabilityEvents:['relay.requested','relay.updated']}
],callbackHosts:['callback.example.com']};
const secret='whsec_'+randomBytes(32).toString('base64'),operatorToken=token(),tmp=mkdtempSync(join(tmpdir(),'aknock-v08-upgrade-'));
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
// Exercise exact v0.7 SQLite rows at the attempt ceiling, including
// a revoked row carrying stale HTTP 503 evidence which must stay failed.
{
 const oldStore=(await load(old,'src/store.mjs')).Store,oldDB=(await load(old,'src/adapters/node-db.mjs')).nodeDatabase;
 const oldCfg=(await load(old,'src/config.mjs')).configure({...raw,requestTtlMs:30*86400000});
 const path=join(tmp,'retry.sqlite'),previous=new oldStore(oldDB(path),oldCfg);
 const a=oldCfg.agents.get('alice');
 const one=previous.send(a,{to:'bob',message:'retry',idempotency_key:'retry'}).request.id;
 const two=previous.send(a,{to:'bob',message:'revoked',idempotency_key:'revoked'}).request.id;
 const event=previous.get('SELECT id FROM deliveries WHERE request_id=?',one).id;
 previous.run("UPDATE deliveries SET state='failed',attempts=20,http_status=503,error='http_503' WHERE request_id=?",one);
 previous.run("UPDATE deliveries SET state='failed',attempts=20,http_status=503,error='credential_or_acl_revoked' WHERE request_id=?",two);
 previous.close();
 const newStore=(await load(next,'src/store.mjs')).Store,newDB=(await load(next,'src/adapters/node-db.mjs')).nodeDatabase;
 const cfg=(await load(next,'src/config.mjs')).configure({...raw,requestTtlMs:30*86400000});
 const current=new newStore(newDB(path),cfg);
 const restored=current.get('SELECT * FROM deliveries WHERE request_id=?',one);
 assert.equal(restored.id,event);assert.equal(restored.attempts,20);assert.equal(restored.state,'pending');
 assert.equal(current.get('SELECT state FROM deliveries WHERE request_id=?',two).state,'failed');
 current.close();
 const rollbackDB=oldDB(path);
 try{assert.throws(()=>new oldStore(rollbackDB,oldCfg),/Unsupported ledger schema/)}finally{rollbackDB.close()}
 console.log('PASS exact v0.7 retry-limit row revived with stable ID; revoked row remains failed; old binary refuses newer schema.');
}
try{
 for(const backend of ['Node','workerd']){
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
    const previous=await h.b.status(),config={...raw,operatorToken,expectedLedgerId:previous.ledger_id};
    await h.close();h=null;h=await open(next,backend,path,config);
    const after=await h.b.status();
    assert.equal(after.ledger_id,previous.ledger_id);assert.deepEqual(after.subscriptions,previous.subscriptions);
    assert.equal((await h.a.get(original)).receipt_id,receipt);assert.equal((await h.a.get(id)).notification.requested.id,event);
    assert.equal((await h.a.get(id)).work_lease.active,true);
    assert.equal((await h.a.updates(id)).updates[0].message,'old progress');assert.equal((await h.a.deltas(id)).deltas[0].fragment,'old delta');
    // Verify actual post-upgrade delivery using prior enrollment, before refresh.
    const newTask=(await h.a.send({to:'bob',message:'new work',idempotency_key:'new-1'})).request.id;
    await waitFor(async()=> (await h.a.get(newTask)).notification.requested.state==='accepted');
    assert.equal((await h.subscribe('relay.requested')).id,requested.id);assert.equal((await h.subscribe('relay.updated')).id,updated.id);
    const result=(await h.b.reply(id,'finished',lease.claim_token)).request.receipt_id;
    await h.close();h=null;h=await open(next,backend,path,config);
    assert.equal((await h.a.get(id)).receipt_id,result);
    const diagnosis=await fetch(h.base+'/v1/operator/subscription-attempts',{headers:{authorization:'Bearer '+operatorToken}}).then(r=>r.json());
    assert.equal(diagnosis.attempts.length,3);assert.ok(diagnosis.attempts.every(r=>r.reason==='accepted'));
    const legacy=diagnosis.attempts.find(r=>r.agent===null);assert.equal(legacy.count,2);assert.equal(legacy.event,null);
    console.log('PASS '+backend+': exact v0.7→current migration preserves ledger identity, subscriptions, receipt, outbox ID, lease, conversation and delta; refresh remains idempotent; diagnostics survive second restart.');
  }finally{await h?.close()}
 }
}finally{rmSync(tmp,{recursive:true,force:true})}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { tools as mcpTools, catalog } from '../src/mcp.mjs';
import { configure } from '../src/config.mjs';
import { createRelay } from '../src/server.mjs';
import {workerHarness} from './worker-modules.mjs';
import { RelayClient } from '../src/client.mjs';
import { processStreamOnce } from '../src/stream-adapter.mjs';

const random=()=>randomBytes(32).toString('base64url');
const runKey=()=>randomBytes(12).toString('hex');
async function harness(backend,{retryFirst=false,notFound=false}={}){
  const tokens={alice:random(),bob:random(),carol:random()},capability=random(),readOnly=random();
  const rawConfig={agents:Object.entries(tokens).map(([id,token])=>({id,token,canSendTo:Object.keys(tokens).filter(x=>x!==id),...(id==='bob'?{capabilityToken:capability,readOnlyToken:readOnly,capabilityTools:mcpTools.map(t=>t.name),capabilityEvents:catalog.map(e=>e.name)}:{})})),callbackHosts:['callback.example.com'],maxHops:2};
  const received=[],secrets=new Map();
  const post=async(url,headers,body)=>{
    const u=new URL(url);assert.equal(u.hostname,'callback.example.com');
    const secret=secrets.get(u.href);assert.ok(secret);
    const signature='v1,'+createHmac('sha256',Buffer.from(secret.slice(6),'base64')).update(headers['webhook-id']+'.'+headers['webhook-timestamp']+'.'+body).digest('base64');
    assert.ok(headers['webhook-signature'].includes(signature));
    const event=JSON.parse(body);
    if(event.type==='verification')return {status:200,body:JSON.stringify({challenge:event.challenge})};
    received.push(event);return {status:notFound?404:retryFirst&&received.length===1?503:202,body:''};
  };
  let base,close,store,mf;
  if(backend==='node'){
    const app=createRelay({config:configure(rawConfig),post,interval:20});store=app.store;
    await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
    base='http://127.0.0.1:'+app.server.address().port;
    close=()=>app.close();
  }else{
    mf=await workerHarness({rawConfig,outboundService:async req=>{
      const result=await post(req.url,Object.fromEntries(req.headers),await req.text());
      return new Response(result.body,{status:result.status});
    }});
    base=(await mf.ready).origin;close=()=>mf.dispose();
  }
  const client=id=>new RelayClient({url:base,token:tokens[id]});
  const http=async(id,path,method='GET',data,extra={})=>{
    const response=await fetch(base+path,{method,headers:{...(id?{authorization:'Bearer '+tokens[id]}:{}),...(data===undefined?{}:{'content-type':'application/json'}),...extra},body:data===undefined?undefined:JSON.stringify(data)});
    return {status:response.status,data:await response.json()};
  };
  const subscribe=async(id,event)=>{
    const url='https://callback.example.com/'+id+'/'+event;
    const secret='whsec_'+randomBytes(32).toString('base64');secrets.set(url,secret);
    const answer=await client(id).rpc('events/subscribe',{name:event,arguments:{},delivery:{mode:'webhook',url,secret}});
    assert.ok(answer.id);
  };
  const eventually=async(predicate,ms=10000)=>{
    const end=Date.now()+ms;
    while(Date.now()<end){if(await predicate())return;await sleep(30)}
    throw Error('Expected state not reached');
  };
  return {base,close,client,http,subscribe,received,eventually,tokens,capability,readOnly,store,mf};
}

// Identical executable contracts; Cloudflare uses actual workerd SQLite + alarms,
// not a mock storage object. Only the external webhook endpoint is simulated.
for(const backend of ['node','durable-object']){
  test(backend+' | shared REST/MCP contract: discovery, auth, idempotency, concurrent leases, release, child cancellation, receipt',async t=>{
    const h=await harness(backend);t.after(h.close);
    const a=h.client('alice'),b=h.client('bob'),c=h.client('carol');
    assert.equal((await a.doctor()).ok,true);
    const cap=await fetch(h.base+'/mcp/'+h.capability,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
    assert.equal(cap.status,200);assert.equal((await cap.json()).result.tools.length,18);
    const input={to:'bob',message:'Review this',idempotency_key:runKey()};
    const results=await Promise.all(Array.from({length:6},()=>a.send(input)));
    assert.equal(new Set(results.map(r=>r.request.id)).size,1);
    assert.equal(results.filter(r=>!r.duplicate).length,1);
    const id=results[0].request.id;
    await assert.rejects(c.get(id),e=>e.status===404);
    const claims=await Promise.allSettled(Array.from({length:6},()=>b.claim(id,runKey())));
    assert.equal(claims.filter(r=>r.status==='fulfilled').length,1);
    const lease=claims.find(r=>r.status==='fulfilled').value;
    const child=(await b.send({to:'carol',message:'Check build',parent_id:id,parent_claim_token:lease.claim_token,idempotency_key:runKey()})).request;
    await assert.rejects(b.reply(id,'too soon',lease.claim_token),e=>e.code==='children_pending');
    await assert.rejects(c.cancel(child.id),e=>e.status===403);
    await b.cancel(child.id,lease.claim_token);
    assert.equal((await c.get(child.id)).state,'cancelled');
    await b.release(id,lease.claim_token);
    const fresh=await b.claim(id,runKey());
    await assert.rejects(b.reply(id,'stale',lease.claim_token),e=>e.code==='claim_required');
    const finished=await b.reply(id,'verified',fresh.claim_token);
    assert.equal((await a.get(id)).receipt_id,finished.request.receipt_id);
    assert.equal((await b.reply(id,'verified',fresh.claim_token)).duplicate,true);
    assert.equal((await a.trace(id)).requests.length,2);
  });

  test(backend+' | shared webhook contract: actual scheduling, signed challenge/request, question, note, answer, completion',async t=>{
    const h=await harness(backend);t.after(h.close);
    for(const [id,event] of [['bob','relay.requested'],['alice','relay.updated'],['bob','relay.updated'],['alice','relay.completed']])await h.subscribe(id,event);
    const a=h.client('alice'),b=h.client('bob');
    const id=(await a.send({to:'bob',message:'Review',idempotency_key:runKey()})).request.id;
    await h.eventually(()=>h.received.some(e=>e.name==='relay.requested'));
    const l=await b.claim(id,runKey());
    const q=await b.update(id,{kind:'question',message:'Branch?',idempotency_key:runKey(),claim_token:l.claim_token});
    await a.update(id,{kind:'note',message:'Also check security',idempotency_key:runKey()});
    await assert.rejects(b.update(id,{kind:'note',message:'Bad',idempotency_key:runKey(),claim_token:l.claim_token}),e=>e.status===403);
    await a.update(id,{kind:'answer',message:'Release',question_id:q.update.id,idempotency_key:runKey()});
    assert.equal((await b.updates(id)).updates.length,3);
    await h.eventually(()=>h.received.filter(e=>e.name==='relay.updated').length===3);
    await b.reply(id,'done',l.claim_token);
    await h.eventually(()=>h.received.some(e=>e.name==='relay.completed')&&h.received.filter(e=>e.name==='relay.updated').length===3);
    await h.eventually(async()=>(await a.get(id)).notification.completed.state==='accepted');
    assert.equal(new Set(h.received.map(e=>e.eventId)).size,5);
    assert.ok(h.received.filter(e=>e.name==='relay.updated').every(e=>!('message'in e.data)));
  });

  test(backend+' | shared outbox retry: 503 retries under runtime scheduler with stable signed event ID',async t=>{
    const h=await harness(backend,{retryFirst:true});t.after(h.close);
    await h.subscribe('bob','relay.requested');
    const a=h.client('alice');
    const id=(await a.send({to:'bob',message:'Retry webhook',idempotency_key:runKey()})).request.id;
    await h.eventually(async()=>(await a.get(id)).notification.requested?.state==='accepted');
    assert.equal(h.received.length,2);
    assert.equal(h.received[0].eventId,h.received[1].eventId);
    assert.equal((await a.get(id)).notification.requested.attempts,2);
  });

  test(backend+' | subscription gap, same-origin, capability/read-only scopes and delegated answer fencing',async t=>{
    const h=await harness(backend);t.after(h.close);
    const a=h.client('alice'),b=h.client('bob'),c=h.client('carol');
    const id=(await a.send({to:'bob',message:'Before enrollment',idempotency_key:runKey()})).request.id;
    assert.equal((await a.get(id)).notification.requested.state,'waiting');
    await h.subscribe('bob','relay.requested');
    await h.eventually(async()=>(await a.get(id)).notification.requested.state==='accepted');
    const read=new RelayClient({url:h.base,token:h.readOnly});
    assert.equal((await read.status()).agent,'bob');
    await assert.rejects(read.send({to:'alice',message:'deny',idempotency_key:runKey()}),e=>e.status===403);
    assert.equal((await fetch(h.base+'/dashboard/app.js',{headers:{origin:h.base}})).status,200);
    let lease;
    for(let i=0;i<12;i++){
      lease=await b.claim(id,runKey());
      await b.release(id,lease.claim_token);
    }
    lease=await b.claim(id,runKey());
    const child=(await b.send({to:'carol',message:'Clarify',idempotency_key:runKey(),parent_id:id,parent_claim_token:lease.claim_token})).request.id;
    const q=await c.update(child,{kind:'question',message:'Which?',idempotency_key:runKey()});
    await b.release(id,lease.claim_token);
    const fresh=await b.claim(id,runKey());
    await assert.rejects(b.update(child,{kind:'answer',message:'stale',question_id:q.update.id,idempotency_key:runKey(),claim_token:lease.claim_token}),e=>e.code==='claim_required');
    await b.update(child,{kind:'answer',message:'yes',question_id:q.update.id,idempotency_key:runKey(),claim_token:fresh.claim_token});
    await c.reply(child,'done');
    assert.equal((await b.reply(id,'done',fresh.claim_token)).request.state,'completed');
  });

  test(backend+' | shared 45-second wait contract: no early 8-second timeout, update/cancel wake, delta cursors',async t=>{
    const h=await harness(backend);t.after(h.close);
    const a=h.client('alice'),b=h.client('bob'),c=h.client('carol');
    const id=(await a.send({to:'bob',message:'Long wait',idempotency_key:runKey()})).request.id;
    const lease=await b.claim(id,runKey());
    let reads=0;
    if(h.store){const visible=h.store.visible.bind(h.store);h.store.visible=(...args)=>{reads++;return visible(...args)}}
    const start=Date.now();
    let resolved=false;
    const waiting=a.wait(id,0,45000,0).then(x=>{resolved=true;return x});
    await sleep(9200);
    assert.equal(resolved,false,'must still be waiting after old 8-second limit');
    if(h.store)assert.ok(reads<8,'idle wait must not poll database');
    const d=await b.delta(id,'partial 🌸','part-1',lease.claim_token);
    const r=await waiting;
    assert.equal(r.timed_out,false);assert.equal(r.terminal,false);
    assert.ok(Date.now()-start>=9000&&Date.now()-start<15000);
    assert.equal(r.deltas[0].fragment,'partial 🌸');
    assert.equal((await b.delta(id,'partial 🌸','part-1',lease.claim_token)).duplicate,true);
    assert.equal((await a.deltas(id,d.delta.seq)).deltas.length,0);
    await assert.rejects(c.deltas(id),e=>e.status===404);
    const second=a.wait(id,0,45000,r.next_delta_seq);
    await sleep(50);await a.cancel(id);
    assert.equal((await second).terminal,true);
    assert.equal((await a.get(id)).receipt_id,null);
    await assert.rejects(b.delta(id,'late','part-2',lease.claim_token),e=>e.code==='request_closed');
  });

  test(backend+' | shared stream persistence contract: live fragments, clean terminal and interrupted partial',async t=>{
    const h=await harness(backend);t.after(h.close);
    const a=h.client('alice'),b=h.client('bob');
    const id=(await a.send({to:'bob',message:'Stream',idempotency_key:runKey()})).request.id;
    let resume;
    const gate=new Promise(r=>{resume=r});
    const run=processStreamOnce(b,async function*(){
      yield {type:'delta',text:'before '};
      await gate;
      yield {type:'delta',text:'after'};yield {type:'done'};
    });
    try{
      const first=await a.wait(id,0,5000,0);
      assert.equal(first.terminal,false);
      assert.equal(first.deltas.map(x=>x.fragment).join(''),'before ');
      assert.equal((await a.get(id)).receipt_id,null);
    }finally{resume()}
    assert.equal((await run).request.result,'before after');
    assert.equal((await a.deltas(id)).deltas.map(x=>x.fragment).join(''),'before after');
    const failed=(await a.send({to:'bob',message:'Fail',idempotency_key:runKey()})).request.id;
    await assert.rejects(processStreamOnce(b,async function*(){yield {type:'delta',text:'unfinished'};throw Error('runtime interrupted')}));
    assert.equal((await a.get(failed)).receipt_id,null);
    assert.equal((await a.deltas(failed)).deltas[0].fragment,'unfinished');
  });
}

for(const backend of ['node','durable-object'])test(backend+' | shared recovery cooldown and MCP claim/reply preview contract',async t=>{
  const h=await harness(backend,{notFound:true});t.after(h.close);
  await h.subscribe('bob','relay.requested');
  const a=h.client('alice'),b=h.client('bob'),message='x'+'\u0001'.repeat(65535),result='x'+'\u0001'.repeat(131071);
  const id=(await a.send({to:'bob',message,idempotency_key:runKey()})).request.id;
  await h.eventually(async()=> (await a.get(id)).notification.requested.state==='failed');
  const before=(await a.get(id)).notification.requested.id;
  assert.equal((await a.renotify(id)).event_id,before);
  await h.eventually(async()=> (await a.get(id)).notification.requested.attempts===2&&(await a.get(id)).notification.requested.state==='failed');
  await assert.rejects(a.renotify(id),e=>e.status===429&&e.retryAfterSeconds>0);
  const claim=await b.rpc('tools/call',{name:'relay_claim',arguments:{id,claim_key:runKey()}},false);
  assert.ok(claim.structuredContent.claim_token&&claim.structuredContent.request.message_truncated);
  const done=await b.rpc('tools/call',{name:'relay_reply',arguments:{id,result,claim_token:claim.structuredContent.claim_token}});
  assert.ok(done.structuredContent.request.receipt_id&&done.structuredContent.request.result_truncated);
  assert.ok(Buffer.byteLength(JSON.stringify(done))<65536);
  assert.equal((await a.get(id)).result,result);
});

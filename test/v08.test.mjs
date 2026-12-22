import test from 'node:test';
import assert from 'node:assert/strict';
import { configure } from '../src/config.mjs';
import { createRelay } from '../src/server.mjs';
import {workerHarness} from './worker-modules.mjs';
import { RelayClient } from '../src/client.mjs';
import { launch,key,signingSecret } from './helpers.mjs';

const HOST='callback.example.com', OP='/v1/operator/subscription-attempts';
for(const backend of ['node','durable-object']){
  test(backend+' | diagnostic flood protection, classified failures, capability default deny',async t=>{
    const raw={operatorToken:key(),callbackHosts:[HOST],agents:[
      {id:'alice',token:key(),canSendTo:['bob'],capabilityToken:key()},
      {id:'bob',token:key(),capabilityToken:key(),capabilityEvents:['relay.requested']}
    ]};
    let base,close,posts=0;const secret=signingSecret(),marker='private-marker-'+key();
    const outbound=async req=>{posts++;return new Response(JSON.stringify({challenge:JSON.parse(await req.text()).challenge}))};
    if(backend==='node'){
      const app=createRelay({config:configure(raw),interval:0,post:async(url,h,body)=>{posts++;return {status:200,body:JSON.stringify({challenge:JSON.parse(body).challenge})}}});
      await new Promise(r=>app.server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+app.server.address().port;close=()=>app.close();
    }else{const mf=await workerHarness({rawConfig:raw,outboundService:outbound});base=(await mf.ready).origin;close=()=>mf.dispose()}
    t.after(close);
    const rpc=async(path,method,params={},token)=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}).then(r=>r.json());
    const [a,b]=raw.agents,cap='/mcp/'+b.capabilityToken,empty='/mcp/'+a.capabilityToken;
    const params=(url='https://'+HOST+'/'+marker)=>({name:'relay.requested',arguments:{},delivery:{mode:'webhook',url,secret}});
    const read=()=>fetch(base+OP,{headers:{authorization:'Bearer '+raw.operatorToken}}).then(r=>r.json()).then(r=>r.attempts);
    assert.deepEqual((await rpc(empty,'tools/list')).result.tools,[]);
    assert.deepEqual((await rpc(empty,'events/list')).result.events,[]);
    assert.ok((await rpc(empty,'tools/call',{name:'relay_send',arguments:{}})).error||(await rpc(empty,'tools/call',{name:'relay_send',arguments:{}})).result.isError);
    assert.ok((await rpc(empty,'events/subscribe',params())).error);
    assert.equal(posts,0);
    assert.ok((await rpc(cap,'events/subscribe',params())).result.id);
    assert.equal(posts,1);
    const variations=[
      ['callback_host_not_allowed',params('https://different.example.com/'+marker)],
      ['callback_port',params('https://'+HOST+':8443/'+marker)],
      ['callback_scheme',params('http://'+HOST+'/'+marker)],
      ['callback_userinfo',params('https://'+marker+'@'+HOST+'/')],
      ['callback_fragment',params('https://'+HOST+'/#'+marker)],
      ['callback_ip_literal',params('https://127.0.0.1/'+marker)],
      ['callback_url_too_long',params('https://'+HOST+'/'+'x'.repeat(2100))],
      ['callback_hostname_invalid',params('https://'+('x'.repeat(70))+'.example.com')],
      ['invalid_callback_url',params('invalid'+marker)],
      ['subscription_conflict',params('https://'+HOST+'/different')],
      ['subscription_ttl',{...params(),ttlMs:1}],
      ['subscription_secret',{...params(),delivery:{...params().delivery,secret:marker}}],
      ['subscription_event_denied',{...params(),name:'relay.updated'}],
      ['subscription_invalid_event',{...params(),name:marker}],
      ['subscription_arguments',{...params(),arguments:{marker}}],
      ['subscription_cursor',{...params(),cursor:marker}],
      ['subscription_delivery',{...params(),delivery:{...params().delivery,mode:marker}}]
    ];
    for(const [reason,p] of variations){assert.ok((await rpc(cap,'events/subscribe',p)).error,reason)}
    const before=await read();
    for(const [reason] of variations)assert.ok(before.some(row=>row.agent==='bob'&&row.reason===reason),reason);
    // The persistent token bucket refills during slow HTTP/CI runs. Count
    // actual wire outcomes, not a wall-clock-dependent fixed burst total.
    let admitted=0,rejected=0,limited=null;
    for(let i=0;i<256;i++){
      const res=await fetch(base+cap,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'events/subscribe',params:params('https://different.example.com/'+marker)})});
      const json=await res.json();
      if(res.status===429){rejected++;limited={status:res.status,retry:Number(res.headers.get('retry-after')),json};assert.equal(json.error.code,-32029)}
      else{assert.equal(res.status,200);assert.equal(json.error.code,-32015);admitted++;}
    }
    const rows=await read();
    assert.equal(rows.find(r=>r.agent==='bob'&&r.reason==='accepted').count,1);
    assert.equal(rows.find(r=>r.reason==='callback_host_not_allowed').count,1+admitted);
    assert.equal(admitted+rejected,256);assert.ok(rejected>0);
    assert.ok(rows.find(r=>r.agent==='bob'&&r.reason==='subscription_rate_limited').count>=1);
    assert.equal(posts,1);assert.equal(limited.status,429);assert.ok(limited.retry>0);
    assert.equal(limited.json.error.data.reason,'subscription_rate_limited');
    assert.ok(!JSON.stringify(rows).includes(marker)&&!JSON.stringify(rows).includes(secret));
    // A capability exhausted its own rate bucket, not the full credential's.
    assert.ok((await rpc('/mcp','events/subscribe',{...params(),name:'relay.updated'},b.token)).result.id);
    assert.equal(posts,2);
    assert.ok((await read()).some(r=>r.reason==='accepted'&&r.event==='relay.updated'));
  });
}

test('diagnostic partitions retain evidence after distinct-group overflow',async t=>{
  const raw={operatorToken:key(),agents:[{id:'alice',token:key()},{id:'bob',token:key()}]};
  const app=createRelay({config:configure(raw),interval:0});t.after(()=>app.close());const s=app.store;
  s.recordSubscriptionAttempt('bob','relay.requested',HOST,'callback_host_not_allowed');
  for(let i=0;i<100;i++)s.recordSubscriptionAttempt('bob','relay.requested','host'+i+'.example.com','callback_host_not_allowed');
  for(let i=0;i<40;i++)s.recordSubscriptionAttempt('bob','relay.updated','host'+i+'.example.com','accepted');
  const rows=s.subscriptionAttempts();
  assert.ok(rows.some(r=>r.hostname===HOST&&r.count===1));
  assert.equal(rows.filter(r=>r.reason==='callback_host_not_allowed'&&!r.overflow).length,64);
  assert.equal(rows.filter(r=>r.reason==='accepted').length,16);
  assert.equal(rows.find(r=>r.reason==='failure_capacity').count,37);
  assert.equal(rows.find(r=>r.reason==='success_capacity').count,24);
});

test('pending notices can bypass earlier delayed retry; different tasks keep flowing',async t=>{
  let failed=false;const h=await launch({response:e=>e.name==='relay.requested'&&!failed?(failed=true,{status:503,body:''}):{status:202,body:''}});t.after(()=>h.app.close());
  await h.subscribe('bob');await h.subscribe('bob','relay.updated');
  const a=new RelayClient({url:h.base,token:h.auth.alice});
  const id=(await a.send({to:'bob',message:'task',idempotency_key:'one'})).request.id;
  await h.app.tick();
  await a.update(id,{kind:'note',message:'more',idempotency_key:'note'});
  const other=(await a.send({to:'bob',message:'other',idempotency_key:'two'})).request.id;
  await h.app.tick();
  assert.equal((await a.get(other)).notification.requested.state,'accepted');
  assert.equal(h.deliveries.filter(x=>x.value.data.request_id===id).length,2);
  const later=h.app.store.get("SELECT next_at FROM deliveries WHERE request_id=? AND name='relay.requested'",id).next_at;
  assert.ok(h.app.store.nextWakeAt()>h.clock.now);
  h.clock.now=later;await h.app.tick();
  assert.deepEqual(h.deliveries.filter(x=>x.value.data.request_id===id).map(x=>x.value.name),['relay.requested','relay.updated','relay.requested']);
});

test('sender can explicitly reconstruct only missing legacy requested notice',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
  const id=(await a.send({to:'bob',message:'legacy',idempotency_key:'legacy'})).request.id;
  h.app.store.run('DELETE FROM deliveries WHERE request_id=?',id);
  await assert.rejects(b.renotify(id),e=>e.status===403);
  assert.equal((await a.renotify(id)).duplicate,false);
  const event=(await a.get(id)).notification.requested.id;
  assert.equal((await a.renotify(id)).duplicate,true);
  assert.equal((await a.get(id)).notification.requested.id,event);
  await b.reply(id,'done');
  await assert.rejects(a.renotify(id),e=>e.status===409);
});

test('worst-case escaped wait pages obey byte ceiling, retain all entries, and avoid MCP duplication',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
  const payload='x'+'\u0001'.repeat(65535),result='x'+'\u0001'.repeat(131071),update='x'+'\u0001'.repeat(8191),fragment='\u0001'.repeat(4096);
  const id=(await a.send({to:'bob',message:payload,idempotency_key:'large'})).request.id;
  const l=await b.claim(id,'large-claim');
  for(let i=0;i<5;i++)await b.update(id,{kind:'progress',message:update,idempotency_key:'u'+i,claim_token:l.claim_token});
  for(let i=0;i<32;i++)await b.delta(id,fragment,'d'+i,l.claim_token);
  await b.reply(id,result,l.claim_token);
  let u=0,d=0,updates=[],deltas=[],page,pages=0;
  do{
    page=await a.wait(id,u,0,d);
    assert.ok(Buffer.byteLength(JSON.stringify(page))<=65536);
    assert.equal(page.request.result_truncated,true);
    assert.equal(page.request.message_truncated,true);
    updates.push(...page.updates);deltas.push(...page.deltas);
    assert.ok(page.drained||page.next_seq>u||page.next_delta_seq>d);
    u=page.next_seq;d=page.next_delta_seq;assert.ok(++pages<50);
  }while(!page.drained);
  assert.deepEqual(updates.map(x=>x.message),Array(5).fill(update));assert.equal(deltas.map(x=>x.fragment).join(''),fragment.repeat(32));
  const exact=await a.get(id);assert.equal(exact.message,payload);assert.equal(exact.result,result);
  const modern=await a.rpc('tools/call',{name:'relay_wait',arguments:{id,timeout_ms:0}});
  assert.ok(modern.structuredContent);assert.ok(modern.content[0].text.length<200);
  const legacy=await h.rpc('alice','tools/call',{name:'relay_wait',arguments:{id,timeout_ms:0}});
  assert.equal(legacy.result.structuredContent,undefined);assert.deepEqual(JSON.parse(legacy.result.content[0].text),modern.structuredContent);
});

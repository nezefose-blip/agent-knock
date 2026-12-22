import test from 'node:test';
import assert from 'node:assert/strict';
import { launch,key,signingSecret,checkSignature } from './helpers.mjs';
import { configure,digest } from '../src/config.mjs';
import { createRelay } from '../src/server.mjs';
import {workerHarness} from './worker-modules.mjs';
import { RelayClient } from '../src/client.mjs';
import { verifySinkNotification } from '../src/sink.mjs';
const HOST='callback.example.com',OP='/v1/operator/subscription-renewals',DAY=86400000;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const client=(h,id)=>new RelayClient({url:h.base,token:h.auth[id]});
const send=async(a,message='work')=>(await a.send({to:'bob',message,idempotency_key:key()})).request.id;

for(const backend of ['node','durable-object'])test(backend+' | observation and metadata-only sink: signed independent delivery, question/answer, receipt, auth fence',async t=>{
  const sinkSecret=signingSecret(),bobSecret=signingSecret(),rotated=signingSecret(),marker='private-'+key(),sinkUrl='https://'+HOST+'/sink',bobUrl='https://'+HOST+'/'+marker;
  const raw={operatorToken:key(),callbackHosts:[HOST],agents:[
    {id:'alice',token:key(),canSendTo:['bob'],notificationSink:{url:sinkUrl,secret:sinkSecret,events:['relay.updated','relay.completed']}},
    {id:'bob',token:key(),capabilityToken:key(),readOnlyToken:key(),capabilityEvents:['relay.requested','relay.updated']}
  ]};
  let base,close,failSink=true,verifyFail=false,activeSecret=bobSecret;const received=[];
  const post=async(url,h,body)=>{
    const event=JSON.parse(body);
    if(event.type==='verification'){
      checkSignature(activeSecret,h,body);
      return {status:verifyFail?400:200,body:JSON.stringify({challenge:event.challenge})};
    }
    if(url===sinkUrl){
      checkSignature(sinkSecret,h,body);assert.equal(event.channel,'sink');
      const verified=verifySinkNotification({body,headers:h,secret:sinkSecret,target:'alice',allowedPeers:['bob']});assert.equal(verified.request_id,event.data.request_id);
      assert.throws(()=>verifySinkNotification({body:body+' ',headers:h,secret:sinkSecret,target:'alice',allowedPeers:['bob']}),/Invalid/);
      assert.throws(()=>verifySinkNotification({body,headers:h,secret:sinkSecret,target:'alice',allowedPeers:[]}),/Invalid/);
      assert.ok(!body.includes(marker)&&!body.includes(sinkSecret));
      received.push({event,url});if(failSink){failSink=false;return {status:503,body:''}}
    }else{received.push({event,url});checkSignature(activeSecret,h,body);}
    return {status:202,body:''};
  };
  if(backend==='node'){
    const app=createRelay({config:configure(raw),interval:20,post});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+app.server.address().port;close=()=>app.close();
  }else{
    const mf=await workerHarness({rawConfig:raw,outboundService:async req=>{const r=await post(req.url,Object.fromEntries(req.headers),await req.text());return new Response(r.body,{status:r.status})}});
    base=(await mf.ready).origin;close=()=>mf.dispose();
  }
  t.after(close);
  const a=new RelayClient({url:base,token:raw.agents[0].token}),b=new RelayClient({url:base,token:raw.agents[1].token});
  const op=async token=>fetch(base+OP,{headers:token?{authorization:'Bearer '+token}:{}});
  const read=async()=>{const r=await op(raw.operatorToken);assert.equal(r.status,200);return (await r.json()).renewals};
  const sub=async(secret=activeSecret,name='relay.requested',url=bobUrl,ttlMs)=>fetch(base+'/mcp/'+raw.agents[1].capabilityToken,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'events/subscribe',params:{name,arguments:{},delivery:{mode:'webhook',url,secret},ttlMs}})}).then(r=>r.json());
  const eventually=async f=>{const end=Date.now()+12000;while(Date.now()<end){if(await f())return;await sleep(25)}throw Error('Expected delivery not reached')};
  for(const token of [undefined,raw.agents[0].token,raw.agents[1].token,raw.agents[1].readOnlyToken,raw.agents[1].capabilityToken]){const denied=await op(token);assert.equal(denied.status,401);await denied.arrayBuffer()}
  assert.deepEqual(await read(),[]);assert.ok((await sub()).result.id);
  let row=(await read())[0];assert.equal(row.previous_existed,false);assert.equal(row.same_secret,null);assert.equal(row.delta_ms,null);assert.equal(row.requested_ttl_ms,null);
  assert.ok((await sub(bobSecret,'relay.requested',bobUrl,120000)).result.id);
  row=(await read())[0];assert.equal(row.same_url,true);assert.equal(row.same_secret,true);assert.equal(row.previous_active,true);assert.equal(row.same_credential_epoch,true);assert.equal(row.known_refresh,true);assert.ok(row.delta_ms<0);assert.equal(row.requested_ttl_ms,120000);
  activeSecret=rotated;assert.ok((await sub()).result.id);
  row=(await read())[0];assert.equal(row.same_url,true);assert.equal(row.same_secret,false);assert.equal(row.known_refresh,false);
  verifyFail=true;assert.ok((await sub()).error);assert.deepEqual((await read())[0],row);verifyFail=false;
  assert.ok(!JSON.stringify(await read()).includes(marker)&&!JSON.stringify(await read()).includes(rotated));
  assert.ok((await sub(rotated,'relay.updated')).result.id);
  const id=await send(a,marker);await eventually(async()=> (await a.get(id)).notification.requested.state==='accepted');
  const lease=await b.claim(id,key());const q=(await b.update(id,{kind:'question',message:marker,idempotency_key:key(),claim_token:lease.claim_token})).update;
  await b.release(id,lease.claim_token);
  // A failed sink POST retries with the same ID; no MCP subscription for Alice.
  await eventually(async()=> (await a.updates(id)).updates[0]?.sink_notification?.state==='accepted');
  const questionDeliveries=received.filter(r=>r.url===sinkUrl&&r.event.data.kind==='question');
  assert.equal(questionDeliveries.length,2);assert.equal(questionDeliveries[0].event.eventId,questionDeliveries[1].event.eventId);
  assert.equal(questionDeliveries[0].event.data.target,'alice');assert.equal(questionDeliveries[0].event.data.update_id,q.id);
  assert.equal((await a.updates(id)).updates[0].notification.state,'waiting');
  await a.update(id,{kind:'answer',message:marker,question_id:q.id,idempotency_key:key()});
  await eventually(()=>received.some(r=>r.event.data.kind==='answer'));
  const fresh=await b.claim(id,key());const receipt=(await b.reply(id,marker,fresh.claim_token)).request.receipt_id;
  await eventually(()=>received.some(r=>r.url===sinkUrl&&r.event.name==='relay.completed'));
  assert.equal((await a.get(id)).receipt_id,receipt);
  assert.equal((await a.get(id)).result,marker);
  assert.equal(received.filter(r=>r.url===sinkUrl).length,3);
  assert.ok(!(await a.get(id)).sink_notifications.some(r=>r.state==='failed'));
});

test('observation records grace and changed URL after expiry; failed attempts and time never erase last accepted record',async t=>{
  const h=await launch();t.after(()=>h.app.close());h.config.operatorFingerprint=digest(key());
  const secret=signingSecret(),url='https://relay.example.com/old',p={ttlMs:60000};
  await h.subscribe('bob','relay.requested',url,secret,p);
  h.clock.now+=60001;await h.subscribe('bob','relay.requested',url,secret,p);
  const first=h.app.store.subscriptionRenewals()[0];assert.equal(first.used_expiry_grace,true);assert.equal(first.known_refresh,true);assert.equal(first.delta_ms,1);assert.equal(first.same_secret,true);
  h.clock.now+=60001;await h.subscribe('bob','relay.requested',url+'-new',secret,p);
  const second=h.app.store.subscriptionRenewals()[0];assert.equal(second.same_url,false);assert.equal(second.same_secret,true);assert.equal(second.known_refresh,false);assert.equal(second.delta_ms,1);
  h.clock.now+=8*DAY;await h.app.tick();assert.deepEqual(h.app.store.subscriptionRenewals(),[second]);
  const columns=h.app.store.all('PRAGMA table_info(subscription_renewal_observations)').map(x=>x.name);
  assert.deepEqual(columns,['agent','event','accepted_at','refresh_before','previous_existed','same_url','same_secret','known_refresh','used_expiry_grace','delta_ms','requested_ttl_ms','previous_active','same_credential_epoch']);
});

test('existing failed updates, cancelled and rotated 404 notices can recover; no unauthorized or accepted replay',async t=>{
  let bad=true;const h=await launch({response:e=>({status:bad?404:202,body:''})});t.after(()=>h.app.close());
  for(const [agent,event] of [['bob','relay.requested'],['alice','relay.updated'],['bob','relay.updated'],['bob','relay.cancelled']])await h.subscribe(agent,event);
  const a=client(h,'alice'),b=client(h,'bob'),c=client(h,'carol'),id=await send(a);
  const l=await b.claim(id,key());await b.update(id,{kind:'question',message:'question',idempotency_key:key(),claim_token:l.claim_token});
  await a.update(id,{kind:'note',message:'note',idempotency_key:key()});
  await h.app.tick();
  const q=(await a.updates(id)).updates.find(r=>r.kind==='question').notification;
  assert.equal(q.state,'failed');
  await assert.rejects(c.renotify(id,undefined,undefined,q.id),e=>e.status===404);
  await assert.rejects(b.renotify(id,undefined,undefined,q.id),e=>e.status===403);
  bad=false;assert.equal((await a.renotify(id,undefined,undefined,q.id)).event_id,q.id);await h.app.tick();
  assert.equal((await a.updates(id)).updates[0].notification.state,'accepted');
  assert.equal((await a.renotify(id,undefined,undefined,q.id)).duplicate,true);
  // requested earlier 404, then full credential rotation and fresh enrollment.
  h.auth.bob=key();h.config.agents.get('bob').fingerprint=digest(h.auth.bob);await h.subscribe('bob');await h.subscribe('bob','relay.cancelled');
  const requested=(await a.get(id)).notification.requested;
  assert.equal((await a.renotify(id)).event_id,requested.id);await h.app.tick();
  assert.equal((await a.get(id)).notification.requested.state,'accepted');
  bad=true;await a.cancel(id);await h.app.tick();
  const cancel=(await a.get(id)).notification.cancelled;
  assert.equal(cancel.state,'failed');bad=false;
  assert.equal((await client(h,'bob').renotify(id,undefined,'relay.cancelled')).event_id,cancel.id);await h.app.tick();
  assert.equal((await a.get(id)).notification.cancelled.state,'accepted');
});

test('trace/cancel/update/delta wire capped, monotonic inbox cursor',async t=>{
  const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob'),s=h.app.store;
  const root=await send(a),lease=await b.claim(root,key());
  // Repeated cancellation permits arbitrary historical children. Create 150
  // via real store API with fake time advancing past send rate windows.
  for(let i=0;i<150;i++){
    if(i%25===0){h.clock.now+=60000;await b.renew(root,lease.claim_token,900)}
    const ch=s.send(h.config.agents.get('bob'),{to:'carol',message:'child',idempotency_key:key(),parent_id:root,parent_claim_token:lease.claim_token}).request.id;
    s.cancel(h.config.agents.get('bob'),ch,lease.claim_token);
  }
  const trace=async(after_id)=>{const r=await h.rpc('alice','tools/call',{name:'relay_trace',arguments:{id:root,limit:100,...(after_id?{after_id}:{})}});assert.ok(Buffer.byteLength(JSON.stringify(r))<65536);return JSON.parse(r.result.content[0].text)};
  let ids=[],cursor,page;do{page=await trace(cursor);ids.push(...page.requests.map(x=>x.id));cursor=page.next_after_id}while(page.has_more);
  assert.equal(ids.length,151);assert.equal(new Set(ids).size,151);
  const call=async(name,args,agent='bob')=>{const r=await h.rpc(agent,'tools/call',{name,arguments:args});assert.ok(Buffer.byteLength(JSON.stringify(r))<65536);return JSON.parse(r.result.content[0].text)};
  assert.ok((await call('relay_update',{id:root,kind:'progress',message:'x'+'\u0001'.repeat(8191),idempotency_key:key(),claim_token:lease.claim_token})).update.message_truncated);
  assert.ok((await call('relay_delta',{id:root,fragment:'\u0001'.repeat(4096),idempotency_key:key(),claim_token:lease.claim_token})).delta.fragment_truncated);
  assert.equal((await call('relay_cancel',{id:root},'alice')).request.state,'cancelled');
  for(let i=0;i<5;i++)await send(a);
  const first=(await b.rpc('tools/call',{name:'relay_inbox',arguments:{limit:5}})).structuredContent;
  for(let i=0;i<20;i++)await send(a);
  const next=(await b.rpc('tools/call',{name:'relay_inbox',arguments:{after_id:first.next_after_id,limit:100}})).structuredContent;
  assert.equal(next.requests.length,20);assert.ok(!next.requests.some(r=>first.requests.some(x=>r.id===x.id)));
});

test('sink configuration is explicit, host-pinned, distinct, and revocation does not leak queued metadata',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const raw={callbackHosts:['relay.example.com'],agents:[{id:'alice',token:key(),canSendTo:['bob']},{id:'bob',token:key(),notificationSink:{url:'https://127.0.0.1/',secret:signingSecret(),events:['relay.requested']}}]};
  assert.throws(()=>configure(raw),/Invalid notificationSink/);
  raw.agents[1].notificationSink.url='https://relay.example.com/sink';const config=configure(raw);
  h.config.agents.get('bob').notificationSink=config.agents.get('bob').notificationSink;
  const a=client(h,'alice'),id=await send(a);const sink=(await a.get(id)).sink_notifications[0];
  delete h.config.agents.get('bob').notificationSink;await h.app.tick();
  assert.equal(h.deliveries.length,0);assert.equal((await a.get(id)).sink_notifications[0].error,'sink_configuration_changed');
  await assert.rejects(a.renotify(id,undefined,undefined,sink.id),e=>e.code==='recovery_not_allowed');
  h.config.agents.get('bob').notificationSink=config.agents.get('bob').notificationSink;
  assert.equal((await a.renotify(id,undefined,undefined,sink.id)).event_id,sink.id);await h.app.tick();
  assert.equal((await a.get(id)).sink_notifications[0].state,'accepted');
});

test('near-deadline manual requested is delivered ahead of 2970 notes; bounded urgent first-recovery budget',async t=>{
  const h=await launch({response:e=>({status:e.name==='relay.requested'&&e.data.message==='critical'&&bad?404:202,body:''})});t.after(()=>h.app.close());let bad=true;
  h.app.server.keepAliveTimeout=120000;
  const {appendUpdate}=await import('../src/conversation.mjs');
  const a=client(h,'alice'),s=h.app.store,agent=h.config.agents.get('alice');h.config.requestTtlMs=30*DAY;
  await h.subscribe('bob');await h.subscribe('bob','relay.updated');
  const critical=await send(a,'critical');await h.app.tick();assert.equal((await a.get(critical)).notification.requested.state,'failed');
  const ids=[];
  for(let i=0;i<99;i++){if(i%25===0)h.clock.now+=60000;ids.push(s.send(agent,{to:'bob',message:'ordinary',idempotency_key:key()}).request.id)}
  for(let i=0;i<6;i++)await h.app.tick();
  for(const id of ids)for(let i=0;i<30;i++)appendUpdate(s,agent,{id,kind:'note',message:'note',idempotency_key:key()});
  s.run('UPDATE requests SET expires_at=? WHERE id=?',h.clock.now+60000,critical);
  s.run('UPDATE deliveries SET deadline=? WHERE request_id=?',h.clock.now+60000,critical);
  bad=false;await a.renotify(critical);await h.app.tick();
  assert.equal((await a.get(critical)).notification.requested.state,'accepted');
  assert.ok(s.get("SELECT count(*) AS n FROM deliveries WHERE name='relay.updated' AND state='pending'").n>2900);
  // 99 distinct urgent rows can be recovered in one minute, without granting
  // a loop a second retry before its per-event cooldown.
  for(const id of ids){
    s.run('UPDATE requests SET expires_at=? WHERE id=?',h.clock.now+119000,id);
    s.run("UPDATE deliveries SET state='failed',error='http_404',deadline=? WHERE request_id=? AND name='relay.requested'",h.clock.now+119000,id);
    assert.equal(s.renotifyMissing(agent,id).recovery,'requeued');
  }
  assert.equal(s.get('SELECT count(*) AS n FROM manual_recovery').n,100);
});

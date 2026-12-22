import {nodeDatabase} from '../src/adapters/node-db.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, harnessOpts, signingSecret } from './helpers.mjs';
import { Store } from '../src/store.mjs';
import { publicIPv4, validateCallback, secretBytes, signedHeaders } from '../src/webhook.mjs';
import { drain } from '../src/delivery.mjs';
const create=(h,agent,to,idem='task1',extras={})=>h.http(agent,'/v1/requests','POST',{to,message:'Check the test report',idempotency_key:idem,...extras});
const get=(h,a,id)=>h.http(a,'/v1/requests/'+id);
const reply=(h,a,id,result='checked')=>h.http(a,'/v1/requests/'+id+'/reply','POST',{result});
test('MCP discover, subscribe verification, REST knock, MCP processing and terminal reply',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  assert.deepEqual((await h.rpc('bob','initialize',{protocolVersion:'2025-03-26'})).result.capabilities,{tools:{},events:{}});
  assert.equal((await h.rpc('bob','events/list')).result.events.length,6);
  assert.equal((await h.rpc('bob','tools/list')).result.tools.length,18);
  assert.ok((await h.subscribe('bob')).r.result.id);
  assert.ok((await h.subscribe('alice','relay.completed')).r.result.id);
  const sent=await create(h,'alice','bob');assert.equal(sent.status,201);
  const id=sent.result.request.id;assert.equal(sent.result.request.state,'pending');
  await h.app.tick();
  const v=(await get(h,'alice',id)).result;
  assert.equal(v.state,'pending');assert.equal(v.notification.requested.state,'accepted');
  assert.equal(h.deliveries[0].value.data.request_id,id);
  const ack=await h.rpc('bob','tools/call',{name:'relay_acknowledge',arguments:{id}});
  assert.equal(JSON.parse(ack.result.content[0].text).state,'acknowledged');
  const done=await h.rpc('bob','tools/call',{name:'relay_reply',arguments:{id,result:'Tests passed'}});
  assert.equal(JSON.parse(done.result.content[0].text).request.state,'completed');assert.ok(JSON.parse(done.result.content[0].text).request.receipt_id);
  await h.app.tick();
  assert.equal(h.deliveries[1].value.name,'relay.completed');
  assert.equal((await get(h,'alice',id)).result.notification.completed.state,'accepted');
});
test('identities are isolated, invalid/write spoofing denied',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  assert.equal((await h.http(null,'/v1/inbox')).status,401);
  assert.equal((await h.http('alice','/v1/inbox','GET',undefined,{origin:'https://evil.example'})).status,403);
  const r=await create(h,'alice','bob');const id=r.result.request.id;
  assert.equal((await get(h,'carol',id)).status,404);
  assert.equal((await reply(h,'alice',id)).status,403);
  assert.equal((await create(h,'alice','alice','x')).status,403);
  assert.equal((await create(h,'alice','bob','x',{sender:'carol'})).status,400);
  assert.equal((await h.http('carol','/v1/history')).result.requests.length,0);
});
test('idempotency, concurrent duplicates, immutable reply',async t=>{
  const h=await launch();t.after(()=>h.app.close());await h.subscribe('bob');
  const results=await Promise.all(Array.from({length:8},()=>create(h,'alice','bob')));
  assert.equal(results.filter(x=>x.status===201).length,1);
  const ids=new Set(results.map(x=>x.result.request.id));assert.equal(ids.size,1);const id=[...ids][0];
  assert.equal((await create(h,'alice','bob','task1',{message:'changed'})).status,409);
  const first=await reply(h,'bob',id);const second=await reply(h,'bob',id);
  assert.equal(first.result.request.receipt_id,second.result.request.receipt_id);
  assert.equal(second.result.duplicate,true);
  assert.equal((await reply(h,'bob',id,'different')).status,409);
  await h.app.tick();assert.equal(h.deliveries.length,0); // completed before notification
});
test('relay chain enforces parent ownership, cycle, hop, and closed parent',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const root=(await create(h,'alice','bob')).result.request.id;
  assert.equal((await create(h,'carol','alice','x',{parent_id:root})).status,404);
  assert.equal((await create(h,'bob','alice','x',{parent_id:root})).result.error.code,'relay_cycle');
  const child=(await create(h,'bob','carol','delegate',{parent_id:root})).result.request;
  assert.deepEqual(child.path,['alice','bob','carol']);assert.equal(child.root_id,root);
  assert.equal((await create(h,'carol','alice','x',{parent_id:child.id})).result.error.code,'hop_limit');
  assert.equal((await reply(h,'bob',root)).result.error.code,'children_pending');
  await reply(h,'carol',child.id);
  await reply(h,'bob',root);
  assert.equal((await create(h,'bob','carol','new',{parent_id:root})).result.error.code,'parent_closed');
});
test('unsubscribed recipient can poll and reply without webhook',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const r=(await create(h,'alice','bob')).result.request;
  assert.equal(r.notification.requested.state,'waiting');
  assert.equal((await h.http('bob','/v1/inbox')).result.requests[0].id,r.id);
  assert.equal((await reply(h,'bob',r.id)).result.request.state,'completed');
  assert.equal((await h.http('bob','/v1/inbox')).result.requests.length,0);
});
test('retry preserves event ID and fresh signing timestamp, not falsely complete',async t=>{
  let n=0;const h=await launch({response:()=>({status:++n===1?503:200,body:''})});t.after(()=>h.app.close());
  await h.subscribe('bob');
  const id=(await create(h,'alice','bob')).result.request.id;
  await h.app.tick();assert.equal((await get(h,'alice',id)).result.notification.requested.state,'pending');
  h.clock.now+=2000;await h.app.tick();
  assert.equal(h.deliveries.length,2);
  assert.equal(h.deliveries[0].headers['webhook-id'],h.deliveries[1].headers['webhook-id']);
  assert.notEqual(h.deliveries[0].headers['webhook-timestamp'],h.deliveries[1].headers['webhook-timestamp']);
  assert.equal((await get(h,'alice',id)).result.state,'pending');
});
test('410 is terminal, new requests not notified',async t=>{
  const h=await launch({response:()=>({status:410,body:''})});t.after(()=>h.app.close());await h.subscribe('bob');
  const id=(await create(h,'alice','bob')).result.request.id;await h.app.tick();
  assert.equal((await get(h,'alice',id)).result.notification.requested.state,'failed');
  assert.equal((await create(h,'alice','bob','new')).result.request.notification.requested.state,'waiting');
  h.clock.now+=100000;await h.app.tick();assert.equal(h.deliveries.length,1);
});
test('unsubscribe uses original tuple and is idempotent',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const sub=await h.subscribe('bob');const p={name:'relay.requested',arguments:{},delivery:{mode:'webhook',url:sub.url}};
  assert.deepEqual((await h.rpc('alice','events/unsubscribe',p)).result,{});
  assert.equal((await create(h,'alice','bob')).result.request.notification.requested.state,'pending');
  assert.deepEqual((await h.rpc('bob','events/unsubscribe',p)).result,{});
  assert.deepEqual((await h.rpc('bob','events/unsubscribe',p)).result,{});
  assert.equal((await create(h,'alice','bob','next')).result.request.notification.requested.state,'waiting');
  await h.app.tick();assert.equal(h.deliveries.length,0);
});
test('subscription refresh, rotation, expiry, no multiple callbacks',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const sub=await h.subscribe('bob',undefined,undefined,undefined,{ttlMs:60000});
  const alt=await h.subscribe('bob',undefined,'https://relay.example.com/another');assert.equal(alt.r.error.data.reason,'subscription_conflict');
  const replacement=await h.subscribe('bob',undefined,sub.url,signingSecret(),{ttlMs:60000});
  assert.equal(sub.r.result.id,replacement.r.result.id);
  const r=await create(h,'alice','bob');await h.app.tick();
  assert.equal(h.deliveries[0].headers['webhook-signature'].split(' ').length,2);
  h.clock.now+=61000;
  assert.equal((await create(h,'alice','bob','after')).result.request.notification.requested.state,'waiting');
});
test('invalid callback and failed challenge cannot activate subscriptions',async t=>{
  const h=await launch({post:async()=>({status:200,body:'{"challenge":"wrong"}'})});t.after(()=>h.app.close());
  const bad=await h.subscribe('bob',undefined,'https://127.0.0.1/');assert.equal(bad.r.error.code,-32015);
  const invalid=await h.subscribe('bob');assert.equal(invalid.r.error.data.reason,'challenge_failed');
  assert.equal((await create(h,'alice','bob')).result.request.notification.requested.state,'waiting');
});
test('capability URL is opt-in and isolated; bare endpoint requires auth',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const payload={jsonrpc:'2.0',id:1,method:'tools/list'};
  assert.equal((await h.http(null,'/mcp/'+h.capability,'POST',payload)).status,200);
  assert.equal((await h.http(null,'/mcp/'+h.auth.alice,'POST',payload)).status,401);
  assert.equal((await h.http(null,'/mcp','POST',payload)).status,401);
  assert.equal((await h.http('alice','/mcp/'+h.capability,'POST',payload)).status,400);
});
test('expiry stops processing, acknowledgement cannot overwrite completion',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const id=(await create(h,'alice','bob')).result.request.id;
  h.clock.now+=86400001;
  assert.equal((await get(h,'alice',id)).result.state,'expired');
  const late=await reply(h,'bob',id);assert.equal(late.status,200);assert.equal(late.result.late,true);assert.equal(late.result.request.receipt_id,null);assert.equal(late.result.request.late_result.result,'checked');
});
test('persistent DB survives restart and interrupted outbox recovery',async()=>{
  const {config}=harnessOpts(),dir=mkdtempSync(join(tmpdir(),'knock-')),file=join(dir,'data.sqlite');let now=Date.now(),s;
  try{
    s=new Store(nodeDatabase(file),config,()=>now);const a=config.agents.get('alice'),b=config.agents.get('bob');
    s.putSubscription({id:'sub_bob',agent:'bob',name:'relay.requested',fingerprint:b.fingerprint,auth_scope:'full',auth_fingerprint:b.fingerprint,url:'https://relay.example.com/bob',secret:signingSecret(),expires_at:now+600000});
    const id=s.send(a,{to:'bob',message:'persistent',idempotency_key:'one'}).request.id;
    const claimed=s.claim();assert.equal(claimed.attempts,1);s.close();s=null;
    now+=31000;s=new Store(nodeDatabase(file),config,()=>now);
    const ids=[];await drain(s,async(_u,h)=>{ids.push(h['webhook-id']);return {status:200}});
    assert.deepEqual(ids,[claimed.id]);assert.equal(s.view(a,id).notification.requested.attempts,2);
    assert.equal(s.reply(b,id,'done').request.state,'completed');
  }finally{s?.close();rmSync(dir,{recursive:true,force:true})}
});
test('SSRF guard rejects private/reserved IPv4, userinfo, port, redirects by design',()=>{
  for(const ip of ['127.0.0.1','10.0.0.1','169.254.169.254','172.16.0.1','192.168.1.2','100.64.1.1','0.0.0.0','198.18.0.1','203.0.113.1','::1','::ffff:127.0.0.1','224.0.0.1'])assert.equal(publicIPv4(ip),false,ip);
  assert.equal(publicIPv4('8.8.8.8'),true);
  const allowed=new Set(['relay.example.com']);
  for(const u of ['http://relay.example.com/','https://relay.example.com.evil.test/','https://x@relay.example.com/','https://relay.example.com:8443/','https://relay.example.com/#x','https://127.0.0.1/'])assert.throws(()=>validateCallback(u,allowed));
  assert.equal(validateCallback('https://relay.example.com/x',allowed).hostname,'relay.example.com');
  assert.throws(()=>secretBytes('whsec_bad'));
  const headers=signedHeaders(signingSecret(),'evt_test','{}','sub_test',1000);assert.equal(headers['webhook-timestamp'],'1');
});

test('trace exposes metadata only to root parties, cancel cascades pending work',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  await h.subscribe('carol');
  const root=(await create(h,'alice','bob')).result.request.id;
  const child=(await create(h,'bob','carol','child',{parent_id:root,message:'private child content'})).result.request.id;
  const trace=(await h.http('alice','/v1/requests/'+root+'/trace')).result;
  assert.equal(trace.requests.length,2);assert.equal(trace.requests[1].id,child);
  assert.ok(!JSON.stringify(trace).includes('private child content'));
  assert.equal((await h.http('carol','/v1/requests/'+root+'/trace')).status,404);
  assert.equal((await h.http('bob','/v1/requests/'+root+'/cancel','POST',{})).status,403);
  const cancelled=await h.http('alice','/v1/requests/'+root+'/cancel','POST',{});
  assert.ok(cancelled.result.requests.every(r=>r.state==='cancelled'));
  await h.app.tick();assert.equal(h.deliveries.length,0);
  const late=await reply(h,'carol',child);assert.equal(late.result.late,true);assert.equal(late.result.request.receipt_id,null);
});
test('413 responses are terminal, not retried',async t=>{
  const h=await launch({response:()=>({status:413,body:''})});t.after(()=>h.app.close());
  await h.subscribe('bob');const id=(await create(h,'alice','bob')).result.request.id;
  await h.app.tick();h.clock.now+=10000;await h.app.tick();
  assert.equal(h.deliveries.length,1);assert.equal((await get(h,'alice',id)).result.notification.requested.state,'failed');
});
test('retry survives minutes of failure and rate limit',async t=>{
  const h=await launch({response:()=>({status:503,body:''})});t.after(()=>h.app.close());
  await h.subscribe('bob');
  const id=(await create(h,'alice','bob')).result.request.id;
  for(let i=0;i<6;i++){await h.app.tick();h.clock.now+=60000}
  assert.equal(h.deliveries.length,6);assert.equal((await get(h,'alice',id)).result.notification.requested.state,'pending');
  for(let i=0;i<30;i++)assert.equal((await create(h,'alice','bob','burst'+i)).status,201);
  assert.equal((await create(h,'alice','bob','burst-new')).status,429);
});

test('revoked credentials and removed peer ACL prevent queued notification delivery',async t=>{
  const h=await launch();t.after(()=>h.app.close());await h.subscribe('bob');
  const id=(await create(h,'alice','bob')).result.request.id;
  const original=h.config.agents.get('bob').fingerprint;
  h.config.agents.get('bob').fingerprint='revoked';
  await h.app.tick();assert.equal(h.deliveries.length,0);
  assert.equal((await get(h,'alice',id)).result.notification.requested.error,'credential_revoked');
  h.config.agents.get('bob').fingerprint=original;
  const second=(await create(h,'alice','bob','second')).result.request.id;
  h.config.agents.get('alice').canSendTo=[];
  await h.app.tick();assert.equal(h.deliveries.length,0);
  assert.equal((await get(h,'alice',second)).result.notification.requested.error,'acl_revoked');
});

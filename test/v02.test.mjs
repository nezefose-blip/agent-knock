import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './helpers.mjs';
let sequence=0;
const send=(h,who,to,extra={})=>h.http(who,'/v1/requests','POST',{to,message:'test task',idempotency_key:'task-'+(++sequence),...extra});
const claim=(h,who,id,key,ttl=30)=>h.http(who,'/v1/requests/'+id+'/claim','POST',{claim_key:key,ttl_seconds:ttl});
const reply=(h,who,id,result,token)=>h.http(who,'/v1/requests/'+id+'/reply','POST',{result,...(token?{claim_token:token}:{})});
test('work lease elects one execution under contention; retries preserve grant; secret never appears in requests/status',async t=>{
  const h=await launch();t.after(()=>h.app.close());const id=(await send(h,'alice','bob')).result.request.id;
  const calls=await Promise.all(Array.from({length:12},(_,i)=>claim(h,'bob',id,'worker-'+i)));
  assert.equal(calls.filter(x=>x.status===200).length,1);
  assert.equal(calls.filter(x=>x.status===409).length,11);
  const i=calls.findIndex(x=>x.status===200),lease=calls[i].result;
  const same=await claim(h,'bob',id,'worker-'+i);assert.equal(same.result.claim_token,lease.claim_token);assert.equal(same.result.duplicate,true);
  assert.equal((await claim(h,'alice',id,'wrong')).status,403);
  const owner=(await h.http('alice','/v1/requests/'+id)).result;assert.equal(owner.work_lease.active,true);
  for(const payload of [owner,(await h.http('bob','/v1/inbox')).result,(await h.http('alice','/v1/status')).result,(await h.http('bob','/v1/history')).result])assert.ok(!JSON.stringify(payload).includes(lease.claim_token));
  assert.equal((await h.http('bob','/v1/requests/'+id+'/acknowledge','POST',{})).status,409);
  assert.equal((await reply(h,'bob',id,'done')).result.error.code,'claim_required');
  assert.equal((await reply(h,'bob',id,'done',lease.claim_token)).result.request.state,'completed');
  assert.equal((await reply(h,'bob',id,'done',lease.claim_token)).result.duplicate,true);
});
test('expiry fences stale workers; renew and child delegation require current token',async t=>{
  const h=await launch();t.after(()=>h.app.close());const id=(await send(h,'alice','bob')).result.request.id;
  const one=(await claim(h,'bob',id,'round-1')).result;
  h.clock.now+=20000;
  const renewal=await h.http('bob','/v1/requests/'+id+'/renew','POST',{claim_token:one.claim_token,ttl_seconds:60});
  assert.equal(renewal.status,200);assert.ok(Date.parse(renewal.result.expires_at)>Date.parse(one.expires_at));
  assert.equal((await send(h,'bob','carol',{parent_id:id})).result.error.code,'claim_required');
  h.clock.now+=61000;
  const two=(await claim(h,'bob',id,'round-2')).result;
  assert.equal(two.generation,2);assert.notEqual(two.claim_token,one.claim_token);
  assert.equal((await claim(h,'bob',id,'round-1')).result.error.code,'claim_expired');
  assert.equal((await h.http('bob','/v1/requests/'+id+'/renew','POST',{claim_token:one.claim_token})).status,409);
  assert.equal((await reply(h,'bob',id,'wrong',one.claim_token)).status,409);
  assert.equal((await send(h,'bob','carol',{parent_id:id,parent_claim_token:one.claim_token})).status,409);
  const child=(await send(h,'bob','carol',{parent_id:id,parent_claim_token:two.claim_token})).result.request;
  assert.equal(child.parent_id,id);assert.equal((await reply(h,'bob',id,'done',two.claim_token)).result.error.code,'children_pending');
  await reply(h,'carol',child.id,'child done');
  assert.equal((await reply(h,'bob',id,'done',two.claim_token)).result.request.state,'completed');
});
test('lease cancellation and legacy acknowledgement are safe',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const old=(await send(h,'alice','bob')).result.request.id;
  await h.http('bob','/v1/requests/'+old+'/acknowledge','POST',{});
  const upgraded=await claim(h,'bob',old,'try');assert.equal(upgraded.status,200);assert.equal((await reply(h,'bob',old,'unfenced')).result.error.code,'claim_required');
  const id=(await send(h,'alice','bob')).result.request.id,lease=(await claim(h,'bob',id,'run')).result;
  await h.http('alice','/v1/requests/'+id+'/cancel','POST',{});
  const late=await reply(h,'bob',id,'late',lease.claim_token);assert.equal(late.result.late,true);assert.equal(late.result.request.state,'cancelled');assert.equal(late.result.request.receipt_id,null);
  assert.equal((await h.http('alice','/v1/requests/'+id)).result.work_lease.active,false);
});
test('status is private and counts only direct participants, with no subscription secrets',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const sub=await h.subscribe('bob');
  await send(h,'alice','bob');await h.app.tick();
  const a=(await h.http('alice','/v1/status')).result,b=(await h.http('bob','/v1/status')).result,c=(await h.http('carol','/v1/status')).result;
  assert.equal(a.agent,'alice');assert.equal(a.counts.pending,1);assert.equal(a.notifications.accepted,1);
  assert.equal(b.subscriptions[0].active,true);assert.equal(c.counts.pending,0);assert.equal(c.notifications.accepted,0);
  assert.ok(!JSON.stringify(b).includes(sub.secret));assert.ok(!JSON.stringify(b).includes(sub.url));assert.equal((await h.http(null,'/v1/status')).status,401);
});
test('web console static routes have CSP and no token/data, cannot be embedded; API stays authenticated',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const r=await fetch(h.base+'/dashboard');assert.equal(r.status,200);assert.equal(r.headers.get('x-frame-options'),'DENY');assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  const page=await r.text();assert.ok(!page.includes(h.auth.alice));assert.ok(page.includes('Relay console'));
  assert.equal((await fetch(h.base+'/dashboard/app.js')).status,200);
  assert.equal((await fetch(h.base+'/dashboard/../v1/history')).status,401);
  assert.equal((await h.http('alice','/v1/status','GET',undefined,{origin:'https://elsewhere.example'})).status,403);
});
test('modern MCP discovers, calls tools and subscribes without handshake on same endpoint as legacy',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const modern=(agent,method,params={},overrides={})=>h.http(agent,'/mcp','POST',{jsonrpc:'2.0',id:12,method,params:{...params,_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{},...(params._meta??{})}}},{'mcp-protocol-version':'2026-07-28','mcp-method':method,...(method==='tools/call'?{'mcp-name':params.name}:{}),...overrides});
  const d=await modern('bob','server/discover');assert.equal(d.result.result.resultType,'complete');assert.ok(d.result.result.supportedVersions.includes('2026-07-28'));
  assert.equal(d.result.result._meta['io.modelcontextprotocol/serverInfo'].version,JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version);
  const list=await modern('bob','tools/list');assert.equal(list.result.result.tools.length,18);
  const s=await modern('bob','tools/call',{name:'relay_status',arguments:{}});assert.equal(s.result.result.structuredContent.agent,'bob');
  const events=await modern('bob','events/list');assert.equal(events.result.result.resultType,'complete');assert.equal(events.result.result.events.length,6);
  const secret='whsec_'+Buffer.alloc(32,5).toString('base64');
  const sub=await modern('bob','events/subscribe',{name:'relay.requested',arguments:{},delivery:{mode:'webhook',url:'https://relay.example.com/bob/modern',secret}});assert.ok(sub.result.result.id);
  await send(h,'alice','bob');await h.app.tick();assert.equal(h.deliveries.length,1);
  assert.equal((await h.rpc('alice','initialize',{protocolVersion:'2025-03-26'})).result.protocolVersion,'2025-03-26');
  const missing=await modern('bob','no/such/method');assert.equal(missing.status,404);assert.equal(missing.result.error.code,-32601);
  const unsubscribe=await modern('bob','events/unsubscribe',{name:'relay.requested',arguments:{},delivery:{mode:'webhook',url:'https://relay.example.com/bob/modern'}});assert.equal(unsubscribe.result.result.resultType,'complete');
});
test('modern header mismatch cannot execute hidden write; unsupported version and encoded names diagnosed',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const envelope=(method,params={},version='2026-07-28')=>({jsonrpc:'2.0',id:1,method,params:{...params,_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}}}});
  const p={name:'relay_send',arguments:{to:'bob',message:'must not send',idempotency_key:'hidden'}};
  for(const headers of [
    {'mcp-protocol-version':'2026-07-28','mcp-method':'tools/call','mcp-name':'relay_status'},
    {'mcp-protocol-version':'2026-07-28','mcp-method':'tools/list','mcp-name':'relay_send'},
    {'mcp-protocol-version':'2025-11-25','mcp-method':'tools/call','mcp-name':'relay_send'},
    {'mcp-protocol-version':'2026-07-28','mcp-method':'tools/call'}
  ]){const r=await h.http('alice','/mcp','POST',envelope('tools/call',p),headers);assert.equal(r.status,400);assert.equal(r.result.error.code,-32020)}
  assert.equal((await h.http('alice','/v1/status')).result.counts.pending,0);
  const bad=await h.http('alice','/mcp','POST',envelope('server/discover',{},'2030-01-01'),{'mcp-protocol-version':'2030-01-01','mcp-method':'server/discover'});assert.equal(bad.status,400);assert.equal(bad.result.error.code,-32022);
  const encoded='=?base64?'+Buffer.from('relay_status').toString('base64')+'?=';
  const good=await h.http('alice','/mcp','POST',envelope('tools/call',{name:'relay_status'}),{'mcp-protocol-version':'2026-07-28','mcp-method':'tools/call','mcp-name':encoded});
  assert.equal(good.result.result.structuredContent.agent,'alice');
});
test('client adapter doctor is read-only; two polling clients contend and only one handler executes',async t=>{
  const {RelayClient,processOne}=await import('../src/client.mjs');
  const h=await launch();t.after(()=>h.app.close());
  const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
  assert.throws(()=>new RelayClient({url:'http://example.com',token:h.auth.bob}));
  const diagnostic=await a.doctor();assert.equal(diagnostic.ok,true);assert.equal(diagnostic.checks.length,5);assert.equal((await a.status()).counts.pending,0);
  assert.ok(!JSON.stringify(diagnostic).includes(h.auth.alice));
  const req=(await a.send({to:'bob',message:'count some words',idempotency_key:'sdk-example'})).request;
  let executed=0;const handler=async request=>{executed++;return 'count: '+request.message.split(' ').length};
  const results=await Promise.all([processOne(b,handler),processOne(b,handler)]);
  assert.equal(executed,1);assert.equal(results.filter(Boolean).length,1);
  const r=await a.get(req.id);assert.equal(r.result,'count: 3');assert.equal(r.state,'completed');assert.ok(r.receipt_id);
});

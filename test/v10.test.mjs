import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key,signingSecret} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
import {configure,digest} from '../src/config.mjs';
const client=(h,id)=>new RelayClient({url:h.base,token:h.auth[id]});
const send=async(a,message='task')=>(await a.send({to:'bob',message,idempotency_key:key()})).request.id;

test('404 recovery is cooled down persistently; ordinary requested is not starved by terminal replays',async t=>{
  const h=await launch({response:e=>({status:e.name==='relay.completed'?404:202,body:''})});t.after(()=>h.app.close());
  await h.subscribe('bob');await h.subscribe('alice','relay.completed');
  const a=client(h,'alice'),b=client(h,'bob'),ids=[];
  for(let i=0;i<24;i++){const id=await send(a);ids.push(id);await b.reply(id,'done')}
  for(let i=0;i<3;i++)await h.app.tick();
  const old=(await a.get(ids[0])).notification.completed;
  assert.equal(old.state,'failed');
  for(const id of ids)await a.renotify(id,undefined,'relay.completed');
  const fresh=await send(a);await h.app.tick();
  assert.equal((await a.get(fresh)).notification.requested.state,'accepted');
  await h.app.tick();
  for(let i=0;i<200;i++){
    await assert.rejects(a.renotify(ids[0],undefined,'relay.completed'),e=>e.status===429&&e.retryAfterSeconds===60);
    await h.app.tick();
  }
  assert.equal(h.deliveries.filter(d=>d.value.eventId===old.id).length,2);
  h.clock.now+=60000;
  assert.equal((await a.renotify(ids[0],undefined,'relay.completed')).event_id,old.id);
  await h.app.tick();assert.equal(h.deliveries.filter(d=>d.value.eventId===old.id).length,3);
});

test('ACL and credential revocation require explicit currently authorized recovery with unchanged event ID',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  await h.subscribe('bob');const a=client(h,'alice'),c=client(h,'carol'),s=h.app.store;
  const id=await send(a);h.config.agents.get('alice').canSendTo=[];await h.app.tick();
  const first=(await a.get(id)).notification.requested;assert.equal(first.error,'acl_revoked');
  await assert.rejects(a.renotify(id),e=>e.status===403);
  h.config.agents.get('alice').canSendTo=['bob','carol'];await h.app.tick();assert.equal(h.deliveries.length,0);
  await assert.rejects(c.renotify(id),e=>e.status===404);
  assert.equal((await a.renotify(id)).event_id,first.id);await h.app.tick();assert.equal((await a.get(id)).notification.requested.state,'accepted');
  const second=await send(a),newToken=key();h.auth.bob=newToken;h.config.agents.get('bob').fingerprint=digest(newToken);
  await h.app.tick();const failure=(await a.get(second)).notification.requested;assert.equal(failure.error,'credential_revoked');
  await assert.rejects(a.renotify(second),e=>e.code==='recovery_not_allowed');
  await h.subscribe('bob');await h.app.tick();assert.equal((await a.get(second)).notification.requested.state,'failed');
  assert.equal((await a.renotify(second)).event_id,failure.id);await h.app.tick();
  assert.equal((await a.get(second)).notification.requested.state,'accepted');
  assert.equal(s.get('SELECT target_epoch FROM deliveries WHERE id=?',failure.id).target_epoch,digest(newToken));
});

test('MCP mutation and list responses bounded on both wires; exact REST and keyset paging preserved',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const a=client(h,'alice'),b=client(h,'bob'),message='x'+'\u0001'.repeat(65535),result='x'+'\u0001'.repeat(131071);
  const id=await send(a,message);
  const wire=async(agent,name,args)=>{
    const r=await h.rpc(agent,'tools/call',{name,arguments:args});
    assert.equal(r.result.isError,false);assert.equal(r.result.structuredContent,undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(r))<65536);
    return JSON.parse(r.result.content[0].text);
  };
  const claimed=await wire('bob','relay_claim',{id,claim_key:key()});
  assert.ok(claimed.claim_token&&claimed.request.message_truncated);
  const done=await wire('bob','relay_reply',{id,result,claim_token:claimed.claim_token});
  assert.ok(done.request.receipt_id&&done.request.result_truncated);
  const modern=await b.rpc('tools/call',{name:'relay_reply',arguments:{id,result,claim_token:claimed.claim_token}});
  assert.ok(modern.structuredContent.request.result_truncated);assert.ok(modern.content[0].text.length<200);
  assert.equal((await a.get(id)).result,result);
  const expected=[];for(let i=0;i<29;i++)expected.push(await send(a,message));
  for(const [name,agent,count] of [['relay_inbox','bob',29],['relay_history','alice',30]]){
    let cursor,rows=[],page;
    do{page=await wire(agent,name,{limit:100,...(cursor?{after_id:cursor}:{})});assert.ok(page.requests.length);rows.push(...page.requests);cursor=page.next_after_id}while(page.has_more);
    assert.equal(new Set(rows.map(r=>r.id)).size,count);assert.equal(rows.length,count);
    assert.deepEqual(new Set(rows.map(r=>r.id)),new Set(name==='relay_inbox'?expected:[id,...expected]));
  }
});

test('callback discovery overflow is isolated from unrelated rejects; token bucket admits next token and expired same-secret refresh',async t=>{
  const h=await launch();t.after(()=>h.app.close());
  const s=h.app.store;s.cfg.operatorFingerprint='enabled';
  for(let i=0;i<64;i++)s.recordSubscriptionAttempt('bob','relay.requested','old'+i+'.example.com','callback_host_not_allowed');
  s.recordSubscriptionAttempt('bob','relay.requested','real.example.com','callback_host_not_allowed');
  for(let i=0;i<30;i++)s.recordSubscriptionAttempt('bob','relay.updated','other'+i+'.example.com','callback_port');
  assert.ok(s.subscriptionAttempts().some(r=>r.hostname==='real.example.com'&&r.overflow));
  const sec=signingSecret(),p={name:'relay.requested',arguments:{},ttlMs:60000,delivery:{mode:'webhook',url:'https://relay.example.com/refresh',secret:sec}};
  const rpc=p=>h.http(null,'/mcp/'+h.capability,'POST',{jsonrpc:'2.0',id:1,method:'events/subscribe',params:p});
  assert.equal((await rpc(p)).status,200);h.clock.now+=60001;
  for(let i=0;i<30;i++)assert.equal((await rpc({...p,delivery:{...p.delivery,url:'https://wrong.example.com'}})).status,200);
  const limited=await rpc({...p,delivery:{...p.delivery,url:'https://wrong.example.com'}});assert.equal(limited.status,429);assert.equal(limited.result.error.data.retry_after_seconds,2);
  assert.ok((await rpc(p)).result.result.id); // expired but same secret and tuple
  h.clock.now+=2000;assert.equal((await rpc({...p,delivery:{...p.delivery,url:'https://wrong.example.com'}})).status,200);
  assert.equal((await rpc({...p,delivery:{...p.delivery,url:'https://wrong.example.com'}})).status,429);
});

test('near-deadline rebind pacing uses urgent priority and leaves time to deliver all 100',async t=>{
  const h=await launch();t.after(()=>h.app.close());const s=h.app.store,a=client(h,'alice'),b=client(h,'bob');
  h.config.requestTtlMs=60000;
  const id=await send(a);await h.subscribe('bob','relay.updated');
  // Existing request and notes waiting for a verified renewed subscription.
  for(let i=0;i<30;i++)await a.update(id,{kind:'note',message:'note'+i,idempotency_key:key()});
  s.run("UPDATE deliveries SET state='waiting',next_at=deadline WHERE request_id=? AND name='relay.updated'",id);
  h.clock.now+=50000;s.tx(()=>s.rebindWaiting());
  const rows=s.all("SELECT next_at,deadline FROM deliveries WHERE request_id=? AND name='relay.updated'",id);
  assert.ok(rows.every(r=>r.next_at<=h.clock.now+2500&&r.next_at<r.deadline));
  h.clock.now+=2500;for(let i=0;i<3;i++)await h.app.tick();
  assert.equal(h.deliveries.filter(d=>d.value.name==='relay.updated').length,30);
  // Simulate a separate large batch; useful even with 100 independent rows.
  // Exercise actual drains for 100 independent waiting deliveries.
  await a.cancel(id);h.config.requestTtlMs=30*86400000;
  const ids=[];for(let i=0;i<100;i++){if(i%25===0)h.clock.now+=60000;ids.push(await send(a))}
  const now=h.clock.now;for(const requestId of ids){
    s.run('UPDATE requests SET expires_at=? WHERE id=?',now+10000,requestId);
    s.run("UPDATE deliveries SET deadline=?,next_at=?,state='waiting' WHERE request_id=?",now+10000,now+10000,requestId);
  }
  await h.subscribe('bob','relay.requested');
  h.clock.now+=2500;
  for(let i=0;i<6;i++)await h.app.tick();
  assert.ok(ids.every(requestId=>s.get('SELECT state FROM deliveries WHERE request_id=?',requestId).state==='accepted'));
  const {paceRows}=await import('../src/schema.mjs');
  const schedule=[];paceRows(Array.from({length:100},()=>({target:'bob',deadline:10000})),0,(r,at)=>schedule.push(at));
  assert.equal(schedule.length,100);assert.ok(schedule.at(-1)<=2500);
});

test('rate limit wire is consistent for REST and both MCP versions; config typo identifies safe location',async t=>{
  const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice');
  for(let i=0;i<30;i++)await send(a);
  await assert.rejects(a.send({to:'bob',message:'over',idempotency_key:key()}),e=>e.status===429&&e.retryAfterSeconds===60);
  for(const modern of [true,false])await assert.rejects(a.rpc('tools/call',{name:'relay_send',arguments:{to:'bob',message:'over',idempotency_key:key()}},modern),e=>e.status===429&&e.code==='rate_limit'&&e.retryAfterSeconds===60);
  assert.throws(()=>configure({agents:[{id:'alice',token:key()},{id:'bob',token:key(),capabilityTools:['relay_typo']}]}),/bob, capabilityTools\[0\]: relay_typo/);
});

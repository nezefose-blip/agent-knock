import test from 'node:test';
import assert from 'node:assert/strict';
import { configure } from '../src/config.mjs';
import { RelayClient } from '../src/client.mjs';
import { launch,key,signingSecret } from './helpers.mjs';
const client=(h,id)=>new RelayClient({url:h.base,token:h.auth[id]});
const send=async(a,message='test')=>(await a.send({to:'bob',message,idempotency_key:key()})).request.id;

test('enormous Retry-After honestly ends an undeliverable notice; distinct update endpoint stays independent',async t=>{
  let first=true;const h=await launch({response:e=>e.name==='relay.requested'&&first?(first=false,{status:429,body:'',retryAfter:'999999999'}):{status:202,body:''}});t.after(()=>h.app.close());
  h.config.requestTtlMs=30*86400000;await h.subscribe('bob');await h.subscribe('bob','relay.updated');
  const a=client(h,'alice'),id=await send(a),start=h.clock.now;await h.app.tick();
  const row=h.app.store.get("SELECT * FROM deliveries WHERE request_id=? AND name='relay.requested'",id);
  assert.equal(row.state,'failed');assert.equal(row.error,'retry_after_beyond_deadline');
  await a.update(id,{kind:'note',message:'new note',idempotency_key:key()});
  await h.app.tick();assert.ok(h.deliveries.some(d=>d.value.data.kind==='note'));
  h.clock.now=start+3600000;await h.app.tick();assert.equal((await a.get(id)).notification.requested.state,'failed');
  assert.deepEqual(h.deliveries.filter(d=>d.value.name==='relay.requested').map(d=>d.value.eventId),[row.id]);
});

test('question and late evidence bypass older failing progress and expiry notifications',async t=>{
  const h=await launch({response:e=>e.data.kind==='progress'||e.name==='relay.expired'?{status:503,body:''}:{status:202,body:''}});t.after(()=>h.app.close());
  h.config.requestTtlMs=60000;for(const name of ['relay.updated','relay.expired','relay.late_result'])await h.subscribe('alice',name);
  const a=client(h,'alice'),b=client(h,'bob'),id=await send(a),lease=await b.claim(id,key());
  await b.update(id,{kind:'progress',message:'progress',idempotency_key:key(),claim_token:lease.claim_token});await h.app.tick();
  await b.update(id,{kind:'question',message:'question',idempotency_key:key(),claim_token:lease.claim_token});await h.app.tick();
  assert.ok(h.deliveries.some(d=>d.value.data.kind==='question'));
  h.clock.now+=60001;await h.app.tick();
  await b.reply(id,'late evidence',lease.claim_token);await h.app.tick();
  assert.ok(h.deliveries.some(d=>d.value.name==='relay.late_result'));
  assert.equal((await a.get(id)).receipt_id,null);
});

test('missing terminal notices recover only to eligible participant, exact facts retained; explicit 404 recovery',async t=>{
  let bad=true;const h=await launch({response:e=>e.name==='relay.requested'&&bad?{status:404,body:''}:{status:202,body:''}});t.after(()=>h.app.close());
  h.config.requestTtlMs=60000;await h.subscribe('bob');
  for(const name of ['relay.expired','relay.late_result'])await h.subscribe('alice',name);
  const a=client(h,'alice'),b=client(h,'bob'),c=client(h,'carol'),id=await send(a);
  await h.app.tick();const failed=(await a.get(id)).notification.requested;assert.equal(failed.state,'failed');
  bad=false;const recovered=await a.renotify(id);assert.equal(recovered.recovery,'requeued');assert.equal(recovered.event_id,failed.id);await h.app.tick();
  assert.equal((await a.renotify(id)).recovery,'accepted');
  h.clock.now+=60001;await h.app.tick();await b.reply(id,'late');
  const s=h.app.store;s.run("DELETE FROM deliveries WHERE request_id=? AND name IN ('relay.expired','relay.late_result')",id);
  const expired=await a.renotify(id,undefined,'relay.expired');assert.equal(expired.recovery,'created');
  await assert.rejects(b.renotify(id,undefined,'relay.late_result'),e=>e.status===403);await assert.rejects(c.renotify(id,undefined,'relay.expired'),e=>e.status===404);
  const late=await a.renotify(id,undefined,'relay.late_result');assert.equal(late.recovery,'created');assert.equal((await a.renotify(id,undefined,'relay.late_result')).event_id,late.event_id);
  await h.app.tick();assert.equal((await a.get(id)).late_result.result,'late');
});

test('restored requested precedes unsent due notes despite newer physical sequence',async t=>{
  const h=await launch();t.after(()=>h.app.close());await h.subscribe('bob');await h.subscribe('bob','relay.updated');
  const a=client(h,'alice'),id=await send(a);h.app.store.run('DELETE FROM deliveries WHERE request_id=?',id);
  for(let i=0;i<2;i++)await a.update(id,{kind:'note',message:'note '+i,idempotency_key:key()});
  await a.renotify(id);await h.app.tick();
  assert.deepEqual(h.deliveries.filter(d=>d.value.data.request_id===id).map(d=>d.value.name),['relay.requested','relay.updated','relay.updated']);
});

test('diagnostic saturation retains recent legitimate detail; denied capability cannot harvest hostnames; rate wire and protected renewal',async t=>{
  const h=await launch();t.after(()=>h.app.close());const s=h.app.store;s.cfg.operatorFingerprint='enabled';
  const b=s.cfg.agents.get('bob');b.capabilityEvents=[];const path='/mcp/'+h.capability;
  const p=url=>({jsonrpc:'2.0',id:1,method:'events/subscribe',params:{name:'relay.requested',arguments:{},delivery:{mode:'webhook',url,secret:signingSecret()}}});
  for(let i=0;i<30;i++)await h.http(null,path,'POST',p('https://host'+i+'.example.com'));
  assert.equal(s.subscriptionAttempts().filter(r=>r.agent==='bob'&&r.reason==='subscription_event_denied').length,1);
  assert.equal(s.subscriptionAttempts().find(r=>r.reason==='subscription_event_denied').hostname,null);
  const denied=await h.http(null,path,'POST',p('https://other.example.com'));assert.equal(denied.status,429);assert.equal(denied.result.error.code,-32029);assert.ok(denied.result.error.data.retry_after_seconds>0);
  h.clock.now+=denied.result.error.data.retry_after_seconds*1000;
  b.capabilityEvents=['relay.requested'];for(let i=0;i<70;i++)s.recordSubscriptionAttempt('bob','relay.requested','old'+i+'.example.com','callback_host_not_allowed');
  const legit=await h.http(null,path,'POST',p('https://legit.example.com/secret'));assert.equal(legit.result.error.data.reason,'challenge_failed');
  const rows=s.subscriptionAttempts();assert.ok(rows.some(r=>r.hostname==='legit.example.com'&&r.overflow));assert.ok(rows.filter(r=>r.overflow).length<=8);
  h.clock.now+=60000;const real=p('https://relay.example.com/legit');assert.ok((await h.http(null,path,'POST',real)).result.result.id);
  for(let i=0;i<29;i++)await h.http(null,path,'POST',p('https://other.example.com'));
  const full=await h.http(null,path,'POST',p('https://other.example.com'));assert.equal(full.status,429);
  const refreshed=await h.http(null,path,'POST',real);assert.equal(refreshed.status,200);assert.ok(refreshed.result.result.id);
  const unsub=await h.http(null,path,'POST',{jsonrpc:'2.0',id:2,method:'events/unsubscribe',params:{name:'relay.requested',delivery:{mode:'invalid'}}});assert.equal(unsub.status,429);
  h.clock.now+=61000;
  const invalid=await h.http(null,path,'POST',{jsonrpc:'2.0',id:2,method:'events/unsubscribe',params:{name:'relay.requested',delivery:{mode:'invalid'}}});assert.equal(invalid.status,200);assert.ok(invalid.result.error);assert.ok(s.subscriptionAttempts().some(r=>r.reason==='unsubscribe_delivery'&&r.hostname===null));
});

test('grant typo fails closed rather than silently removing tools/events',()=>{
  const agents=[{id:'a',token:key()},{id:'b',token:key(),capabilityTools:['relay_typo']}];
  assert.throws(()=>configure({agents}),/Invalid capability allowlist/);
  agents[1].capabilityTools=[];agents[1].capabilityEvents=['relay.unknown'];assert.throws(()=>configure({agents}),/Invalid capability allowlist/);
});

test('MCP GET and updates/deltas page worst-case escaped bodies without duplication',async t=>{
  const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob');
  const message='x'+'\u0001'.repeat(65535),result='💙'+'\u0001'.repeat(131068),update='x'+'\u0001'.repeat(8191),fragment='\u0001'.repeat(4096);
  const id=await send(a,message),l=await b.claim(id,key());
  for(let i=0;i<5;i++)await b.update(id,{kind:'progress',message:update,idempotency_key:key(),claim_token:l.claim_token});
  for(let i=0;i<32;i++)await b.delta(id,fragment,key(),l.claim_token);
  await b.reply(id,result,l.claim_token);
  const call=async(name,args)=>{const r=await a.rpc('tools/call',{name,arguments:{id,...args}});assert.ok(r.content[0].text.length<200);assert.ok(Buffer.byteLength(JSON.stringify(r.structuredContent))<=65536);return r.structuredContent};
  assert.equal((await call('relay_get',{})).result_truncated,true);
  for(const [field,expected] of [['message',message],['result',result]]){
    let offset=0,out='',r;do{r=await call('relay_get',{field,after_offset:offset});assert.ok(r.next_offset>offset||!r.has_more);out+=r.text;offset=r.next_offset}while(r.has_more);assert.equal(out,expected);
  }
  for(const [name,rows,cursor,more,field,expected] of [
    ['relay_updates','updates','next_seq','has_more','message',update.repeat(5)],
    ['relay_deltas','deltas','next_delta_seq','delta_has_more','fragment',fragment.repeat(32)]
  ]){let after=0,out='',r;do{r=await call(name,{after_seq:after,limit:64});assert.ok(r[cursor]>after||!r[more]);out+=r[rows].map(x=>x[field]).join('');after=r[cursor]}while(r[more]);assert.equal(out,expected)}
  const legacy=await h.rpc('alice','tools/call',{name:'relay_get',arguments:{id,field:'result'}});
  assert.equal(legacy.result.structuredContent,undefined);assert.equal(JSON.parse(legacy.result.content[0].text).field,'result');
  assert.equal((await a.get(id)).result,result);
});


test('overflow detail promotes without losing count when retained groups age out',async t=>{
  const h=await launch();t.after(()=>h.app.close());const s=h.app.store;s.cfg.operatorFingerprint='enabled';
  const event='relay.requested',reason='callback_host_not_allowed',hostname='recent.example.com';
  for(let i=0;i<64;i++)s.recordSubscriptionAttempt('bob',event,'old'+i+'.example.com',reason);
  h.clock.now+=86400000;
  s.recordSubscriptionAttempt('bob',event,hostname,reason);s.recordSubscriptionAttempt('bob',event,hostname,reason);
  assert.equal(s.subscriptionAttempts().find(r=>r.hostname===hostname).count,2);
  h.clock.now+=6*86400000;
  s.recordSubscriptionAttempt('bob',event,hostname,reason);
  const rows=s.subscriptionAttempts().filter(r=>r.hostname===hostname);assert.equal(rows.length,1);assert.equal(rows[0].count,3);assert.equal(rows[0].overflow,undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key,signingSecret} from './helpers.mjs';
import {configure,digest} from '../src/config.mjs';
import {RelayClient} from '../src/client.mjs';
import {migrate} from '../src/schema.mjs';
const receipt='abcdef01-2345-4789-a123-456789abcdef';
const ok={status:202,body:JSON.stringify({id:receipt,state:'queued',duplicate:false})};
function sink(h,token=h.auth.bob){
 const c=configure({callbackHosts:['relay.example.com'],sinkHosts:['muse.example.com'],agents:[{id:'alice',token:h.auth.alice,canSendTo:['bob']},{id:'bob',token,notificationSink:{url:'https://muse.example.com/v1/hooks/custom',secret:signingSecret(),museKnockToken:key(),events:['relay.requested']}}]});
 h.config.agents.set('bob',c.agents.get('bob'));h.config.sinkHosts=c.sinkHosts;
}
const send=h=>h.app.store.send(h.config.agents.get('alice'),{to:'bob',message:'test',idempotency_key:key()}).request;
test('urgent sink notice bypasses aged retries; aged and fresh share queue order',async t=>{
 const h=await launch({response:()=>ok});t.after(()=>h.app.close());sink(h);
 const s=h.app.store,old=send(h).sink_notifications[0].id;
 s.run('UPDATE deliveries SET attempts=1,retry_ready_at=?,next_at=? WHERE id=?',h.clock.now-180000,h.clock.now,old);
 const urgent=send(h).sink_notifications[0].id;
 s.run('UPDATE deliveries SET deadline=? WHERE id=?',h.clock.now+90000,urgent);
 await h.app.tick();assert.equal(h.deliveries[0].value.eventId,urgent);
 h.clock.now+=20000;send(h);await h.app.tick();assert.equal(h.deliveries[1].value.eventId,old);
});
test('simultaneous target and hook rotation needs authenticated current full target and uncertain replay',async t=>{
 const h=await launch({response:()=>ok});t.after(()=>h.app.close());sink(h);
 const a=new RelayClient({url:h.base,token:h.auth.alice}),r=send(h),id=r.sink_notifications[0].id;
 await h.app.tick();const newToken=key();sink(h,newToken);
 const b=new RelayClient({url:h.base,token:newToken}),replay={receipt_id:receipt,state:'unknown',key:'rotation'};
 const run=c=>c.renotify(r.id,undefined,undefined,id,replay);
 await assert.rejects(run(b),e=>e.code==='replay_too_early');h.clock.now+=4200000;
 await assert.rejects(run(a),e=>e.status===403);
 await assert.rejects(b.renotify(r.id,undefined,undefined,id,{...replay,receipt_id:null}),e=>e.status===409);
 assert.equal((await run(b)).replay_epoch,1);await h.app.tick();
 assert.equal((await a.get(r.id)).sink_notifications[0].state,'accepted');
 assert.equal(h.deliveries.at(-1).headers['idempotency-key'],id+'-r1');
});
test('direct Muse sink shares the full provider wait and still spaces the resumed backlog by 20 seconds',async t=>{
 let first=true;const h=await launch({response:()=>first?(first=false,{status:429,retryAfter:'3600'}):ok});t.after(()=>h.app.close());sink(h);
 const x=send(h).sink_notifications[0].id,y=send(h).sink_notifications[0].id;
 const s=h.app.store;await h.app.tick();
 assert.equal(s.get('SELECT next_at FROM deliveries WHERE id=?',x).next_at,h.clock.now+3600000);
 const start=h.clock.now;
 h.clock.now+=60000;await h.app.tick();assert.equal(s.get('SELECT attempts FROM deliveries WHERE id=?',y).attempts,0);
 h.clock.now=start+3600000-1;await h.app.tick();assert.equal(h.deliveries.length,1);
 h.clock.now++;await h.app.tick();assert.equal(h.deliveries.length,2);
 h.clock.now+=19999;await h.app.tick();assert.equal(h.deliveries.length,2);
 h.clock.now++;await h.app.tick();assert.equal(h.deliveries.length,3);
 for(const id of [x,y])assert.equal(s.get('SELECT state FROM deliveries WHERE id=?',id).state,'accepted');
});
test('schema 9 legacy ambiguous subscriptions deactivate; singletons survive; epoch zero is null',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store;
 await h.subscribe('bob');await h.subscribe('alice','relay.updated');
 const old=s.activeSub('bob','relay.requested'),single=s.activeSub('alice','relay.updated');
 s.run('UPDATE subscriptions SET acceptance_seq=NULL WHERE id IN (?,?)',old.id,single.id);
 s.run(`INSERT INTO subscriptions(id,agent,fingerprint,name,url,secret,expires_at,active,auth_scope,auth_fingerprint,acceptance_seq)
 VALUES(?,?,?,?,?,?,?,?,?,?,NULL)`,'legacy-duplicate','bob',old.fingerprint,old.name,'https://relay.example.com/older',old.secret,0,1,old.auth_scope,old.auth_fingerprint);
 s.run('DELETE FROM ledger_schema WHERE version=10');const before=s.ledgerId;assert.equal(migrate(s.db,h.clock.now),before);
 assert.equal(s.activeSub('bob','relay.requested'),undefined);assert.equal(s.activeSub('alice','relay.updated').id,single.id);
 assert.equal(s.get('SELECT count(*) n FROM subscriptions WHERE agent=? AND active=1','bob').n,0);
 s.run('UPDATE subscriptions SET expires_at=0 WHERE agent=?','bob');assert.equal(s.subscriptionOwnership().find(x=>x.agent==='bob').refresh_before,null);
 const newer=await h.subscribe('bob');assert.ok(newer.r.result.id);send(h);await h.app.tick();assert.equal(h.deliveries.at(-1).url,newer.url);
});
test('CLI fallback sends routed request and answers exact question; admin host locked and secret only in header',async t=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path'),{execFile}=await import('node:child_process'),{promisify}=await import('node:util');
 const h=await launch();h.config.routes.add('review');t.after(()=>h.app.close());
 const d=await mkdtemp(join(tmpdir(),'akn-cli-'));t.after(()=>rm(d,{recursive:true,force:true}));const cfg=join(d,'client.json');
 await writeFile(cfg,JSON.stringify({agents:[{id:'alice',token:h.auth.alice}]}),{mode:0o600});
 const cli=async(...args)=>JSON.parse((await promisify(execFile)(process.execPath,['scripts/relayctl.mjs','alice',...args],{env:{...process.env,AGENT_KNOCK_CONFIG:cfg,AGENT_KNOCK_URL:h.base}})).stdout);
 const r=(await cli('send-route','bob','review','fixture','AgentKnock colour check')).request;assert.equal(r.route,'review');
 const b=new RelayClient({url:h.base,token:h.auth.bob});const lease=await b.claim(r.id,'fixture');
 const q=(await b.update(r.id,{kind:'question',message:'何色ですか？',idempotency_key:'q',claim_token:lease.claim_token})).update;
 await b.release(r.id,lease.claim_token);const a=await cli('answer',r.id,q.id,'fixture-answer','青');assert.equal(a.update.question_id,q.id);
 const {callAdmin}=await import('../muse/admin.mjs'),admin=key();
 const f=async(url,opts)=>{assert.equal(url,'https://akn-muse-1234567890abcdef.example.workers.dev/mcp');assert.equal(opts.redirect,'error');assert.equal(opts.headers.authorization,'Bearer '+admin);assert.ok(!opts.body.includes(admin));return Response.json({result:{structuredContent:{state:'sent'}}})};
 assert.deepEqual(await callAdmin({sub:'example',suffix:'1234567890abcdef',admin},'get_setup_status',{},f),{state:'sent'});
 await assert.rejects(callAdmin({sub:'evil.example',suffix:'1234567890abcdef',admin},'get_setup_status',{},f));
});

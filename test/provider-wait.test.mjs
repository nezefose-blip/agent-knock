import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRelay} from '../src/server.mjs';
import {RelayClient} from '../src/client.mjs';
import {retryAfter} from '../src/delivery.mjs';
import {launch,key,signingSecret,harnessOpts} from './helpers.mjs';

const url='https://relay.example.com/limited',other='https://relay.example.com/other';
const client=(h,id)=>new RelayClient({url:h.base,token:h.auth[id]});
const send=async(a,to='bob')=>(await a.send({to,message:'local example',idempotency_key:key()})).request;
for(const status of [429,503,302])test('outbox '+status+': wait through exact boundary, leave independent URL usable, survive renewal and restart',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'knock-provider-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const clock={now:1700000000000},start=clock.now,wait=3*3600000,rec=[],cfg=harnessOpts(),secret=signingSecret();let first=true;
 const post=async(u,h,body)=>{
   const x=JSON.parse(body);
   rec.push({url:u,kind:x.type==='verification'?'challenge':'outbox',id:x.eventId,t:clock.now});
   if(x.type==='verification')return {status:200,body:JSON.stringify({challenge:x.challenge})};
   if(u===url&&first){first=false;return {status,body:'',retryAfter:status===429?'10800':new Date(start+wait).toUTCString()}}
   return {status:202,body:''};
 };
 const open=async()=>{const app=createRelay({config:cfg.config,dbPath:join(dir,'ledger.sqlite'),interval:0,now:()=>clock.now,post});await new Promise(done=>app.server.listen(0,'127.0.0.1',done));return {app,base:'http://127.0.0.1:'+app.server.address().port,auth:cfg.auth}};
 let h=await open();t.after(()=>h.app.close());
 const sub=async(id,u,sec)=>client(h,id).rpc('events/subscribe',{name:'relay.requested',arguments:{},delivery:{mode:'webhook',url:u,secret:sec}});
 await sub('bob',url,secret);await sub('carol',other,signingSecret());
 const firstID=(await send(client(h,'alice'))).notification.requested.id;
 await h.app.tick();const row=()=>h.app.store.get('SELECT state,attempts,next_at FROM deliveries WHERE id=?',firstID);
 assert.equal(row().next_at,start+wait);await h.app.close();h=await open();
 const nextID=(await send(client(h,'alice'))).notification.requested.id;
 const independent=(await send(client(h,'alice'),'carol')).notification.requested.id;
 clock.now=start+3600000;await h.app.tick();
 assert.deepEqual(rec.filter(x=>x.kind==='outbox').map(x=>x.id),[firstID,independent]);
 // A valid renewal cannot post a verification challenge into a window already imposed on this destination.
 const before=rec.length;
 await assert.rejects(sub('bob',url,secret),e=>e.status===429&&e.retryAfterSeconds===7200);
 assert.equal(rec.length,before);
 clock.now=start+wait-1;await h.app.tick();assert.equal(rec.length,before);
 clock.now=start+wait;await h.app.tick();
 assert.deepEqual(rec.filter(x=>x.kind==='outbox'&&x.t===clock.now).map(x=>x.id).sort(),[firstID,nextID].sort());
 assert.equal(row().state,'accepted');assert.equal(row().attempts,2);
});
test('no delivery fits before deadline: terminal notification error, no receipt, no early manual recovery',async t=>{
 const h=await launch({response:()=>({status:429,body:'',retryAfter:'600'})});t.after(()=>h.app.close());h.config.requestTtlMs=60000;
 await h.subscribe('bob');const a=client(h,'alice'),r=await send(a);await h.app.tick();
 const d=(await a.get(r.id)).notification.requested;
 assert.equal(d.state,'failed');assert.equal(d.error,'retry_after_beyond_deadline');assert.equal(d.http_status,429);assert.equal((await a.get(r.id)).receipt_id,null);
 const recovered=await a.renotify(r.id);assert.equal(recovered.duplicate,true);
 h.clock.now+=59999;await h.app.tick();assert.equal(h.deliveries.length,1);
});
test('explicit Retry-After parses delta-seconds and HTTP-date without an hour ceiling; malformed has no effect',()=>{
 const now=1700000000000,ms=9000000;
 assert.equal(retryAfter(' 9000 ',now),ms);assert.equal(retryAfter(new Date(now+ms).toUTCString(),now),ms);
 assert.equal(retryAfter('999999999',now),999999999000);
 assert.equal(retryAfter('Wednesday, 01-Jan-70 00:00:00 GMT',now),Date.UTC(2070,0,1)-now);
 assert.equal(retryAfter('Sun Nov  6 08:49:37 1994',now),0);
 for(const input of [null,'','1.5','-2','not a date','2027-01-01T00:00:00Z',new Date(now-10000).toUTCString()])assert.equal(retryAfter(input,now),0);
 const overflow=retryAfter('9'.repeat(400),now);assert.ok(Number.isSafeInteger(now+overflow));assert.ok(now+overflow>=Date.UTC(9999,0,1));
});

for(const known of [false,true])test('verification challenge '+(known?'renewal':'initial enrollment')+' honors provider wait without inventing an enrollment',async t=>{
 let limited=false;const posts=[];
 const h=await launch({post:async(u,headers,body)=>{
   const v=JSON.parse(body);posts.push({u,what:v.type==='verification'?'challenge':'send'});
   if(limited&&u===url&&v.type==='verification')return {status:503,body:'',retryAfter:'180'};
   return v.type==='verification'?{status:200,body:JSON.stringify({challenge:v.challenge})}:{status:202,body:''};
 }});t.after(()=>h.app.close());const sec=signingSecret();
 const sub=()=>h.subscribe('bob','relay.requested',url,sec);
 if(known)await sub();const s=h.app.store,prior=s.latestSub('bob','relay.requested')?.id;
 limited=true;const r=(await sub()).r;assert.equal(r.error.data.reason,'endpoint_backoff');assert.equal(r.error.data.retry_after_seconds,180);
 assert.equal(s.latestSub('bob','relay.requested')?.id,prior);const sent=posts.length;
 const one=(await sub()).r;assert.equal(one.error.data.retry_after_seconds,180);assert.equal(posts.length,sent);
 if(known){await send(client(h,'alice'));await h.app.tick();assert.equal(posts.length,sent)}
 else{assert.equal(s.get("SELECT count(*) n FROM sink_pacing").n,1)}
 await h.subscribe('carol','relay.requested',other,signingSecret());assert.equal(posts.length,sent+1);
 h.clock.now+=179999;assert.equal((await sub()).r.error.data.retry_after_seconds,1);assert.equal(posts.length,sent+1);
 h.clock.now++;limited=false;assert.ok((await sub()).r.result.id);
 if(known){await h.app.tick();assert.equal(posts.filter(p=>p.what==='send'&&p.u===url).length,1)}
});
test('a shorter concurrent response never shortens a longer committed wait for the same URL',async t=>{
 const h=await launch();t.after(()=>h.app.close());await h.subscribe('bob','relay.requested',url);
 const a=client(h,'alice');await send(a);await send(a);const s=h.app.store,x=s.claim('mcp'),y=s.claim('mcp');
 assert.ok(x&&y);
 s.finish(x,{accepted:false,retry:true,retryAfterMs:7000000,status:503,error:'http_503'});
 s.finish(y,{accepted:false,retry:true,retryAfterMs:2000,status:429,error:'http_429'});
 const target=h.clock.now+7000000;assert.equal(s.endpointNotBefore(url),target);
 h.clock.now+=2000;await h.app.tick();assert.equal(h.deliveries.length,0);
 h.clock.now=target-1;await h.app.tick();assert.equal(h.deliveries.length,0);
 h.clock.now++;await h.app.tick();assert.deepEqual(h.deliveries.map(d=>d.value.eventId).sort(),[x.id,y.id].sort());
});

test('subscription rebind preserves recorded retry readiness even when no shared URL hold exists',async t=>{
 const h=await launch();t.after(()=>h.app.close());await h.subscribe('bob','relay.requested',url);
 const a=client(h,'alice'),r=await send(a),s=h.app.store,id=r.notification.requested.id,until=h.clock.now+900000;
 s.run("UPDATE deliveries SET state='waiting',next_at=deadline,retry_ready_at=?,attempts=1 WHERE id=?",until,id);
 s.rebindWaiting();assert.equal(s.get('SELECT next_at FROM deliveries WHERE id=?',id).next_at,until);
 h.clock.now=until-1;await h.app.tick();assert.equal(h.deliveries.length,0);
 h.clock.now++;await h.app.tick();assert.deepEqual(h.deliveries.map(x=>x.value.eventId),[id]);
});

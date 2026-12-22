import test from 'node:test';
import {execFile} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import assert from 'node:assert/strict';
import {RelayClient} from '../src/client.mjs';
import {digest} from '../src/config.mjs';
import {launch,key,signingSecret} from './helpers.mjs';
const path='/v1/operator/pacing?agent=bob',DAY=86400000;
const oldURL='https://relay.example.com/private-callback?tag=fixture',otherURL='https://relay.example.com/different';
const opReader=(h,token,path0=path)=>fetch(h.base+path0,{headers:token?{authorization:'Bearer '+token}:{}});
async function initialized(t,{firstOnly=false}={}){
 let limited=firstOnly,posts=0;
 const h=await launch({post:async(u,_,body)=>{posts++;const b=JSON.parse(body);
   if(b.type==='verification'&&limited&&u===oldURL)return {status:503,body:'',retryAfter:'2592000'};
   if(b.type==='verification')return {status:200,body:JSON.stringify({challenge:b.challenge})};
   return {status:202,body:''};
 }});
 t.after(()=>h.app.close());const op=key(),sec=signingSecret();h.config.operatorFingerprint=digest(op);
 const sub=(url=oldURL,name='relay.requested',id='bob')=>h.subscribe(id,name,url,sec);
 if(!firstOnly){assert.ok((await sub()).r.result.id);limited=true}
 assert.equal((await sub()).r.error.data.retry_after_seconds,30*DAY/1000);
 return {h,posts:()=>posts,op,sec,sub};
}
test('operator pacing identifies a slot with no accepted subscription, limits output and grants no mutation',async t=>{
 const {h,posts,op,sec,sub}=await initialized(t,{firstOnly:true}),now=h.clock.now;
 const alternate=(await sub(otherURL)).r;assert.equal(alternate.error.data.retry_after_seconds,30*DAY/1000);assert.equal(posts(),1);
 assert.ok((await sub(otherURL,'relay.requested','carol')).r.result.id);
 for(const tok of [null,h.auth.bob,h.capability,h.readOnly])assert.equal((await opReader(h,tok)).status,401);
 const resp=await opReader(h,op);assert.equal(resp.status,200);assert.equal(resp.headers.get('cache-control'),'no-store');
 const d=await resp.json();assert.equal(d.agent,'bob');assert.equal(d.as_of,new Date(now).toISOString());
 assert.equal(d.events.length,1);const row=d.events[0];
 assert.equal(row.name,'relay.requested');assert.equal(row.enrollment_not_before,new Date(now+30*DAY).toISOString());
 assert.equal(row.callback_not_before,null);assert.equal(row.subscription_expires_at,null);assert.equal(row.wait_reaches_grace_end,null);
 assert.equal(d.direct_sink_not_before,null);
 assert.deepEqual((await (await opReader(h,op,path.replace('bob','carol'))).json()).events,[]);
 assert.equal((await opReader(h,op,path.replace('bob','nobody'))).status,400);
 assert.equal((await opReader(h,op,'/v1/operator/pacing')).status,400);
 assert.equal((await fetch(h.base+path,{method:'POST',headers:{authorization:'Bearer '+op}})).status,403);
 const raw=JSON.stringify(d);for(const privateValue of [oldURL,otherURL,'relay.example.com',digest(oldURL),sec,op])assert.ok(!raw.includes(privateValue));
 h.clock.now=now+30*DAY;assert.deepEqual((await (await opReader(h,op)).json()).events,[]);assert.equal(posts(),2);
});
test('a 30-day wait remains visible after grant-budget exhaustion; no extra challenge or issuance',async t=>{
 const {h,posts,op,sub,sec}=await initialized(t),now=h.clock.now;const n=posts();
 let last;for(let i=0;i<32;i++)last=(await sub()).r.error;
 assert.equal(last.data.reason,'subscription_rate_limited');assert.equal(last.data.retry_after_seconds,30*DAY/1000);assert.equal(last.data.subscription_budget_retry_after_seconds,2);
 assert.equal(last.data.pacing_retry_after_seconds,30*DAY/1000);assert.equal(posts(),n);
 const raw=await fetch(h.base+'/mcp',{method:'POST',headers:{authorization:'Bearer '+h.auth.bob,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:5,method:'events/subscribe',params:{name:'relay.requested',delivery:{mode:'webhook',url:oldURL,secret:sec}}})});
 assert.equal(raw.status,429);assert.equal(Number(raw.headers.get('retry-after')),30*DAY/1000);assert.equal((await raw.json()).error.data.subscription_budget_retry_after_seconds,2);
 const snapshot=await (await opReader(h,op)).json(),row=snapshot.events[0];
 assert.equal(row.enrollment_not_before,new Date(now+30*DAY).toISOString());assert.equal(row.callback_not_before,row.enrollment_not_before);
 assert.equal(row.wait_reaches_expiry,true);assert.equal(row.wait_reaches_grace_end,true);
 assert.equal(row.subscription_expires_at,new Date(now+7*DAY).toISOString());
 // The quota remains enforced for an unrelated admission in its normal bucket.
 for(let i=0;i<32;i++)last=(await sub(otherURL,'relay.completed')).r;
 assert.equal(last.error.data.reason,'subscription_rate_limited');assert.equal(last.error.data.retry_after_seconds,2);
 assert.equal(last.error.data.pacing_retry_after_seconds,undefined);
});
test('an expired-budget response honors a shared callback hold even without a failed enrollment slot',async t=>{
 const h=await launch({response:()=>({status:429,body:'',retryAfter:'600'})});t.after(()=>h.app.close());
 const op=key(),sec=signingSecret();h.config.operatorFingerprint=digest(op);
 assert.ok((await h.subscribe('bob','relay.requested',oldURL,sec)).r.result.id);
 const a=new RelayClient({url:h.base,token:h.auth.alice});await a.send({to:'bob',message:'fixture',idempotency_key:key()});
 await h.app.tick();
 let last;for(let i=0;i<35;i++)last=(await h.subscribe('bob','relay.requested',oldURL,sec)).r;
 assert.equal(last.error.data.retry_after_seconds,600);
 const d=await (await opReader(h,op)).json();assert.equal(d.events[0].enrollment_not_before,null);
 assert.equal(d.events[0].callback_not_before,new Date(h.clock.now+600000).toISOString());
 assert.equal(d.events[0].wait_reaches_expiry,false);assert.equal(h.deliveries.length,1);
});
test('failed notice explains permanent deadline conflict without resetting or spending recovery',async t=>{
 const h=await launch({response:()=>({status:429,body:'',retryAfter:'600'})});t.after(()=>h.app.close());
 h.config.requestTtlMs=60000;await h.subscribe('bob');
 const a=new RelayClient({url:h.base,token:h.auth.alice}),r=(await a.send({to:'bob',message:'fixture',idempotency_key:key()})).request;
 await h.app.tick();const rec=await a.renotify(r.id);
 assert.equal(rec.duplicate,true);assert.equal(rec.recovery,'failed');assert.equal(rec.reason,'retry_after_beyond_deadline');
 assert.equal(rec.can_retry,false);assert.equal(rec.delivery_deadline,r.expires_at);
 assert.equal(h.app.store.get('SELECT count(*) n FROM manual_recovery').n,0);
 assert.equal((await a.get(r.id)).receipt_id,null);h.clock.now+=59999;await h.app.tick();assert.equal(h.deliveries.length,1);
});
test('concurrent verification failures return the longest committed floor, not the last response delay',async t=>{
 const arrivals=[],resolve=[];
 const h=await launch({post:async()=>{const n=arrivals.length;arrivals.push(n);return new Promise(r=>{const timeout=setTimeout(()=>r({status:503,body:''}),3000);resolve[n]=v=>{clearTimeout(timeout);r(v)}})}});
 t.after(()=>h.app.close());
 const pending=[h.subscribe('bob','relay.requested',oldURL),h.subscribe('bob','relay.requested',oldURL)];
 const stop=Date.now()+2500;while(arrivals.length<2&&Date.now()<stop)await new Promise(r=>setTimeout(r,5));assert.equal(arrivals.length,2);
 const settled=Promise.race(pending);resolve[0]({status:503,body:'',retryAfter:'600'});assert.equal((await settled).r.error.data.retry_after_seconds,600);
 resolve[1]({status:429,body:'',retryAfter:'2'});assert.deepEqual((await Promise.all(pending)).map(v=>v.r.error.data.retry_after_seconds),[600,600]);
 assert.equal(h.app.store.get('SELECT count(*) n FROM subscriptions').n,0);assert.equal(arrivals.length,2);
});
test('when local burst delay exceeds remaining upstream delay, keep the larger and disclose no unvalidated route',async t=>{
 const {h,sub,sec,posts}=await initialized(t,{firstOnly:true});const start=h.clock.now;
 h.clock.now=start+30*DAY-500;
 for(let i=0;i<31;i++)await sub(); // budget at same timestamp
 const r=(await sub()).r.error;assert.equal(r.data.retry_after_seconds,2);assert.equal(r.data.pacing_retry_after_seconds,1);assert.equal(r.data.subscription_budget_retry_after_seconds,2);
 const bad=await h.rpc('bob','events/subscribe',{name:'relay.requested',arguments:{unexpected:1},delivery:{mode:'webhook',url:oldURL,secret:sec}});
 assert.equal(bad.error.data.reason,'subscription_rate_limited');assert.equal(bad.error.data.pacing_retry_after_seconds,undefined);
 h.clock.now+=500;const stillLimited=(await sub()).r.error;assert.equal(stillLimited.data.reason,'subscription_rate_limited');assert.equal(stillLimited.data.pacing_retry_after_seconds,undefined);
 assert.equal(posts(),1);
});
test('operator can distinguish direct sink spacing from enrollment and callback holds',async t=>{
 const h=await launch();t.after(()=>h.app.close());const op=key();h.config.operatorFingerprint=digest(op);
 const s=h.app.store,agent=h.config.agents.get('bob');agent.notificationSink={url:oldURL,secret:signingSecret(),events:['relay.requested'],epoch:'unit-test',updateKinds:[]};
 s.tx(()=>s.extendWaitKey(digest(oldURL),h.clock.now+45000));
 const d=await (await opReader(h,op)).json();assert.deepEqual(d.events,[]);assert.equal(d.direct_sink_not_before,new Date(h.clock.now+45000).toISOString());
 const raw=JSON.stringify(d);assert.equal(raw.includes('relay.example.com'),false);assert.equal(raw.includes(digest(oldURL)),false);
 h.clock.now+=45000;assert.equal((await (await opReader(h,op)).json()).direct_sink_not_before,null);
});
test('relayctl --operator pacing reads the same isolated operator snapshot',async t=>{
 const {h,op}=await initialized(t,{firstOnly:true}),dir=mkdtempSync(join(tmpdir(),'knock-pacing-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const cfg=join(dir,'unit.json');writeFileSync(cfg,JSON.stringify({operatorToken:op,agents:[]}),{mode:0o600});
 const argv=[new URL('../scripts/relayctl.mjs',import.meta.url).pathname,'--operator','pacing','bob'];
 const v=await promisify(execFile)(process.execPath,argv,{env:{...process.env,AGENT_KNOCK_URL:h.base,AGENT_KNOCK_CONFIG:cfg},timeout:5000});
 assert.deepEqual(JSON.parse(v.stdout),await (await opReader(h,op)).json());
});

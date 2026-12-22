import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRelay} from '../src/server.mjs';
import {launch,key,signingSecret,harnessOpts} from './helpers.mjs';
const url='https://relay.example.com/service-window',secret=()=>signingSecret();
const enroll=(h,path=url,s=secret())=>h.subscribe('bob','relay.requested',path,s);
const rpcBody=(path,s)=>({jsonrpc:'2.0',id:1,method:'events/subscribe',params:{name:'relay.requested',arguments:{},delivery:{mode:'webhook',url:path,secret:s}}});
const echo=body=>({status:200,body:JSON.stringify({challenge:JSON.parse(body).challenge})});
for(const status of [408,500,502,504])test('enrollment honors explicit '+status+' Retry-After at the real HTTP route; no second verification before the boundary',async t=>{
 const start=1700000000000,ttl=90000,posts=[];let limited=true;
 const h=await launch({post:async(u,_,body)=>{posts.push(u);return limited?{status,body:'',retryAfter:status===502?new Date(start+ttl).toUTCString():'90'}:echo(body)}});
 t.after(()=>h.app.close());h.clock.now=start;
 const go=async()=>{
   const r=await fetch(h.base+'/mcp',{method:'POST',headers:{authorization:'Bearer '+h.auth.bob,'content-type':'application/json'},body:JSON.stringify(rpcBody(url,s))});
   return {http:r.status,header:r.headers.get('retry-after'),wire:await r.json()};
 };
 const s=secret(),first=await go();h.clock.now+=30000;const repeat=await go();
 t.diagnostic('after 30 seconds: '+JSON.stringify({upstream:status,first_http:first.http,repeat_http:repeat.http,attempted_challenges:posts.length,remaining:repeat.header}));
 assert.deepEqual([first.http,first.header,first.wire.error?.data?.reason],[429,'90','endpoint_backoff']);
 assert.deepEqual([repeat.http,repeat.header,repeat.wire.error?.data?.retry_after_seconds,posts.length],[429,'60',60,1]);
 assert.equal(h.app.store.latestSub('bob','relay.requested')?.id,undefined);
 assert.equal(h.app.store.get('SELECT count(*) n FROM sink_pacing').n,1);
 h.clock.now=start+ttl-1;assert.equal((await go()).header,'1');assert.equal(posts.length,1);
 h.clock.now++;limited=false;const allowed=await go();assert.ok(allowed.wire.result.id);assert.equal(posts.length,2);
});
test('failed renewal preserves existing subscription and pending notice; the same known destination stays quiet across a local SQLite restart',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'knock-maintenance-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const conf=harnessOpts(),s=secret(),start=1700000000000,posts=[];let now=start,maintenance=false;
 const post=async(u,_headers,body)=>{const x=JSON.parse(body),verify=x.type==='verification';posts.push(verify?'challenge':'notice');
   if(!verify)return {status:202,body:''};return maintenance?{status:502,body:'',retryAfter:'120'}:echo(body);};
 const open=async()=>{const app=createRelay({config:conf.config,dbPath:join(dir,'ledger.sqlite'),interval:0,now:()=>now,post});await new Promise(ok=>app.server.listen(0,'127.0.0.1',ok));return app};
 let app=await open();t.after(()=>app.close());
 const remote=async()=>{const r=await fetch('http://127.0.0.1:'+app.server.address().port+'/mcp',{method:'POST',headers:{authorization:'Bearer '+conf.auth.bob,'content-type':'application/json'},body:JSON.stringify(rpcBody(url,s))});return {status:r.status,wire:await r.json(),delay:r.headers.get('retry-after')}};
 const prior=(await remote()).wire.result;maintenance=true;const stopped=await remote();
 assert.equal(stopped.delay,'120');const active=app.store.activeSub('bob','relay.requested');assert.equal(active.id,prior.id);assert.equal(new Date(active.expires_at).toISOString(),prior.refreshBefore);
 await app.close();app=await open();now+=30000;
 const req=app.store.send(conf.config.agents.get('alice'),{to:'bob',message:'synthetic',idempotency_key:key()}).request;
 await app.tick();assert.equal((await remote()).delay,'90');assert.deepEqual(posts,['challenge','challenge']);
 now=start+119999;await app.tick();assert.equal(posts.length,2);
 now++;maintenance=false;await app.tick();assert.deepEqual(posts,['challenge','challenge','notice']);assert.ok((await remote()).wire.result.id);
 assert.equal(app.store.view(conf.config.agents.get('alice'),req.id).notification.requested.state,'accepted');
});
test('non-temporary rejections and absent, invalid, zero or elapsed hints do not manufacture a new hold; redirects remain rejected, not followed',async t=>{
 for(const [status,retryAfter] of [[502,undefined],[504,'not-a-delay'],[500,'0'],[408,'Sun, 06 Nov 1994 08:49:37 GMT'],[400,'90'],[401,'90'],[404,'90'],[307,'90'],[200,'90']]){
   const arrivals=[];const h=await launch({post:async u=>{arrivals.push(u);return {status,body:'{}',retryAfter}}});
   try{
    const first=await enroll(h),repeat=await enroll(h);assert.ok(first.r.error);assert.ok(repeat.r.error);assert.notEqual(first.r.error.data?.reason,'endpoint_backoff');
    assert.deepEqual(arrivals,[url,url]);assert.equal(h.app.store.get('SELECT count(*) n FROM sink_pacing').n,0);
    assert.equal(h.app.store.latestSub('bob','relay.requested')?.id,undefined);
   }finally{await h.app.close()}
 }
});
test('workerd | a 504 with a wait is exposed on the actual MCP route; repeating enrollment does not call the simulated provider again',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),aa=key(),bb=key(),s=secret(),calls=[];
 const mf=await workerHarness({rawConfig:{agents:[{id:'alice',token:aa,canSendTo:['bob']},{id:'bob',token:bb,canSendTo:[]}],callbackHosts:['relay.example.com']},
   outboundService:async req=>{calls.push(new URL(req.url).pathname);return new Response('',{status:504,headers:{'retry-after':'120'}})}});
 t.after(()=>mf.dispose());
 for(let i=0;i<2;i++){
   const r=await mf.dispatchFetch('http://unit.test/mcp',{method:'POST',headers:{authorization:'Bearer '+bb,'content-type':'application/json'},body:JSON.stringify(rpcBody(url,s))});
   const body=await r.json();assert.equal(r.status,429);assert.equal(body.error.data.reason,'endpoint_backoff');const delay=Number(r.headers.get('retry-after'));assert.ok(delay>0&&delay<=120);
 }
 assert.deepEqual(calls,['/service-window']);
});

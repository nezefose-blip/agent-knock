import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RelayClient} from '../src/client.mjs';
import {MODERN_VERSION} from '../src/mcp-wire.mjs';
import {key} from './helpers.mjs';
const exec=promisify(execFile);
async function server(t,fn){
 const visits=[];const s=createServer(async(req,res)=>{
  let raw='';for await(const v of req)raw+=v;const rpc=raw?JSON.parse(raw):null,action=rpc?.method??req.url;
  visits.push(action);const [status,data,headers={}]=fn(action,rpc);
  res.writeHead(status,{'content-type':'application/json',...headers});res.end(typeof data==='string'?data:JSON.stringify(data));
 });await new Promise(r=>s.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>s.close(r)));
 const base='http://127.0.0.1:'+s.address().port;return {base,client:new RelayClient({url:base,token:key()}),visits};
}
function ok(action,rpc){
 if(action==='/health')return [200,{ok:true,version:'local'}];
 if(action==='/v1/status')return [200,{agent:'alice',peers:[],subscriptions:[]}];
 const values={initialize:{capabilities:{tools:{},events:{}},protocolVersion:'2025-11-25'},'server/discover':{capabilities:{events:{}},supportedVersions:[MODERN_VERSION],resultType:'complete'},'tools/list':{tools:[{name:'relay_send'}]},'events/list':{events:[{name:'relay.requested'}]}};
 return [200,{jsonrpc:'2.0',id:rpc.id,result:values[action]}];
}
test('a 429 or 503 stops the current doctor run and separates skipped probes from failures',async t=>{
 for(const [where,status,wait] of [['/health',429,'90'],['/v1/status',503,'120'],['/health',429,null],['/v1/status',503,null]]){
  const f=await server(t,(action,rpc)=>action===where?[status,'gateway busy',wait?{'retry-after':wait}:{}]:ok(action,rpc));
  const r=await f.client.doctor();
  t.diagnostic(where+' HTTP '+status+' wait='+wait+' -> '+f.visits.length+' network requests');
  assert.deepEqual(f.visits,where==='/health'?['/health']:['/health','/v1/status']);
  assert.equal(r.ok,false);assert.equal(r.checks.length,5);
  const bad=r.checks.find(x=>x.status===status&&!x.skipped);
  assert.equal(bad.ok,false);assert.equal(bad.retryAfterSeconds,wait?Number(wait):undefined);
  assert.equal(r.checks.filter(x=>x.skipped===true).length,5-f.visits.length);
 }
});
test('the tools/events probe does not launch events/list before a tools/list backoff is known',async t=>{
 const f=await server(t,(action,rpc)=>action==='tools/list'?[429,{error:{code:'busy'}},{'retry-after':'180'}]:ok(action,rpc));
 const r=await f.client.doctor();assert.deepEqual(f.visits,['/health','/v1/status','initialize','server/discover','tools/list']);
 assert.equal(r.ok,false);assert.equal(r.checks.at(-1).status,429);assert.equal(r.checks.at(-1).retryAfterSeconds,180);
});
test('CLI doctor reports a single upstream 429, no credentials or invented retry, and exits unsuccessfully',async t=>{
 const f=await server(t,()=>[429,null,{'retry-after':'7'}]);const token=key(),dir=mkdtempSync(join(tmpdir(),'knock-doctor-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'mock.json');writeFileSync(file,JSON.stringify({agents:[{id:'local',token}]}),{mode:0o600});
 let err;try{await exec(process.execPath,['scripts/relayctl.mjs','local','doctor'],{env:{PATH:process.env.PATH,AGENT_KNOCK_CONFIG:file,AGENT_KNOCK_URL:f.base}})}catch(e){err=e}
 assert.equal(err?.code,1);assert.equal(err.stdout.includes(token),false);
 const r=JSON.parse(err.stdout);assert.equal(r.checks[0].retryAfterSeconds,7);assert.equal(r.checks.filter(x=>x.skipped).length,4);assert.deepEqual(f.visits,['/health']);
});
test('SDK 503 reply honors asctime UTC in Tokyo and RFC850 rolling year; no confirmation read before that wait',async t=>{
 const fixed=Date.UTC(2026,11,22,12,0,0);
 for(const [header,sec] of [['Tue Dec 22 12:05:00 2026',300],['Friday, 02-Jan-60 00:00:00 GMT',(Date.UTC(2060,0,2)-fixed)/1000],['Tue, 22 Dec 2026 12:05:00 GMT',300]]){
  const f=await server(t,()=>[503,{error:{code:'unavailable'}},{'retry-after':header}]);
  const script=`import {RelayClient} from './src/client.mjs';Date.now=()=>${fixed};const c=new RelayClient({url:process.env.LOCAL_URL,token:process.env.LOCAL_DUMMY});try{await c.reply('local-id','value')}catch(e){console.log(JSON.stringify({status:e.status,s:e.retryAfterSeconds}))}`;
  const {stdout}=await exec(process.execPath,['--input-type=module','-e',script],{env:{PATH:process.env.PATH,TZ:'Asia/Tokyo',LOCAL_URL:f.base,LOCAL_DUMMY:key()}});
  t.diagnostic(header+' -> '+JSON.stringify(f.visits)+' '+stdout.trim());
  assert.deepEqual(JSON.parse(stdout),{status:503,s:sec});assert.deepEqual(f.visits,['/v1/requests/local-id/reply']);
 }
});
test('ordinary feature-check failures do not stop unrelated read-only checks, and an independent later run may succeed',async t=>{
 let mode='hold';const f=await server(t,(action,rpc)=>action==='/health'&&mode==='hold'?[429,null,{'retry-after':'0'}]:action==='initialize'&&mode==='partial'?[400,{error:{code:'unsupported_probe'}}]:ok(action,rpc));
 await f.client.doctor();assert.deepEqual(f.visits,['/health']);mode='partial';const partial=await f.client.doctor();assert.equal(partial.ok,false);assert.equal(partial.checks.filter(x=>x.skipped).length,0);assert.equal(partial.checks.at(-1).ok,true);
 mode='ok';const yes=await f.client.doctor();assert.equal(yes.ok,true);assert.equal(yes.checks.length,5);assert.ok(yes.checks.every(x=>x.ok&&!x.skipped));
});
test('an absent or invalid header is distinct from a valid zero, and large numeric waits are not shortened to an HTTP-date',async t=>{
 for(const [header,expected] of [[null,undefined],['bad-date',undefined],['12/23/2026',undefined],['0',0],['00090',90],['9007199254740991',Number.MAX_SAFE_INTEGER]]){
  const f=await server(t,()=>[429,null,header===null?{}:{'retry-after':header}]);
  await assert.rejects(f.client.status(),e=>e.status===429&&e.retryAfterSeconds===expected);
 }
});
test('workerd | successful SDK doctor reads all five checks without writes or a new subscription',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),token=key(),rawConfig={agents:[{id:'alice',token,canSendTo:[]},{id:'bob',token:key(),canSendTo:[]}],callbackHosts:[]};
 const mf=await workerHarness({rawConfig});t.after(()=>mf.dispose());const c=new RelayClient({url:(await mf.ready).origin,token});
 const before=await c.status(),d=await c.doctor(),after=await c.status();assert.equal(d.ok,true);assert.equal(d.checks.length,5);assert.ok(d.checks.every(x=>x.ok&&!x.skipped));
 assert.deepEqual(after.counts,before.counts);assert.deepEqual(after.subscriptions,before.subscriptions);assert.equal(after.subscriptions.some(x=>x.active),false);
});

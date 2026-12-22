import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {harnessOpts,key} from './helpers.mjs';
import {createHandler} from '../src/http.mjs';
import {nodeDatabase} from '../src/adapters/node-db.mjs';
import {Store} from '../src/store.mjs';
import {MODERN_VERSION} from '../src/mcp-wire.mjs';

const hooks=registerHooks({resolve(name,ctx,next){return name==='cloudflare:workers'?{url:'data:text/javascript,export class DurableObject {}',shortCircuit:true}:next(name,ctx)}});
let RelayLedger;try{({RelayLedger}=await import('../src/worker.mjs'))}finally{hooks.deregister()}

function fixture(t){
 const h=harnessOpts();const store=new Store(nodeDatabase(':memory:'),h.config,Date.now);t.after(()=>store.close());
 const probe={alarm:null,failArm:false,ops:[],pending:[]};
 const next=store.nextWakeAt.bind(store);store.nextWakeAt=(...args)=>{probe.ops.push('schedule');return next(...args)};
 const ctx={storage:{async getAlarm(){probe.ops.push('get');if(probe.beforeRead)await probe.beforeRead();return probe.alarm},async setAlarm(ts){probe.ops.push('set');if(probe.failArm)throw Error('simulated alarm unavailable');probe.alarm=ts},async deleteAlarm(){probe.ops.push('delete');probe.alarm=null}},waitUntil(p){probe.pending.push(p)}};
 const ledger=Object.assign(Object.create(RelayLedger.prototype),{ctx,store,processing:new Map(),pendingAlarm:Promise.resolve(),handleRequest:createHandler({store,post:async()=>{throw Error('no real transport')}})});
 const req=async(path,payload,extra={})=>{
  const r=await ledger.handle(new Request('https://local.invalid'+path,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+h.auth.alice,...extra},body:JSON.stringify(payload)}));
  await Promise.all(probe.pending.splice(0));return {status:r.status,data:await r.json()};
 };
 const rpc=(method,params={},extra={})=>req('/mcp',{jsonrpc:'2.0',id:1,method,params},extra);
 return {store,probe,rpc,req,h};
}
const modernParams={_meta:{'io.modelcontextprotocol/protocolVersion':MODERN_VERSION,'io.modelcontextprotocol/clientCapabilities':{}}};
const modernHeaders={'mcp-protocol-version':MODERN_VERSION,'mcp-method':'server/discover'};
test('five MCP discovery and heartbeat POSTs schedule no alarms on an initialized idle ledger',async t=>{
 const {probe,rpc}=fixture(t);
 const a=await rpc('initialize');assert.equal(a.data.result.serverInfo.name,'agent-knock');
 assert.deepEqual((await rpc('ping')).data.result,{});
 assert.ok((await rpc('tools/list')).data.result.tools.some(x=>x.name==='relay_send'));
 assert.ok((await rpc('events/list')).data.result.events.some(x=>x.name==='relay.requested'));
 assert.ok((await rpc('server/discover',modernParams,modernHeaders)).data.result.supportedVersions.includes(MODERN_VERSION));
 t.diagnostic(JSON.stringify(Object.fromEntries(['get','set','delete','schedule'].map(k=>[k,probe.ops.filter(x=>x===k).length]))));
 assert.deepEqual(probe.ops,[]);
});
test('a catalog request leaves an existing later alarm exactly where it is',async t=>{
 const {store,probe,rpc,h}=fixture(t);
 store.send(h.config.agents.get('alice'),{to:'bob',message:'pending',idempotency_key:key()});
 const due=store.nextWakeAt();assert.ok(due>Date.now()+30000);probe.alarm=due;probe.ops.length=0;
 assert.ok((await rpc('tools/list')).data.result.tools.length>0);
 assert.equal(probe.alarm,due);assert.deepEqual(probe.ops,[]);
});
test('REST and MCP sends both pre-arm before commit and reconcile afterwards',async t=>{
 const {store,probe,req,rpc}=fixture(t);const send=store.send.bind(store);
 store.send=(...args)=>{probe.ops.push('commit');assert.notEqual(probe.alarm,null);return send(...args)};
 for(const path of ['rest','mcp']){
  probe.alarm=null;probe.ops.length=0;const input={to:'bob',message:path,idempotency_key:key()};
  const r=path==='rest'?await req('/v1/requests',input):await rpc('tools/call',{name:'relay_send',arguments:input});
  if(path==='rest')assert.equal(r.status,201);else assert.equal(r.data.result.isError,false);
  assert.ok(probe.ops.indexOf('set')>=0&&probe.ops.indexOf('set')<probe.ops.indexOf('commit'));
  assert.ok(probe.ops.indexOf('schedule')>probe.ops.indexOf('commit'));
 }
});
test('a failed recovery pre-arm returns 503 without accepting a send; discovery still works',async t=>{
 const {probe,req,rpc,store}=fixture(t);probe.failArm=true;
 const body={to:'bob',message:'not committed',idempotency_key:key()};
 for(const run of [()=>req('/v1/requests',body),()=>rpc('tools/call',{name:'relay_send',arguments:body})]){
  const r=await run();assert.equal(r.status,503);assert.equal(r.data.error.code,'ledger_unavailable');
 }
 assert.equal(store.get('SELECT count(*) AS n FROM requests').n,0);
 probe.ops.length=0;assert.deepEqual((await rpc('ping')).data.result,{});assert.deepEqual(probe.ops,[]);
});
test('stateful RPCs and unrecognized method names still take conservative recovery path',async t=>{
 const {probe,rpc}=fixture(t);
 for(const [name,params] of [['tools/call',{name:'relay_status',arguments:{}}],['events/subscribe',{}],['events/unsubscribe',{}],['example/unknown',{}]]){
  probe.ops.length=0;const r=await rpc(name,params);
  if(name==='tools/call')assert.equal(r.data.result.isError,false);else assert.ok(r.data.error);
  assert.ok(probe.ops.includes('set'));assert.ok(probe.ops.includes('schedule'));
 }
});
test('discovery started alongside a blocked pre-arm cannot release or steal the active send',async t=>{
 const {store,probe,req,rpc}=fixture(t);const entered=Promise.withResolvers(),resume=Promise.withResolvers();
 // Delay the first alarm read in this fixture, leaving the real SQLite commit pending.
 probe.beforeRead=async()=>{probe.beforeRead=null;entered.resolve();await resume.promise};
 const pending=req('/v1/requests',{to:'bob',message:'concurrent',idempotency_key:key()});
 await entered.promise;
 try{
  assert.deepEqual((await rpc('ping')).data.result,{});assert.deepEqual(probe.ops,['get']);
  assert.equal(store.get('SELECT count(*) AS n FROM requests').n,0);
 }finally{resume.resolve(null)}
 assert.equal((await pending).status,201);assert.ok(probe.ops.includes('schedule'));
 assert.equal(store.get('SELECT count(*) AS n FROM requests').n,1);
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { RelayClient } from '../src/client.mjs';

const dir=resolve('.cloudflare/output/v1/workers/default');
const config=JSON.parse(readFileSync(resolve(dir,'worker.config.json'),'utf8'));
assert.equal(config.exports.RelayLedger.storage,'sqlite');
assert.equal(config.env.AGENT_KNOCK_CONFIG.type,'secret');
assert.equal(config.logpush,false);
assert.equal(config.observability.enabled,false);
assert.equal(config.observability.logs.invocationLogs,false);
assert.equal(config.observability.traces.enabled,false);
const token=()=>randomBytes(32).toString('base64url'),aToken=token(),bToken=token();
const raw={agents:[{id:'alice',token:aToken,canSendTo:['bob']},{id:'bob',token:bToken,canSendTo:['alice']}],callbackHosts:[]};
const mf=new Miniflare(convertV4MiniflareOptions({
  name:'built-worker-test',
  modules:[{type:'ESModule',path:resolve(dir,'bundle/index.js'),contents:readFileSync(resolve(dir,'bundle/index.js'),'utf8')}],
  modulesRoot:resolve(dir,'bundle'),
  compatibilityDate:config.compatibilityDate,compatibilityFlags:config.compatibilityFlags,
  durableObjects:{RELAY:{className:'RelayLedger',useSQLite:true}},
  bindings:{AGENT_KNOCK_CONFIG:JSON.stringify(raw)},
  assets:{directory:resolve(dir,'assets'),binding:'ASSETS',run_worker_first:true,routerConfig:{has_user_worker:true},assetConfig:{html_handling:'none'}},
  cf:false,enableDevRegistry:false,logRequests:false
}));
try{
  const base=(await mf.ready).origin,a=new RelayClient({url:base,token:aToken}),b=new RelayClient({url:base,token:bToken});
  assert.equal((await a.doctor()).ok,true);
  const id=(await a.send({to:'bob',message:'Built artifact check',idempotency_key:'built-check'})).request.id;
  const lease=await b.claim(id,'built-claim');
  await b.delta(id,'partial','d1',lease.claim_token);
  assert.equal((await a.deltas(id)).deltas[0].fragment,'partial');
  assert.ok((await b.reply(id,'completed',lease.claim_token)).request.receipt_id);
  const dashboard=await fetch(base+'/dashboard');
  assert.equal(dashboard.status,200);
  assert.match(dashboard.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.match(await dashboard.text(),/Relay console/);
  console.log('PASS: actual cf-built Worker bundle, SQLite, secret/log settings, dashboard asset and result receipt.');
}finally{await mf.dispose()}

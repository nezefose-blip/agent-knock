import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { configure } from '../src/config.mjs';
import { createRelay } from '../src/server.mjs';
import {workerHarness} from './worker-modules.mjs';
import { categorizeCallbackError } from '../src/webhook.mjs';
import { checkSignature, key, signingSecret } from './helpers.mjs';

const DAY=86400000, HOST='callback.example.com', OP='/v1/operator/subscription-attempts';
const raw=()=>({operatorToken:key(),agents:[
  {id:'alice',token:key(),canSendTo:['bob']},
  {id:'bob',token:key(),readOnlyToken:key(),capabilityToken:key(),capabilityEvents:['relay.requested','relay.updated']}
],callbackHosts:[HOST]});

for(const backend of ['node','durable-object']){
  test(backend+' | operator-only subscription diagnostics; categorized callback responses; no URL or secret recorded',async t=>{
    const cfg=raw(),b=cfg.agents[1],secret=signingSecret(),marker=randomBytes(24).toString('hex');
    let called=0,status=200,echo=true;
    const post=async(url,headers,body)=>{
      called++;checkSignature(secret,headers,body);
      assert.equal(new URL(url).hostname,HOST);
      return {status,body:JSON.stringify({challenge:echo?JSON.parse(body).challenge:marker})};
    };
    let base,close;
    if(backend==='node'){
      const app=createRelay({config:configure(cfg),post,interval:0});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
      base='http://127.0.0.1:'+app.server.address().port;close=()=>app.close();
    }else{
      const mf=await workerHarness({rawConfig:cfg,outboundService:async req=>{
        const r=await post(req.url,Object.fromEntries(req.headers),await req.text());return new Response(r.body,{status:r.status});
      }});
      base=(await mf.ready).origin;close=()=>mf.dispose();
    }
    t.after(close);
    const http=async(path,token,method='GET',data)=>{
      const r=await fetch(base+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},body:data?JSON.stringify(data):undefined});
      return {status:r.status,body:await r.json()};
    };
    const call=(url,event='relay.requested',endpoint='/mcp/'+b.capabilityToken)=>http(endpoint,undefined,'POST',{jsonrpc:'2.0',id:1,method:'events/subscribe',params:{name:event,arguments:{},delivery:{mode:'webhook',url,secret}}});
    const read=async()=>{const r=await http(OP,cfg.operatorToken);assert.equal(r.status,200);return r.body.attempts};
    for(const token of [undefined,cfg.agents[0].token,b.token,b.readOnlyToken,b.capabilityToken])assert.equal((await http(OP,token)).status,401);
    assert.equal((await http(OP,cfg.operatorToken,'POST',{})).status,403);
    assert.equal((await http('/v1/status',cfg.operatorToken)).status,401);
    assert.equal((await http('/mcp',cfg.operatorToken,'POST',{jsonrpc:'2.0',id:1,method:'tools/list'})).status,401);
    assert.deepEqual(await read(),[]);
    const bad=await call('https://not-allowed.example.com/'+marker+'?secret='+marker);
    assert.deepEqual(bad.body.error,{code:-32015,message:'CallbackEndpointError',data:{reason:'challenge_failed'}});
    assert.equal(called,0);
    const badIp=await call('https://127.0.0.1/'+marker);
    assert.equal(badIp.body.error.data.reason,'challenge_failed');assert.equal(called,0);
    const goodUrl='https://'+HOST+'/'+marker+'?token='+marker;
    for(const [code,expected,local] of [[302,'challenge_failed','redirect_rejected'],[403,'http_4xx','http_4xx'],[503,'http_5xx','http_5xx']]){
      status=code;const r=await call(goodUrl);assert.equal(r.body.error.code,-32015);assert.equal(r.body.error.data.reason,expected);assert.equal((await read())[0].reason,local);
    }
    status=200;echo=false;assert.equal((await call(goodUrl)).body.error.data.reason,'challenge_failed');
    echo=true;const ok=await call(goodUrl);assert.ok(ok.body.result.id);
    const refresh=await call(goodUrl);assert.equal(refresh.body.result.id,ok.body.result.id);
    assert.equal(called,6);
    const rows=await read();assert.equal(rows.length,7);
    assert.deepEqual(rows.map(r=>r.reason).sort(),['accepted','challenge_failed','http_5xx','http_4xx','redirect_rejected','callback_host_not_allowed','callback_ip_literal'].sort());
    assert.equal(rows.find(r=>r.reason==='accepted').count,2);
    assert.equal(rows.find(r=>r.reason==='callback_host_not_allowed').hostname,'not-allowed.example.com');
    assert.equal(rows.find(r=>r.reason==='callback_ip_literal').hostname,null);
    for(const row of rows){
      assert.deepEqual(Object.keys(row).sort(),['agent','count','event','first_at','hostname','last_at','reason']);
      assert.equal(row.agent,'bob');assert.equal(row.event,'relay.requested');assert.ok(Number.isFinite(Date.parse(row.last_at)));
    }
    assert.ok(!JSON.stringify(rows).includes(secret)&&!JSON.stringify(rows).includes(marker)&&!JSON.stringify(rows).includes(b.capabilityToken));
    // Agent-facing status remains unchanged; operator diagnostics is not an MCP tool.
    const statusResult=await http('/v1/status',b.token);assert.equal(statusResult.body.subscriptions.find(x=>x.name==='relay.requested').active,true);
    assert.ok(!JSON.stringify(statusResult.body).includes(HOST));
  });
}

test('diagnostic retention is bounded, participates in scheduler cleanup, and is opt-in',async t=>{
  const cfg=raw(),clock={now:Date.now()},app=createRelay({config:configure(cfg),now:()=>clock.now,interval:0});
  t.after(()=>app.close());
  const s=app.store;
  for(let i=0;i<300;i++)s.recordSubscriptionAttempt('bob','relay.requested','callback.example.com','callback_host_not_allowed');
  assert.equal(s.subscriptionAttempts().length,1);assert.equal(s.subscriptionAttempts()[0].count,300);
  assert.equal(s.nextWakeAt(),clock.now+7*DAY);
  clock.now+=7*DAY;
  assert.equal(s.subscriptionAttempts().length,0);s.cleanupDeltas();
  assert.equal(s.get('SELECT count(*) AS n FROM subscription_attempt_groups').n,0);assert.equal(s.nextWakeAt(),null);
  s.cfg.operatorFingerprint=null;s.recordSubscriptionAttempt('bob','relay.requested','callback.example.com','accepted');
  assert.equal(s.get('SELECT count(*) AS n FROM subscription_attempt_groups').n,0);
  assert.throws(()=>configure({...cfg,operatorToken:cfg.agents[0].token}),/Separate random operatorToken/);
  assert.throws(()=>configure({...cfg,operatorToken:cfg.agents[1].capabilityToken}),/Separate random operatorToken/);
});

test('callback transport reasons are categorized without exposing raw exceptions',()=>{
  const secret='https://host.example.com/private-secret';
  for(const [err,reason,diagnostic] of [
    [Object.assign(new Error(secret),{code:'ECONNREFUSED'}),'connection_refused','connection_refused'],
    [Object.assign(new Error(secret),{code:'CERT_HAS_EXPIRED'}),'tls_error','tls_error'],
    [Object.assign(new Error(secret),{code:'ABORT_ERR'}),'timeout','timeout'],
    [new DOMException(secret,'TimeoutError'),'timeout','timeout'],
    [new Error(secret),'challenge_failed','transport_error']
  ]){
    const r=categorizeCallbackError(err);assert.equal(r.code,reason);assert.equal(r.diagnostic,diagnostic);assert.ok(!r.message.includes(secret));
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import https from 'node:https';
import dnsp from 'node:dns/promises';
import {securePost} from '../src/adapters/node-post.mjs';
import {workerPost} from '../src/adapters/worker-post.mjs';
import {launch,key,signingSecret} from './helpers.mjs';
import {configure} from '../src/config.mjs';
import {drainLane} from '../src/delivery.mjs';
const host='test.example.com',url='https://'+host+'/v1/hooks/custom';
function mockTransport(t,backend,status){
 const page=Buffer.alloc(32*1024,120);let posts=0;
 if(backend==='worker'){
  t.mock.method(globalThis,'fetch',async(target,opts)=>{assert.equal(target,url);assert.equal(opts.redirect,'manual');posts++;return new Response(page,{status,headers:{'retry-after':'47'}})});
 }else{
  // No actual DNS or network requests; feed the real Node adapter a synthetic response.
  t.mock.method(dnsp,'resolve4',async h=>{assert.equal(h,host);return ['93.184.216.34']});
  t.mock.method(https,'request',(target,opts,cb)=>{
    assert.equal(target.href,url);assert.equal(opts.method,'POST');posts++;
    const req=new EventEmitter();req.end=()=>{const res=Readable.from([page]);res.statusCode=status;res.headers={'retry-after':'47'};cb(res)};return req
  });
  syncBuiltinESMExports();t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()});
 }
 return {post:(u,h,b)=> (backend==='worker'?workerPost:securePost)(u,h,b,new Set([host])),count:()=>posts};
}
for(const backend of ['node','worker'])for(const status of [429,503,410,202])test(backend+' adapter: '+status+' with 32 KiB gateway body',async t=>{
 const f=mockTransport(t,backend,status);
 if(status===202){await assert.rejects(f.post(url,{},'sample'),e=>e.code==='challenge_failed'&&e.diagnostic==='response_too_large');return;}
 if(status===410){const r=await f.post(url,{},'sample');assert.deepEqual(r,{status,body:'',retryAfter:'47'});return;}
 const h=await launch();t.after(()=>h.app.close());
 const cfg=configure({sinkHosts:[host],agents:[{id:'alice',token:h.auth.alice,canSendTo:['bob']},{id:'bob',token:h.auth.bob,notificationSink:{url,secret:signingSecret(),museKnockToken:key(),events:['relay.requested']}}]});
 const s=h.app.store;h.config.agents.set('bob',cfg.agents.get('bob'));
 const {id}=s.send(h.config.agents.get('alice'),{to:'bob',message:'synthetic',idempotency_key:key()}).request.sink_notifications[0];
 assert.equal(await drainLane(s,f.post,'sink'),1);
 const row=s.get('SELECT state,http_status,error,next_at FROM deliveries WHERE id=?',id);
 t.diagnostic('persisted '+JSON.stringify({state:row.state,status:row.http_status,error:row.error,after_ms:row.next_at-h.clock.now}));
 assert.equal(row.state,'pending');assert.equal(row.http_status,status);assert.equal(row.error,'http_'+status);assert.equal(row.next_at,h.clock.now+47000);
 h.clock.now+=46999;assert.equal(await drainLane(s,f.post,'sink'),0);assert.equal(f.count(),1);h.clock.now++;assert.equal(await drainLane(s,f.post,'sink'),1);
});

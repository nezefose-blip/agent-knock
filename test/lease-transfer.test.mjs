import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {RelayClient,processOne} from '../src/client.mjs';
import {launch,key} from './helpers.mjs';
import {sliceText} from '../src/text-page.mjs';
const prefix='\uFEFF🌸\u0000"\\\ufffd',message=prefix+'銀'.repeat(1000)+'x'.repeat(65536-Buffer.byteLength(prefix)-3000);
async function setup(t){
 const h=await launch();t.after(()=>h.app.close());const [a,b]=['alice','bob'].map(w=>new RelayClient({url:h.base,token:h.auth[w]}));
 const add=async()=>(await a.send({to:'bob',message,idempotency_key:key()})).request.id;
 return {h,a,b,add};
}
// Count only payload columns materialized by the SQLite adapter, not physical I/O, CPU or billed units.
function meter(db){
 let bytes=0,latest=0;
 for(const method of ['get','all']){
  const fn=db[method].bind(db);db[method]=(sql,...args)=>{const v=fn(sql,...args);
   if(/FROM work_claims WHERE request_id=\? ORDER BY generation DESC LIMIT 1/i.test(sql))latest++;
   for(const row of method==='get'?[v]:v)if(row)for(const k of ['message','result','message_prefix','result_prefix'])
    if(row[k]!=null)bytes+=typeof row[k]==='string'?Buffer.byteLength(row[k]):row[k].byteLength;
   return v};
 }
 return ()=>{const out={bytes,latest};bytes=latest=0;return out};
}
test('REST heartbeat: four ordinary renewals of a 64KiB task need only ownership proof; full REST is still exact',async t=>{
 const {h,a,b,add}=await setup(t);const id=await add(),grant=await b.claim(id,key(),30),token=grant.claim_token;
 const take=meter(h.app.store.db);let net=0,body=0,claims=0;let p;
 for(let i=0;i<4;i++){
  h.clock.now+=10000;
  const r=await fetch(h.base+'/v1/requests/'+id+'/renew?view=lease',{method:'POST',headers:{authorization:'Bearer '+h.auth.bob,'content-type':'application/json'},body:JSON.stringify({claim_token:token,ttl_seconds:30})});
  assert.equal(r.status,200);const wire=await r.text(),n=take();net+=Buffer.byteLength(wire);body+=n.bytes;claims+=n.latest;p=JSON.parse(wire);
  assert.equal(p.generation,1);assert.equal(p.expires_at,new Date(h.clock.now+30000).toISOString());
  assert.equal(p.request.work_lease.expires_at,p.expires_at);assert.equal(p.request.work_lease.active,true);
 }
 const full=await b.renew(id,token,30),read=take();assert.equal(full.request.message,message);assert.ok(!('view' in full));
 t.diagnostic(JSON.stringify({renewals:4,wire_bytes:net,sql_text_bytes:body,latest_claim_reads:claims,default_renew_sql_text_bytes:read.bytes}));
 assert.equal(p.view,'lease');assert.deepEqual(Object.keys(p.request).sort(),['expires_at','id','recipient','sender','state','work_lease'].sort());
 assert.deepEqual([p.request.id,p.request.sender,p.request.recipient,p.request.state],[id,'alice','bob','acknowledged']);
 assert.equal(p.request.expires_at,(await a.get(id)).expires_at);assert.equal(body,0);assert.ok(net<2500);assert.ok(claims<=8);assert.equal(read.bytes,65536);
});
test('modern and legacy MCP lease actions bound SQLite text reads, without changing preview bytes or lease fields',async t=>{
 const {h,a,b,add}=await setup(t),take=meter(h.app.store.db),wanted=sliceText(message,0,8192);let sampled=[];
 for(const modern of [true,false]){
  const id=await add();take();
  const invoke=async(name,arguments_)=>{
   const result=(await b.rpc('tools/call',{name,arguments:{id,...arguments_}},modern)).structuredContent,n=take(),r=result.request??result;
   assert.equal(r.message,wanted.text);assert.equal(r.message_truncated,wanted.has_more);assert.equal(r.result,null);assert.equal(r.result_truncated,false);
   sampled.push(n.bytes);return result;
  };
  await invoke('relay_acknowledge',{});
  const ck=key(),g=await invoke('relay_claim',{claim_key:ck}),dup=await invoke('relay_claim',{claim_key:ck});
  assert.equal(g.duplicate,false);assert.equal(dup.duplicate,true);assert.equal(g.claim_token,dup.claim_token);
  const r=await invoke('relay_renew',{claim_token:g.claim_token});assert.equal(r.request.work_lease.generation,1);assert.equal(r.expires_at,r.request.work_lease.expires_at);
  assert.equal((await invoke('relay_release',{claim_token:g.claim_token})).request.work_lease.active,false);
  assert.equal((await a.get(id)).message,message);take();
 }
 t.diagnostic('SQL bytes across 10 MCP acknowledgement/claim/duplicate/renew/release calls: '+sampled.reduce((a,b)=>a+b,0));
 assert.ok(sampled.every(n=>n>0&&n<=8192+4));
});
test('compact renewal keeps the same owner, expiration, cancellation, generation and read-only error checks',async t=>{
 const {h,a,b,add}=await setup(t),id=await add(),g=await b.claim(id,key(),30),params={view:'lease'};
 const ro=new RelayClient({url:h.base,token:h.readOnly});
 await assert.rejects(ro.renew(id,g.claim_token,30,params),e=>e.status===403);
 await assert.rejects(a.renew(id,g.claim_token,30,params),e=>e.status===403);
 await assert.rejects(b.renew(id,'other-token',30,params),e=>e.status===409);
 h.clock.now+=31000;await assert.rejects(b.renew(id,g.claim_token,30,params),e=>e.status===409);
 const g2=await b.claim(id,key(),30);assert.equal(g2.generation,2);const r=await b.renew(id,g2.claim_token,30,params);assert.equal(r.view,'lease');assert.equal(r.request.work_lease.generation,2);
 await a.cancel(id);await assert.rejects(b.renew(id,g2.claim_token,30,params),e=>e.status===409);assert.equal((await a.get(id)).receipt_id,null);
});
test('manual handler renew defaults to full text; a relay ignoring the compact query remains compatible without fallback traffic',async t=>{
 const {h,a,add}=await setup(t);const id=await add(),seen=[];
 const p=createServer(async(req,res)=>{const orig=new URL(req.url,h.base);
  if(orig.pathname.endsWith('/renew'))seen.push(orig.search);
  // Behaves like a previous relay: retains the request path, ignores the optional query on renew.
  const url=orig.pathname.endsWith('/renew')?h.base+orig.pathname:orig.href,body=[];
  for await(const c of req)body.push(c);const x=await fetch(url,{method:req.method,headers:{authorization:req.headers.authorization,'content-type':'application/json'},...(body.length?{body:Buffer.concat(body)}:{})});
  res.writeHead(x.status,{'content-type':'application/json'});res.end(Buffer.from(await x.arrayBuffer()));
 });await new Promise(r=>p.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>p.close(r)));
 const b=new RelayClient({url:'http://127.0.0.1:'+p.address().port,token:h.auth.bob});
 const out=await processOne(b,async(r,ctx)=>{assert.equal(r.message,message);const full=await ctx.renew(300);assert.equal(full.request.message,message);
  const old=await ctx.renew(300,{view:'lease'});assert.equal(old.request.message,message);assert.equal(old.request.work_lease.active,true);return 'done';});
 assert.deepEqual(seen,['','?view=lease']);assert.equal((await a.get(id)).receipt_id,out.request.receipt_id);
});
test('workerd | optional compact heartbeat and MCP lease preview reflect persisted state; ordinary renew still returns full text',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs');const aa=key(),bb=key(),mf=await workerHarness({rawConfig:{agents:[{id:'a',token:aa,canSendTo:['b']},{id:'b',token:bb,canSendTo:[]}]}});t.after(()=>mf.dispose());
 const url=(await mf.ready).origin,a=new RelayClient({url,token:aa}),b=new RelayClient({url,token:bb});
 const id=(await a.send({to:'b',message,idempotency_key:key()})).request.id,rpc=async(name,extra)=>(await b.rpc('tools/call',{name,arguments:{id,...extra}})).structuredContent;
 const grant=await rpc('relay_claim',{claim_key:key()});assert.equal(grant.request.message,sliceText(message,0,8192).text);assert.ok(grant.request.message_truncated);
 const guard=await b.renew(id,grant.claim_token,300,{view:'lease'});assert.equal(guard.view,'lease');assert.ok(!('message' in guard.request));
 const full=await b.renew(id,grant.claim_token);assert.equal(full.request.message,message);
 const px=await rpc('relay_renew',{claim_token:grant.claim_token});assert.equal(px.request.message,grant.request.message);assert.equal(px.request.message_truncated,true);assert.equal(px.generation,guard.generation);
 assert.equal(guard.request.recipient,'b');assert.equal(guard.request.id,id);const close=await b.reply(id,'done',grant.claim_token);assert.equal(close.request.receipt_id,(await a.get(id)).receipt_id);
});

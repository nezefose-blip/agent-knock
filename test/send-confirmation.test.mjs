import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
const script=fileURLToPath(new URL('../scripts/relayctl.mjs',import.meta.url));
const keyPrefix='AgentKnock idempotency_key=';
async function cli(t,base,token,...args){
 const dir=mkdtempSync(join(tmpdir(),'knock-send-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const config=join(dir,'config.json');writeFileSync(config,JSON.stringify({agents:[{id:'alice',token}]}),{mode:0o600});
 const p=spawn(process.execPath,[script,'alice',...args],{env:{PATH:process.env.PATH,LANG:'C.UTF-8',AGENT_KNOCK_CONFIG:config,AGENT_KNOCK_URL:base},timeout:10000});
 let out='',err='';p.stdout.setEncoding('utf8').on('data',v=>out+=v);p.stderr.setEncoding('utf8').on('data',v=>err+=v);
 const exit=new Promise((r,j)=>{p.on('error',j);p.on('close',code=>r({code,err,value:out?JSON.parse(out):null}))});
 return {p,exit,stderr:()=>err};
}
async function gateway(t,h,handle){
 const calls=[];
 const server=createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=Buffer.concat(chunks);
  calls.push({method:req.method,path:req.url,body:body.length?JSON.parse(body):null});
  const forward=async()=>{const x=await fetch(h.base+req.url,{method:req.method,headers:{authorization:req.headers.authorization,'content-type':'application/json'},body:body.length?body:undefined});return {code:x.status,value:await x.json()}};
  const x=await handle(forward);res.writeHead(x.code,{'content-type':'application/json',...x.headers});res.end(JSON.stringify(x.value));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 return {url:'http://127.0.0.1:'+server.address().port,calls};
}
const task={to:'bob',message:'line\u0000🌸\ufffd',idempotency_key:'existing-key'};
test('send: SDK and actual CLI refuse a provisional 202 with no matching durable request; neither auto-retries',async t=>{
 const h=await launch();t.after(()=>h.app.close());const g=await gateway(t,h,()=>({code:202,value:{accepted:true}}));
 const c=new RelayClient({url:g.url,token:h.auth.alice});await assert.rejects(c.send(task),e=>e.status===202&&e.code==='invalid_response');
 const x=await(await cli(t,g.url,h.auth.alice,'send','bob','explicit-key','synthetic')).exit;
 assert.equal(x.code,1);assert.equal(x.value.error.code,'invalid_response');
 assert.equal((await new RelayClient({url:h.base,token:h.auth.bob}).inbox()).requests.length,0);
 assert.deepEqual(g.calls.map(c=>c.method),['POST','POST']);
});
test('send: CLI new saves a recovery key before the response; one intentional retry after a lost response remains one ledger row',async t=>{
 const h=await launch();t.after(()=>h.app.close());let delivered,unblock,mode='lose';
 const atLedger=new Promise(r=>delivered=r),wait=new Promise(r=>unblock=r);
 const g=await gateway(t,h,async forward=>{const x=await forward();if(mode==='ok')return x;delivered();await wait;return {code:502,value:{error:{code:'gateway_error'}},headers:{'retry-after':'75'}}});
 const first=await cli(t,g.url,h.auth.alice,'send','bob','new','synthetic retry');
 await atLedger;let early;try{
  // The terminal key is written before dispatch. Drain any already-written pipe data.
  for(let i=0;i<50&&!first.stderr().includes('\n');i++)await new Promise(r=>setTimeout(r,5));
  early=first.stderr().trim();
 }finally{unblock()}
 const lost=await first.exit;assert.equal(lost.code,1);assert.equal(g.calls.length,1);
 assert.match(early,/^AgentKnock idempotency_key=[0-9a-f-]{36}$/);const idem=early.slice(keyPrefix.length);assert.equal(idem,g.calls[0].body.idempotency_key);
 assert.equal(lost.value.error.status,502);assert.equal(lost.value.error.retry_after_seconds,75);
 // Switch to a separate local test clock window: the caller explicitly chooses the retry,
 // after the synthetic wait expires. Test never schedules an SDK/CLI resend.
 h.clock.now+=76000;mode='ok';
 const again=await(await cli(t,g.url,h.auth.alice,'send','bob',idem,'synthetic retry')).exit;
 assert.equal(again.code,0);assert.equal(again.err,'');assert.equal(again.value.duplicate,true);
 const rows=(await new RelayClient({url:h.base,token:h.auth.alice}).history()).requests;
 assert.deepEqual(rows.map(r=>r.id),[again.value.request.id]);assert.equal(g.calls.length,2);
});
test('send: confirmations match intact body, recipient, requested route, parent and coherent lineage; reject foreign or malformed responses',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
 const root=await a.send(task),lease=await b.claim(root.request.id,key());
 const input={to:'carol',parent_id:root.request.id,parent_claim_token:lease.claim_token,idempotency_key:key(),message:task.message};
 const child=await b.send(input);let change=v=>v;
 const g=await gateway(t,h,()=>({code:201,value:change(structuredClone(child))}));
 const c=new RelayClient({url:g.url,token:h.auth.bob});
 assert.deepEqual(await c.send(input),child);
 for(const alter of [v=>delete v.duplicate,v=>v.request.id='not an id',v=>v.request.message='not the same',v=>v.request.recipient='bob',v=>v.request.route='misrouted',v=>v.request.parent_id=null,v=>v.request.path=['alice','carol'],v=>v.request.hops=1,v=>v.request.state='unknown']){
  change=v=>{alter(v);return v};await assert.rejects(c.send(input),e=>e.code==='invalid_response');
 }
 change=v=>v;await assert.rejects(c.send({...input,route:'absent'}),e=>e.code==='invalid_response');
 const wrong=await gateway(t,h,()=>({code:201,value:{...root,request:{...root.request,sender:'carol',message:'plain wire message',path:['carol','bob']}}}));
 const who=await(await cli(t,wrong.url,h.auth.alice,'send','bob','explicit-key','plain wire message')).exit;
 assert.equal(who.code,1);assert.equal(who.value.error.code,'invalid_response');
});
test('send-route: explicit and generated keys preserve one routed request; conflicts, closed duplicates and waits stay distinct',async t=>{
 const h=await launch();t.after(()=>h.app.close());h.config.routes.add('review');
 const send=async(...words)=>(await(await cli(t,h.base,h.auth.alice,...words)).exit);
 const first=await send('send-route','bob','review','new','内容🌸');
 assert.equal(first.code,0);assert.equal(first.value.request.route,'review');assert.equal(first.value.duplicate,false);
 assert.match(first.err.trim(),/^AgentKnock idempotency_key=[0-9a-f-]{36}$/);const idem=first.err.trim().slice(keyPrefix.length);
 await new RelayClient({url:h.base,token:h.auth.bob}).reply(first.value.request.id,'done');
 const dup=await send('send-route','bob','review',idem,'内容🌸');
 assert.equal(dup.code,0);assert.equal(dup.value.duplicate,true);assert.equal(dup.value.request.state,'completed');assert.equal(dup.value.request.id,first.value.request.id);
 const mismatch=await send('send-route','bob','review',idem,'別本文');assert.equal(mismatch.code,1);assert.equal(mismatch.value.error.status,409);assert.equal(mismatch.value.error.code,'idempotency_conflict');
 const g=await gateway(t,h,()=>({code:429,value:{error:{code:'rate_limit'}},headers:{'retry-after':'90'}}));
 const denied=await(await cli(t,g.url,h.auth.alice,'send','bob','new','stay paused')).exit;
 assert.equal(denied.code,1);assert.equal(denied.value.error.retry_after_seconds,90);assert.equal(g.calls.length,1);
});
test('workerd | actual send CLI retains a stable created root, child lineage and receipt on a duplicate at the local Durable Object',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs');const aa=key(),bb=key(),cc=key();
 const mf=await workerHarness({rawConfig:{routes:['review'],agents:[{id:'alice',token:aa,canSendTo:['bob']},{id:'bob',token:bb,canSendTo:['carol']},{id:'carol',token:cc,canSendTo:[]}]}});t.after(()=>mf.dispose());
 const base=(await mf.ready).origin,f=await(await cli(t,base,aa,'send-route','bob','review','new','worker task')).exit;
 assert.equal(f.code,0);assert.match(f.err.trim(),/^AgentKnock idempotency_key=[0-9a-f-]{36}$/);
 const b=new RelayClient({url:base,token:bb}),c=new RelayClient({url:base,token:cc}),id=f.value.request.id,grant=await b.claim(id,key());
 const child=(await b.send({to:'carol',message:'nested',parent_id:id,parent_claim_token:grant.claim_token,idempotency_key:key()})).request;
 assert.deepEqual(child.path,['alice','bob','carol']);assert.equal(child.root_id,id);assert.equal(child.parent_id,id);
 await c.reply(child.id,'done');const receipt=(await b.reply(id,'worker reply',grant.claim_token)).request.receipt_id;
 const again=await(await cli(t,base,aa,'send-route','bob','review',f.err.trim().slice(keyPrefix.length),'worker task')).exit;
 assert.equal(again.code,0);assert.equal(again.value.duplicate,true);assert.equal(again.value.request.receipt_id,receipt);assert.equal(again.value.request.id,id);
});

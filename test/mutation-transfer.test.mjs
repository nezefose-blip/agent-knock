import test from 'node:test';
import assert from 'node:assert/strict';
import {RelayClient} from '../src/client.mjs';
import {sliceText} from '../src/text-page.mjs';
import {launch,key,signingSecret} from './helpers.mjs';
import {configure} from '../src/config.mjs';
const pad=(marker,n)=>{const a='\uFEFF🌸\u0000"\\'+marker;return a+'x'.repeat(n-Buffer.byteLength(a)-2)+'\u0000Z'};
const msg=pad('依頼',65536),answer=pad('結果',98304);
const firstBytes=(s,cap)=>{let x='',bytes=0;for(const ch of s){bytes+=Buffer.byteLength(ch);if(bytes>cap)break;x+=ch}return x};
// Adapter result-column bytes, not physical database I/O, bytes submitted by
// the caller, runtime allocations within SQLite, CPU time or network traffic.
function meter(db){
 let bytes=0;for(const k of ['get','all']){
  const fn=db[k].bind(db);db[k]=(sql,...args)=>{const out=fn(sql,...args);
    for(const r of (k==='all'?out:[out]))if(r)for(const f of ['message','result','message_prefix','result_prefix']){
      const v=r[f];if(typeof v==='string')bytes+=Buffer.byteLength(v);else if(v?.byteLength)bytes+=v.byteLength;
    }
    return out;
  };
 }
 return ()=>{const n=bytes;bytes=0;return n};
}
const rpc=async(c,n,args,modern)=>(await c.rpc('tools/call',{name:n,arguments:args},modern)).structuredContent;
function preview(r,m=msg,v=null){
 for(const [name,text] of [['message',m],['result',v]]){const p=sliceText(text,0,8192);assert.equal(r[name],p.text);assert.equal(r[name+'_truncated'],p.has_more)}
}
function client(h,n){return new RelayClient({url:h.base,token:h.auth[n]})}
test('both MCP dialects: send, completed reply and their duplicates return the same previews/receipts without pulling heavy task bodies into JS',async t=>{
 const h=await launch();t.after(()=>h.app.close());h.config.routes.add('test');
 const a=client(h,'alice'),b=client(h,'bob'),take=meter(h.app.store.db),counts=[];
 for(const modern of [false,true]){
   const input={to:'bob',message:msg,idempotency_key:key(),route:'test'},send=()=>rpc(a,'relay_send',input,modern);
   take();const task=await send();counts.push(take());preview(task.request);assert.equal(task.duplicate,false);
   const again=await send();counts.push(take());preview(again.request);assert.equal(again.duplicate,true);
   const id=task.request.id,reply=()=>rpc(b,'relay_reply',{id,result:answer},modern);
   const final=await reply();counts.push(take());preview(final.request,msg,answer);assert.equal(final.duplicate,false);
   const dup=await reply();counts.push(take());preview(dup.request,msg,answer);assert.equal(dup.duplicate,true);
   assert.equal(dup.request.receipt_id,final.request.receipt_id);assert.equal(final.request.route,'test');
   const full=await a.get(id);assert.equal(full.message,msg);assert.equal(full.result,answer);assert.equal(full.receipt_id,final.request.receipt_id);
   const rows=h.app.store.all('SELECT name,payload FROM deliveries WHERE request_id=? ORDER BY seq',id),[rq,rs]=rows.map(x=>JSON.parse(x.payload).data);
   assert.equal(rows.length,2);for(const ev of [rq,rs]){assert.equal(ev.route,'test');assert.equal(ev.request_id,id);assert.equal(ev.root_id,id);assert.equal(ev.parent_id,null);assert.equal(ev.truncated,true)}
   assert.equal(rq.message,firstBytes(msg,8192));assert.equal(rs.result,firstBytes(answer,8192));assert.equal(rs.receipt_id,full.receipt_id);
   await assert.rejects(b.reply(id,answer.slice(0,-1)+'Y'),e=>e.code==='reply_conflict'); // differs AFTER a NUL
   await assert.rejects(a.send({...input,message:msg.slice(0,-1)+'Y'}),e=>e.code==='idempotency_conflict');
 }
 t.diagnostic('MCP SQLite-returned text bytes send/duplicate/reply/duplicate ×2: '+JSON.stringify(counts)+' sum='+counts.reduce((a,b)=>a+b,0));
 assert.deepEqual(counts,[8196,8196,16392,16392,8196,8196,16392,16392]);
});
test('REST full responses and nested lineage retain original data, while unused large parent/result fields do not cross SQLite→JS',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob'),c=client(h,'carol'),take=meter(h.app.store.db);
 const root=(await a.send({to:'bob',message:msg,idempotency_key:key()})).request,grant=await b.claim(root.id,key());
 const arg={to:'carol',message:'child',idempotency_key:key(),parent_id:root.id,parent_claim_token:grant.claim_token};
 take();const child=await b.send(arg),childRead=take();assert.deepEqual(child.request.path,['alice','bob','carol']);assert.equal(child.request.root_id,root.id);assert.equal(child.request.expires_at,root.expires_at);
 const e=h.app.store.get("SELECT payload FROM deliveries WHERE request_id=? AND name='relay.requested'",child.request.id);
 const d=JSON.parse(e.payload).data;assert.equal(d.parent_id,root.id);assert.equal(d.hops,2);assert.equal(d.message,'child');
 await c.reply(child.request.id,'ok');take();
 const closed=await b.reply(root.id,answer,grant.claim_token),replyRead=take();assert.equal(closed.request.message,msg);assert.equal(closed.request.result,answer);
 const again=await b.reply(root.id,answer,grant.claim_token),duplicateRead=take();assert.equal(again.duplicate,true);assert.equal(again.request.receipt_id,closed.request.receipt_id);
 t.diagnostic('REST SQLite-returned text bytes child/reply/duplicate: '+[childRead,replyRead,duplicateRead].join('/'));
 assert.deepEqual([childRead,replyRead,duplicateRead],[5,65536+98304,65536+98304]);
});
test('cancel and late replies, including duplicates, keep receipts absent and bound unrelated text; equality remains exact beyond preview and embedded NUL',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob'),take=meter(h.app.store.db);
 const id=(await a.send({to:'bob',message:msg,idempotency_key:key()})).request.id;take();
 const cancelled=await rpc(a,'relay_cancel',{id},true),c=take();preview(cancelled.request);assert.equal(cancelled.affected_count,1);
 const duplicateCancel=await rpc(a,'relay_cancel',{id},false),dc=take();preview(duplicateCancel.request);
 const late=()=>rpc(b,'relay_reply',{id,result:answer},true),one=await late(),l=take(),two=await late(),dl=take();
 assert.equal(one.late,true);assert.equal(two.duplicate,true);assert.equal(one.request.receipt_id,null);preview(one.request);
 assert.equal(one.request.late_result.result,sliceText(answer,0,8192).text);assert.equal(one.request.late_result.result_truncated,true);
 await assert.rejects(b.reply(id,answer.slice(0,-1)+'Y'),e=>e.code==='reply_conflict');const failRead=take();
 const read=await a.get(id);assert.equal(read.late_result.result,answer);assert.equal(read.result,null);
 t.diagnostic('MCP SQLite-returned text bytes cancel/duplicate/late/duplicate; rejected different REST late: '+[c,dc,l,dl,failRead].join('/'));
 assert.deepEqual([c,dc,l,dl,failRead],[8196,8196,16392,16392,0]);
});
test('workerd | send/reply receipts and stored full text survive bounded previews and cancelled late duplicates',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),ta=key(),tb=key(),mf=await workerHarness({rawConfig:{routes:['test'],agents:[{id:'a',token:ta,canSendTo:['b']},{id:'b',token:tb,canSendTo:[]}]}});t.after(()=>mf.dispose());
 const url=(await mf.ready).origin,a=new RelayClient({url,token:ta}),b=new RelayClient({url,token:tb});
 for(const late of [false,true]){
  const input={to:'b',message:msg,route:'test',idempotency_key:key()},x=await rpc(a,'relay_send',input,true),id=x.request.id;preview(x.request);
  const y=await rpc(a,'relay_send',input,false);assert.equal(y.duplicate,true);assert.equal(y.request.id,id);
  if(late)await rpc(a,'relay_cancel',{id},false);
  const call=()=>rpc(b,'relay_reply',{id,result:answer},true),z=await call(),dup=await call();
  assert.equal(z.duplicate,false);assert.equal(dup.duplicate,true);assert.equal(z.request.route,'test');
  const full=await a.get(id);assert.equal(full.message,msg);
  if(late){assert.equal(z.late,true);assert.equal(full.receipt_id,null);assert.equal(full.late_result.result,answer);assert.equal(z.request.late_result.result_truncated,true)}
  else {preview(z.request,msg,answer);assert.equal(full.result,answer);assert.ok(full.receipt_id)}
  await assert.rejects(b.reply(id,answer.slice(0,-1)+'Y'),e=>e.code==='reply_conflict');
 }
});

test('metadata-only sinks retain authoritative pending/completed state, routing and lifecycle identity without task or result text',async t=>{
 const h=await launch();t.after(()=>h.app.close());const store=h.app.store;
 const configured=configure({routes:['review'],sinkHosts:['synthetic.example.com'],agents:Object.entries(h.auth).map(([id,token])=>({id,token,canSendTo:Object.keys(h.auth).filter(x=>x!==id),notificationSink:{url:'https://synthetic.example.com/'+id,secret:signingSecret(),events:['relay.requested','relay.completed']}}))});
 h.config.agents=configured.agents;h.config.routes=configured.routes;
 const s=store.send(configured.agents.get('alice'),{to:'bob',message:msg,route:'review',idempotency_key:key()});
 const r=store.reply(configured.agents.get('bob'),s.request.id,answer);
 const events=store.all("SELECT name,target,payload FROM deliveries WHERE request_id=? AND channel='sink' ORDER BY seq",r.request.id);
 assert.deepEqual(events.map(e=>[e.name,e.target]),[['relay.requested','bob'],['relay.completed','alice']]);
 for(const [i,e] of events.entries()){
   const d=JSON.parse(e.payload).data;
   assert.deepEqual([d.request_id,d.ledger_id,d.sender,d.recipient,d.target,d.route,d.state],[r.request.id,store.ledgerId,'alice','bob',e.target,'review',i===0?'pending':'completed']);
   assert.deepEqual(Object.keys(d).sort(),['ledger_id','recipient','request_id','route','sender','state','summary','target']);
 }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {RelayClient} from '../src/client.mjs';
import {launch,key} from './helpers.mjs';

async function lostAck(t,base,token){
 const methods=[];const opts={transform:x=>x,writeWait:null,noForward:false,readWait:null,writeStatus:502};
 const server=createServer(async(req,res)=>{
   methods.push(req.method);
   const body=[];for await(const b of req)body.push(b);
   const omitted=opts.noForward&&req.method==='POST';
   let actual=null;
   if(!omitted)actual=await fetch(base+req.url,{method:req.method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body.length?Buffer.concat(body):undefined});
   if(req.method==='POST'){
     const reply=actual?await actual.json():null;
     if(actual&&!actual.ok){res.writeHead(actual.status,{'content-type':'application/json'});res.end(JSON.stringify(reply));return}
     res.writeHead(opts.writeStatus,{'content-type':'application/json',...(opts.writeWait==null?{}:{'retry-after':opts.writeWait})});res.end(opts.writeResponse===undefined?'{"error":{"code":"write_uncertain"}}':JSON.stringify(opts.writeResponse));return;
   }
   const r=await actual.json();
   res.writeHead(opts.readWait===null?actual.status:429,{'content-type':'application/json',...(opts.readWait===null?{}:{'retry-after':opts.readWait})});
   res.end(JSON.stringify(opts.transform(r)));
 });
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));t.after(()=>new Promise(ok=>server.close(ok)));
 return {client:new RelayClient({url:'http://127.0.0.1:'+server.address().port,token}),methods,opts};
}
async function task(t){
 const h=await launch();t.after(()=>h.app.close());
 const client=who=>new RelayClient({url:h.base,token:h.auth[who]});
 const a=client('alice'),b=client('bob'),id=(await a.send({to:'bob',message:'local reconciliation fixture',idempotency_key:key()})).request.id;
 return {h,a,b,id,f:await lostAck(t,h.base,h.auth.bob)};
}
test('a claimed request expires before reply; recover stored late evidence with its final generation; no completed receipt or repeated write',async t=>{
 const {h,a,b,id,f}=await task(t),grant=await b.claim(id,key());
 h.clock.now=Date.parse((await a.get(id)).expires_at)+1234;
 const value='確認\u0000🌸\uFFFD'.repeat(100);
 const row=await f.client.reply(id,value,grant.claim_token);
 assert.equal(row.confirmation,'ledger_readback');assert.equal(row.duplicate,null);assert.equal(row.late,true);assert.equal(row.request.state,'expired');
 assert.equal(row.request.receipt_id,null);assert.equal(row.request.result,null);assert.equal(row.request.late_result.result,value);
 assert.equal(row.request.late_result.generation,grant.generation);assert.equal(row.request.work_lease.active,false);
 assert.deepEqual(f.methods,['POST','GET']);
 f.methods.length=0;
 await assert.rejects(f.client.reply(id,'other',grant.claim_token),e=>e.code==='reply_conflict'&&e.status===409);
 assert.deepEqual(f.methods,['POST']);
 f.methods.length=0;await assert.rejects(f.client.reply(id,value,key()),e=>e.status===409&&e.code==='claim_required');assert.deepEqual(f.methods,['POST']);
 // A GET of someone else's already-recorded leased result is not a grant.
 f.opts.noForward=true;f.methods.length=0;await assert.rejects(f.client.reply(id,value),e=>e.code==='write_uncertain');assert.deepEqual(f.methods,['POST','GET']);
});
test('late readback requires matching untruncated text, id, closed state, saved timestamp, and coherent latest-generation metadata',async t=>{
 const {a,b,id,f}=await task(t);await a.cancel(id);const value='明示的な遅延結果',stored=(await b.reply(id,value)).request;
 f.opts.noForward=true;
 const bad=[
   r=>({...r,id:'another'}),r=>({...r,state:'pending'}),r=>({...r,receipt_id:'receipt_bad'}),r=>({...r,result:value}),
   r=>({...r,completed_at:r.late_result.recorded_at}),r=>({...r,late_result:null}),r=>({...r,late_result:{...r.late_result,result:'別'}}),
   r=>({...r,late_result:{...r.late_result,recorded_at:null}}),r=>({...r,late_result:{...r.late_result,recorded_at:'2026-02-30T00:00:00.000Z'}}),
   r=>({...r,late_result:{...r.late_result,generation:1}}),r=>({...r,work_lease:{active:true,generation:1},late_result:{...r.late_result,generation:1}}),
   r=>({...r,work_lease:{active:false,generation:2},late_result:{...r.late_result,generation:1}}),
   r=>({...r,late_result:{result:value,recorded_at:r.late_result.recorded_at}}),r=>({...r,work_lease:undefined}),
   r=>({...r,result_truncated:true}),r=>({...r,created_at:r.expires_at}),r=>({...r,state:'expired',expires_at:'2099-01-01T00:00:00.000Z'}),
   r=>({...r,late_result:{...r.late_result,result_truncated:true}}),r=>({...r,late_result_truncated:true})
 ];
 for(const change of bad){
   f.opts.transform=change;f.methods.length=0;
   await assert.rejects(f.client.reply(id,value),e=>e.code==='write_uncertain');
   assert.deepEqual(f.methods,['POST','GET']);
 }
 f.opts.writeStatus=200;f.opts.transform=r=>({...r,late_result:null});
 for(const change of bad){
   f.opts.writeResponse={duplicate:false,late:true,request:change(stored)};f.methods.length=0;
   await assert.rejects(f.client.reply(id,value),e=>e.code==='invalid_response'&&e.status===200);
   assert.deepEqual(f.methods,['POST','GET']);
 }
 delete f.opts.writeResponse;f.opts.writeStatus=502;f.opts.transform=x=>x;f.methods.length=0;
 const seen=await f.client.reply(id,value);
 assert.deepEqual(seen.request,stored);assert.equal(seen.late,true);assert.equal(seen.duplicate,null);assert.deepEqual(f.methods,['POST','GET']);
});
test('even matching late evidence must not be probed during an upstream wait or after a definitive write rejection',async t=>{
 const {a,b,id,f}=await task(t);await a.cancel(id);await b.reply(id,'same');
 f.opts.noForward=true;
 for(const [status,wait,code] of [[503,'120','write_uncertain'],[429,null,'write_uncertain'],[403,null,'write_uncertain']]){
   f.opts.writeStatus=status;f.opts.writeWait=wait;f.methods.length=0;
   await assert.rejects(f.client.reply(id,'same'),e=>e.status===status&&e.code===code);assert.deepEqual(f.methods,['POST']);
 }
 f.opts.writeStatus=502;f.opts.writeWait=null;f.opts.readWait='60';f.methods.length=0;
 await assert.rejects(f.client.reply(id,'same'),e=>e.code==='reply_confirmation_deferred'&&e.retryAfterSeconds===60&&e.replyError.status===502);
 assert.deepEqual(f.methods,['POST','GET']);
});
test('workerd | only late evidence is confirmed after a lost acknowledgement from a local SQLite Durable Object',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),ta=key(),tb=key();
 const mf=await workerHarness({rawConfig:{agents:[{id:'alice',token:ta,canSendTo:['bob']},{id:'bob',token:tb,canSendTo:[]}]}});t.after(()=>mf.dispose());
 const base=(await mf.ready).origin,a=new RelayClient({url:base,token:ta});
 const id=(await a.send({to:'bob',message:'local',idempotency_key:key()})).request.id;await a.cancel(id);
 const f=await lostAck(t,base,tb);const x=await f.client.reply(id,'閉じた依頼');
 assert.equal(x.late,true);assert.equal(x.confirmation,'ledger_readback');assert.equal(x.duplicate,null);
 assert.equal(x.request.receipt_id,null);assert.equal(x.request.state,'cancelled');assert.deepEqual(f.methods,['POST','GET']);
});

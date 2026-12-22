import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
import {sliceText} from '../src/text-page.mjs';
const client=(h,id)=>new RelayClient({url:h.base,token:h.auth[id]});
const rpc=async(c,name,args,modern=true)=>(await c.rpc('tools/call',{name,arguments:args},modern)).structuredContent;
const send=async(c,message)=>(await c.send({to:'bob',message,idempotency_key:key()})).request.id;
// Count only application text columns crossing SQLite -> JavaScript (not disk IO or on-wire bytes).
function meter(db){
 let bytes=0;const names=/^(?:message|result|message_prefix|result_prefix|text_prefix)$/;
 const add=r=>{if(!r)return;for(const [k,v] of Object.entries(r))if(names.test(k)&&v!=null)bytes+=typeof v==='string'?Buffer.byteLength(v):v.byteLength};
 for(const k of ['get','all']){const fn=db[k].bind(db);db[k]=(...a)=>{const r=fn(...a);if(k==='get')add(r);else r.forEach(add);return r}}
 return ()=>{const n=bytes;bytes=0;return n};
}
test('terminal wait and MCP metadata read only bounded SQLite prefixes while exact REST still returns both full bodies',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob');
 const m='🌸'.repeat(16384),r='銀'.repeat(43690)+'AB',id=await send(a,m);await b.reply(id,r);
 const take=meter(h.app.store.db);
 const w=await a.wait(id,0,0),wait=take();
 const meta=await rpc(a,'relay_get',{id}),get=take();
 const full=await a.get(id),rest=take();
 assert.deepEqual([full.message,full.result],[m,r]);
 for(const [page,cap] of [[w.request,1536],[meta,8192]]){for(const [k,v] of [['message',m],['result',r]]){const x=sliceText(v,0,cap);assert.equal(page[k],x.text);assert.equal(page[k+'_truncated'],x.has_more)}assert.equal(page.receipt_id,full.receipt_id);assert.deepEqual(page.notification,full.notification)}
 t.diagnostic('SQL->JS body bytes for 64KiB request + 128KiB result: wait '+wait+', metadata '+get+', exact REST '+rest);
 assert.ok(wait<=2*(1536+4));assert.ok(get<=2*(8192+4));assert.ok(rest>=196608);
});
test('read just one selected text field, bound page zero, keep Unicode cursors / null / full exact late text',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob');
 const m='A'.repeat(65536),base='\uFEFFx\0"🌸\\銀e\u0301\r',r=base.repeat(5900),id=await send(a,m);await b.reply(id,r);
 const take=meter(h.app.store.db);const first=await rpc(a,'relay_get',{id,field:'result'}),pageBytes=take();
 assert.deepEqual(first,{id,field:'result',...sliceText(r,0,48*1024)});
 const empty=await rpc(a,'relay_get',{id,field:'late_result'},false),absentBytes=take();assert.deepEqual(empty,{id,field:'late_result',text:null,next_offset:0,has_more:false});
 let txt=first.text,x=first;while(x.has_more){x=await rpc(a,'relay_get',{id,field:'result',after_offset:x.next_offset});txt+=x.text}
 assert.equal(txt,r);
 const far=await rpc(a,'relay_get',{id,field:'result',after_offset:Number.MAX_SAFE_INTEGER});assert.equal(far.text,'');assert.equal(far.next_offset,Array.from(r).length);
 const lateId=await send(a,'late text example'),claim=await b.claim(lateId,key());await a.cancel(lateId);await b.reply(lateId,r,claim.claim_token);
 const f=await rpc(a,'relay_get',{id:lateId,field:'late_result',after_offset:38});assert.deepEqual(f,{id:lateId,field:'late_result',...sliceText(r,38,48*1024)});
 const lp=await a.wait(lateId,0,0);assert.equal(lp.request.result,null);assert.equal(lp.request.late_result.result,sliceText(r,0,1536).text);assert.equal(lp.request.late_result.result_truncated,true);
 t.diagnostic('SQL->JS body bytes for first selected result page '+pageBytes+', absent late field '+absentBytes);
 assert.ok(pageBytes<=48*1024+4);assert.equal(absentBytes,0);
});
test('fragment writes and feed reads do not repeatedly fetch the original 64KiB request',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob');
 const id=await send(a,'a'.repeat(65536)),claim=await b.claim(id,key());const take=meter(h.app.store.db);
 for(let i=0;i<16;i++)await b.delta(id,'片'+i,'example-'+i,claim.claim_token);
 const writes=take();const d=await rpc(a,'relay_deltas',{id,after_seq:2,limit:4}),u=await rpc(a,'relay_updates',{id,limit:1});
 const reads=take();assert.deepEqual(d.deltas.map(x=>x.seq),[3,4,5,6]);assert.equal(d.delta_has_more,true);assert.deepEqual(u.updates,[]);
 t.diagnostic('SQL->JS original message/result bytes: 16 writes '+writes+', 2 feed reads '+reads);
 assert.equal(writes,0);assert.equal(reads,0);
});
test('BLOB projections keep NUL, BOM, four-byte code points and literal replacement characters at clipping edges',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h,'alice'),b=client(h,'bob');
 // SQLite on Workers can return ArrayBuffer, rather than the Node Uint8Array.
 // Only the result representation is varied here; this is not a workerd test.
 const db=h.app.store.db,read=db.get.bind(db);db.get=(...args)=>{const row=read(...args);if(row)for(const k of Object.keys(row))if(row[k] instanceof Uint8Array)row[k]=Uint8Array.from(row[k]).buffer;return row};
 for(const cap of [1536,8192,48*1024]){
   for(const suffix of ['','🌸','\0x\uFFFD','\uFEFFZ🌸欅']){
     const str='\uFEFF\0'+'a'.repeat(cap-11)+suffix;
     const id=await send(a,str);await b.reply(id,str);
     const wanted=sliceText(str,0,cap),page=cap===1536?(await a.wait(id,0,0)).request:cap===8192?await rpc(a,'relay_get',{id}):await rpc(a,'relay_get',{id,field:'message'});
     if(cap===48*1024)assert.deepEqual(page,{id,field:'message',...wanted});
     else{assert.equal(page.message,wanted.text);assert.equal(page.result,wanted.text);assert.equal(page.message_truncated,wanted.has_more);assert.equal(page.result_truncated,wanted.has_more)}
   }
 }
});

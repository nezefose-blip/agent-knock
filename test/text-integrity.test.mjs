import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
import {rpc} from '../src/mcp.mjs';
import {sliceText} from '../src/text-page.mjs';

test('text cursor budget matches independent reference across controls, astral characters, quotes, boundaries and offsets',()=>{
 const val=Array.from({length:128},(_,i)=>String.fromCharCode(i)).join('')+'札🌸🪁\u07ff\u0800\ufffd\ud800x\udc00';
 for(const offset of [0,1,27,31,32,92,127,128,129,130,133,135,137,270]){
  for(const budget of [2,3,4,5,6,7,8,9,12,16,29,32,33,64,126,501,8192]){
   const chars=Array.from(val);let i=Math.min(offset,chars.length),out='';
   while(i<chars.length&&Buffer.byteLength(JSON.stringify(out+chars[i]))<=budget)out+=chars[i++];
   assert.deepEqual(sliceText(val,offset,budget),{text:out,next_offset:i,has_more:i<chars.length});
  }
 }
 assert.deepEqual(sliceText(null,99,16),{text:null,next_offset:0,has_more:false});
});
test('MCP long result is exact across modern/legacy pages and avoids per-code-point JSON work',async t=>{
 const h=await launch();t.after(()=>h.app.close());const s=h.app.store,a=h.config.agents.get('alice'),b=h.config.agents.get('bob');
 const base='x'.repeat(49144)+'\\"🌸\n👩‍💻\u0001\u0000カナ';const result=base+base;
 const id=s.send(a,{to:'bob',message:'source',idempotency_key:key()}).request.id;s.reply(b,id,result);
 const args=off=>({name:'relay_get',arguments:{id,field:'result',after_offset:off}});
 const old=JSON.stringify;let calls=0,first;
 try{JSON.stringify=function(v,...rest){if(typeof v==='string'&&v.length<=2)calls++;return old.call(JSON,v,...rest)};first=(await rpc(s,a,{jsonrpc:'2.0',id:1,method:'tools/call',params:args(0)},undefined,true)).result.structuredContent}finally{JSON.stringify=old}
 t.diagnostic('one 48 KiB MCP text page: one-code-point JSON serializations '+calls);
 const c=new RelayClient({url:h.base,token:h.auth.alice});
 for(const modern of [true,false]){
  let all='',offset=0,count=0;
  while(true){const p=(await c.rpc('tools/call',args(offset),modern)).structuredContent;
   if(count===0)assert.deepEqual(p,first);assert.ok(p.text.isWellFormed());assert.ok(Buffer.byteLength(JSON.stringify(p.text))<=48*1024);
   all+=p.text;count++;assert.equal(p.next_offset,Array.from(all).length);
   if(!p.has_more)break;assert.ok(p.next_offset>offset);offset=p.next_offset;assert.ok(count<10);
  }
  assert.ok(count>1);assert.equal(all,result);
  const beyond=(await c.rpc('tools/call',args(Number.MAX_SAFE_INTEGER),modern)).structuredContent;
  assert.deepEqual(beyond,{id,field:'result',text:'',next_offset:Array.from(result).length,has_more:false});
 }
 assert.equal(calls,0);
});
test('never issue a receipt for silently altered text: reject lone surrogates on send, update, current and late replies',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
 const bad='銀\ud800髪';const idem=key();let sendError;
 try{await a.send({to:'bob',message:bad,idempotency_key:idem})}catch(e){sendError=e}
 t.diagnostic('malformed Unicode on REST send -> '+(sendError?.status??201));
 assert.equal(sendError?.status,400);assert.equal((await b.inbox()).requests.length,0);
 const good='銀\u0000🌸\ufffd髪';const id=(await a.send({to:'bob',message:good,idempotency_key:idem})).request.id;
 assert.equal((await b.get(id)).message,good);
 const updateKey=key();await assert.rejects(b.update(id,{kind:'progress',message:bad,idempotency_key:updateKey}),e=>e.status===400);
 assert.equal((await b.updates(id)).updates.length,0);assert.equal((await b.update(id,{kind:'progress',message:good,idempotency_key:updateKey})).update.message,good);
 await assert.rejects(b.reply(id,bad),e=>e.status===400);
 assert.equal((await a.get(id)).state,'pending');const ok=await b.reply(id,good);assert.equal(ok.request.result,good);assert.ok(ok.request.receipt_id);
 const lateId=(await a.send({to:'bob',message:'later',idempotency_key:key()})).request.id;
 const leased=await b.claim(lateId,key());await a.cancel(lateId);
 await assert.rejects(b.reply(lateId,bad,leased.claim_token),e=>e.status===400);
 assert.equal((await b.get(lateId)).late_result,null);
});
test('HTTP JSON requires valid UTF-8: refuse broken byte sequence instead of silently storing U+FFFD',async t=>{
 const h=await launch();t.after(()=>h.app.close());const idem=key();
 const raw=Buffer.concat([Buffer.from('{"to":"bob","message":"A'),Buffer.of(0xc3),Buffer.from('B","idempotency_key":"'+idem+'"}')]);
 const res=await fetch(h.base+'/v1/requests',{method:'POST',headers:{authorization:'Bearer '+h.auth.alice,'content-type':'application/json'},body:raw});
 t.diagnostic('malformed UTF-8 on wire -> '+res.status);assert.equal(res.status,400);assert.equal((await res.json()).error.code,'invalid_json');
 const b=new RelayClient({url:h.base,token:h.auth.bob});assert.equal((await b.inbox()).requests.length,0);
});

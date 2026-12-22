import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
import {waitForUpdate} from '../src/conversation.mjs';
test('wait pages preserve the escaped UTF-8 budget, metadata and cursors without serializing the whole page per row',async t=>{
 const h=await launch(),alice=new RelayClient({url:h.base,token:h.auth.alice}),bob=new RelayClient({url:h.base,token:h.auth.bob});
 t.after(()=>h.app.close());
 const text=('x\"\r\n銀🌙').repeat(400),id=(await alice.send({to:'bob',message:'a'.repeat(3500),idempotency_key:key()})).request.id;
 const lease=await bob.claim(id,key());
 for(let i=0;i<16;i++)await bob.update(id,{kind:'progress',message:text,idempotency_key:key(),claim_token:lease.claim_token});
 for(let i=0;i<16;i++)await bob.delta(id,'銀🌙'.repeat(230),key(),lease.claim_token);
 const source='x'.repeat(40000);await bob.reply(id,source,lease.claim_token);
 let bytes=0,calls=0;const stringify=JSON.stringify;
 function meter(...args){const str=stringify(...args);bytes+=Buffer.byteLength(str);calls++;return str}
 let local;
 try{JSON.stringify=meter;local=await waitForUpdate(h.app.store,h.config.agents.get('alice'),{id,timeout_ms:0})}finally{JSON.stringify=stringify}
 t.diagnostic('JSON serialized bytes='+bytes+', calls='+calls);
 const via=await alice.wait(id,0,0);assert.deepEqual(local,via);
 assert.equal(via.request.result,'x'.repeat(1534));assert.ok(via.request.result_truncated);
 let page=via,updates=[],deltas=[];
 for(let n=0;n<6;n++){updates.push(...page.updates);deltas.push(...page.deltas);assert.ok(Buffer.byteLength(stringify(page))<=64*1024);
   if(page.drained)break;
   const next=await alice.wait(id,page.next_seq,0,page.next_delta_seq);assert.ok(next.next_seq>page.next_seq||next.next_delta_seq>page.next_delta_seq);page=next;
 }
 assert.ok(page.drained);assert.deepEqual(updates.map(u=>u.seq),Array.from({length:16},(_,i)=>i+1));
 assert.deepEqual(deltas.map(d=>d.seq),Array.from({length:16},(_,i)=>i+1));
 assert.ok(updates.every(u=>u.message===text));assert.ok(deltas.every(d=>d.fragment==='銀🌙'.repeat(230)));
 assert.ok(bytes<240000,'sizing one page should not repeatedly serialize accumulated prefixes');
});
test('truncation follows exact escaped JSON size at BMP, astral and control-character boundaries',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
 for(const pattern of ['a','あ','🌙','"\\\t\r\n','\u0001\b\f\u001f',' 銀𝄞','e\u0301']){
   const source='x'.repeat(1400)+pattern.repeat(225);
   const id=(await a.send({to:'bob',message:source,idempotency_key:key()})).request.id;
   await b.reply(id,source);const page=await a.wait(id,0,0);
   let exact='';for(const c of source){if(Buffer.byteLength(JSON.stringify(exact+c))>1536)break;exact+=c}
   assert.equal(page.request.message,exact);assert.equal(page.request.result,exact);assert.equal(page.request.result_truncated,exact!==source);
 }
});

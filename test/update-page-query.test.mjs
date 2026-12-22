import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
const body='銀🌙'.repeat(1170)+'!!'; // 8192 UTF-8 bytes per note
assert.equal(Buffer.byteLength(body),8192);
const out=async(a,to,message)=>(await a.send({to,message,idempotency_key:key()})).request.id;
async function backend(t,which,dbPath){
 if(which==='node'){
  const h=await launch({dbPath});t.after(()=>h.app.close());return {base:h.base,auth:h.auth,store:h.app.store};
 }
 const auth={alice:key(),bob:key(),carol:key()},agents=Object.entries(auth).map(([id,token])=>({id,token,canSendTo:Object.keys(auth).filter(x=>x!==id)}));
 const {workerHarness}=await import('./worker-modules.mjs'),mf=await workerHarness({rawConfig:{agents,callbackHosts:['example.test']}});t.after(()=>mf.dispose());return {base:(await mf.ready).origin,auth};
}
test('bounded SQLite update reads do not evaluate skipped or lookahead message bodies',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'knock-update-page-')),file=join(dir,'local.sqlite');t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const h=await backend(t,'node',file),a=new RelayClient({url:h.base,token:h.auth.alice});
 const id=await out(a,'bob','SQLite page check');
 for(let i=0;i<30;i++)await a.update(id,{kind:'note',message:body,idempotency_key:key()});
 // This separate read-only SQLite connection sees precisely the same durable
 // rows as the server. Its temporary identity projection instruments evaluation
 // of the actual column, without updating the ledger or changing its values.
 const probe=new DatabaseSync(file,{readOnly:true});t.after(()=>probe.close());
 let bodies=0,bytes=0,calls=0;probe.function('inspect_read_message',s=>{if(s!==null){bodies++;bytes+=Buffer.byteLength(s)}return s});
 probe.exec('CREATE TEMP VIEW conversation_updates AS SELECT seq,id,request_id,actor,idem,kind,inspect_read_message(message) AS message,question_id,created_at FROM main.conversation_updates');
 const original=h.store.db.all.bind(h.store.db);h.store.db.all=(sql,...args)=>{
  if(!sql.includes('sink_update_id')||!sql.includes('conversation_updates'))return original(sql,...args);
  calls++;return probe.prepare(sql).all(...args);
 };
 const probed=[];
 for(const after of [0,14,29,30,9999]){
  bodies=bytes=calls=0;const page=await a.updates(id,after,1);assert.equal(calls,1);
  assert.equal(page.updates.length,after<30?1:0);assert.equal(page.next_seq,Math.min(after+1,30));assert.equal(page.has_more,after<29);
  if(page.updates.length)assert.equal(page.updates[0].message,body);
  probed.push([bodies,bytes]);
 }
 t.diagnostic('SQLite message expression evaluation [rows, UTF-8 bytes] for offsets 0,14,29,30,9999: '+JSON.stringify(probed));
 assert.deepEqual(probed,[[1,8192],[1,8192],[1,8192],[0,0],[0,0]]);
});
for(const who of ['node','workerd'])test(who+' | individual conversation cursors survive interleaving and match via REST, MCP and wait',async t=>{
 const h=await backend(t,who),get=k=>new RelayClient({url:h.base,token:h.auth[k]}),a=get('alice'),b=get('bob'),c=get('carol');
 const id=await out(a,'bob','conversation'),other=await out(a,'carol','independent'),lease=await b.claim(id,key());
 const wanted=[];
 for(let k=0;k<15;k++){
  await a.update(other,{kind:'note',message:'other-'+k,idempotency_key:key()});
  const r=await b.update(id,{kind:'progress',message:'🪶\n"'+k,idempotency_key:key(),claim_token:lease.claim_token});wanted.push(r.update);
 }
 const q=await b.update(id,{kind:'question',message:'Q?',claim_token:lease.claim_token,idempotency_key:key()});wanted.push(q.update);
 const ans=await a.update(id,{kind:'answer',question_id:q.update.id,message:'answer',idempotency_key:key()});wanted.push(ans.update);
 const all=await a.updates(id);assert.deepEqual(all.updates.map(x=>x.id),wanted.map(x=>x.id));assert.deepEqual(all.updates.map(x=>x.seq),wanted.map((_,i)=>i+1));assert.equal(all.updates[16].question_id,all.updates[15].id);
 assert.ok(all.updates.every(x=>x.notification?.id&&!Object.hasOwn(x,'idem')&&!Object.hasOwn(x,'total_updates')));
 let cursor=0,pages=[];for(let i=0;i<10;i++){
  const rest=await b.updates(id,cursor,4),mcp=(await b.rpc('tools/call',{name:'relay_updates',arguments:{id,after_seq:cursor,limit:4}})).structuredContent;
  assert.deepEqual(rest,mcp);pages.push(...rest.updates);cursor=rest.next_seq;if(!rest.has_more)break;
 }
 assert.deepEqual(pages,all.updates);
 const wait=await a.wait(id,16,0);assert.equal(wait.next_seq,17);assert.deepEqual(wait.updates.map(x=>x.id),[ans.update.id]);
 for(const after of [17,10000,Number.MAX_SAFE_INTEGER]){
  assert.deepEqual(await a.updates(id,after,1),{updates:[],next_seq:17,has_more:false});
 }
 const blank=await out(a,'bob','fresh');assert.deepEqual(await a.updates(blank,123456,1),{updates:[],next_seq:0,has_more:false});
 await assert.rejects(c.updates(id),e=>e.status===404);
});

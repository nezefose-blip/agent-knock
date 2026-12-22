import test from 'node:test';
import assert from 'node:assert/strict';
import {rpc} from '../src/mcp.mjs';
import {RelayClient} from '../src/client.mjs';
import {launch,key} from './helpers.mjs';

const spec={
 relay_inbox:['requests','next_after_id','has_more','id',28*1024],
 relay_history:['requests','next_after_id','has_more','id',28*1024],
 relay_trace:['requests','next_after_id','has_more','id',28*1024],
 relay_updates:['updates','next_seq','has_more','seq',60*1024-128],
 relay_deltas:['deltas','next_delta_seq','delta_has_more','seq',60*1024-128]
};
// Independent v0.16.18 wire oracle. Compare whole pages, including the last
// accepted cursor and the original more flag; also test each subsequent page.
function reference(name,data,previous){
 const [rows,cursor,more,field,max]=spec[name],items=data[rows];
 const page={...(name==='relay_trace'?{root_id:data.root_id}:{}),[rows]:[],[cursor]:field==='id'?previous??null:items.length?items[0].seq-1:data[cursor],[more]:data[more]};
 for(const row of items){
  page[rows].push(row);
  if(Buffer.byteLength(JSON.stringify(page))>max){page[rows].pop();page[more]=true;break}
  page[cursor]=row[field];
 }
 return page;
}
const marker='note-µ-';
const req=(name,args)=>({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}});
test('MCP page byte boundary agrees with whole-page serialization, including true/false and changing cursor lengths',async()=>{
 const name='relay_history';
 for(const old of [true,false])for(const after of [undefined,'long-previous-id'])for(const margin of [-2,-1,0,1,2]){
  const first={id:'銀',message:'\n\\🌙"\x00'},last={id:'longer-next-id',message:'z'};
  const page={requests:[first,last],next_after_id:first.id,has_more:old};
  last.message+='x'.repeat(28*1024-Buffer.byteLength(JSON.stringify(page))+margin);
  const data={requests:[first,last],has_more:old},args=after?{after_id:after}:{};
  const out=await rpc({listPage:()=>data},{id:'alice'},req(name,args),undefined,true);
  assert.deepEqual(out.result.structuredContent,reference(name,data,after));
  assert.equal(out.result.structuredContent.requests.length,margin<=0?2:1);
 }
});
test('single MCP read of 64 synthetic fragments no longer serializes every growing page prefix',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
 const id=(await a.send({to:'bob',message:'meter a local page',idempotency_key:key()})).request.id;
 const l=await b.claim(id,key()),text=marker+'x'.repeat(500);
 for(let i=0;i<64;i++)await b.delta(id,text+i,key(),l.claim_token);
 const s=h.app.store,agent=h.config.agents.get('alice'),args={id,limit:64},old=JSON.stringify;
 let bytes=0,calls=0;
 try{
  JSON.stringify=function(...a){const str=old(...a);if(typeof str==='string'&&str.includes(marker)){bytes+=Buffer.byteLength(str);calls++}return str};
  const out=await rpc(s,agent,req('relay_deltas',args),undefined,true);
  assert.equal(out.result.structuredContent.deltas.length,64);
 }finally{JSON.stringify=old}
 const data=await a.deltas(id);
 assert.deepEqual((await a.rpc('tools/call',{name:'relay_deltas',arguments:args})).structuredContent,reference('relay_deltas',data));
 const returned=Buffer.byteLength(old(data));t.diagnostic('64 fragments: marker-containing serialization bytes='+bytes+', calls='+calls+', returned page bytes='+returned);
 assert.ok(bytes>0&&bytes<=returned,'size measurement must not repeatedly serialize previously accepted rows');
});
async function wireCheck(t,platform){
 let base,auth;
 if(platform==='node'){
  const h=await launch();t.after(()=>h.app.close());base=h.base;auth=h.auth;
 }else{
  auth={alice:key(),bob:key(),carol:key()};const agents=Object.entries(auth).map(([id,token])=>({id,token,canSendTo:Object.keys(auth).filter(x=>x!==id)}));
  const {workerHarness}=await import('./worker-modules.mjs'),mf=await workerHarness({rawConfig:{agents,callbackHosts:['local.example']}});t.after(()=>mf.dispose());base=(await mf.ready).origin;
 }
 const a=new RelayClient({url:base,token:auth.alice}),b=new RelayClient({url:base,token:auth.bob});
 const phrase='銀🌙e\u0301"\\\t\n\u0000\u0001',msg=phrase.repeat(150);
 const id=(await a.send({to:'bob',message:msg,idempotency_key:key()})).request.id,l=await b.claim(id,key());
 await b.send({to:'carol',message:msg,parent_id:id,parent_claim_token:l.claim_token,idempotency_key:key()});
 for(let i=0;i<9;i++)await a.send({to:'bob',message:msg+i,idempotency_key:key()});
 for(let i=0;i<22;i++){await b.update(id,{kind:'progress',message:msg+i,claim_token:l.claim_token,idempotency_key:key()});await b.delta(id,msg+i,key(),l.claim_token)}
 const alternatives={
  relay_history:[a,{},after=>a.history(100,after)],relay_inbox:[b,{},after=>b.inbox(100,after)],relay_trace:[a,{id},after=>a.trace(id,{limit:100,after_id:after})],
  relay_updates:[a,{id},after=>a.updates(id,after??0,64)],relay_deltas:[a,{id},after=>a.deltas(id,after??0,64)]
 };
 for(const [name,[client,baseArgs,rest]] of Object.entries(alternatives)){
  const [rows,cursor,more,field]=spec[name],raw=await rest(),expectedCount=raw[rows].length;let total=0,pages=0,after;
  for(let n=0;n<12;n++){
   const args={...baseArgs,limit:field==='seq'?64:100,...(after==null?{}:{[field==='seq'?'after_seq':'after_id']:after})};
   const full=await rest(after),want=reference(name,full,after);
   for(const modern of [true,false]){
    const got=await client.rpc('tools/call',{name,arguments:args},modern);assert.deepEqual(got.structuredContent,want);
    assert.equal(got.content[0].text.startsWith('Read structuredContent'),modern);
   }
   pages++;total+=want[rows].length;
   if(!want[more])break;
   assert.notEqual(want[cursor],after);after=want[cursor];
  }
  assert.equal(total,expectedCount,name);if(field==='seq')assert.ok(pages>=2,name+' must cross a byte boundary');
 }
 const past={id,after_seq:9999999},empty=(await a.rpc('tools/call',{name:'relay_deltas',arguments:past})).structuredContent;
 assert.equal(empty.deltas.length,0);assert.equal(empty.next_delta_seq,22);assert.equal(empty.delta_has_more,false);
}
test('local Node HTTP | five MCP page types match the previous byte rule on legacy and modern wires',t=>wireCheck(t,'node'));
test('workerd | five MCP page types match the previous byte rule on legacy and modern wires',t=>wireCheck(t,'workerd'));

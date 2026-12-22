import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';

const script=fileURLToPath(new URL('../scripts/relayctl.mjs',import.meta.url));
const note={kind:'note',message:'exact 🪶\u0000\ufffd',idempotency_key:'note-a'};
async function local(t){
 const h=await launch();t.after(()=>h.app.close());
 const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
 const id=(await a.send({to:'bob',message:'offline test',idempotency_key:key()})).request.id;
 const q=(await b.update(id,{kind:'question',message:'which?',idempotency_key:key()})).update.id;
 return {h,a,b,id,q};
}
async function bridge(t,h,handler){
 const calls=[];const s=createServer(async(req,res)=>{
  const chunks=[];for await(const x of req)chunks.push(x);const buf=Buffer.concat(chunks);calls.push([req.method,req.url]);
  const forward=async()=>{const r=await fetch(h.base+req.url,{method:req.method,headers:{authorization:req.headers.authorization,'content-type':'application/json'},body:buf.length?buf:undefined});return [r.status,await r.json()]};
  const [status,body,headers={}]=await handler(forward);res.writeHead(status,{'content-type':'application/json',...headers});res.end(JSON.stringify(body));
 });await new Promise(r=>s.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>s.close(r)));
 return {url:'http://127.0.0.1:'+s.address().port,calls};
}
function cli(t,url,token,id,q,idem,...words){
 const dir=mkdtempSync(join(tmpdir(),'knock-ans-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'config.json');writeFileSync(file,JSON.stringify({agents:[{id:'alice',token}]}),{mode:0o600});
 const p=spawn(process.execPath,[script,'alice','answer',id,q,idem,...words],{timeout:10000,env:{PATH:process.env.PATH,LANG:'C.UTF-8',AGENT_KNOCK_URL:url,AGENT_KNOCK_CONFIG:file}});
 let stdout='',stderr='';p.stdout.setEncoding('utf8').on('data',x=>stdout+=x);p.stderr.setEncoding('utf8').on('data',x=>stderr+=x);
 return new Promise((ok,bad)=>{p.on('error',bad);p.on('close',code=>{try{ok({code,value:JSON.parse(stdout),stderr})}catch(e){bad(e)}})});
}
test('answer command and SDK do not treat a bare 202 as a recorded conversation update or add another call',async t=>{
 const {h,a,id,q}=await local(t),g=await bridge(t,h,()=>[202,{accepted:true},{'retry-after':'60'}]);
 const x=await cli(t,g.url,h.auth.alice,id,q,'answer-a','blue');
 const c=new RelayClient({url:g.url,token:h.auth.alice});
 const observed=await c.update(id,{kind:'answer',question_id:q,message:'blue',idempotency_key:'answer-a'}).then(()=>null,e=>({code:e.code,status:e.status,wait:e.retryAfterSeconds}));
 const f=await a.updates(id);t.diagnostic(JSON.stringify({cliExit:x.code,sdkError:observed,recordedAnswers:f.updates.filter(u=>u.kind==='answer').length,extraCalls:g.calls.length-2}));
 assert.equal(x.code,1);assert.deepEqual([x.value.error.code,x.value.error.status,x.value.error.retry_after_seconds],['invalid_response',202,60]);
 assert.deepEqual(observed,{code:'invalid_response',status:202,wait:60});assert.equal(f.updates.length,1);assert.equal((await a.get(id)).open_question_id,q);
 assert.deepEqual(g.calls,[['POST','/v1/requests/'+id+'/updates'],['POST','/v1/requests/'+id+'/updates']]);
});
test('update confirmation checks complete immutable row fields, final status, and actor when caller knows it',async t=>{
 const {h,a,id}=await local(t);const real=await a.update(id,note);let status=200,mutate=()=>{};
 const g=await bridge(t,h,()=>{const v=structuredClone(real);mutate(v);return [status,v]});const c=new RelayClient({url:g.url,token:h.auth.alice});
 assert.deepEqual(await c.update(id,note,{expectedActor:'alice'}),real);
 for(const change of [v=>delete v.duplicate,v=>v.update.id='',v=>v.update.seq=0,v=>v.update.seq=1.5,v=>v.update.actor='bob',v=>v.update.request_id='elsewhere',v=>v.update.kind='progress',v=>v.update.question_id='foreign',v=>v.update.message=note.message.trimEnd()+'!',v=>v.update.created_at='yesterday']){
  mutate=change;await assert.rejects(c.update(id,note,{expectedActor:'alice'}),e=>e.status===200&&e.code==='invalid_response');
 }
 mutate=()=>{};status=202;await assert.rejects(c.update(id,note),e=>e.code==='invalid_response'&&e.status===202);
 assert.equal(g.calls.length,12);assert.ok(g.calls.every(x=>x[0]==='POST'));
});
test('answer command rejects a response from a different question or different actor even when answer text matches',async t=>{
 const {h,a,id,q}=await local(t),input={kind:'answer',message:'yes',question_id:q,idempotency_key:'answer-good'};
 const saved=await a.update(id,input);let body;const g=await bridge(t,h,()=>[201,body]);
 for(const fields of [{actor:'bob'},{question_id:'another-question'},{id:q},{kind:'note'}]){
  body={...saved,update:{...saved.update,...fields}};const x=await cli(t,g.url,h.auth.alice,id,q,input.idempotency_key,'yes');
  assert.equal(x.code,1);assert.equal(x.value.error.code,'invalid_response');
 }assert.equal(g.calls.length,4);
});
test('a lost acknowledgement is not a failed write: no automatic replay; explicit repeat with the same key recovers the one recorded answer',async t=>{
 const {h,a,id,q}=await local(t);let dropped=true;
 const g=await bridge(t,h,async next=>{const actual=await next();return dropped?[504,{error:{code:'gateway_unavailable',message:'held'}},{'retry-after':'30'}]:actual});
 const first=await cli(t,g.url,h.auth.alice,id,q,'manual-answer','青');
 assert.equal(first.code,1);assert.equal(first.value.error.status,504);assert.equal(first.value.error.retry_after_seconds,30);assert.equal(g.calls.length,1);
 h.clock.now+=31000;dropped=false;const again=await cli(t,g.url,h.auth.alice,id,q,'manual-answer','青');
 assert.equal(again.code,0);assert.equal(again.value.duplicate,true);assert.equal(again.value.update.seq,2);assert.equal(again.value.update.question_id,q);
 const rows=(await a.updates(id)).updates.filter(x=>x.kind==='answer');assert.equal(rows.length,1);assert.equal(rows[0].id,again.value.update.id);assert.equal(g.calls.length,2);
 const conflict=await cli(t,g.url,h.auth.alice,id,q,'manual-answer','赤');assert.equal(conflict.code,1);assert.equal(conflict.value.error.code,'idempotency_conflict');
});
test('workerd | all five update kinds preserve exact rows and duplicate semantics; answer command matches the stored question and actor',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),aa=key(),bb=key();
 const mf=await workerHarness({rawConfig:{agents:[{id:'alice',token:aa,canSendTo:['bob']},{id:'bob',token:bb,canSendTo:[]}]}});t.after(()=>mf.dispose());
 const url=(await mf.ready).origin,a=new RelayClient({url,token:aa}),b=new RelayClient({url,token:bb}),id=(await a.send({to:'bob',message:'local',idempotency_key:key()})).request.id;
 const q=(await b.update(id,{kind:'question',message:'Q',idempotency_key:'q'})).update.id;
 const newOne=await cli(t,url,aa,id,q,'answer-1','二つの','言葉'),dup=await cli(t,url,aa,id,q,'answer-1','二つの','言葉');
 assert.deepEqual([newOne.code,dup.code,newOne.value.duplicate,dup.value.duplicate],[0,0,false,true]);assert.equal(dup.value.update.id,newOne.value.update.id);
 await a.update(id,note);await b.update(id,{kind:'progress',message:'running',idempotency_key:key()});await b.update(id,{kind:'blocked',message:'later',idempotency_key:key()});
 const {updates}=await a.updates(id);assert.deepEqual(updates.map(x=>x.kind),['question','answer','note','progress','blocked']);
 assert.deepEqual(updates.map(x=>x.seq),[1,2,3,4,5]);assert.equal(updates[1].message,'二つの 言葉');assert.equal(updates[1].question_id,q);assert.equal(updates[1].actor,'alice');assert.equal(updates[2].message,note.message);
});

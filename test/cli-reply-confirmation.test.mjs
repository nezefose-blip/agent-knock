import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
const exec=promisify(execFile),cli=fileURLToPath(new URL('../scripts/relayctl.mjs',import.meta.url));
async function fixture(t,alter){
  const h=await launch();t.after(()=>h.app.close());const a=new RelayClient({url:h.base,token:h.auth.alice});
  const id=(await a.send({to:'bob',message:'synthetic handoff',idempotency_key:key()})).request.id;
  const dir=mkdtempSync(join(tmpdir(),'knock-cli-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config=join(dir,'fixture.json');writeFileSync(config,JSON.stringify({agents:[{id:'bob',token:h.auth.bob}]}),{mode:0o600});
  const visits=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const data=Buffer.concat(chunks);
    visits.push(req.method);
    const forward=async()=>{const r=await fetch(h.base+req.url,{method:req.method,headers:{authorization:'Bearer '+h.auth.bob,'content-type':'application/json'},body:data.length?data:undefined});return {status:r.status,body:Buffer.from(await r.arrayBuffer())}};
    const out=await alter(req.method,forward,id);res.writeHead(out.status,{'content-type':'application/json',...out.headers});res.end(out.body);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port,client=new RelayClient({url:base,token:h.auth.bob});
  return {client,id,a,visits,run:text=>cliReply(base,config,id,text)};
}
async function cliReply(base,config,id,text){
  const env={PATH:process.env.PATH,LANG:'C.UTF-8',AGENT_KNOCK_CONFIG:config,AGENT_KNOCK_URL:base};
  let proc,code=0;try{proc=await exec(process.execPath,[cli,'bob','reply',id,text],{env,timeout:15000,maxBuffer:2*1024*1024})}catch(e){proc=e;code=e.code}
  const value=JSON.parse(proc.stdout);return {code,value,stderr:proc.stderr};

}
test('actual CLI refuses a 2xx acknowledgement without a receipt when the independent read is still pending',async t=>{
 const f=await fixture(t,(m,forward)=>m==='POST'?{status:202,body:'{"accepted":true}'}:forward());
 const {code,value}=await f.run('answer');
 assert.equal(code,1);assert.equal(value.error.code,'invalid_response');assert.deepEqual(f.visits,['POST','GET']);
 assert.equal((await f.a.get(f.id)).state,'pending');
});
test('actual CLI confirms a committed write after a lost acknowledgement via ONE read, never a second POST',async t=>{
 const f=await fixture(t,async(m,forward)=>{const r=await forward();return m==='POST'?{status:502,body:'{"error":{"code":"response_lost"}}'}:r});
 const x=await f.run('実測🌸');
 assert.equal(x.code,0);assert.equal(x.value.confirmation,'ledger_readback');assert.equal(x.value.duplicate,null);
 assert.equal(x.value.request.result,'実測🌸');assert.equal(x.value.request.receipt_id,(await f.a.get(f.id)).receipt_id);
 assert.deepEqual(f.visits,['POST','GET']);
});
test('actual CLI exposes the original write and the separate readback wait without scheduling or replaying either',async t=>{
 const f=await fixture(t,(m)=>m==='POST'?{status:502,body:'{"error":{"code":"write_unknown"}}'}:{status:429,headers:{'retry-after':'75'},body:'{}'});
 const x=await f.run('uncertain');
 assert.equal(x.code,1);assert.equal(x.value.error.code,'reply_confirmation_deferred');assert.equal(x.value.error.status,429);assert.equal(x.value.error.retry_after_seconds,75);
 assert.equal(x.value.error.reply_error.status,502);assert.equal(x.value.error.reply_error.code,'write_unknown');
 assert.deepEqual(f.visits,['POST','GET']);assert.equal((await f.a.get(f.id)).receipt_id,null);
});
test('a gateway wait on the original CLI POST forbids immediate verification; structured error and requested delay survive',async t=>{
 const f=await fixture(t,()=>({status:503,body:'{"error":{"code":"busy"}}',headers:{'retry-after':'120'}}));
 const x=await f.run('wait');assert.equal(x.code,1);assert.equal(x.value.error.code,'busy');assert.equal(x.value.error.status,503);
 assert.equal(x.value.error.retry_after_seconds,120);assert.deepEqual(f.visits,['POST']);
});
test('CLI prints the full matching original receipt, duplicate receipt and long exact body on pipes, including a genuine U+FFFD',async t=>{
 const f=await fixture(t,async(m,forward)=>{const r=await forward();return {...r,body:Buffer.concat([Buffer.from([239,187,191]),r.body])}});
 const text=('銀🌸\uFFFD').repeat(6000);
 const first=await f.run(text),second=await f.run(text);
 assert.equal(first.code,0);assert.equal(first.value.request.result,text);assert.equal(first.value.duplicate,false);assert.equal(second.value.duplicate,true);
 assert.equal(first.value.request.receipt_id,second.value.request.receipt_id);assert.deepEqual(f.visits,['POST','POST']);
});
test('SDK refuses invalid UTF-8 in otherwise parseable receipt JSON; one independently intact exact read may still confirm it',async t=>{
 const text='前\uFFFD後',char=Buffer.from('\uFFFD');let readIntact=false;
 const f=await fixture(t,async(m,forward)=>{
   const r=await forward();if(m==='GET'&&readIntact)return r;
   const at=r.body.indexOf(char);assert.ok(at>=0);return {...r,body:Buffer.concat([r.body.subarray(0,at),Buffer.of(255),r.body.subarray(at+char.length)])};
 });
 await assert.rejects(f.client.reply(f.id,text),e=>e.code==='invalid_response');assert.deepEqual(f.visits,['POST','GET']);
 assert.equal((await f.a.get(f.id)).result,text);readIntact=true;f.visits.length=0;
 const out=await f.client.reply(f.id,text);assert.equal(out.confirmation,'ledger_readback');assert.equal(out.request.result,text);
 assert.deepEqual(f.visits,['POST','GET']);
});
test('CLI distinguishes legitimately stored late evidence from completed delivery, and refuses a conflicting result',async t=>{
 const f=await fixture(t,(_m,forward)=>forward());await f.a.cancel(f.id);
 const late=await f.run('late evidence');assert.equal(late.code,2);assert.equal(late.value.late,true);assert.equal(late.value.request.state,'cancelled');
 assert.equal(late.value.request.receipt_id,null);assert.equal(late.value.request.late_result.result,'late evidence');
 const dup=await f.run('late evidence');assert.equal(dup.code,2);assert.equal(dup.value.duplicate,true);
 const conflict=await f.run('other text');assert.equal(conflict.code,1);assert.equal(conflict.value.error.code,'reply_conflict');assert.equal(conflict.value.error.status,409);
 assert.deepEqual(f.visits,['POST','POST','POST']);assert.equal((await f.a.get(f.id)).result,null);
});
test('workerd | real CLI reports complete receipt, duplicate and late-only against the local Durable Object',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),ta=key(),tb=key();
 const mf=await workerHarness({rawConfig:{agents:[{id:'alice',token:ta,canSendTo:['bob']},{id:'bob',token:tb,canSendTo:[]}]}});t.after(()=>mf.dispose());
 const base=(await mf.ready).origin,a=new RelayClient({url:base,token:ta});
 const dir=mkdtempSync(join(tmpdir(),'knock-workerd-cli-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const cfg=join(dir,'fixture.json');writeFileSync(cfg,JSON.stringify({agents:[{id:'bob',token:tb}]}),{mode:0o600});
 const send=async()=>(await a.send({to:'bob',message:'fixture',idempotency_key:key()})).request.id;
 const id=await send(),x=await cliReply(base,cfg,id,'本当に完了'),dup=await cliReply(base,cfg,id,'本当に完了');
 assert.equal(x.code,0);assert.equal(x.value.request.receipt_id,(await a.get(id)).receipt_id);assert.equal(dup.value.duplicate,true);
 const lateId=await send();await a.cancel(lateId);const y=await cliReply(base,cfg,lateId,'late');assert.equal(y.code,2);assert.equal(y.value.request.receipt_id,null);assert.equal(y.value.late,true);
});

test('CLI identifies cancelled evidence after a lost commit response, without calling it a completion or replaying the POST',async t=>{
 const f=await fixture(t,async(method,forward)=>{
   const r=await forward();return method==='POST'?{status:502,body:'{"error":{"code":"ack_lost"}}'}:r;
 });
 await f.a.cancel(f.id);
 const x=await f.run('cancelled reply 🌸');
 assert.equal(x.code,2);assert.equal(x.value.late,true);assert.equal(x.value.confirmation,'ledger_readback');
 assert.equal(x.value.duplicate,null);assert.equal(x.value.request.state,'cancelled');
 assert.equal(x.value.request.completed_at,null);assert.equal(x.value.request.receipt_id,null);
 assert.equal(x.value.request.late_result.result,'cancelled reply 🌸');assert.deepEqual(f.visits,['POST','GET']);
 // Re-reading an already matching row proves only its presence, not who did
 // the write. Even on explicit re-run, the SDK does not replay the POST.
 const y=await f.run('cancelled reply 🌸');assert.equal(y.code,2);assert.equal(y.value.duplicate,null);
 assert.equal((await f.a.get(f.id)).late_result.recorded_at,x.value.request.late_result.recorded_at);
});

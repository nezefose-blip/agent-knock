import {step} from './peer.mjs';
import {existsSync} from 'node:fs';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {createWorkerHarness} from '../test/worker-harness.mjs';
import {RelayClient} from '../src/client.mjs';
import {key,signingSecret} from '../test/helpers.mjs';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
const cwd=resolve(process.argv[2]);
if(existsSync(cwd+'/.git'))assert.equal(execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim(),'bd3e36081aa1ff5372550ea0bdf223e829e7b730');
execFileSync('sha256sum',['-c',resolve('muse/upstream.sha256')],{cwd});
const script=execFileSync('./node_modules/.bin/esbuild',['--bundle','--format=esm','--external:node:*','--external:cloudflare:*'],{cwd,encoding:'utf8',maxBuffer:8e6,input:`
import worker,{Inbox as Base} from './src/index.ts';
export class Inbox extends Base{
 seed(){this.device={};this.pairing='fixture';this.queue=this.deliveryQueue();this.queue.registerSideChat('relay','fixture-chat','fixture-vm');}
 age(){this.ctx.storage.sql.exec('UPDATE events SET createdAt=createdAt-3601000');}
 async alarm(){}
}
export default {async fetch(req,env,ctx){
 const path=new URL(req.url).pathname;
 if(path==='/seed'||path==='/age'){await env.INBOX.getByName('personal')[path.slice(1)]();return new Response('OK')}
 return worker.fetch(req,env,ctx)
}}`});
const hook=key(),admin=key(),token=key(),out=[];
const m=new Miniflare(convertV4MiniflareOptions({name:'isolated-muse',modules:true,script,compatibilityDate:'2026-12-16',compatibilityFlags:['nodejs_compat'],bindings:{HOOK_TOKEN:hook,MCP_ADMIN_TOKEN:admin,CREDENTIAL_ENCRYPTION_KEY:'af'.repeat(32)},durableObjects:{INBOX:{className:'Inbox',useSQLite:true}},outboundService:()=>new Response(null,{status:503}),cf:false,enableDevRegistry:false}));
const url='https://muse.example.com/v1/hooks/custom';
const a=createWorkerHarness({ageFixture:true,rawConfig:{sinkHosts:['muse.example.com'],agents:[{id:'alice',token,canSendTo:['bob']},{id:'bob',token:key(),notificationSink:{url,secret:signingSecret(),museKnockToken:hook,events:['relay.requested']}}]},outboundService:async req=>{
 const init={method:'POST',headers:Object.fromEntries(req.headers),body:await req.text()};
 const res=await m.dispatchFetch(url,init);const body=await res.text();out.push({init,status:res.status,body});return new Response(body,{status:res.status});
}});
try{
 const base=(await a.ready).origin,c=new RelayClient({url:base,token});
 const call=async path=>{const res=await m.dispatchFetch('https://muse.example.com/'+path);assert.equal(await res.text(),'OK')};
 await call('seed');
 const {request:r}=await c.send({to:'bob',message:'fixture',idempotency_key:key()});
 async function accepted(n){
 for(let i=0;i<100;i++){const d=(await c.get(r.id)).sink_notifications[0];if(d.state==='accepted'&&d.replay_epoch===n){assert.ok(d.upstream_receipt_id);return d}await new Promise(r=>setTimeout(r,50))}
 throw Error('intake failed '+out[0]?.status+' '+out[0]?.body?.slice(0,100))}
 const d=await accepted(0),id=d.upstream_receipt_id;
 assert.equal(out[0].status,202);assert.deepEqual(JSON.parse(out[0].body),{id,state:'queued',duplicate:false});
 async function status(state){
 const res=await m.dispatchFetch('https://muse.example.com/mcp',{method:'POST',headers:{authorization:'Bearer '+admin,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_delivery_status',arguments:{id}}})});
 const data=(await res.json()).result.structuredContent;assert.equal(data.id,id);assert.equal(data.source,'custom');assert.equal(data.type,'relay_requested');assert.equal(data.state,state)}
 await status('queued');await call('age');await status('expired');
 const dup=await m.dispatchFetch(url,out[0].init);assert.equal(dup.status,200);assert.deepEqual(await dup.json(),{id,duplicate:true,state:'expired'});
 await fetch(base+'/v1/status',{headers:{authorization:'Bearer '+token,'x-fixture-age':'yes'}});
 await c.renotify(r.id,undefined,undefined,d.id,{receipt_id:id,state:'expired',key:'verified'});
 const fresh=await accepted(1);assert.notEqual(fresh.upstream_receipt_id,id);assert.equal(out[1].status,202);
 const peerToken=key(),p=createWorkerHarness({rawConfig:{routes:['review'],agents:[{id:'muse',token,canSendTo:['chatgpt']},{id:'chatgpt',token:peerToken}]}});
 try{
 const url=(await p.ready).origin, sender=new RelayClient({url,token}),peer=new RelayClient({url,token:peerToken});
 const {request}=await sender.send({to:'chatgpt',route:'review',message:'AgentKnock colour check',idempotency_key:key()});
 const {question_id}=await step(peer,request.id);assert.ok(question_id);
 await sender.update(request.id,{kind:'answer',message:'青',question_id,idempotency_key:key()});
 const {receipt_id}=await step(peer,request.id);assert.ok(receipt_id);assert.equal((await sender.get(request.id)).receipt_id,receipt_id);
 }finally{await p.dispose()}
 console.log('PASS bd3e36081aa1ff5372550ea0bdf223e829e7b730: 202 queued -> MCP expired -> 200 duplicate -> epoch 1 / 202 new UUID');
}finally{await Promise.all([m.dispose(),a.dispose()])}

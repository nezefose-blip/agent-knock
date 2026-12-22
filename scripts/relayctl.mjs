import { readFileSync } from 'node:fs';
import { RelayClient, readRelayJSON } from '../src/client.mjs';
import { randomUUID } from 'node:crypto';
const [agent,command,...args]=process.argv.slice(2);
const cfg=JSON.parse(readFileSync(process.env.AGENT_KNOCK_CONFIG??'config.json','utf8'));
const token=agent==='--operator'&&['subscription-attempts','subscription-renewals','subscription-ownership','pacing'].includes(command)?cfg.operatorToken:cfg.agents.find(a=>a.id===agent)?.token;
if(!token)throw Error('Unknown local agent');
const base=new URL(process.env.AGENT_KNOCK_URL??'http://127.0.0.1:8787');
if(base.protocol!=='https:'&&!(base.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(base.hostname)))throw Error('Use HTTPS except loopback');
if(base.username||base.password||base.search||base.hash)throw Error('Invalid base URL');
function reportFailure(e,fallback){
  const error={code:e.code??fallback,message:e.message};
  if(e.status!=null)error.status=e.status;
  if(e.retryAfterSeconds!=null)error.retry_after_seconds=e.retryAfterSeconds;
  if(e.replyError)error.reply_error=e.replyError;
  console.log(JSON.stringify({error},null,2));process.exitCode=1;
}
async function run(){
if(command==='send'||command==='send-route'){
  const routed=command==='send-route',to=args[0],route=routed?args[1]:undefined;
  const keyArg=args[routed?2:1],words=args.slice(routed?3:2);
  if(!to||(routed&&!route)||!keyArg||!words.length)throw Error(command+' <to> '+(routed?'<route> ':'')+'<idempotency-key|new> <message>');
  const idem=keyArg==='new'?randomUUID():keyArg;
  // Write the generated key *before* dispatch. A gateway can drop a response
  // after commit; generating another key would create another logical task.
  // Only the local random key is sent to stderr, never the message or token.
  if(keyArg==='new')await new Promise((ok,bad)=>process.stderr.write('AgentKnock idempotency_key='+idem+'\n',e=>e?bad(e):ok()));
  try{
    const out=await new RelayClient({url:base.origin,token}).send({to,message:words.join(' '),idempotency_key:idem,route},{expectedSender:agent});
    console.log(JSON.stringify(out,null,2));
  }catch(e){reportFailure(e,'send_error')}
  return;
}
if(command==='ack'||command==='cancel'){
  const [id]=args;if(!id||args.length!==1)throw Error(command+' <request-id>');
  try{
    const client=new RelayClient({url:base.origin,token});
    const out=command==='ack'?await client.acknowledge(id,{expectedActor:agent}):
      await client.cancel(id,undefined,{expectedActor:agent});
    console.log(JSON.stringify(out,null,2));
  }catch(e){reportFailure(e,command+'_error')}
  return;
}
if(command==='answer'){
  const [id,question_id,idempotency_key,...words]=args;
  if(!id||!question_id||!idempotency_key||!words.length)throw Error('answer <request-id> <question-id> <idempotency-key> <message>');
  try{
    const out=await new RelayClient({url:base.origin,token}).update(id,{kind:'answer',question_id,idempotency_key,message:words.join(' ')},{expectedActor:agent});
    console.log(JSON.stringify(out,null,2));
  }catch(e){reportFailure(e,'answer_error')}
  return;
}
if(command==='reply'){
  const [id,...words]=args;
  if(!id||!words.length)throw Error('reply <request-id> <result>');
  try{
    // Share the same receipt checks and one optional read as the SDK rather
    // than using any successful HTTP status as proof of a completed write.
    const out=await new RelayClient({url:base.origin,token}).reply(id,words.join(' '));
    console.log(JSON.stringify(out,null,2));
    if(out.late===true)process.exitCode=2; // evidence recorded, not a completed reply
  }catch(e){reportFailure(e,'reply_error')}
  return;
}
if(command==='doctor'){
  const result=await new RelayClient({url:base.href,token}).doctor();
  console.log(JSON.stringify(result,null,2));if(!result.ok)process.exitCode=1;return;
}
let path,method='GET',body;
switch(command){
  case 'renotify':path='/v1/requests/'+encodeURIComponent(args[0])+'/renotify';method='POST';if(args[1])body=args[1].startsWith('evt_')?{delivery_id:args[1]}:{event:args[1]};break;
  case 'get':path='/v1/requests/'+encodeURIComponent(args[0]);break;
  case 'trace':path='/v1/requests/'+encodeURIComponent(args[0])+'/trace?'+new URLSearchParams({limit:args[1]??20,...(args[2]?{after_id:args[2]}:{})});break;
  case 'replay-sink':path='/v1/requests/'+encodeURIComponent(args[0])+'/renotify';method='POST';body={delivery_id:args[1],replay:{receipt_id:args[2]==='none'?null:args[2],state:args[3],key:args[4]}};break;
  case 'updates':path='/v1/requests/'+encodeURIComponent(args[0])+'/updates?after_seq='+encodeURIComponent(args[1]??0);break;
  case 'wait':path='/v1/requests/'+encodeURIComponent(args[0])+'/wait?after_seq='+encodeURIComponent(args[1]??0)+'&timeout_ms='+encodeURIComponent(args[2]??45000)+'&delta_after_seq='+encodeURIComponent(args[3]??0);break;
  case 'pacing':if(agent!=='--operator'||args.length!==1)throw Error('Use --operator pacing <agent>');path='/v1/operator/pacing?'+new URLSearchParams({agent:args[0]});break;
  case 'subscription-attempts':case 'subscription-renewals':case 'subscription-ownership':if(agent!=='--operator')throw Error('Use --operator '+command);path='/v1/operator/'+command;break;
  case 'inbox':case 'history':path='/v1/'+command+'?'+new URLSearchParams({limit:args[0]??20,...(args[1]?{after_id:args[1]}:{})});break;
  case 'status':case 'peers':path='/v1/'+command;break;
  default:throw Error('Commands: send, send-route, answer, reply, ack, get, trace, cancel, renotify, replay-sink, inbox, history, peers, status, doctor, updates, wait, --operator subscription-attempts, --operator subscription-renewals, --operator pacing <agent>');
}
const r=await fetch(new URL(path,base),{method,redirect:'error',headers:{authorization:'Bearer '+token,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(60000)});
console.log(JSON.stringify(await readRelayJSON(r),null,2));if(!r.ok)process.exitCode=1;
}
await run();

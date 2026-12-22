// Small transport adapter, independent of any model provider or agent runtime.
import { randomUUID } from 'node:crypto';
import { MODERN_VERSION } from './mcp-wire.mjs';
import { VERSION } from './version.mjs';
import { retryAfter } from './retry-after.mjs';
function retrySeconds(value){
  if(value==null)return undefined;
  if(/^\d+$/.test(value)){const n=Number(value);return Number.isSafeInteger(n)?n:Number.MAX_SAFE_INTEGER}
  // HTTP-date (including asctime) is UTC regardless of the SDK user's
  // timezone; RFC850 years use a rolling 50-year window. Keep the original
  // unbounded numeric-seconds path above rather than clamping a valid wait.
  const ms=retryAfter(value,Date.now(),null);
  return ms===null?undefined:Math.ceil(ms/1000);
}
// Response.json() repairs broken UTF-8 with a replacement character. Normal
// JSON may itself contain that character; only the original well-formed bytes
// may serve as reply evidence. Keep fetch-compatible handling of a leading BOM.
const utf8=new TextDecoder('utf-8',{fatal:true});
export async function readRelayJSON(response){return JSON.parse(utf8.decode(await response.arrayBuffer()))}
// A gateway can return an explicit waiting period with a status other than
// 429/503. A bare 429 still signals pressure without an explicit duration.
export const serverWait=e=>e?.status===429||e?.retryAfterSeconds>0;
const completedReceipt=(r,id,text)=>r!=null&&r.id===id&&r.state==='completed'&&r.result===text&&typeof r.receipt_id==='string'&&
  /^receipt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(r.receipt_id);
// Closed tasks can contain immutable late evidence, but never a completed
// result or receipt. The GET has no write envelope or claim secret: require
// the concrete ledger row and cross-check its timestamp and lease generation.
// Observing this row cannot establish that THIS particular POST wrote it.
function isoMillis(s){
  if(typeof s!=='string')return NaN;
  const t=Date.parse(s);return Number.isFinite(t)&&new Date(t).toISOString()===s?t:NaN;
}
function recordedLate(r,id,text,claimToken){
  if(r?.id!==id||!['expired','cancelled'].includes(r.state)||r.receipt_id!==null||r.result!==null||r.completed_at!==null)return false;
  const l=r.late_result,w=r.work_lease;
  if(typeof text!=='string'||!l||l.result!==text||l.result_truncated===true||r.late_result_truncated===true||r.result_truncated===true)return false;
  const at=isoMillis(l.recorded_at),created=isoMillis(r.created_at),deadline=isoMillis(r.expires_at);
  if(!Number.isFinite(at)||!Number.isFinite(created)||!Number.isFinite(deadline)||deadline<created||at<created||
      (r.state==='expired'&&at<deadline))return false;
  return claimToken==null?l.generation===null&&w===null:
    typeof claimToken==='string'&&claimToken.length>0&&Number.isSafeInteger(l.generation)&&l.generation>0&&
    w?.active===false&&w.generation===l.generation;
}
function replyEvidence(out,id,text,claimToken){
  if(typeof out?.duplicate!=='boolean')return false;
  const r=out.request;
  return out.late===true?recordedLate(r,id,text,claimToken):
    (out.late===undefined||out.late===false)&&completedReceipt(r,id,text);
}
// A provisional gateway acknowledgement is not a durable request. Check the
// REST task's immutable routing and exact message, not the delivery status:
// a duplicate may legitimately refer to a now-completed/cancelled task.
const wireId=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
function sentRequest(out,{to,message,parent_id,route},expectedSender){
  const r=out?.request, parent=parent_id??null;
  return typeof out?.duplicate==='boolean'&&wireId(r?.id)&&wireId(r.sender)&&
    (expectedSender===undefined||r.sender===expectedSender)&&r.recipient===to&&r.message===message&&
    r.route===route&&r.parent_id===parent&&wireId(r.root_id)&&
    ['pending','acknowledged','completed','cancelled','expired'].includes(r.state)&&
    Array.isArray(r.path)&&Number.isSafeInteger(r.hops)&&r.hops>=1&&r.hops<=8&&r.path.length===r.hops+1&&
    r.path.every(wireId)&&new Set(r.path).size===r.path.length&&r.path.at(-2)===r.sender&&r.path.at(-1)===to&&
    (parent===null?r.root_id===r.id&&r.hops===1:
      r.hops>=2&&r.id!==parent&&r.id!==r.root_id&&(r.hops===2)===(r.root_id===parent));
}
// A gateway acknowledgement does not mean the clarification is in the
// conversation. The write response contains the request-local row, not an
// idempotency key or a delivery receipt. Do not replay or scan a private feed
// to resolve uncertainty here; the caller already owns the stable write key.
function storedUpdate(out,status,id,{kind,message,question_id},expectedActor){
  if((status!==200&&status!==201)||typeof out?.duplicate!=='boolean')return false;
  const u=out.update;
  return wireId(u?.id)&&u.request_id===id&&wireId(u.actor)&&
    (expectedActor===undefined||u.actor===expectedActor)&&
    ['question','answer','progress','blocked','note'].includes(kind)&&u.kind===kind&&
    typeof message==='string'&&u.message===message&&u.message_truncated!==true&&
    (kind==='answer'?wireId(question_id)&&u.question_id===question_id&&u.id!==question_id:u.question_id===null)&&
    Number.isSafeInteger(u.seq)&&u.seq>0&&Number.isFinite(isoMillis(u.created_at));
}
// Confirm the addressed lifecycle transition, not just gateway acceptance.
// These actions do not issue completion receipts or authorize side effects.
// An ambiguous response is left to the caller; no automatic read or replay.
function lifecycleRow(r,id,state,actorField,actor){
  return r?.id===id&&wireId(r.sender)&&wireId(r.recipient)&&
    (actor===undefined||r[actorField]===actor)&&r.state===state&&
    r.completed_at===null&&r.receipt_id===null;
}
function acknowledged(r,id,actor){
  return lifecycleRow(r,id,'acknowledged','recipient',actor)&&r.result===null&&
    Number.isFinite(isoMillis(r.acknowledged_at));
}
function cancelled(out,id,actor){
  // A child returns its request; a root returns the first page of its trace.
  // Closed children (including completed ones) keep their independent result.
  // affected_count need not be present on a repeated cancellation.
  const proves=r=>lifecycleRow(r,id,'cancelled','sender',actor);
  if(out?.request)return proves(out.request)&&wireId(out.request.parent_id)&&
    out.request.parent_id!==id&&wireId(out.request.root_id)&&out.request.root_id!==id;
  if(out?.root_id!==id||!Array.isArray(out.requests))return false;
  const root=out.requests.find(r=>r?.id===id)??(out.has_more===true?out.cancelled_target:null);
  return proves(root)&&root.parent_id===null&&root.hops===1;
}
export class RelayClientError extends Error {
  constructor(message,{status,code,retryAfterSeconds}={}){super(message);this.name='RelayClientError';this.status=status;this.code=code;this.retryAfterSeconds=retryAfterSeconds}
}
export class RelayClient {
  #token;#url;#timeout;
  constructor({url,token,timeoutMs=60000}){
    const u=new URL(url);
    if((u.protocol!=='https:'&&!(u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname)))||u.username||u.password||u.search||u.hash||u.pathname!=='/')throw Error('Provide an HTTPS origin (HTTP only for loopback), without credentials or path');
    if(typeof token!=='string'||! /^[A-Za-z0-9_-]{43,128}$/.test(token))throw Error('Provide an agent token');
    if(!Number.isFinite(timeoutMs)||timeoutMs<100||timeoutMs>60000)throw Error('Invalid timeout');
    this.#url=u;this.#token=token;this.#timeout=timeoutMs;
  }
  async #request(path,{method='GET',data,headers={},authenticated=true,timeoutMs=this.#timeout,validate}={}){
    let response;try{response=await fetch(new URL(path,this.#url),{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(timeoutMs),headers:{...headers,...(authenticated?{authorization:'Bearer '+this.#token}:{}),...(data!==undefined?{'content-type':'application/json'}:{})},body:data===undefined?undefined:JSON.stringify(data)})}
    catch{throw new RelayClientError('Transport failed or timed out; verify state before retrying',{code:'transport_error'})}
    const retryAfterSeconds=retrySeconds(response.headers.get('retry-after'));
    let result;try{result=await readRelayJSON(response)}catch{throw new RelayClientError('Server returned invalid UTF-8 or JSON',{status:response.status,code:'invalid_response',retryAfterSeconds})}
    if(!response.ok){throw new RelayClientError(result?.error?.message??('HTTP '+response.status),{status:response.status,code:result?.error?.data?.reason??result?.error?.code??'http_error',retryAfterSeconds})}
    if(validate&&!validate(result,response.status))throw new RelayClientError('Response does not confirm the requested outcome',{status:response.status,code:'invalid_response',retryAfterSeconds});
    return result;
  }
  health(){return this.#request('/health',{authenticated:false})}
  status(){return this.#request('/v1/status')}
  inbox(limit=20,after_id,{view='full'}={}){
    if(view!=='full'&&view!=='selection')throw new RangeError('Unknown inbox view');
    return this.#request('/v1/inbox?'+new URLSearchParams({limit,...(after_id?{after_id}:{}),...(view==='selection'?{view}:{})}));
  }
  history(limit=20,after_id){return this.#request('/v1/history?'+new URLSearchParams({limit,...(after_id?{after_id}:{})}))}
  peers(){return this.#request('/v1/peers')}
  send({to,message,idempotency_key,parent_id,parent_claim_token,route},{expectedSender}={}){
    const data={to,message,idempotency_key,parent_id,parent_claim_token,route};
    return this.#request('/v1/requests',{method:'POST',data,validate:out=>sentRequest(out,data,expectedSender)});
  }
  get(id){return this.#request('/v1/requests/'+encodeURIComponent(id))}
  trace(id,options={}){return this.#request('/v1/requests/'+encodeURIComponent(id)+'/trace?'+new URLSearchParams(Object.entries(options).filter(([,v])=>v!=null)))}
  cancel(id,claim_token,{expectedActor}={}){return this.#request('/v1/requests/'+encodeURIComponent(id)+'/cancel',{method:'POST',data:{claim_token},validate:(out,status)=>status===200&&cancelled(out,id,expectedActor)})}
  update(id,{kind,message,idempotency_key,question_id,claim_token},{expectedActor}={}){
    const data={kind,message,idempotency_key,question_id,claim_token};
    return this.#request('/v1/requests/'+encodeURIComponent(id)+'/updates',{method:'POST',data,validate:(out,status)=>storedUpdate(out,status,id,data,expectedActor)});
  }
  updates(id,after_seq=0,limit=64){return this.#request('/v1/requests/'+encodeURIComponent(id)+'/updates?'+new URLSearchParams({after_seq,limit}))}
  wait(id,after_seq=0,timeout_ms=5000,delta_after_seq=0){return this.#request('/v1/requests/'+encodeURIComponent(id)+'/wait?'+new URLSearchParams({after_seq,timeout_ms,delta_after_seq}))}
  delta(id,fragment,idempotency_key,claim_token){return this.#request('/v1/requests/'+encodeURIComponent(id)+'/deltas',{method:'POST',data:{fragment,idempotency_key,claim_token},timeoutMs:Math.min(this.#timeout,3000)})}
  deltas(id,after_seq=0,limit=64){return this.#request('/v1/requests/'+encodeURIComponent(id)+'/deltas?'+new URLSearchParams({after_seq,limit}))}
  renotify(id,claim_token,event,delivery_id,replay){return this.#request('/v1/requests/'+encodeURIComponent(id)+'/renotify',{method:'POST',data:{claim_token,event,delivery_id,replay}})}
  acknowledge(id,{expectedActor}={}){return this.#request('/v1/requests/'+encodeURIComponent(id)+'/acknowledge',{method:'POST',validate:(r,status)=>status===200&&acknowledged(r,id,expectedActor)&&r.work_lease===null})}
  claim(id,claim_key,ttl_seconds=300,{onlyIfReady}={}){
    return this.#request('/v1/requests/'+encodeURIComponent(id)+'/claim',{method:'POST',data:{claim_key,ttl_seconds,...(onlyIfReady===undefined?{}:{only_if_ready:onlyIfReady})}})
  }
  renew(id,claim_token,ttl_seconds=300,{view='full'}={}){
    if(view!=='lease'&&view!=='full')throw new RangeError('Unknown renewal view');
    return this.#request('/v1/requests/'+encodeURIComponent(id)+'/renew'+(view==='lease'?'?view=lease':''),{method:'POST',data:{claim_token,ttl_seconds},timeoutMs:Math.min(this.#timeout,5000)});
  }
  release(id,claim_token,{expectedActor}={}){
    return this.#request('/v1/requests/'+encodeURIComponent(id)+'/release',{method:'POST',data:{claim_token},validate:(out,status)=>{
      const r=out?.request,w=r?.work_lease;
      return status===200&&out?.released===true&&acknowledged(r,id,expectedActor)&&w?.active===false&&
        Number.isSafeInteger(w.generation)&&w.generation>0&&Number.isFinite(isoMillis(w.expires_at));
    }});
  }
  async reply(id,result,claim_token){
    try{return await this.#request('/v1/requests/'+encodeURIComponent(id)+'/reply',{method:'POST',data:{result,claim_token},validate:value=>replyEvidence(value,id,result,claim_token)})}
    catch(error){
      // A lost response is not a failed commit. Never replay the POST, bypass
      // an explicit backoff, or treat partial stream evidence as a receipt.
      const ambiguous=error.status==null&&error.code==='transport_error'||error.status===408||
        error.status>=500||error.status>=200&&error.status<300&&error.code==='invalid_response';
      if(ambiguous&&!serverWait(error)){
        try{
          const r=await this.get(id);
          if(completedReceipt(r,id,result))
            return {request:r,duplicate:null,confirmation:'ledger_readback'};
          if(recordedLate(r,id,result,claim_token))
            return {request:r,duplicate:null,confirmation:'ledger_readback',late:true};
        }catch(checkError){
          if(serverWait(checkError)){
            // This status belongs to verification, not to the original POST.
            // The caller may verify later but must not infer a failed write.
            const delayed=new RelayClientError('Reply outcome is unconfirmed; the server asked to defer verification',{
              status:checkError.status,code:'reply_confirmation_deferred',retryAfterSeconds:checkError.retryAfterSeconds});
            delayed.replyError={status:error.status,code:error.code};
            throw delayed;
          }
          // Other unsuccessful checks do not convert ambiguity into success.
        }
      }
      throw error;
    }
  }
  async rpc(method,params={},modern=true){
    const id=randomUUID(),headers={accept:'application/json, text/event-stream'};
    if(modern){params={...params,_meta:{'io.modelcontextprotocol/protocolVersion':MODERN_VERSION,'io.modelcontextprotocol/clientCapabilities':{},'io.modelcontextprotocol/clientInfo':{name:'AgentKnock client',version:VERSION}}};Object.assign(headers,{'mcp-protocol-version':MODERN_VERSION,'mcp-method':method});if(method==='tools/call')headers['mcp-name']=params.name}
    const value=await this.#request('/mcp',{method:'POST',data:{jsonrpc:'2.0',id,method,params},headers});
    if(value.id!==id||value.jsonrpc!=='2.0')throw new RelayClientError('Mismatched JSON-RPC response',{code:'invalid_response'});
    if(value.error)throw new RelayClientError(value.error.message,{code:value.error.code});
    if(!value.result)throw new RelayClientError('Missing JSON-RPC result',{code:'invalid_response'});
    if(value.result.isError)throw new RelayClientError('MCP tool returned an error',{code:'tool_error'});
    // Legacy MCP sends wait pages once as JSON text; normalize for this SDK.
    if(!modern&&method==='tools/call'&&value.result&&!value.result.isError&&!value.result.structuredContent&&value.result.content?.[0]?.type==='text')return {...value.result,structuredContent:JSON.parse(value.result.content[0].text)};
    return value.result;
  }
  async doctor(){
    const checks=[];let paused=false;
    async function check(name,fn){
      // Separate unattempted probes from observed failures. Do not poll or
      // schedule a future retry. This applies to this read-only run only.
      if(paused){checks.push({name,ok:false,skipped:true,code:'diagnostic_paused'});return}
      try{const data=await fn();checks.push({name,ok:true,...data})}
      catch(e){
        checks.push({name,ok:false,code:e.code??'error',...(e.status?{status:e.status}:{}),
          ...(e.retryAfterSeconds!=null?{retryAfterSeconds:e.retryAfterSeconds}:{})});
        paused=e.status===503||serverWait(e);
      }
    }
    await check('health',async()=>{const r=await this.health();if(!r.ok)throw Error('Not healthy');return {version:r.version}});
    await check('identity',async()=>{const s=await this.status();return {agent:s.agent,subscriptions:s.subscriptions,peers:s.peers}});
    await check('MCP legacy initialize',async()=>{const r=await this.rpc('initialize',{protocolVersion:'2025-11-25'},false);if(!r.capabilities?.tools||!r.capabilities?.events)throw Error('Missing capabilities');return {version:r.protocolVersion}});
    await check('MCP modern discovery',async()=>{const r=await this.rpc('server/discover');if(!r.supportedVersions?.includes(MODERN_VERSION)||r.resultType!=='complete'||!r.capabilities?.events)throw Error('Missing modern capabilities');return {versions:r.supportedVersions}});
    await check('tools and events',async()=>{const t=await this.rpc('tools/list'),e=await this.rpc('events/list');if(!t.tools?.some(t=>t.name==='relay_send')||!e.events?.some(e=>e.name==='relay.requested'))throw Error('Missing relay tool/event');return {tools:t.tools.length,events:e.events.map(e=>e.name)}});
    return {ok:checks.every(c=>c.ok),checks,note:'Read-only diagnostics; no remote webhook or real AI execution was triggered.'};
  }
}
// The inbox is not a grant. Only a coherent, newly acquired lease permits
// this helper to ENTER a handler. Renewal and long-running cooperative
// cancellation remain responsibilities of the handler/stream adapter.
function confirmedFreshGrant(lease,target){
  const r=lease?.request,w=r?.work_lease,t=Date.parse(lease?.expires_at);
  return lease?.duplicate===false&&typeof target.id==='string'&&typeof target.sender==='string'&&typeof target.recipient==='string'&&
    r?.id===target.id&&r.sender===target.sender&&r.recipient===target.recipient&&
    r.state==='acknowledged'&&r.open_question_id===null&&w?.active===true&&
    Number.isSafeInteger(lease.generation)&&lease.generation>0&&lease.generation===w.generation&&
    typeof lease.claim_token==='string'&&lease.claim_token.length>0&&lease.claim_token.length<=128&&
    Number.isFinite(t)&&t>Date.now()&&lease.expires_at===w.expires_at;
}
// Execute only the caller-supplied, explicitly authorized handler. Never interprets
// arbitrary request text as a shell command. Side effects still need independent deduplication.
export async function processOne(client,handler,{ttlSeconds=300,claimKey=randomUUID()}={}){
  if(typeof handler!=='function')throw Error('A trusted handler is required');
  // The inbox only selects candidates. The guarded claim still supplies the
  // full request before the handler runs. Older relays ignore this query.
  const inbox=await client.inbox(100,undefined,{view:'selection'});
  for(const request of inbox.requests){
    if(request.open_question_id||request.work_lease?.active||(!request.work_lease&&request.state!=='pending'))continue;
    let lease;try{lease=await client.claim(request.id,claimKey,ttlSeconds,{onlyIfReady:true})}
    catch(e){
      if(serverWait(e))throw e;
      if(e.status===409)continue;
      if(e.status===400&&e.code==='invalid_arguments'&&e.message==='Unexpected fields')
        throw new RelayClientError('Relay does not accept the automatic readiness guard; upgrade the relay before running this SDK',{status:400,code:'guard_unsupported'});
      throw e;
    }
    // A long-running handler can renew the lease; a lost lease must abort
    // additional external effects. The handler must implement that cancellation.
    // Replying idempotently cannot undo side effects already run twice. An
    // acknowledgement of an existing grant does not authorize a second run.
    if(lease?.duplicate===true)return null;
    if(!confirmedFreshGrant(lease,request))throw new RelayClientError('Claim response does not confirm a fresh runnable lease; handler not started',{code:'invalid_response'});
    const result=await handler(lease.request,{
      leaseExpiresAt:lease.expires_at,
      get:()=>client.get(request.id),
      recordLate:async result=>{
        const current=await client.get(request.id);
        if(!['expired','cancelled'].includes(current.state))throw new RelayClientError('Late evidence requires an expired or cancelled task',{code:'request_not_closed',status:409});
        return client.reply(request.id,result,lease.claim_token);
      },
      renew:(seconds,options)=>client.renew(request.id,lease.claim_token,seconds??ttlSeconds,options),
      noteChild:(id,message,idempotency_key)=>client.update(id,{kind:'note',message,idempotency_key,claim_token:lease.claim_token},{expectedActor:request.recipient}),
      answerChild:(id,question_id,message,idempotency_key)=>client.update(id,{kind:'answer',question_id,message,idempotency_key,claim_token:lease.claim_token},{expectedActor:request.recipient}),
      delegate:(to,message,idempotency_key)=>client.send({to,message,idempotency_key,parent_id:request.id,parent_claim_token:lease.claim_token}),
      update:(kind,message,idempotency_key)=>client.update(request.id,{kind,message,idempotency_key,claim_token:lease.claim_token},{expectedActor:request.recipient}),
      updates:(after=0)=>client.updates(request.id,after),
      wait:(after=0,timeout=5000,deltaAfter=0)=>client.wait(request.id,after,timeout,deltaAfter),
      delta:(fragment,idem)=>client.delta(request.id,fragment,idem,lease.claim_token),
      cancelChild:id=>client.cancel(id,lease.claim_token,{expectedActor:request.recipient})
    });
    return await client.reply(request.id,result,lease.claim_token);
  }
  return null;
}

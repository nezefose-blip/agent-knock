import { inspectWire, stampModern } from './mcp-wire.mjs';
import { VERSION } from './version.mjs';
import { authenticate, digest, equal } from './config.mjs';
import { rpc, callTool } from './mcp.mjs';
import { RelayError, requireThat, object, fields } from './errors.mjs';

const MAX_BODY=1048576;
// These RPCs return protocol metadata, a scope-filtered in-memory catalog or
// an empty heartbeat. If any begins touching the ledger, remove it here.
// Unrecognized methods and all tools/call (including lazy reads) default to armed.
const NO_LEDGER_POST = new Set(['initialize','ping','tools/list','events/list','server/discover']);
export function json(status,value){
  return Response.json(value,{status,headers:{'cache-control':'no-store','x-content-type-options':'nosniff'}});
}
async function body(req){
  requireThat((req.headers.get('content-type')??'').split(';')[0].trim().toLowerCase()==='application/json','unsupported_media_type','Expected application/json',415);
  let bytes=0;const chunks=[];
  if(req.body){
    const reader=req.body.getReader();
    try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;
      if(bytes>MAX_BODY){void reader.cancel();throw new RelayError('body_too_large','Request body too large',413)}chunks.push(value);
    }}finally{reader.releaseLock()}
  }
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks)))}catch{throw new RelayError('invalid_json','Invalid JSON')}
}
export function errorResponse(e){
  if(e instanceof RelayError){
    const out=json(e.status,{error:{code:e.code,message:e.message,...(e.status===429?{retry_after_seconds:e.retryAfterSeconds}:{})}});
    if(e.status===429)out.headers.set('retry-after',String(e.retryAfterSeconds));
    return out;
  }
  return json(500,{error:{code:'internal_error',message:'Internal error'}});
}
export function checkOrigin(req){
  const u=new URL(req.url),origin=req.headers.get('origin');
  if(origin!==null&&origin!==u.origin)throw new RelayError('origin_not_allowed','Cross-origin requests are not supported',403);
}
export function authenticateRequest(config,req){
  checkOrigin(req);
  const u=new URL(req.url);
  const capability=/^\/mcp\/([A-Za-z0-9_-]{43,128})$/.exec(u.pathname);
  const mcp=u.pathname==='/mcp'||!!capability;
  if(['/v1/operator/subscription-attempts','/v1/operator/subscription-renewals','/v1/operator/subscription-ownership','/v1/operator/pacing'].includes(u.pathname)){
    requireThat(req.method==='GET','forbidden','Operator diagnostics are read-only',403);
    const token=/^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(req.headers.get('authorization')??'')?.[1];
    requireThat(config.operatorFingerprint&&token&&equal(digest(token),config.operatorFingerprint),'unauthorized','Operator credential required',401);
    return {u,mcp:false,agent:{scope:'operator'}};
  }
  requireThat(mcp||u.pathname.startsWith('/v1/'),'not_found','Not found',404);
  if(capability&&req.headers.has('authorization'))throw new RelayError('invalid_auth','Use only one credential',400);
  const auth=capability?capability[1]:/^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.get('authorization')??'')?.[1];
  const agent=authenticate(config,auth,!!capability);
  requireThat(agent.scope!=='read'||(!mcp&&req.method==='GET'),'forbidden','Read-only tokens cannot write or use MCP',403);
  return {u,mcp,agent};
}
export function createHandler({store,post,assets=()=>null}){
  return async function handle(req,beforeLedgerPost){
    try{
      checkOrigin(req);
      const path=new URL(req.url).pathname;
      const asset=await assets(req,path);if(asset)return asset;
      if(req.method==='GET'&&path==='/health')return json(200,{ok:true,version:VERSION});
      const {u,mcp,agent}=authenticateRequest(store.cfg,req);
      if(agent.scope==='operator'&&u.pathname==='/v1/operator/pacing')return json(200,store.operatorPacing(u.searchParams.get('agent')));
      if(agent.scope==='operator')return json(200,u.pathname.endsWith('/subscription-ownership')?{subscriptions:store.subscriptionOwnership()}:u.pathname.endsWith('/subscription-renewals')?{renewals:store.subscriptionRenewals()}:{attempts:store.subscriptionAttempts()});
      const call=(name,args,leaseView=null)=>callTool(store,agent,name,args,req.signal,leaseView);
      if(mcp){
        if(req.method!=='POST')return new Response(null,{status:405,headers:{allow:'POST'}});
        const v=await body(req),wire=inspectWire(Object.fromEntries(req.headers),v);
        if(wire.response)return json(wire.status,wire.response);
        if(beforeLedgerPost&&!NO_LEDGER_POST.has(v?.method))await beforeLedgerPost();
        const out=await rpc(store,agent,v,post,wire.modern,req.signal);
        if(out?.error?.code===-32029){
          return Response.json(wire.modern?stampModern(out):out,{status:429,headers:{'cache-control':'no-store','retry-after':String(out.error.data.retry_after_seconds)}});
        }
        return out===null?new Response(null,{status:202}):json(wire.modern&&out.error?.code===-32601?404:200,wire.modern?stampModern(out):out);
      }
      if(req.method==='POST'&&beforeLedgerPost)await beforeLedgerPost();
      if(req.method==='POST'&&u.pathname==='/v1/requests'){
        const r=call('relay_send',await body(req));return json(r.duplicate?200:201,r);
      }
      if(req.method==='GET'&&['/v1/inbox','/v1/history','/v1/status','/v1/peers'].includes(u.pathname)){
        const name='relay_'+u.pathname.slice(4);
        // Only a single explicit REST-inbox opt-in changes the projection;
        // discovery, MCP limits, history and default interactive views do not.
        const view=name==='relay_inbox'&&u.searchParams.getAll('view').length===1&&u.searchParams.get('view')==='selection'?'selection':null;
        return json(200,call(name,['relay_inbox','relay_history'].includes(name)?{limit:Number(u.searchParams.get('limit')??20),...(u.searchParams.has('after_id')?{after_id:u.searchParams.get('after_id')}:{})}:{},view));
      }
      const match=/^\/v1\/requests\/([a-zA-Z0-9_-]+)(?:\/(acknowledge|renotify|reply|trace|cancel|claim|renew|release|updates|wait|deltas))?$/.exec(u.pathname);
      if(match){
        const [,id,action]=match;
        if(req.method==='GET'){
          if(!action)return json(200,call('relay_get',{id}));
          if(action==='trace')return json(200,call('relay_trace',{id,after_id:u.searchParams.get('after_id')??undefined,limit:Number(u.searchParams.get('limit')??20)}));
          if(action==='updates')return json(200,call('relay_updates',{id,after_seq:Number(u.searchParams.get('after_seq')??0),limit:Number(u.searchParams.get('limit')??64)}));
          if(action==='wait')return json(200,await call('relay_wait',{id,after_seq:Number(u.searchParams.get('after_seq')??0),delta_after_seq:Number(u.searchParams.get('delta_after_seq')??0),timeout_ms:Number(u.searchParams.get('timeout_ms')??5000)}));
          if(action==='deltas')return json(200,call('relay_deltas',{id,after_seq:Number(u.searchParams.get('after_seq')??0),limit:Number(u.searchParams.get('limit')??64)}));
        }
        if(req.method==='POST'&&action){
          if(action==='renotify'){const input=req.headers.has('content-type')?await body(req):{};fields(input,['claim_token','event','delivery_id','replay']);requireThat(input.delivery_id===undefined||input.event===undefined,'invalid_arguments','Use event or delivery_id, not both');requireThat(input.replay===undefined||input.delivery_id!==undefined,'invalid_arguments','Replay requires delivery_id');return json(200,store.renotifyMissing(agent,id,input.claim_token,input.event,input.delivery_id,input.replay));}
          if(action==='acknowledge')return json(200,call('relay_acknowledge',{id}));
          const v=action==='cancel'&&!req.headers.has('content-type')?{}:await body(req);
          requireThat(object(v)&&!('id'in v),'invalid_arguments','Invalid body');
          const name={updates:'relay_update',deltas:'relay_delta',claim:'relay_claim',renew:'relay_renew',release:'relay_release',reply:'relay_reply',cancel:'relay_cancel'}[action];
          if(name){
            // Older servers ignore this opt-in query and safely return their full
            // renewal. The default REST response stays unchanged.
            const leaseView=action==='renew'&&u.searchParams.getAll('view').length===1&&u.searchParams.get('view')==='lease'?'lease':null;
            const result=call(name,{...v,id},leaseView);
            return json(['updates','deltas'].includes(action)&&!result.duplicate?201:200,result);
          }
        }
      }
      throw new RelayError('not_found','Not found',404);
    }catch(e){
      return errorResponse(e);
    }
  };
}

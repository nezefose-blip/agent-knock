import { randomUUID, createHash } from 'node:crypto';
import { processOne, RelayClientError, serverWait } from './client.mjs';
import { RESULT_LIMIT } from './conversation.mjs';

function nextFrame(iterator, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => iterator.next()).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const transient=e=>e.code==='transport_error'||e.status===408||e.status===429||e.status>=500;
const backoffMs=e=>Math.max(1000,(e.retryAfterSeconds||5)*1000);
const fenced=e=>e.status===401||e.status===403||['claim_required','request_closed','claim_not_found'].includes(e.code);

/** Runner must stop new external effects on signal abort. With a confirmed
 * expired/cancelled task, only read already-dispatched runtime output until
 * explicit done + clean EOF, or the bounded collection deadline. */
export async function processStreamOnce(client, runner, {
  ttlSeconds = 300, maxRunMs = 900000, claimKey = randomUUID()
} = {}) {
  if (typeof runner !== 'function') throw new TypeError('Trusted runtime runner required');
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 900) throw new RangeError('Invalid lease TTL');
  if (!Number.isInteger(maxRunMs) || maxRunMs < 100 || maxRunMs > 3600000) throw new RangeError('Invalid runtime deadline');
  return processOne(client, async (request, context) => {
    const effects = new AbortController(), collector=new AbortController(), runtimeLimit=AbortSignal.timeout(maxRunMs);
    const signal=AbortSignal.any([effects.signal,runtimeLimit]), readSignal=AbortSignal.any([collector.signal,runtimeLimit]);
    let heartbeat=null,stopping=null,iterator,done=false,result='',bytes=0,updates=0,late=false;
    let pending='',deltaIndex=0,flushTimer=null,flushChain=Promise.resolve(),flushError,deltaBudgetSpent=false,progressBudgetSpent=false,reportPauseUntil=0;
    const original={id:request.id,sender:request.sender,recipient:request.recipient,generation:request.work_lease.generation,expires:request.expires_at};
    let authorityLost=false,renewNotBefore=0;
    const unconfirmed=()=>new RelayClientError('Lease renewal is not confirmed for this running task',{code:'lease_unconfirmed'});
    let leaseDeadline=Date.parse(context.leaseExpiresAt),nextRenew=Date.now()+Math.floor(ttlSeconds*1000/3);

    // On loss of authority, stop external work immediately. Only a confirmed
    // terminal closure permits collecting an already-running runtime's output.
    const stop=(error,mayRead=true)=>{
      if(stopping)return stopping;
      authorityLost=true;effects.abort(error);
      stopping=(async()=>{
      if(mayRead&&!serverWait(error)&&Date.now()>=renewNotBefore&&error?.status!==401&&error?.status!==403)try{
        const r=await context.get();
        if(r?.id===original.id&&r.sender===original.sender&&r.recipient===original.recipient&&['expired','cancelled'].includes(r.state)){
          late=true;deltaBudgetSpent=true;return;
        }
      }catch{}
      flushError??=error;collector.abort(error);
      })();return stopping;
    };
    const expiryStop=()=>stop(new Error('Work lease expired'),!heartbeat);
    async function persist(fragment,idem){
      if(deltaBudgetSpent||authorityLost||late||readSignal.aborted)return;
      if(Date.now()>=leaseDeadline){await expiryStop();return}
      // Stable key for all attempts: a lost successful response cannot duplicate text.
      for(let attempt=0;attempt<3;attempt++){
        if(authorityLost||readSignal.aborted)return;
        if(Date.now()>=leaseDeadline){await expiryStop();return}
        try{await context.delta(fragment,idem);return}
        catch(e){
          // A wait header never turns lost authority into an optional-preview error.
          if(fenced(e)){await stop(e);return}
          if(e.code==='delta_limit'||serverWait(e)){deltaBudgetSpent=true;return}
          if(!transient(e)||attempt===2||Date.now()+400>=leaseDeadline){deltaBudgetSpent=true;return}
          await pause(150*(attempt+1));
        }
      }
    }
    const flush=()=>{
      clearTimeout(flushTimer);flushTimer=null;
      if(deltaBudgetSpent||authorityLost||late){pending='';return flushChain}
      if(!pending)return flushChain;
      const text=pending;pending='';
      const chunks=[];let chunk='',size=0;
      for(const ch of text){const n=Buffer.byteLength(ch,'utf8');if(size+n>1024){chunks.push(chunk);chunk='';size=0}chunk+=ch;size+=n}if(chunk)chunks.push(chunk);
      for(const fragment of chunks){
        const idem=createHash('sha256').update(claimKey+'-delta-'+(++deltaIndex)).digest('hex');
        flushChain=flushChain.then(()=>persist(fragment,idem));
      }
      return flushChain;
    };
    const interval=setInterval(()=>{
      if(readSignal.aborted||authorityLost)return;
      if(Date.now()>=leaseDeadline){void expiryStop();return;}
      if(heartbeat||Date.now()<nextRenew)return;
      heartbeat=context.renew(ttlSeconds,{view:'lease'})
        .then(r=>{
          if(authorityLost||readSignal.aborted)return;
          const now=Date.now(),task=r?.request,w=task?.work_lease,expires=typeof r?.expires_at==='string'?Date.parse(r.expires_at):NaN;
          if(now>=leaseDeadline||task?.id!==original.id||task.sender!==original.sender||task.recipient!==original.recipient||
             task.state!=='acknowledged'||r.generation!==original.generation||w?.active!==true||w.generation!==original.generation||
             w.expires_at!==r.expires_at||!Number.isFinite(expires)||expires<=now||expires<leaseDeadline||
             (original.expires!=null&&(task.expires_at!==original.expires||!(expires<=Date.parse(original.expires)))))
            return stop(unconfirmed(),false);
          leaseDeadline=expires;nextRenew=now+Math.floor(ttlSeconds*1000/3);
        })
        .catch(e=>{
          if(authorityLost)return;
          if(serverWait(e))renewNotBefore=Date.now()+backoffMs(e);
          if(e.code==='invalid_response'&&!serverWait(e))return stop(unconfirmed(),false);
          if(fenced(e)||Date.now()>=leaseDeadline)return stop(e);
          nextRenew=serverWait(e)?renewNotBefore:Date.now()+1000;
        })
        .finally(()=>{heartbeat=null});
    },1000);
    const append=fragment=>{
      if(typeof fragment!=='string'||!fragment.isWellFormed())throw new TypeError('Stream delta must be text');
      bytes+=Buffer.byteLength(fragment,'utf8');
      if(bytes>RESULT_LIMIT)throw new RangeError('Stream result exceeds 128 KiB');
      result+=fragment;
      if(late||deltaBudgetSpent)return;
      pending+=fragment;
      if(Buffer.byteLength(pending,'utf8')>=1024)flush();
      else if(pending&&!flushTimer)flushTimer=setTimeout(flush,200);
    };
    const report=(kind,message)=>context.update(kind,message,createHash('sha256').update(claimKey+'-'+(++updates)).digest('hex'));
    try{
      const stream=runner(request,{...context,signal});
      iterator=stream?.[Symbol.asyncIterator]?.();
      if(!iterator)throw new TypeError('Runner must return an async iterable');
      while(true){
        const next=await nextFrame(iterator,readSignal);
        if(!authorityLost&&Date.now()>=leaseDeadline)await expiryStop();
        if(stopping)await stopping;readSignal.throwIfAborted();
        if(next.done)break;
        const frame=next.value;
        if(done||!frame||typeof frame!=='object')throw new Error('Invalid or post-terminal stream frame');
        switch(frame.type){
          case 'delta':append(frame.text);break;
          case 'progress':
          case 'blocked':
            if(authorityLost||late||Date.now()<reportPauseUntil||frame.type==='progress'&&progressBudgetSpent)break;
            try{await report(frame.type,frame.message)}
            catch(e){if(fenced(e))await stop(e);else if(serverWait(e))reportPauseUntil=Date.now()+backoffMs(e);else if(e.code==='update_limit'&&frame.type==='progress')progressBudgetSpent=true}
            break;
          case 'done':done=true;break;
          default:throw new Error('Unknown runtime stream frame');
        }
      }
      if(!done||!result.trim())throw new Error('Stream ended without a nonempty terminal result');
      await flush();if(heartbeat)await heartbeat;
      if(!authorityLost&&Date.now()>=leaseDeadline)await expiryStop();
      if(stopping)await stopping;
      if(flushError)throw flushError;
      readSignal.throwIfAborted();
      // processOne sends the exact result with the original token. A ledger
      // closure makes that write late evidence, never a successful receipt.
      return result;
    }catch(error){
      effects.abort(error);
      if(!flushError&&!late)await flush();
      if(!authorityLost&&!late&&Date.now()>=reportPauseUntil&&Date.now()<leaseDeadline)try{await report('blocked','Runtime stream did not complete; verify state before retrying.')}catch{}
      throw error;
    }finally{
      clearInterval(interval);clearTimeout(flushTimer);
      if(heartbeat)await heartbeat;
      effects.abort();
      if(iterator?.return)Promise.resolve().then(()=>iterator.return()).catch(()=>{});
    }
  },{ttlSeconds,claimKey});
}

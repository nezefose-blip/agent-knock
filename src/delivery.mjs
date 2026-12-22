import { signedHeaders } from './webhook.mjs';

import {retryAfter} from './retry-after.mjs';
export {retryAfter};
export async function drainLane(store,post,channel,budget=channel==='sink'?2:20,workers=channel==='sink'?2:4,shouldStop=()=>false){
  store.cleanupDeltas();
  let attempts=0,scanned=0;
  let claimed=0,localFailure=false;
  async function send(){
    while(!localFailure&&!shouldStop()&&claimed<budget&&scanned++<512){
      const job=store.claim(channel);if(!job)return;if(job.skipped)continue;
      claimed++;
      attempts++;
      let outcome;
      try{
        const now=store.now(),sub=job.sub;
        const headers=signedHeaders(sub.secret,job.id,job.payload,sub.id,now);
        if(sub.previous_secret&&sub.rotate_until>now)headers['webhook-signature']+=' '+signedHeaders(sub.previous_secret,job.id,job.payload,sub.id,now)['webhook-signature'];
        if(sub.museKnockToken){
          headers.authorization='Bearer '+sub.museKnockToken;
          headers['idempotency-key']=job.id+(job.replay_epoch?'-r'+job.replay_epoch:'');
          headers['x-event-type']=job.name.replaceAll('.','_')+(job.name==='relay.updated'?'_'+JSON.parse(job.payload).data.kind:'');
        }
        // A delivered notification needs only an HTTP acknowledgment. A direct
        // Muse sink can provide an optional receipt; losing its body after a
        // successful status does not make it safe to repeat the POST.
        const r=await post(sub.url,headers,job.payload,job.channel,sub.museKnockToken?'receipt':'status');
        const status=r.status,accepted=status>=200&&status<300;
        let receiptId;
        if(accepted&&sub.museKnockToken){
          try{
            const data=JSON.parse(r.body);
            const id=data?.id;
            if(!['queued','sending','sent','unknown','suppressed','expired'].includes(data.state)||
              !((status===202&&data.duplicate===false)||(status===200&&data.duplicate===true)))throw Error('Invalid custom receipt');
            if(typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)&&!sub.museKnockToken.includes(id)&&!sub.secret.includes(id))receiptId=id;
          }catch{}
        }
        const retry=status>=300&&status<400||status===408||status===429||status>=500;
        outcome={accepted,status,receiptId,error:accepted?null:'http_'+status,retry,retryAfterMs:retry?retryAfter(r.retryAfter,store.now()):0};
      }catch{outcome={accepted:false,error:'transport_error',retry:true}}
      // Persistence can fail after an upstream success. Preserve the claimed
      // row for existing lease recovery; do not invent a new transport result.
      store.finish(job,outcome);
    }
  }
  // Don't release this lane (or close its ledger) while a sibling POST is
  // outstanding. Once a local failure is discovered, start no further jobs.
  const results=await Promise.allSettled(Array.from({length:workers},async()=>{
    try{await send()}catch(e){localFailure=true;throw e}
  }));
  const failed=results.find(r=>r.status==='rejected');if(failed)throw failed.reason;
  return attempts;
}
export async function drain(store,post,max=20){return (await Promise.all([drainLane(store,post,'mcp',max),drainLane(store,post,'sink',Math.min(max,2))])).reduce((a,b)=>a+b,0)}

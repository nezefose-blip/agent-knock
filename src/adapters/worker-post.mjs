import { validateCallback, CallbackError } from '../webhook.mjs';

// Workers fetch cannot pin DNS. Only exact, operator-approved hostnames are allowed.
export async function workerPost(url, headers, body, hosts, responseMode) {
  const target = validateCallback(url, hosts);
  const response = await fetch(target.href, {
    method:'POST', headers, body, redirect:'manual', signal:AbortSignal.timeout(10000)
  });
  const head={status:response.status,body:'',retryAfter:response.headers.get('retry-after')};
  if(response.status>=300||response.ok&&responseMode==='status'){
    // Retain status/backoff; never wait for or buffer an irrelevant error page.
    void response.body?.cancel().catch(()=>{});
    return head;
  }
  const reader=response.body?.getReader();
  let size=0;const chunks=[];
  if(reader)try{
    while(true){const {done,value}=await reader.read();if(done)break;
      size+=value.byteLength;if(size>8192){void reader.cancel().catch(()=>{});throw new CallbackError('challenge_failed','response_too_large')}
      chunks.push(value);
    }
  }catch(error){
    // HTTP accepted, but the optional receipt is unusable. Retain the
    // acknowledged status; never parse a prefix or manufacture a receipt ID.
    if(response.ok&&responseMode==='receipt')return head;
    throw error;
  }finally{reader.releaseLock()}
  return {...head,body:Buffer.concat(chunks).toString('utf8')};
}

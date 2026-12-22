import { resolve4 } from 'node:dns/promises';
import { request } from 'node:https';
import { publicIPv4, validateCallback, CallbackError } from '../webhook.mjs';
export async function securePost(url,headers,body,hosts,responseMode){
  const u=validateCallback(url,hosts);
  const signal=AbortSignal.timeout(10_000);
  let abortDns; const deadline=new Promise((_,reject)=>{abortDns=()=>reject(new CallbackError('timeout'));signal.addEventListener('abort',abortDns,{once:true})});
  let ips;try{ips=await Promise.race([resolve4(u.hostname),deadline])}finally{signal.removeEventListener('abort',abortDns)}
  if(!ips.length||ips.some(ip=>!publicIPv4(ip)))throw new CallbackError('challenge_failed','unsafe_dns');
  return new Promise((resolve,reject)=>{
    // Never infer a successful response before its actual headers arrive.
    // Enrollment (default) requires an intact bounded challenge response.
    let optionalReceiptHead;
    const failed=e=>optionalReceiptHead?resolve(optionalReceiptHead):reject(e);
    // Keep TLS hostname verification and pin the exact validated IPv4 to this connection.
    const req=request(u,{method:'POST',headers:{...headers,'content-length':Buffer.byteLength(body)},agent:false,family:4,autoSelectFamily:false,lookup:(_host,opts,cb)=>opts.all?cb(null,[{address:ips[0],family:4}]):cb(null,ips[0],4),signal},res=>{
      // Error pages are not challenge echoes or receipts. Their headers are
      // authoritative even if a gateway emits a large body or cuts it short.
      const head={status:res.statusCode,body:'',retryAfter:res.headers['retry-after']};
      const ok=head.status>=200&&head.status<300;
      if(head.status>=300||ok&&responseMode==='status'){resolve(head);res.destroy();return}
      if(ok&&responseMode==='receipt')optionalReceiptHead=head;
      let data='',size=0;res.setEncoding('utf8');
      res.on('data',c=>{size+=Buffer.byteLength(c);if(size>8192){failed(new CallbackError('challenge_failed','response_too_large'));res.destroy()}else data+=c});
      res.on('end',()=>resolve({...head,body:data}));res.on('error',failed);res.on('aborted',()=>failed(Error('callback_aborted')));
    });req.on('error',failed);req.end(body);
  });
}

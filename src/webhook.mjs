import { createHmac, randomUUID } from 'node:crypto';
import { equal } from './config.mjs';
import { RelayError, requireThat } from './errors.mjs';
export function secretBytes(secret){
  requireThat(typeof secret==='string'&&/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret),'invalid_arguments','Invalid signing secret');
  const s=secret.slice(6), bytes=Buffer.from(s,'base64');
  requireThat(bytes.length>=24&&bytes.length<=64&&bytes.toString('base64').replace(/=+$/,'')===s.replace(/=+$/,''),'invalid_arguments','Invalid signing secret');
  return bytes;
}
export function signedHeaders(secret,id,body,subId,now=Date.now()){
  const timestamp=String(Math.floor(now/1000));
  const signature=createHmac('sha256',secretBytes(secret)).update(`${id}.${timestamp}.`).update(body).digest('base64');
  return {'content-type':'application/json','webhook-id':id,'webhook-timestamp':timestamp,'webhook-signature':`v1,${signature}`,'x-mcp-subscription-id':subId};
}
// Conservative IPv4-only public address policy; no IPv6 fallback or unpinned DNS.
export function publicIPv4(ip){
  if(typeof ip!=='string'||!/^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(ip)||ip.split('.').some(n=>Number(n)>255||String(Number(n))!==n))return false;
  const [a,b,c]=ip.split('.').map(Number);
  return !(a===0||a===10||a===127||a>=224||(a===100&&b>=64&&b<=127)||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&(b===168||b===0||(b===88&&c===99)))||(a===198&&(b===18||b===19||(b===51&&c===100)))||(a===203&&b===0&&c===113));
}
export function callbackHostname(url){
  if(typeof url!=='string'||url.length>1048576)return null;
  try{const h=new URL(url).hostname;
    // Return only canonical DNS names, not credentials, paths, IP literals,
    // arbitrary text, or potentially unbounded inputs.
    return h.length<=253&&h.split('.').every(x=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x))&&!/^\d+(?:\.\d+){3}$/.test(h)&&h.includes('.')?h:null;
  }catch{return null}
}
export class CallbackError extends RelayError {
  constructor(reason,diagnostic=reason){
    super(reason,'Callback verification failed',400);
    this.diagnostic=diagnostic;
  }
}
const tlsCodes=new Set(['CERT_HAS_EXPIRED','CERT_NOT_YET_VALID','DEPTH_ZERO_SELF_SIGNED_CERT','SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE','UNABLE_TO_GET_ISSUER_CERT','UNABLE_TO_GET_ISSUER_CERT_LOCALLY','ERR_TLS_CERT_ALTNAME_INVALID']);
export function categorizeCallbackError(error){
  if(error instanceof CallbackError)return error;
  const code=error?.code;
  if(error?.name==='TimeoutError'||['ABORT_ERR','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(code))return new CallbackError('timeout');
  if(code==='ECONNREFUSED')return new CallbackError('connection_refused');
  if(tlsCodes.has(code)||typeof code==='string'&&/^ERR_(?:TLS|SSL)_/.test(code))return new CallbackError('tls_error');
  // Generic network errors (including opaque Workers fetch failures) do not
  // establish a TLS or connection failure subtype. Never store raw messages.
  return new CallbackError('challenge_failed','transport_error');
}
export function validateCallback(url, hosts){
  let u; try{if(typeof url!=='string')throw Error('Invalid URL');u=new URL(url)}catch{throw new CallbackError('challenge_failed','invalid_callback_url')}
  const reject=reason=>{throw new CallbackError('challenge_failed',reason)};
  if(u.protocol!=='https:')reject('callback_scheme');
  if(u.username||u.password)reject('callback_userinfo');
  if(u.hash)reject('callback_fragment');
  if(u.port)reject('callback_port');
  if(/^\d+(?:\.\d+){3}$/.test(u.hostname)||u.hostname.includes(':'))reject('callback_ip_literal');
  if(u.hostname.length>253||!callbackHostname(u.origin))reject('callback_hostname_invalid');
  if(u.href.length>2048)reject('callback_url_too_long');
  if(!hosts.has(u.hostname))reject('callback_host_not_allowed');
  return u;
}
export async function verifyCallback(sub,post){
  const challenge=randomUUID(), id=`verify_${randomUUID()}`, body=JSON.stringify({type:'verification',challenge});
  let r;try{r=await post(sub.url,signedHeaders(sub.secret,id,body,sub.id),body)}
  catch(error){throw categorizeCallbackError(error)}
  if(r.status>=400&&r.status<500)throw new CallbackError('http_4xx');
  if(r.status>=500&&r.status<600)throw new CallbackError('http_5xx');
  if(r.status>=300&&r.status<400)throw new CallbackError('challenge_failed','redirect_rejected');
  let echoed;try{echoed=JSON.parse(r.body).challenge}catch{}
  if(r.status<200||r.status>=300||typeof echoed!=='string'||!equal(echoed,challenge))throw new CallbackError('challenge_failed');
}

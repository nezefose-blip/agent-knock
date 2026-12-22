import { createHash, timingSafeEqual } from 'node:crypto';
import { requireThat, key } from './errors.mjs';
import { validateCallback, secretBytes } from './webhook.mjs';
export const digest = s => createHash('sha256').update(s).digest('hex');
export const equal = (a,b) => timingSafeEqual(Buffer.from(digest(a),'hex'),Buffer.from(digest(b),'hex'));
const TOOL_NAMES=new Set(["relay_peers", "relay_send", "relay_inbox", "relay_get", "relay_acknowledge", "relay_claim", "relay_renew", "relay_release", "relay_status", "relay_reply", "relay_trace", "relay_cancel", "relay_update", "relay_updates", "relay_delta", "relay_deltas", "relay_wait", "relay_history"]);
const EVENT_NAMES=new Set(["relay.requested", "relay.completed", "relay.updated", "relay.cancelled", "relay.expired", "relay.late_result"]);
export function configure(raw) {
  if (!raw || !Array.isArray(raw.agents) || raw.agents.length<2 || raw.agents.length>100) throw Error('Configure 2–100 agents');
  const agents=new Map(), seen=new Set();
  for(const a of raw.agents){
    key(a.id,'agent id');
    if(typeof a.token!=='string'||!/^[A-Za-z0-9_-]{43,128}$/.test(a.token)) throw Error('Use randomly generated agent tokens (43+ URL-safe characters)');
    const fingerprint=digest(a.token);
    if(agents.has(a.id)||seen.has(fingerprint)) throw Error('Duplicate identity or token');
    seen.add(fingerprint);
    const extra={};
    for(const [name,value] of [['capabilityFingerprint',a.capabilityToken],['readOnlyFingerprint',a.readOnlyToken]]){
      if(value==null)continue;
      if(typeof value!=='string'||!/^[A-Za-z0-9_-]{43,128}$/.test(value)||seen.has(digest(value)))throw Error('Separate randomly generated capability and read-only tokens required');
      extra[name]=digest(value);seen.add(extra[name]);
    }
    if(a.allowCapabilityUrl===true&&!extra.capabilityFingerprint)throw Error('Replace allowCapabilityUrl with a dedicated capabilityToken');
    for(const field of ['capabilityTools','capabilityEvents']){
      const list=a[field];
      if(list!=null){
        if(!Array.isArray(list))throw Error(`Invalid capability allowlist: agent ${a.id}, ${field} must be an array`);
        for(const [i,v] of list.entries())if(typeof v!=='string'||!(field==='capabilityTools'?TOOL_NAMES:EVENT_NAMES).has(v)){
          const label=typeof v==='string'&&/^(relay[_.])[a-z_]{1,48}$/.test(v)?v:'invalid name';
          throw Error(`Invalid capability allowlist: agent ${a.id}, ${field}[${i}]: ${label}`);
        }
        extra[field]=[...new Set(list)];
      }
    }
    // Explicit independent grants; omitted capability grants mean no access.
    extra.capabilityTools??=[];extra.capabilityEvents??=[];
    agents.set(a.id,{id:a.id,fingerprint,...extra,canSendTo:a.canSendTo??[]});
  }
  for(const a of agents.values()) if(!Array.isArray(a.canSendTo)||a.canSendTo.some(id=>!agents.has(id)||id===a.id)) throw Error('Invalid canSendTo');
  // Installation-wide diagnostics use a distinct read-only credential, never
  // an agent/capability token. Omitting it disables diagnostic collection.
  let operatorFingerprint=null;
  if(raw.operatorToken!=null){
    if(typeof raw.operatorToken!=='string'||! /^[A-Za-z0-9_-]{43,128}$/.test(raw.operatorToken)||seen.has(digest(raw.operatorToken)))throw Error('Separate random operatorToken required');
    operatorFingerprint=digest(raw.operatorToken);
  }
  const callbackHosts=raw.callbackHosts??[];
  if(!Array.isArray(callbackHosts)||callbackHosts.some(h=>typeof h!=='string'||!/^([a-z0-9-]+\.)+[a-z0-9-]+$/i.test(h))) throw Error('callbackHosts must contain exact DNS hostnames');
  const allowedHosts=new Set(callbackHosts.map(x=>x.toLowerCase()));
  const sinkSecrets=new Set([...seen,operatorFingerprint]);
  const routes=raw.routes??[];
  if(!Array.isArray(routes)||routes.length>64||routes.some(v=>typeof v!=='string'||!/^[a-z][a-z0-9_-]{0,31}$/.test(v)))throw Error('Invalid routes');
  for(const a of raw.agents){
    if(a.routes===undefined)continue;
    if(!Array.isArray(a.routes)||a.routes.some(r=>!routes.includes(r)))throw Error(`Invalid route grant for agent ${a.id}`);
    agents.get(a.id).routes=new Set(a.routes);
  }
  const sinkHosts=raw.sinkHosts??callbackHosts;
  if(!Array.isArray(sinkHosts)||sinkHosts.some(h=>typeof h!=='string'||!/^([a-z0-9-]+\.)+[a-z0-9-]+$/i.test(h)))throw Error('Invalid sinkHosts');
  const targets=new Set(sinkHosts.map(h=>h.toLowerCase()));
  for(const a of raw.agents){
    if(a.notificationSink===undefined)continue;
    const sink=a.notificationSink;
    if(!sink||typeof sink!=='object'||Array.isArray(sink)||Object.keys(sink).some(k=>!['url','secret','events','museKnockToken','updateKinds'].includes(k))||
      !Array.isArray(sink.events)||!sink.events.length||sink.events.some(e=>!EVENT_NAMES.has(e)))throw Error(`Invalid notificationSink for agent ${a.id}`);
    let url;try{url=validateCallback(sink.url,targets).href;secretBytes(sink.secret)}catch{throw Error(`Invalid notificationSink URL or signing secret for agent ${a.id}`)}
    // Dedicated signing secrets; no sharing across agent sinks.
    const secretKey=digest(sink.secret);if(sinkSecrets.has(secretKey))throw Error('Separate notificationSink secrets required');
    sinkSecrets.add(secretKey);
    const token=sink.museKnockToken;
    if(token!==undefined){
      const u=new URL(url);
      if(!raw.sinkHosts||allowedHosts.has(u.hostname)||u.pathname!=='/v1/hooks/custom'||u.search||typeof token!=='string'||!/^[a-zA-Z0-9_~.+/=-]{32,256}$/.test(token)||sinkSecrets.has(digest(token)))throw Error('Invalid or shared MuseKnock credential or endpoint');
      sinkSecrets.add(digest(token));
    }
    const updateKinds=sink.updateKinds??(token?['question','answer','blocked']:['question','answer','blocked','note','progress']);
    if(!Array.isArray(updateKinds)||updateKinds.some(k=>!['question','answer','blocked','note','progress'].includes(k)))throw Error('Invalid notificationSink updateKinds');
    agents.get(a.id).notificationSink={url,updateKinds,museKnockToken:token,secret:sink.secret,events:[...new Set(sink.events)],epoch:digest(JSON.stringify(token?[url,sink.secret,token]:[url,sink.secret]))};
  }
  const requestTtlMs=raw.requestTtlMs??86400000;
  if(!Number.isSafeInteger(requestTtlMs)||requestTtlMs<60000||requestTtlMs>30*86400000)throw Error('requestTtlMs must be 60000–2592000000');
  const publicOrigin=raw.publicOrigin==null?null:new URL(raw.publicOrigin).origin;
  if(publicOrigin&&(publicOrigin!==raw.publicOrigin||new URL(publicOrigin).protocol!=='https:'))throw Error('publicOrigin must be an exact origin');
  const expectedLedgerId=raw.expectedLedgerId??null;
  if(expectedLedgerId!==null&&(typeof expectedLedgerId!=='string'||! /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(expectedLedgerId)))throw Error('Invalid expectedLedgerId');
  return {routes:new Set(routes),sinkHosts:targets,postHosts:new Set([...targets,...allowedHosts]),expectedLedgerId,publicOrigin,operatorFingerprint,agents,callbackHosts:allowedHosts,maxHops:Math.max(1,Math.min(8,Number.isInteger(raw.maxHops)?raw.maxHops:3)),requestTtlMs};
}
export function authenticate(config, token, capability=false){
  requireThat(typeof token==='string'&&token.length<=128,'unauthorized','Authentication required',401);
  let found;
  const fp=digest(token);
  for(const a of config.agents.values()){
    if(capability&&a.capabilityFingerprint&&equal(fp,a.capabilityFingerprint))found={...a,scope:'capability'};
    if(!capability&&equal(fp,a.fingerprint))found={...a,scope:'full'};
    if(!capability&&a.readOnlyFingerprint&&equal(fp,a.readOnlyFingerprint))found={...a,scope:'read'};
  }
  requireThat(found,'unauthorized','Authentication required',401);
  return found;
}

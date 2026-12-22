// Receiver-side building block, not a Muse/Gadget runtime. Pass the exact raw
// UTF-8 body and original headers. Application must durably deduplicate IDs
// and authorize any work separately from the signature.
import { equal } from './config.mjs';
import { signedHeaders } from './webhook.mjs';
const names=new Set(['relay.requested','relay.updated','relay.completed','relay.cancelled','relay.expired','relay.late_result']);
const safeId=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
const deny=()=>{throw Error('Invalid or unauthorized AgentKnock sink notification')};
export function verifySinkNotification({body,headers,secret,target,allowedPeers,ledgerId,allowedEvents,allowedRoutes,direction,now=Date.now(),maxSkewMs=300000}){
  if(typeof body!=='string'||Buffer.byteLength(body,'utf8')>16384||!safeId(target)||!Array.isArray(allowedPeers)||!allowedPeers.every(safeId)||!Number.isFinite(now)||!Number.isInteger(maxSkewMs)||maxSkewMs<1000||maxSkewMs>300000)deny();
  const get=name=>typeof headers?.get==='function'?headers.get(name):headers?.[name];
  const id=get('webhook-id'),ts=get('webhook-timestamp'),signature=get('webhook-signature');
  if(!safeId(id)||typeof ts!=='string'||!/^\d{1,13}$/.test(ts)||Math.abs(now-Number(ts)*1000)>maxSkewMs||typeof signature!=='string'||signature.length>512)deny();
  const expected=signedHeaders(secret,id,body,'',Number(ts)*1000)['webhook-signature'];
  if(!signature.split(' ').some(s=>equal(s,expected)))deny();
  let event;try{event=JSON.parse(body)}catch{deny()}
  const d=event?.data;
  if(!event||event.channel!=='sink'||event.eventId!==id||!names.has(event.name)||!d||!safeId(d.request_id)||!safeId(d.sender)||!safeId(d.recipient)||d.target!==target||d.sender===d.recipient)deny();
  const peer=d.sender===target?d.recipient:d.recipient===target?d.sender:null;
  if((ledgerId!==undefined&&d.ledger_id!==ledgerId)||(allowedEvents!==undefined&&(!Array.isArray(allowedEvents)||!allowedEvents.includes(event.name)))||(direction!==undefined&&direction!==(target===d.sender?'outgoing':'incoming')))deny();
  if(allowedRoutes!==undefined&&(!Array.isArray(allowedRoutes)||!allowedRoutes.includes(d.route)))deny();
  if(d.route!=null&&!/^[a-z][a-z0-9_-]{0,31}$/.test(d.route))deny();
  if(d.question_id!=null&&!safeId(d.question_id))deny();
  if(!peer||!allowedPeers.includes(peer))deny();
  if(['relay.requested','relay.cancelled'].includes(event.name)&&target!==d.recipient)deny();
  if(['relay.completed','relay.late_result'].includes(event.name)&&target!==d.sender)deny();
  if(event.name==='relay.updated'){
    if(!safeId(d.update_id)||!['question','answer','progress','blocked','note'].includes(d.kind)||!Number.isSafeInteger(d.seq)||d.seq<1)deny();
    const actor=['answer','note'].includes(d.kind)?d.sender:d.recipient;
    if(d.actor!==actor||d.actor===target)deny();
  }
  // Return only expected metadata, never trust arbitrary supplied fields.
  return {ledger_id:d.ledger_id,route:d.route,question_id:d.question_id,event_id:id,event:event.name,target,peer,request_id:d.request_id,
    sender:d.sender,recipient:d.recipient,...(event.name==='relay.updated'?{update_id:d.update_id,kind:d.kind,actor:d.actor,seq:d.seq}:{}),received_at:new Date(now).toISOString()};
}

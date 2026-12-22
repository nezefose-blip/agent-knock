const $=id=>document.getElementById(id);
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=String(text);return n};
const stateLabels={pending:'Pending',waiting:'Awaiting subscription',superseded:'No longer needed',acknowledged:'Acknowledged',completed:'Completed',expired:'Expired',cancelled:'Cancelled',accepted:'Accepted',sending:'Sending',failed:'Failed',none:'Not subscribed',active:'Active',inactive:'Inactive',mixed:'Mixed'};
function badge(state,label){return el('span','state '+(Object.hasOwn(stateLabels,state)?state:'none'),label??stateLabels[state]??'Unknown')}
function date(value){if(!value)return '—';const d=new Date(value);return Number.isNaN(d.valueOf())?'—':d.toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})}
let token='',identity='',generation=0,detailGeneration=0,selected=null,requests=[],refreshing=false,activeController=null,pageController=null,timer=null;
// Row bodies live only for the currently visible page. The back trail stores
// the server's opaque page-start IDs, not copies of old rows or credentials.
let partialTail=null; // only this selected request in this signed-in document
let historyStarts=[null],historyNext=null,historySize=100;
function syncPager(){
  $('historyPager').hidden=historyStarts.length===1&&!historyNext&&requests.length<20&&historySize===100;
  $('historyPage').textContent='Page '+historyStarts.length;
  $('historySize').value=String(historySize);$('historySize').disabled=refreshing;
  $('historyNewer').disabled=$('historyNewest').disabled=refreshing||historyStarts.length===1;
  $('historyOlder').disabled=refreshing||historyNext===null;
}
// BEGIN shared retry-after
// A valid provider delay is a lower bound, not an upper bound. Only support
// HTTP-date shapes (including the two obsolete forms); Date.parse by itself
// interprets arbitrary numeric-looking strings as calendar dates.
const httpDate=/^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/i;
// Callers that expose a header to an operator may distinguish an absent or
// malformed instruction from an actual zero; existing schedulers default to 0.
function retryAfter(value,now,invalid=0){
  if(typeof value!=='string')return invalid;
  const text=value.trim(),maxDelay=Math.max(0,8640000000000000-now);
  if(/^\d+$/.test(text))return Math.min(maxDelay,Number(text)*1000);
  if(!httpDate.test(text))return invalid;
  // asctime has no zone in its spelling; HTTP-date is always UTC.
  let source=/ GMT$/i.test(text)?text:text+' GMT';
  const obsolete=/^[A-Za-z]+, (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/i.exec(text);
  if(obsolete){
    const limit=new Date(now);limit.setUTCFullYear(limit.getUTCFullYear()+50);
    let year=Math.floor(limit.getUTCFullYear()/100)*100+Number(obsolete[3]);
    const date=()=>obsolete[1]+' '+obsolete[2]+' '+year+' '+obsolete[4]+' GMT';
    if(Date.parse(date())>+limit)year-=100;source=date();
  }
  const when=Date.parse(source);
  return Number.isFinite(when)?Math.min(maxDelay,Math.max(0,when-now)):invalid;
}
// END shared retry-after

// Per open dashboard document, for its single origin. No token or account
// data in the gate. Keeping it through logout prevents accidental early GETs.
let gateUntil=0,gateStatus=0,gateLocal=false;
function remainingWait(){
  const seconds=Math.ceil((gateUntil-performance.now())/1000);
  return seconds>0?'HTTP '+gateStatus+' — '+(gateLocal?'local pause (no usable Retry-After)':'server wait')+': '+seconds+' s remaining.':null;
}
function rememberWait(response){
  const specified=retryAfter(response.headers.get('retry-after'),Date.now(),null);
  const fallback=specified===null&&(response.status===429||response.status===503);
  const delay=fallback?30000:specified;
  if(!(delay>0))return;
  const until=performance.now()+delay;
  if(until>gateUntil){gateUntil=until;gateStatus=response.status;gateLocal=fallback}
}
function warn(text){$('loadError').hidden=false;$('loadError').textContent=text}
async function api(path,key,signal){
  const paused=remainingWait();if(paused)throw new Error(paused);
  const epoch=generation;
  const response=await fetch(path,{method:'GET',cache:'no-store',redirect:'error',headers:{authorization:'Bearer '+key},signal});
  if(!response.ok){
    rememberWait(response);
    const wait=remainingWait(),message=(response.status===401?'Invalid or revoked agent token.':'Request failed ('+response.status+').')+(wait?' '+wait:'');
    if(response.status===401&&epoch===generation&&token&&token===key){
      reset();$('connectError').hidden=false;$('connectError').textContent=message;
    }
    const error=new Error(message);error.status=response.status;throw error;
  }
  return response.json();
}
function reset(){partialTail=null;generation++;detailGeneration++;activeController?.abort();pageController?.abort();activeController=null;pageController=null;token='';identity='';selected=null;requests=[];refreshing=false;historyStarts=[null];historyNext=null;historySize=100;syncPager();clearInterval(timer);timer=null;$('workspace').hidden=true;$('session').hidden=true;$('sessionAgent').textContent='';$('locked').hidden=false;$('token').value='';$('requests').replaceChildren();$('resultsCount').textContent='';$('empty').hidden=true;$('detail').replaceChildren();$('subscriptions').replaceChildren();$('peers').replaceChildren();$('search').value='';$('filter').value='all';$('connectError').hidden=true;$('loadError').hidden=true;$('connectButton').disabled=false;$('refresh').disabled=false;$('copy').hidden=true;$('copy').textContent='Copy ID';$('autoRefresh').checked=true;$('token').focus()}
function notification(rows){const list=rows.filter(Boolean);if(!list.length)return 'none';if(list.some(n=>n.state==='failed'))return 'failed';if(list.every(n=>n.state==='accepted'||n.state==='superseded'))return list.some(n=>n.state==='accepted')?'accepted':'superseded';if(list.some(n=>n.state==='sending'))return 'sending';if(list.some(n=>n.state==='pending'))return 'pending';if(list.some(n=>n.state==='waiting'))return 'waiting';return 'mixed'}
// Keep HTTP delivery evidence in its own channel. Do not collapse a failed
// direct notification into a successful MCP badge or a failed task.
function laneBadge(label,state){
  const wrap=el('span','delivery-lane');wrap.append(el('small','muted',label),badge(state));return wrap;
}
const noticeTitle={'relay.requested':'Request','relay.updated':'Update','relay.completed':'Result','relay.cancelled':'Cancellation','relay.expired':'Expiry','relay.late_result':'Late evidence'};
function renderList(){
  const q=$('search').value.trim().toLowerCase(),filter=$('filter').value;
  const rows=requests.filter(r=>(filter==='all'||filter===r.state||(filter==='open'&&['pending','acknowledged'].includes(r.state)))&&(!q||[r.message,r.sender,r.recipient,r.id].some(v=>String(v).toLowerCase().includes(q))));
  $('resultsCount').textContent=rows.length+' / '+requests.length;$('empty').hidden=rows.length!==0;
  const list=$('requests');list.replaceChildren();
  for(const r of rows){const wrapper=el('div');wrapper.setAttribute('role','listitem');const button=el('button','request-row');button.type='button';button.setAttribute('aria-pressed',String(selected===r.id));button.dataset.requestId=r.id;
    const summary=el('div');summary.append(el('span','request-title',r.message),el('span','request-route',r.sender+' → '+r.recipient+' · '+date(r.created_at)));
    const work=el('div'),delivery=el('div');work.append(badge(r.state));if(r.has_late_result)work.append(el('span','muted','Late evidence'));delivery.className='delivery-lanes';const mcp=notification(Object.values(r.notification??{}));
    if(r.sink_notifications?.length)delivery.append(laneBadge('MCP',mcp),laneBadge('Direct',notification(r.sink_notifications)));else delivery.append(badge(mcp));button.append(summary,work,delivery);button.addEventListener('click',()=>select(r.id));wrapper.append(button);list.append(wrapper)}
}
function card(title,content,cls='message'){const wrap=el('div','content-block');wrap.append(el('h3','',title),el('div',cls,content));return wrap}
function upstreamEvidence(n){
  if(n?.upstream_receipt_id)return el('p','upstream-evidence','Upstream receipt: '+n.upstream_receipt_id);
  if(n?.error==='upstream_receipt_unrecognized')return el('p','upstream-evidence','Upstream receipt unconfirmed');
  return null;
}
function deliveryBox(title,n){const box=el('div');box.append(el('h3','',title),badge(n?.state??'none'));if(n){box.append(el('p','',n.attempts+' attempt'+(n.attempts===1?'':'s')+(n.http_status?' · HTTP '+n.http_status:'')));if(n.error&&n.error!=='upstream_receipt_unrecognized')box.append(el('p','',n.error));const upstream=upstreamEvidence(n);if(upstream)box.append(upstream);if(n.accepted_at)box.append(el('p','',date(n.accepted_at)))}return box}
function renderDetail(r){
  const detail=$('detail');detail.replaceChildren();const top=el('div','detail-route'),who=el('div');who.append(el('div','identity-path',r.sender+' → '+r.recipient),el('p','request-id',r.id));top.append(who,badge(r.state));detail.append(top,card('Request',r.message));
  if(r.late_result)detail.append(card('Late result · not a receipt',r.late_result.result,'message result'));
  if(r.result!==null&&r.result!==undefined){detail.append(card('Result',r.result,'message result'),el('p','receipt','Receipt: '+r.receipt_id))}
  if(['pending','acknowledged','expired','cancelled'].includes(r.state)){
    const partial=el('div','content-block');partial.append(el('h3','','Partial stream · not a receipt'));
    const body=el('div','activity-feed');body.id='partialBody';body.append(el('p','muted','Loading persisted fragments…'));partial.append(body);detail.append(partial);
  }
  if(r.open_question_id)detail.append(el('div','lease-info','Waiting for a clarification answer'));
  if(r.work_lease)detail.append(el('div','lease-info',(r.work_lease.active?'Work lease active':'Work lease inactive')+' · Attempt '+r.work_lease.generation+' · Until '+date(r.work_lease.expires_at)));
  const deliveries=el('div','detail-grid');deliveries.append(deliveryBox('Request notification',r.notification?.requested),deliveryBox('Result notification',r.notification?.completed));if(r.notification?.cancelled)deliveries.append(deliveryBox('Cancellation notification',r.notification.cancelled));if(r.notification?.expired)deliveries.append(deliveryBox('Expiry notification · recipient',r.notification.expired));if(r.notification?.expired_sender)deliveries.append(deliveryBox('Expiry notification · sender',r.notification.expired_sender));if(r.notification?.late_result)deliveries.append(deliveryBox('Late evidence notification',r.notification.late_result));if(r.sink_notifications?.length){
    deliveries.prepend(el('h3','lane-section','MCP notifications'));
    deliveries.append(el('h3','lane-section','Direct notifications'));
    for(const n of r.sink_notifications)deliveries.append(deliveryBox((noticeTitle[n.name]??'Event')+' → '+n.target,n));
  }detail.append(deliveries);
  const activity=el('div','content-block');activity.append(el('h3','','Conversation'));const activityBody=el('div','activity-feed');activityBody.id='activityBody';activityBody.append(el('p','muted','Loading conversation…'));activity.append(activityBody);detail.append(activity);
  const trace=el('div','content-block');trace.append(el('h3','','Relay trace'));const traceBody=el('div','trace');traceBody.id='traceBody';traceBody.append(el('p','muted',r.root_id===r.id?'Loading trace…':'Open the root request as a root participant to view its full trace.'));trace.append(traceBody);detail.append(trace);
  $('copy').hidden=false;$('copy').textContent='Copy ID';
}
// Revalidate the final fragment as an overlap: an empty incremental page alone
// cannot prove that the old draft still exists after a claim change or purge.
// Coalesce the text of at most one generation. Commit only complete reads.
async function readDraft(id,detail,current,signal){
  const open=['pending','acknowledged'].includes(detail.state),lease=detail.work_lease?.generation;
  let anchor=open&&partialTail?.id===id&&partialTail.gen===lease?partialTail:null;
  let cursor=anchor?anchor.seq-1:0,last=null,text='',count=0,restarted=false;
  for(let pages=0;pages<32;pages++){
    const data=await api('/v1/requests/'+encodeURIComponent(id)+'/deltas?after_seq='+cursor,token,signal);
    if(!current())return;
    if(!Array.isArray(data?.deltas)||data.deltas.length>64||typeof data.delta_has_more!=='boolean')throw Error('Invalid draft page.');
    // A prior page promised more rows but none remain: the generation was
    // replaced or retained rows were purged between requests. Never display
    // that partial first page as if it were still a current draft.
    const first=data.deltas[0];
    if((last&&!first)||(anchor&&(first?.request_id!==id||first.generation!==anchor.gen||
        first.seq!==anchor.seq||first.fragment!==anchor.fragment))){
      partialTail=null;
      if(restarted)throw Error('Draft changed during read; refresh to read it again.');
      restarted=true;anchor=null;cursor=0;pages=-1;last=null;text='';count=0;continue;
    }
    let start=0;
    if(anchor){
      text=anchor.text;count=anchor.count;cursor=first.seq;last=first;start=1;anchor=null;
    }
    for(const row of data.deltas.slice(start)){
      if(row?.request_id!==id||!Number.isSafeInteger(row.generation)||row.generation<1||
         !Number.isSafeInteger(row.seq)||row.seq<=cursor||typeof row.fragment!=='string')throw Error('Invalid draft cursor.');
      // Reclaim can occur between two pages. Superseded rows are no longer
      // current, even when they were valid at the time of the previous GET.
      if(last&&last.generation!==row.generation){count=0;text=''}
      if(++count>2048||text.length+row.fragment.length>131072)throw Error('Invalid draft size.');
      text+=row.fragment;cursor=row.seq;last=row;
    }
    if(!data.delta_has_more){
      partialTail=open&&last&&last.generation===lease?{id,gen:last.generation,seq:last.seq,fragment:last.fragment,text,count}:null;
      return {last,text};
    }
    if(!data.deltas.length||cursor!==data.next_delta_seq||start===data.deltas.length)throw Error('Invalid draft cursor.');
  }
  throw Error('Draft changed during read; refresh to read it again.');
}
async function select(id){if(partialTail?.id!==id)partialTail=null;const wait=remainingWait();if(wait){warn(wait);return}selected=id;const g=generation,d=++detailGeneration;renderList();const row=requests.find(r=>r.id===id);if(!row){$('detail').replaceChildren(el('p','empty','Select a request to inspect its trace.'));$('copy').hidden=true;return}
  let detail;
  try{detail=await api('/v1/requests/'+encodeURIComponent(id),token,activeController?.signal);if(g!==generation||d!==detailGeneration||selected!==id)return;renderDetail(detail)}catch(e){if(g===generation&&d===detailGeneration)$('detail').replaceChildren(el('p','muted','Detail unavailable: '+e.message));return}
  try{
    const feed=await api('/v1/requests/'+encodeURIComponent(id)+'/updates',token,activeController?.signal);
    if(g!==generation||d!==detailGeneration||selected!==id)return;
    const target=$('activityBody');target.replaceChildren();
    if(!feed.updates.length)target.append(el('p','muted','No conversation updates.'));
    for(const u of feed.updates){
      const entry=el('div','activity-entry');
      const header=el('div','activity-heading');
      header.append(el('strong','',u.actor+' · '+u.kind),el('span','muted',date(u.created_at)));
      entry.append(header,el('p','activity-message',u.message));
      if(u.sink_notification){
        const box=el('div','activity-delivery');box.append(laneBadge('MCP',u.notification?.state??'none'),laneBadge('Direct',u.sink_notification.state));
        if(u.sink_notification.http_status)box.append(el('span','muted','HTTP '+u.sink_notification.http_status));
        const upstream=upstreamEvidence(u.sink_notification);
        if(upstream)box.append(upstream);else if(u.sink_notification.error)box.append(el('span','muted',u.sink_notification.error));
        entry.append(box);
      }else entry.append(badge(u.notification?.state??'none'));
      target.append(entry);
    }
  }catch(e){if(g!==generation||d!==detailGeneration)return;$('activityBody')?.replaceChildren(el('p','muted','Conversation unavailable: '+e.message))}
  if(['pending','acknowledged','expired','cancelled'].includes(detail.state)){
    try{
      const current=()=>g===generation&&d===detailGeneration&&selected===id;
      const draft=await readDraft(id,detail,current,activeController?.signal);
      if(!current())return;
      const target=$('partialBody');target.replaceChildren();
      if(!draft.last)target.append(el('p','muted','No partial output yet.'));
      else target.append(card('Attempt '+draft.last.generation+' · partial only',draft.text,'message'));
    }catch(e){if(g!==generation||d!==detailGeneration)return;partialTail=null;$('partialBody')?.replaceChildren(el('p','muted','Partial output unavailable: '+e.message))}
  }
  else partialTail=null;
  if(row.root_id!==row.id)return;
  try{const t={requests:[]};let after='';
  for(let pages=0;pages<4;pages++){
    const page=await api('/v1/requests/'+encodeURIComponent(id)+'/trace?limit=50'+(after?'&after_id='+encodeURIComponent(after):''),token,activeController?.signal);
    if(g!==generation||d!==detailGeneration||selected!==id)return;
    t.requests.push(...page.requests);t.has_more=page.has_more;
    if(!page.has_more)break;
    if(!page.next_after_id||page.next_after_id===after)throw Error('Invalid trace cursor');
    after=page.next_after_id;
  }if(g!==generation||d!==detailGeneration||selected!==id)return;const target=$('traceBody');if(!target)return;target.replaceChildren();for(const r of t.requests){const node=el('div','trace-node');node.dataset.depth=String(Math.min(3,r.hops));const w=el('div');w.append(el('div','route',r.sender+' → '+r.recipient),el('div','muted',(r.notifications.length?r.notifications.map(n=>stateLabels[n.state]??n.state).join(' · '):'No notification')+' · '+date(r.created_at)));node.append(w,badge(r.state));if(r.has_late_result)node.append(el('span','muted','Late evidence'));target.append(node)}if(t.has_more)target.append(el('p','muted','Showing first 200 trace entries. Use paginated relay_trace or CLI for the rest.'))}catch(e){if(g!==generation||d!==detailGeneration)return;const target=$('traceBody');if(target)target.replaceChildren(el('p','muted','Trace unavailable: '+e.message))}
}
function renderStatus(s){
  $('openCount').textContent=s.counts.pending+s.counts.acknowledged;$('completeCount').textContent=s.counts.completed;const mcpFailures=s.notifications.failed??0,directFailures=s.sink_notifications?.failed??0;$('failureCount').textContent=mcpFailures+directFailures;$('failureSplit').textContent='MCP '+mcpFailures+' · Direct '+directFailures;$('closedCount').textContent=s.counts.expired+s.counts.cancelled;$('openNote').textContent=s.counts.pending+' pending · '+s.counts.acknowledged+' acknowledged';$('updated').textContent='Updated '+date(s.as_of)+' · This identity only';
  const subscriptions=$('subscriptions');subscriptions.replaceChildren();for(const sub of s.subscriptions){const row=el('div','info-row'),desc=el('div');desc.append(el('strong','',sub.name),el('p','muted',sub.active?'Refresh by '+date(sub.refresh_before):'No active webhook'));row.append(desc,badge(sub.active?'active':'inactive'));subscriptions.append(row)}
  const peers=$('peers');peers.replaceChildren();if(!s.peers.length)peers.append(el('p','empty','No destinations configured.'));for(const peer of s.peers){const row=el('div','info-row');row.append(el('strong','',peer.id),badge(peer.webhook_active?'active':'inactive',peer.webhook_active?'Webhook active':'Polling only'));peers.append(row)}
}
async function refresh(connectedStatus,navigation=null){
  if(!token||refreshing){syncPager();return}
  const wait=remainingWait();if(wait){syncPager();warn(wait);return}
  const g=generation,key=token,starts=navigation?.starts??historyStarts,size=navigation?.size??historySize;
  const cursor=starts.at(-1);refreshing=true;syncPager();$('refresh').disabled=true;$('loadError').hidden=true;
  const controller=new AbortController();
  // A failed page change must not cancel the detail that still belongs to
  // the visible page. Session disconnect always cancels both controllers.
  if(navigation)pageController=controller;
  else{++detailGeneration;activeController?.abort();activeController=controller}
  try{
    const status=navigation?null:(connectedStatus??await api('/v1/status',key,controller.signal));
    if(g!==generation)return;
    const h=await api('/v1/history?limit='+size+(cursor?'&after_id='+encodeURIComponent(cursor):''),key,controller.signal);
    if(g!==generation)return;
    if(!Array.isArray(h?.requests)||h.requests.length>size)throw Error('Invalid history page.');
    const next=h.has_more===true?h.next_after_id:null;
    if(h.has_more===true&&(typeof next!=='string'||!next||next!==h.requests.at(-1)?.id||starts.includes(next)))throw Error('Invalid history cursor.');
    // Commit position and rows together only after a successful, valid page.
    historyStarts=starts;historySize=size;historyNext=next;requests=h.requests;
    if(status){identity=status.agent;renderStatus(status)}
    if(navigation){
      ++detailGeneration;activeController?.abort();activeController=controller;selected=null;partialTail=null;renderList();$('requests').scrollTop=0;
      $('detail').replaceChildren(el('p','empty','Select a request to inspect its trace.'));$('copy').hidden=true;
    }else{
      if(!requests.some(r=>r.id===selected))selected=starts.length===1?(requests[0]?.id??null):null;
      renderList();await select(selected);
    }
  }catch(e){if(g===generation)warn((navigation?'Page not changed. ':'Refresh failed. ')+e.message)}
  finally{if(pageController===controller)pageController=null;if(g===generation){refreshing=false;$('refresh').disabled=false;syncPager()}}
}
$('historyOlder').addEventListener('click',()=>historyNext&&refresh(null,{starts:[...historyStarts,historyNext],size:historySize}));
$('historyNewer').addEventListener('click',()=>historyStarts.length>1&&refresh(null,{starts:historyStarts.slice(0,-1),size:historySize}));
$('historyNewest').addEventListener('click',()=>historyStarts.length>1&&refresh(null,{starts:[null],size:historySize}));
$('historySize').addEventListener('change',()=>{
  const size=Number($('historySize').value);
  if(![20,50,100].includes(size)||size===historySize){syncPager();return}
  return refresh(null,{starts:[null],size});
});
$('connectForm').addEventListener('submit',async event=>{event.preventDefault();if($('connectButton').disabled)return;const key=$('token').value.trim(),g=++generation;$('connectButton').disabled=true;$('connectError').hidden=true;
  try{const s=await api('/v1/status',key,AbortSignal.timeout(10000));if(g!==generation)return;token=key;identity=s.agent;$('token').value='';$('locked').hidden=true;$('workspace').hidden=false;$('session').hidden=false;$('sessionAgent').textContent=identity;renderStatus(s);await refresh(s);if(g!==generation)return;timer=setInterval(()=>{if($('autoRefresh').checked&&!document.hidden)return refresh()},5000)}catch(e){if(g===generation){$('connectError').hidden=false;$('connectError').textContent=e.message}}finally{if(g===generation)$('connectButton').disabled=false}
});
$('logout').addEventListener('click',reset);$('refresh').addEventListener('click',()=>refresh());$('search').addEventListener('input',renderList);$('filter').addEventListener('change',renderList);
$('copy').addEventListener('click',async()=>{if(!selected)return;try{await navigator.clipboard.writeText(selected);$('copy').textContent='Copied'}catch{$('copy').textContent='Select ID manually'}});
window.addEventListener('pagehide',reset);

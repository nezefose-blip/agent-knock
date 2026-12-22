// Exercise the actual served console JS against the real HTTP API. This tiny
// DOM only models the methods used by that JS; it is not a browser/layout test.
import test from 'node:test';
import assert from 'node:assert/strict';
import {page} from './dashboard-page.mjs';
import {randomUUID} from 'node:crypto';
import {key,signingSecret,launch} from './helpers.mjs';
import {configure} from '../src/config.mjs';
import {RelayClient} from '../src/client.mjs';
const raw=auth=>({agents:Object.keys(auth).map(id=>({id,token:auth[id],canSendTo:Object.keys(auth).filter(x=>x!==id),notificationSink:{events:['relay.requested','relay.updated','relay.completed'],url:'https://'+id+'.sink.example.com/v1/hooks/custom',secret:signingSecret(),museKnockToken:key()}})),
 callbackHosts:['mcp.example.com'],sinkHosts:Object.keys(auth).map(id=>id+'.sink.example.com')});
const subscribe=(cli,name)=>cli.rpc('events/subscribe',{name,arguments:{},delivery:{mode:'webhook',url:'https://mcp.example.com/'+name,secret:signingSecret()}});
test('console shows a failed direct notification even when MCP accepted, then shows independent update and terminal receipts',async t=>{
 const receipt=randomUUID();
 const h=await launch({post:async(url,headers,body)=>{
  const e=JSON.parse(body);if(e.type==='verification')return {status:200,body:JSON.stringify({challenge:e.challenge})};
  if(!url.includes('.sink.example.com'))return {status:202,body:''};
  if(e.name==='relay.requested')return {status:400,body:''};
  return {status:202,body:e.name==='relay.completed'?JSON.stringify({state:'queued',duplicate:false,id:receipt}):'no receipt'};
 }});t.after(()=>h.app.close());
 const cfg=configure(raw(h.auth));h.config.callbackHosts=cfg.callbackHosts;for(const [id,agent] of cfg.agents)h.config.agents.set(id,agent);
 const [a,b]=['alice','bob'].map(id=>new RelayClient({url:h.base,token:h.auth[id]}));await subscribe(b,'relay.requested');await subscribe(a,'relay.updated');await subscribe(a,'relay.completed');
 const id=(await a.send({to:'bob',message:'request visible to participants',idempotency_key:key()})).request.id;
 await h.app.tick();const obs=await a.status();assert.equal(obs.notifications.failed,0);assert.equal(obs.sink_notifications.failed,1);
 const p=await page(h.base);await p.connect(h.auth.alice);
 t.diagnostic('before replying: displayed failed count='+p.get('failureCount').textContent+', API mcp=0/direct=1');
 assert.equal(p.get('failureCount').textContent,'1');assert.match(p.get('failureSplit').textContent,/MCP 0.*Direct 1/);
 assert.match(p.get('requests').textContent,/MCP.*Accepted.*Direct.*Failed/);assert.match(p.get('detail').textContent,/Direct.*bob.*Failed.*HTTP 400/i);
 assert.doesNotMatch(p.get('detail').textContent,/Receipt: receipt_/);
 const l=await b.claim(id,key());await b.update(id,{kind:'blocked',message:'waiting for input',claim_token:l.claim_token,idempotency_key:key()});
 await h.app.tick();await p.refresh();
 const activity=p.get('activityBody');assert.match(activity.textContent,/MCP.*Accepted.*Direct.*Accepted.*[Uu]pstream receipt unconfirmed/);
 assert.doesNotMatch(activity.textContent,/Receipt: receipt_/);
 h.clock.now+=21000;const out=await b.reply(id,'done',l.claim_token);await h.app.tick();await p.refresh();
 const text=p.get('detail').textContent;assert.ok(text.includes('Receipt: '+out.request.receipt_id));assert.ok(text.includes('Upstream receipt: '+receipt));
 assert.ok(!text.includes('whsec_')&&!text.includes('.sink.example.com'));assert.equal(p.get('completeCount').textContent,'1');
 const allowed=new Set(['/v1/status','/v1/history','/v1/requests/'+id,'/v1/requests/'+id+'/updates','/v1/requests/'+id+'/deltas','/v1/requests/'+id+'/trace']);
 assert.ok(p.seen.every(x=>allowed.has(x)));assert.equal(p.seen.length,17,'no extra network polling for two-lane status');
});
test('workerd | a read-only console sees a direct-only failure without claiming that the still-pending task failed',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),auth={alice:key(),bob:key()},ro=key();
 const config=raw(auth);config.agents[0].readOnlyToken=ro;
 const mf=await workerHarness({rawConfig:config,outboundService:async req=>new Response(null,{status:400})});t.after(()=>mf.dispose());
 const origin=(await mf.ready).origin,a=new RelayClient({url:origin,token:auth.alice});
 await a.send({to:'bob',message:'work is separate from direct HTTP delivery',idempotency_key:key()});
 let status;const until=Date.now()+12000;do{status=await a.status();if(status.sink_notifications?.failed===1)break;await new Promise(r=>setTimeout(r,40))}while(Date.now()<until);
 assert.equal(status.sink_notifications?.failed,1);assert.equal(status.counts.completed,0);
 const p=await page(origin);await p.connect(ro);assert.equal(p.get('failureCount').textContent,'1');
 assert.match(p.get('requests').textContent,/Pending.*MCP.*Awaiting subscription.*Direct.*Failed/);
 assert.equal(p.get('completeCount').textContent,'0');assert.match(p.get('detail').textContent,/Direct.*HTTP 400/i);
});
test('failed-notification count is per delivery, and legacy MCP-only rows and counterpart expiry remain visible',async t=>{
 const h=await launch({post:async(url,headers,body)=>{
  const evt=JSON.parse(body);if(evt.type==='verification')return {status:200,body:JSON.stringify({challenge:evt.challenge})};
  return {status:evt.name==='relay.expired'&&!url.includes('/sender')?202:400,body:''};
 }});t.after(()=>h.app.close());
 const cfg=configure(raw(h.auth));h.config.callbackHosts=cfg.callbackHosts;h.config.agents.set('bob',cfg.agents.get('bob'));
 const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob});
 await subscribe(b,'relay.requested');await a.send({to:'bob',message:'count both',idempotency_key:key()});await h.app.tick();
 const p=await page(h.base);await p.connect(h.auth.alice);
 assert.equal(p.get('failureCount').textContent,'2');assert.match(p.get('failureSplit').textContent,/MCP 1.*Direct 1/);assert.equal(p.get('completeCount').textContent,'0');
 // A separate task with no matching direct sink: a failed sender-side expiry
 // must not disappear just because the recipient's expiry was accepted.
 const c=new RelayClient({url:h.base,token:h.auth.carol});
 for(const [cli,suffix] of [[a,'sender'],[c,'recipient']])await cli.rpc('events/subscribe',{name:'relay.expired',arguments:{},delivery:{mode:'webhook',url:'https://mcp.example.com/'+suffix,secret:signingSecret()}});
 const id=(await a.send({to:'carol',message:'only expiry',idempotency_key:key()})).request.id;
 h.app.store.run('UPDATE requests SET expires_at=? WHERE id=?',h.clock.now-1,id);await h.app.tick();
 const v=await a.get(id);assert.equal(v.notification.expired_sender.state,'failed');assert.equal(v.notification.expired.state,'accepted');assert.equal(v.sink_notifications,undefined);
 await p.refresh();const row=[...p.get('requests').walk()].find(n=>n.dataset.requestId===id);assert.ok(row);
 assert.match(row.textContent,/Expired.*Failed/);assert.doesNotMatch(row.textContent,/Direct/);
});

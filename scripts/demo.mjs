// Network-free callback simulator. The REST/MCP client requests use actual localhost HTTP.
import { createRelay } from '../src/server.mjs';
import { configure } from '../src/config.mjs';
import { randomBytes, createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
const ids=['operator','reviewer','worker'],tokens=Object.fromEntries(ids.map(x=>[x,randomBytes(32).toString('base64url')]));
const config=configure({agents:ids.map(id=>({id,token:tokens[id],canSendTo:ids.filter(x=>x!==id)})),callbackHosts:['demo.example.com'],maxHops:3});
let serial=0;const secrets=new Map(),received=[];
const app=createRelay({config,interval:0,post:async(url,h,body)=>{
  const s=secrets.get(url);
  const sig='v1,'+createHmac('sha256',Buffer.from(s.slice(6),'base64')).update(h['webhook-id']+'.'+h['webhook-timestamp']+'.'+body).digest('base64');
  assert.ok(h['webhook-signature'].includes(sig));
  const v=JSON.parse(body);
  if(v.type==='verification')return {status:200,body:JSON.stringify({challenge:v.challenge})};
  received.push(v);return {status:202,body:''};
}});
await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+app.server.address().port;
async function rpc(agent,method,params={}){
  const r=await fetch(base+'/mcp',{method:'POST',headers:{authorization:'Bearer '+tokens[agent],'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++serial,method,params})});
  assert.equal(r.status,200);const v=await r.json();if(v.error||v.result?.isError)throw Error(JSON.stringify(v.error??v.result.content));return v.result;
}
async function call(agent,name,args){const r=await rpc(agent,'tools/call',{name,arguments:args});return r.structuredContent??JSON.parse(r.content[0].text)}
async function subscribe(agent,event){
  const url='https://demo.example.com/'+agent+'/'+event,secret='whsec_'+randomBytes(32).toString('base64');
  secrets.set(url,secret);
  await rpc(agent,'events/subscribe',{name:event,arguments:{},delivery:{mode:'webhook',url,secret}});
}
try{
  for(const [a,e] of [['reviewer','relay.requested'],['worker','relay.requested'],['reviewer','relay.completed'],['operator','relay.completed']])await subscribe(a,e);
  const root=(await call('operator','relay_send',{to:'reviewer',message:'Review build; ask worker to verify tests',idempotency_key:'demo-root'})).request;
  await app.tick();let s=await call('operator','relay_get',{id:root.id});
  console.log('01  operator → reviewer | webhook:',s.notification.requested.state,'| work:',s.state);
  await call('reviewer','relay_acknowledge',{id:root.id});
  const child=(await call('reviewer','relay_send',{to:'worker',message:'Verify test output',parent_id:root.id,idempotency_key:'demo-child'})).request;
  await app.tick();console.log('02  reviewer → worker   | linked child:',child.id.slice(0,8));
  await call('worker','relay_acknowledge',{id:child.id});
  const result=(await call('worker','relay_reply',{id:child.id,result:'Demo test output verified'})).request;
  await app.tick();console.log('03  worker → reviewer   | receipt:',result.receipt_id.slice(0,16)+'…');
  await call('reviewer','relay_reply',{id:root.id,result:'Review complete; child verification recorded'});
  await app.tick();s=await call('operator','relay_get',{id:root.id});
  console.log('04  reviewer → operator | work:',s.state,'| result:',s.result);
  const trace=await call('operator','relay_trace',{id:root.id});
  console.table(trace.requests.map(r=>({from:r.sender,to:r.recipient,hops:r.hops,state:r.state,events:r.notifications.map(n=>n.state).join(', ')})));
  assert.equal(received.length,4);assert.ok(trace.requests.every(r=>r.state==='completed'));
  console.log('PASS — four signed events, two durable receipts, one linked trace.');
  console.log('Simulation: no real model or remote HTTPS callback was invoked.');
}finally{await app.close()}

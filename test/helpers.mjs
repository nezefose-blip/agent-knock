import { randomBytes, createHmac } from 'node:crypto';
import { tools as mcpTools, catalog } from '../src/mcp.mjs';
import { configure } from '../src/config.mjs';
import { createRelay } from '../src/server.mjs';
import assert from 'node:assert/strict';
export const key=()=>randomBytes(32).toString('base64url');
export const signingSecret=()=> 'whsec_'+randomBytes(32).toString('base64');
export function harnessOpts(){
  const auth={alice:key(),bob:key(),carol:key()},capability=key(),readOnly=key(),aliceReadOnly=key();
  const config=configure({agents:Object.entries(auth).map(([id,token])=>({id,token,canSendTo:Object.keys(auth).filter(x=>x!==id),...(id==='bob'?{capabilityToken:capability,readOnlyToken:readOnly,capabilityTools:mcpTools.map(t=>t.name),capabilityEvents:catalog.map(e=>e.name)}:id==='alice'?{readOnlyToken:aliceReadOnly}:{})})),callbackHosts:['relay.example.com'],maxHops:2});
  return {auth,config,capability,readOnly,aliceReadOnly};
}
export function checkSignature(secret,headers,body){
  const expected='v1,'+createHmac('sha256',Buffer.from(secret.slice(6),'base64')).update(headers['webhook-id']+'.'+headers['webhook-timestamp']+'.'+body).digest('base64');
  assert.ok(headers['webhook-signature'].split(' ').includes(expected));
}
export async function launch(opts={}){
  const h=harnessOpts(),clock={now:Date.now()},deliveries=[],secrets=new Map();
  const post=async(url,headers,body)=>{
    const value=JSON.parse(body),secret=secrets.get(url);
    if(secret)checkSignature(secret,headers,body);
    if(value.type==='verification')return {status:200,body:JSON.stringify({challenge:value.challenge})};
    deliveries.push({url,headers,body,value});
    return opts.response?opts.response(value):{status:202,body:''};
  };
  const app=createRelay({config:h.config,now:()=>clock.now,post,interval:0,...opts});
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+app.server.address().port;
  async function http(agent,path,method='GET',body,extra={}){
    const res=await fetch(base+path,{method,headers:{...(agent?{authorization:'Bearer '+h.auth[agent]}:{}),...(body?{'content-type':'application/json'}:{}),...extra},body:body?JSON.stringify(body):undefined});
    return {status:res.status,result:await res.json()};
  }
  async function rpc(agent,method,params={},path='/mcp'){
    const r=await http(agent,path,'POST',{jsonrpc:'2.0',id:1,method,params});if(r.result?.error?.code===-32029)assert.equal(r.status,429);else assert.equal(r.status,200);return r.result;
  }
  async function subscribe(agent,name='relay.requested',url='https://relay.example.com/'+agent+'/'+name,secret=signingSecret(),more={}){
    secrets.set(url,secret);
    const r=await rpc(agent,'events/subscribe',{name,arguments:{},delivery:{mode:'webhook',url,secret},...more});return {r,url,secret};
  }
  return {...h,app,base,clock,deliveries,secrets,http,rpc,subscribe};
}

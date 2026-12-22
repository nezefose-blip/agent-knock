import {performance} from 'node:perf_hooks';
import {key,signingSecret} from '../test/helpers.mjs';
import {nodeDatabase} from '../src/adapters/node-db.mjs';
import {configure} from '../src/config.mjs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Store as New} from '../src/store.mjs';
// Opt-in microbenchmark. Pass a trusted, locally unpacked prior source tree.
// Only an in-memory synthetic ledger is created. No external transport.
if(!process.argv[2])throw Error('Usage: node scripts/bench-status-read.mjs /path/to/extracted-v0.16.25/agent-knock');
const {Store:Old}=await import(pathToFileURL(resolve(process.argv[2],'src/store.mjs')).href);
const sorted=a=>a.toSorted((a,b)=>a-b);
for(const n of [2,10,100]){
 const ids=Array.from({length:n},(_,i)=>'a'+i),cfg=configure({agents:ids.map((id,i)=>({id,token:key(),canSendTo:i?[]:ids.slice(1)})),callbackHosts:['relay.example.com']});
 const a=cfg.agents.get('a0'),now=Date.now(),db=nodeDatabase(':memory:'),old=new Old(db,cfg,()=>now),fresh=new New(db,cfg,()=>now);
 for(const id of ids){const a=cfg.agents.get(id);old.putSubscription({id:'sub_'+id,agent:id,name:'relay.requested',fingerprint:a.fingerprint,auth_scope:'full',auth_fingerprint:a.fingerprint,url:'https://relay.example.com/'+id,secret:signingSecret(),expires_at:now+600000})}
 const f={old:()=>old.status(a),fresh:()=>fresh.status(a)},p={old:[],fresh:[]},N=50;
 for(const k of Object.keys(f))for(let j=0;j<8;j++)f[k]();
 for(let round=0;round<6;round++)for(const k of (round%2?['fresh','old']:['old','fresh'])){
  const start=performance.now();for(let j=0;j<N;j++)f[k]();p[k].push((performance.now()-start)/N);
 }
 console.log(n,'participant status ms/call, median over six batches of 50 (same SQLite):',...Object.keys(f).map(k=>[k,(sorted(p[k])[2]+sorted(p[k])[3])/2]));
 if(n===100){let plan;const orig=db.all;db.all=(q,...params)=>{if(q.startsWith('WITH slots('))plan=orig('EXPLAIN QUERY PLAN '+q,...params).map(x=>x.detail);return orig(q,...params)};fresh.status(a);console.log('Availability plan',JSON.stringify(plan));}
 db.close();
}

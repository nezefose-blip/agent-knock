import test from 'node:test';
import assert from 'node:assert/strict';
import {page} from './dashboard-page.mjs';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
import {appendDelta,DELTA_RETENTION_MS} from '../src/deltas.mjs';

const client=(base,token)=>new RelayClient({url:base,token});
const open=async(a,b)=>{
  const {request}=await a.send({to:'bob',message:'draft',idempotency_key:key()});
  return {id:request.id,lease:await b.claim(request.id,key())};
};
function viewer(base,hook){
  const visits=[];
  return page(base,{intercept:(path,options,query)=>{
    if(!path.endsWith('/deltas'))return;
    const start=Number(query.get('after_seq')),rec={id:path.split('/')[3],start,rows:0,bytes:0};
    visits.push(rec);
    return (async()=>{
      const response=await hook?.(rec)??await fetch(new URL(path+'?'+query,base),options);
      const bytes=await response.arrayBuffer();
      rec.bytes=bytes.byteLength;
      if(response.ok)rec.rows=JSON.parse(Buffer.from(bytes)).deltas.length;
      return new Response(bytes,{status:response.status,headers:response.headers});
    })();
  }}).then(p=>Object.assign(p,{visits,take:()=>visits.splice(0)}));
}
const sum=(a,k)=>a.reduce((n,x)=>n+x[k],0);
const shown=p=>p.get('partialBody')?.textContent??'';
test('served console: unchanged and growing 2000-fragment drafts transfer only the verified overlap and additions',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h.base,h.auth.alice),b=client(h.base,h.auth.bob);
 const {id,lease}=await open(a,b),s=h.app.store,agent=h.config.agents.get('bob');
 const piece=i=>String(i).padStart(4,'0')+'🌸'.repeat(15);
 const add=i=>appendDelta(s,agent,{id,fragment:piece(i),idempotency_key:'part'+i,claim_token:lease.claim_token});
 const expected=Array.from({length:2000},(_,i)=>{add(i);return piece(i)}).join('');
 const p=await viewer(h.base);await p.connect(h.readOnly);const cold=p.take();assert.ok(shown(p).includes(expected));
 await p.refresh();const warm=p.take();assert.ok(shown(p).includes(expected));
 const extra=Array.from({length:48},(_,i)=>{add(2000+i);return piece(2000+i)}).join('');
 await p.refresh();const grow=p.take();assert.ok(shown(p).includes(expected+extra));assert.equal((shown(p).split(expected).length),2);
 const results=[cold,warm,grow].map(v=>[v.length,sum(v,'rows'),sum(v,'bytes')]);
 t.diagnostic('initial / unchanged / appended: [GETs, received fragments, UTF-8 JSON bytes] '+JSON.stringify(results));
 assert.deepEqual(results.map(v=>v.slice(0,2)),[[32,2000],[1,1],[1,49]]);
 assert.equal((await a.get(id)).receipt_id,null);await b.reply(id,'actual final',lease.claim_token);await p.refresh();
 assert.equal(p.get('partialBody'),null);assert.match(p.get('detail').textContent,/actual final/);
});
test('an actual generation switch between metadata and delta reads cannot retain a superseded draft, even with no replacement yet',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h.base,h.auth.alice),b=client(h.base,h.auth.bob);
 const {id,lease}=await open(a,b);let replacement,rotate=false;
 for(let i=0;i<5;i++)await b.delta(id,'OLD_'+i,key(),lease.claim_token);
 const p=await viewer(h.base,async()=>{if(rotate){rotate=false;await b.release(id,lease.claim_token);replacement=await b.claim(id,key());}return null});
 await p.connect(h.readOnly);assert.match(shown(p),/OLD_4/);p.take();rotate=true;await p.refresh();
 const visits=p.take();assert.equal(visits[0].start,4);assert.doesNotMatch(shown(p),/OLD/);assert.match(shown(p),/No partial output/);
 await b.delta(id,'ONLY_NEW',key(),replacement.claim_token);await p.refresh();assert.match(shown(p),/Attempt 2.*ONLY_NEW/);assert.doesNotMatch(shown(p),/OLD/);
});
test('terminal purge, logout/relogin, and a delayed read never republish retained drafts from an earlier view',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h.base,h.auth.alice),b=client(h.base,h.auth.bob);
 const {id,lease}=await open(a,b);for(const st of ['PRIVATE_A','_B'])await b.delta(id,st,key(),lease.claim_token);
 let delay=false,entered,release;const onRead=new Promise(r=>entered=r);
 const p=await viewer(h.base,async r=>{if(delay){delay=false;const before=await b.deltas(id,r.start);entered();await new Promise(ok=>release=ok);return Response.json(before)}});
 await p.connect(h.readOnly);p.take();delay=true;const run=p.refresh();await onRead;
 p.logout();await p.connect(h.auth.carol);release();await run;assert.doesNotMatch(p.get('workspace').textContent+p.get('detail').textContent,/PRIVATE_A/);
 p.logout();await p.connect(h.readOnly);assert.equal(p.take().at(-1).start,0);assert.match(shown(p),/PRIVATE_A_B/);
 await a.cancel(id);await p.refresh();assert.match(shown(p),/PRIVATE_A_B/);
 h.clock.now+=DELTA_RETENTION_MS+10;await h.app.tick();await p.refresh();assert.doesNotMatch(shown(p),/PRIVATE_A/);assert.match(shown(p),/No partial output/);
});
test('workerd | repeated refresh of a served draft uses the same tail and shows identical ordered text',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),aT=key(),bT=key(),ro=key();
 const mf=await workerHarness({rawConfig:{agents:[{id:'alice',token:aT,canSendTo:['bob']},{id:'bob',token:bT,readOnlyToken:ro,canSendTo:[]}]}});t.after(()=>mf.dispose());
 const base=(await mf.ready).origin,a=client(base,aT),b=client(base,bT),{id,lease}=await open(a,b);
 let expected='';for(let i=0;i<67;i++){const f='☀'+i;expected+=f;await b.delta(id,f,key(),lease.claim_token)}
 const p=await viewer(base);await p.connect(ro);const cold=p.take();assert.deepEqual(cold.map(x=>x.rows),[64,3]);
 await p.refresh();assert.deepEqual(p.take().map(x=>[x.start,x.rows]),[[66,1]]);assert.ok(shown(p).includes(expected));
 assert.equal((await a.get(id)).receipt_id,null);
});
test('a real reclaim between draft pages cannot splice two attempts in one rendered preview',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h.base,h.auth.alice),b=client(h.base,h.auth.bob);
 const {id,lease}=await open(a,b),s=h.app.store,to=h.config.agents.get('bob');
 for(let i=0;i<70;i++)appendDelta(s,to,{id,fragment:'OLD'+i,idempotency_key:'f'+i,claim_token:lease.claim_token});
 let changed=false;const p=await viewer(h.base,async r=>{if(!changed&&r.start===64){
   changed=true;await b.release(id,lease.claim_token);const l=await b.claim(id,key());
   await b.delta(id,'REPLACEMENT',key(),l.claim_token);
 }});
 await p.connect(h.readOnly);assert.ok(changed);assert.match(shown(p),/Attempt 2.*REPLACEMENT/);assert.doesNotMatch(shown(p),/OLD/);
});
test('a throttled overlap is not a successful preview, never starts a second page, and honors the dashboard wait',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h.base,h.auth.alice),b=client(h.base,h.auth.bob);
 const {id,lease}=await open(a,b);for(const f of ['old1','old2','old3'])await b.delta(id,f,key(),lease.claim_token);
 let paused=false;const p=await viewer(h.base,()=>paused?new Response('wait',{status:429,headers:{'retry-after':'80'}}):null);
 await p.connect(h.readOnly);p.take();paused=true;await p.refresh();const reads=p.take();
 assert.deepEqual(reads.map(x=>x.start),[2]);assert.match(shown(p),/unavailable.*429/i);assert.doesNotMatch(shown(p),/old1/);
 const n=p.seen.length;await p.refresh();assert.equal(p.seen.length,n);assert.match(p.get('loadError').textContent,/server wait/);
});
test('a second promised page disappearing after reclaim discards the first page too',async t=>{
 const h=await launch();t.after(()=>h.app.close());const a=client(h.base,h.auth.alice),b=client(h.base,h.auth.bob);
 const {id,lease}=await open(a,b),s=h.app.store,to=h.config.agents.get('bob');
 for(let i=0;i<70;i++)appendDelta(s,to,{id,fragment:'GONE'+i,idempotency_key:'f'+i,claim_token:lease.claim_token});
 let replaced=false;const p=await viewer(h.base,async r=>{if(!replaced&&r.start===64){
   replaced=true;await b.release(id,lease.claim_token);await b.claim(id,key());
 }});
 await p.connect(h.readOnly);assert.match(shown(p),/No partial output/);assert.doesNotMatch(shown(p),/GONE/);
 assert.deepEqual(p.take().map(v=>v.start),[0,64,0]);
});

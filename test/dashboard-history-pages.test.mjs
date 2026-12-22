import test from 'node:test';
import assert from 'node:assert/strict';
import {page} from './dashboard-page.mjs';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
const click=(p,id)=>p.get(id).handlers.get('click')();
async function size(p,n){p.get('historySize').value=String(n);await p.get('historySize').handlers.get('change')()}
const ids=p=>[...p.get('requests').walk()].map(x=>x.dataset.requestId).filter(Boolean);
function add(h,count,start=0){
 const out=[],s=h.app.store,a=h.config.agents.get('alice'),b=h.config.agents.get('bob');
 for(let i=start;i<start+count;i++){if(i%20===0)h.clock.now+=61000;const r=s.send(a,{to:'bob',message:'row '+String(i).padStart(3,'0'),idempotency_key:key()});out.push(r.request.id);s.reply(b,r.request.id,'confirmed '+i)}
 return out;
}
test('dashboard: 205 real history records are reachable without prefetching or accumulating every row',async t=>{
 const h=await launch();t.after(()=>h.app.close());const created=add(h,205);
 h.app.store.send(h.config.agents.get('carol'),{to:'alice',message:'private third party',idempotency_key:key()});
 const calls=[],p=await page(h.base,{intercept:(path,o,qs)=>{if(path==='/v1/history')calls.push([qs.get('limit'),qs.get('after_id')]);return null}});
 await p.connect(h.readOnly);const uniq=new Set(ids(p));assert.equal(uniq.size,100);assert.deepEqual(calls,[['100',null]]);
 assert.ok(p.get('historyOlder'),'screen must expose a way beyond the first 100 records');
 assert.equal(p.get('historyNewer').disabled,true);assert.equal(p.get('historyOlder').disabled,false);
 let n=p.seen.length;await click(p,'historyOlder');assert.equal(p.seen.length,n+1,'one history GET only');
 assert.deepEqual(ids(p),created.slice(5,105).reverse());for(const x of ids(p))uniq.add(x);
 assert.match(p.get('historyPage').textContent,/Page 2/);assert.equal(p.get('copy').hidden,true);
 const firstOn2=ids(p)[0];const button=[...p.get('requests').walk()].find(e=>e.dataset.requestId===firstOn2);await button.handlers.get('click')();
 assert.match(p.get('detail').textContent,/row 104/);
 add(h,1,205);p.get('autoRefresh').checked=true;await p.tick();assert.deepEqual(ids(p),created.slice(5,105).reverse());
 assert.match(p.get('detail').textContent,/confirmed 104/);assert.equal(calls.at(-1)[1],created[105]);
 n=p.seen.length;await click(p,'historyOlder');assert.equal(p.seen.length,n+1);for(const x of ids(p))uniq.add(x);
 assert.equal(uniq.size,205);assert.deepEqual(ids(p),created.slice(0,5).reverse());assert.equal(p.get('historyOlder').disabled,true);
 await click(p,'historyOlder');assert.equal(p.seen.length,n+1,'terminal page cannot refetch');
 p.get('search').value='row 000';p.get('search').handlers.get('input')();assert.deepEqual(ids(p),[created[0]]);assert.equal(p.get('resultsCount').textContent,'1 / 5');
 p.get('search').value='';p.get('search').handlers.get('input')();await click(p,'historyNewer');assert.deepEqual(ids(p),created.slice(5,105).reverse());
 await click(p,'historyNewest');assert.match(p.get('requests').textContent,/row 205/);assert.doesNotMatch(p.get('requests').textContent,/private third party/);
 await size(p,20);assert.equal(ids(p).length,20);assert.equal(p.get('historySize').value,'20');assert.match(p.get('historyPage').textContent,/Page 1/);
 p.logout();assert.equal(ids(p).length,0);await p.connect(h.auth.carol);assert.equal(ids(p).length,1);assert.match(p.get('requests').textContent,/private third party/);
 assert.equal(p.get('historyNewer').disabled,true);assert.equal(p.get('historySize').value,'100');
});
test('dashboard: failed, paused, repeated and stale navigation do not advance the current page or mix identities',async t=>{
 const h=await launch();t.after(()=>h.app.close());const created=add(h,22),c={wall:Date.now(),mono:10};
 let mode='',resume;const p=await page(h.base,{clock:c,intercept:(path,o,qs)=>{
  if(path==='/v1/history'&&(qs.has('after_id')||qs.get('limit')==='50')){
   if(mode==='429')return new Response('wait',{status:429,headers:{'retry-after':'10'}});
   if(mode==='bad')return Response.json({requests:[{id:qs.get('after_id')}],has_more:true,next_after_id:qs.get('after_id')});
   if(mode==='held')return new Promise(resolve=>{resume=resolve});
  }return null;
 }});
 await p.connect(h.readOnly);await size(p,20);const first=ids(p);assert.equal(first.length,20);
 mode='429';await click(p,'historyOlder');assert.deepEqual(ids(p),first);assert.match(p.get('historyPage').textContent,/Page 1/);assert.match(p.get('loadError').textContent,/429/);
 const n=p.seen.length;await click(p,'historyOlder');await size(p,50);assert.equal(p.seen.length,n);assert.equal(p.get('historySize').value,'20');
 c.mono+=10000;c.wall+=10000;mode='bad';await click(p,'historyOlder');assert.match(p.get('loadError').textContent,/cursor/i);assert.deepEqual(ids(p),first);
 mode='held';const mid=click(p,'historyOlder');assert.equal(typeof resume,'function');const before=p.seen.length;await click(p,'historyOlder');await p.refresh();assert.equal(p.seen.length,before);
 p.logout();await p.connect(h.auth.carol);resume(Response.json({requests:[{id:created[0],message:'OLD SESSION'}],has_more:false,next_after_id:null}));await mid;
 assert.deepEqual(ids(p),[]);assert.doesNotMatch(p.get('requests').textContent,/OLD SESSION/);assert.equal(p.get('sessionAgent').textContent,'carol');assert.equal(p.get('historySize').value,'100');
});
test('workerd | real dashboard follows the actual history cursor with read-only access, without prefetching',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),a=key(),b=key(),ro=key();
 const mf=await workerHarness({rawConfig:{agents:[{id:'alice',token:a,canSendTo:['bob']},{id:'bob',token:b,readOnlyToken:ro,canSendTo:[]}]}});t.after(()=>mf.dispose());
 const origin=(await mf.ready).origin,sender=new RelayClient({url:origin,token:a}),created=[];
 for(let i=0;i<21;i++){const res=await sender.send({to:'bob',message:'workerd row '+i,idempotency_key:key()});created.push(res.request.id)}
 const viewer=new RelayClient({url:origin,token:ro}),before=await viewer.status(),p=await page(origin);await p.connect(ro);await size(p,20);
 assert.equal(ids(p).length,20);const n=p.seen.length;await click(p,'historyOlder');assert.deepEqual(ids(p),[created[0]]);assert.equal(p.seen.length,n+1);
 assert.equal(p.get('historyOlder').disabled,true);const row=[...p.get('requests').walk()].find(e=>e.dataset.requestId===created[0]);await row.handlers.get('click')();
 assert.match(p.get('detail').textContent,/workerd row 0/);assert.deepEqual((await viewer.status()).counts,before.counts);
});
test('dashboard: an unsuccessful older-page lookup does not discard an in-flight detail on the page that stayed visible',async t=>{
 const h=await launch();t.after(()=>h.app.close());const created=add(h,21);let resolveDetail,hold=false;
 const p=await page(h.base,{intercept:(path,o,qs)=>{
   if(hold&&path==='/v1/requests/'+created[19])return new Promise(r=>{resolveDetail=r});
   if(hold&&path==='/v1/history'&&qs.has('after_id'))return new Response('temporary',{status:502});
 }});
 await p.connect(h.readOnly);await size(p,20);const button=[...p.get('requests').walk()].find(x=>x.dataset.requestId===created[19]);
 hold=true;const selected=button.handlers.get('click')();assert.equal(typeof resolveDetail,'function');
 await click(p,'historyOlder');assert.match(p.get('loadError').textContent,/Page not changed/);assert.match(p.get('historyPage').textContent,/Page 1/);
 const ro=new RelayClient({url:h.base,token:h.readOnly});resolveDetail(Response.json(await ro.get(created[19])));await selected;
 assert.match(p.get('detail').textContent,/confirmed 19/);assert.equal(p.get('copy').hidden,false);
});

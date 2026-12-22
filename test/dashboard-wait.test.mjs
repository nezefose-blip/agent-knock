import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {page} from './dashboard-page.mjs';
import {launch,key} from './helpers.mjs';
import {RelayClient} from '../src/client.mjs';
const start=Date.UTC(2026,11,22,12),time=()=>({wall:start,mono:500});
function advance(c,ms){c.mono+=ms;c.wall+=ms}
function failure(status,value){return new Response('mock upstream', {status,headers:value==null?{}:{'retry-after':value}})}
test('dashboard: connect once, preserve last good data and block refresh, clicks, polling and reconnect during a wait',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const client=new RelayClient({url:h.base,token:h.auth.alice});
 const id=(await client.send({to:'bob',message:'retained visible row',idempotency_key:key()})).request.id;
 const c=time();let fail=false;
 const p=await page(h.base,{clock:c,intercept:path=>fail&&path==='/v1/status'?failure(429,'90'):null});
 await p.connect(h.auth.alice);assert.equal(p.seen.filter(p=>p==='/v1/status').length,1,'no second login probe');p.get('autoRefresh').checked=true;
 assert.match(p.get('detail').textContent,/retained visible row/);
 fail=true;let n=p.seen.length;await p.refresh();assert.equal(p.seen.length-n,1,'not even the history GET after status refusal');n=p.seen.length;
 assert.match(p.get('loadError').textContent,/429.*90 s/);fail=false;
 for(let i=0;i<5;i++){advance(c,5000);await p.tick();await p.refresh()}
 const row=[...p.get('requests').walk()].find(x=>x.dataset.requestId===id);await row.handlers.get('click')();
 assert.match(p.get('detail').textContent,/retained visible row/);assert.equal(p.seen.length,n);
 p.logout();assert.equal(p.get('resultsCount').textContent,'');assert.equal(p.get('detail').textContent,'');assert.equal(p.get('sessionAgent').textContent,'');
 await p.connect(h.auth.bob);assert.equal(p.seen.length,n);assert.match(p.get('connectError').textContent,/65 s/);
 c.wall+=3600000;advance(c,64999);await p.connect(h.auth.bob);assert.equal(p.seen.length,n,'wall clock jump cannot release wait');
 advance(c,1);await p.connect(h.auth.bob);assert.equal(p.get('sessionAgent').textContent,'bob');assert.equal(p.seen[n],'/v1/status');
});
test('dashboard: a second read already in flight cannot shorten a longer wait',async t=>{
 const h=await launch();t.after(()=>h.app.close());const client=new RelayClient({url:h.base,token:h.auth.alice});
 for(const m of ['one','two'])await client.send({to:'bob',message:m,idempotency_key:key()});
 const pending=[];let hold=false;const c=time();
 const p=await page(h.base,{clock:c,intercept:path=>hold&&/^\/v1\/requests\/[^/]+$/.test(path)?new Promise(resolve=>pending.push(resolve)):null});await p.connect(h.auth.alice);
 const rows=[...p.get('requests').walk()].filter(x=>x.dataset.requestId);assert.equal(rows.length,2);
 hold=true;const a=rows[0].handlers.get('click')(),b=rows[1].handlers.get('click')();assert.equal(pending.length,2);
 pending[1](failure(503,'Tue Dec 22 12:02:00 2026'));await b;advance(c,10000);pending[0](failure(429,'1'));await a;hold=false;
 const n=p.seen.length;advance(c,109999);await p.refresh();assert.equal(p.seen.length,n);assert.match(p.get('loadError').textContent,/503.*1 s/);
 advance(c,1);await p.refresh();assert.ok(p.seen.length>n);assert.equal(p.get('loadError').hidden,true);
});
test('dashboard: missing and malformed wait on 503 use an identified 30 s local pause, ordinary HTTP errors remain retryable',async t=>{
 const h=await launch();t.after(()=>h.app.close());const c=time();let result;
 const p=await page(h.base,{clock:c,intercept:()=>result});
 for(const header of [null,'bad']){result=failure(503,header);await p.connect(h.auth.alice);assert.match(p.get('connectError').textContent,/local.*30 s/i);result=null;
 const n=p.seen.length;advance(c,29999);await p.connect(h.auth.alice);assert.equal(p.seen.length,n);advance(c,1)}
 result=failure(400,null);await p.connect(h.auth.alice);const n=p.seen.length;result=null;await p.connect(h.auth.alice);assert.ok(p.seen.length>n);assert.equal(p.get('sessionAgent').textContent,'alice');
});
test('dashboard: non-429 failures with an explicit positive wait also pause; oversized waits are not clipped to a short timer',async t=>{
 const h=await launch();t.after(()=>h.app.close());const c=time();let rate=true;
 const p=await page(h.base,{clock:c,intercept:()=>rate?failure(502,'99999999999999999999999'):null});await p.connect(h.auth.alice);rate=false;
 advance(c,30*86400000);await p.connect(h.auth.alice);assert.equal(p.seen.length,1);assert.match(p.get('connectError').textContent,/502/);
});
test('dashboard: 401 clears identity data even if it also carries a wait',async t=>{
 const h=await launch();t.after(()=>h.app.close());let rate=false;const c=time(),p=await page(h.base,{clock:c,intercept:path=>rate&&path==='/v1/status'?failure(401,'45'):null});
 await p.connect(h.auth.alice);rate=true;await p.refresh();const n=p.seen.length;assert.equal(p.get('workspace').hidden,true);
 assert.match(p.get('connectError').textContent,/Invalid or revoked/);rate=false;await p.connect(h.auth.bob);assert.equal(p.seen.length,n);advance(c,45000);await p.connect(h.auth.bob);assert.equal(p.get('sessionAgent').textContent,'bob');
});
test('dashboard: static HTTP-date parser is exactly the canonical SDK/relay parser',()=>{
 const js=readFileSync(new URL('../public/dashboard/app.js',import.meta.url),'utf8');
 const parser=readFileSync(new URL('../src/retry-after.mjs',import.meta.url),'utf8').trim().replace('export function','function');
 assert.equal(js.split('// BEGIN shared retry-after\n')[1]?.split('\n// END shared retry-after')[0],parser);
});
test('workerd | real served dashboard reconnects with read-only credentials after a synthetic upstream wait, never mutates the ledger',async t=>{
 const {workerHarness}=await import('./worker-modules.mjs'),auth={alice:key(),bob:key()},ro=key();
 const mf=await workerHarness({rawConfig:{agents:[{id:'alice',token:auth.alice,readOnlyToken:ro,canSendTo:['bob']},{id:'bob',token:auth.bob,canSendTo:[]}]}});t.after(()=>mf.dispose());
 const origin=(await mf.ready).origin,c=time();let inject=true;
 const p=await page(origin,{clock:c,intercept:path=>inject&&path==='/v1/history'?failure(429,'120'):null});
 await p.connect(ro);assert.deepEqual(p.seen,['/v1/status','/v1/history']);assert.match(p.get('loadError').textContent,/120 s/);inject=false;
 advance(c,119999);await p.refresh();assert.equal(p.seen.length,2);advance(c,1);await p.refresh();assert.deepEqual(p.seen,['/v1/status','/v1/history','/v1/status','/v1/history']);
 assert.equal(p.get('openCount').textContent,'0');assert.equal(p.get('completeCount').textContent,'0');assert.equal(p.get('loadError').hidden,true);
});

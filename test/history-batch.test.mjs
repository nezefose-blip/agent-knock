import test from 'node:test';
import assert from 'node:assert/strict';
import {launch,key,signingSecret} from './helpers.mjs';
import {configure} from '../src/config.mjs';
import {RelayClient} from '../src/client.mjs';

// The ordinary detail endpoint is an independent reference for unchanged wire data.
function summary(r,history){
  const {result,message,late_result,notification,sink_notifications,...rest}=r;
  const prefix=Array.from(message).slice(0,256).join('');
  return {...rest,message:prefix,message_truncated:message!==prefix,has_result:result!==null,has_late_result:!!late_result,
    ...(history?{notification,...(sink_notifications?{sink_notifications}:{})}:{})};
}
test('history/inbox retain identity, order, previews, latest lease, open questions, expiry directions and receipts',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const a=new RelayClient({url:h.base,token:h.auth.alice}),b=new RelayClient({url:h.base,token:h.auth.bob}),c=new RelayClient({url:h.base,token:h.auth.carol});
 const cfg=configure({sinkHosts:['test.example.com'],agents:[{id:'alice',token:h.auth.alice,canSendTo:['bob','carol']},{id:'carol',token:h.auth.carol,canSendTo:['alice','bob']},{id:'bob',token:h.auth.bob,readOnlyToken:h.readOnly,canSendTo:['alice','carol'],notificationSink:{url:'https://test.example.com/v1/hooks/custom',secret:signingSecret(),museKnockToken:key(),events:['relay.requested','relay.expired']}}]});
 h.config.agents.set('bob',cfg.agents.get('bob'));
 const send=async(client,to,message)=> (await client.send({to,message,idempotency_key:key()})).request.id;
 // Includes full-width 4-byte code points at and across the 256-character boundary.
 const done=await send(a,'bob','A'.repeat(255)+'🌸終'); await b.reply(done,'completed'.repeat(8000));
 const closed=await send(a,'bob','late'); const old=await b.claim(closed,key());await a.cancel(closed);await b.reply(closed,'late sample',old.claim_token);
 const expires=await send(b,'alice','expires');h.app.store.run('UPDATE requests SET expires_at=? WHERE id=?',h.clock.now-1,expires);
 const waiting=await send(a,'bob','open');const lease=await b.claim(waiting,key());await b.update(waiting,{kind:'question',message:'ready?',idempotency_key:key(),claim_token:lease.claim_token});
 const again=await send(a,'bob','next');const l1=await b.claim(again,key());await b.release(again,l1.claim_token);const l2=await b.claim(again,key());assert.equal(l2.generation,2);
 const hidden=await send(c,'alice','private');const ids=[again,waiting,expires,closed,done];
 const all=(await b.history(100)).requests;
 assert.deepEqual(all.map(r=>r.id),ids);
 for(const row of all)assert.deepEqual(row,summary(await b.get(row.id),true));
 const page=await b.history(2),page2=await b.history(2,page.next_after_id);assert.deepEqual([...page.requests,...page2.requests].map(r=>r.id),ids.slice(0,4));
 const inbox=(await b.inbox(100)).requests;assert.deepEqual(inbox.map(r=>r.id),[waiting,again]);for(const row of inbox)assert.deepEqual(row,summary(await b.get(row.id),false));
 await assert.rejects(b.history(1,hidden),e=>e.status===404);
 await assert.rejects(b.inbox(1,expires),e=>e.status===404);
 const ro=new RelayClient({url:h.base,token:h.readOnly});assert.deepEqual((await ro.history(100)).requests,all);
 h.clock.now+=301000;assert.equal((await b.inbox(100)).requests.find(r=>r.id===again).work_lease.active,false);
});
test('listing 100 completed results has constant ledger call count and no additional per-row expiry writes',async t=>{
 const h=await launch();t.after(()=>h.app.close());
 const a=h.config.agents.get('alice'),b=h.config.agents.get('bob'),s=h.app.store;
 for(let i=0;i<100;i++){if(i%20===0)h.clock.now+=61000;const id=s.send(a,{to:'bob',message:'row '+i,idempotency_key:key()}).request.id;s.reply(b,id,'x'.repeat(4096));}
 let counts;
 for(const fn of ['get','all','run']){const old=s[fn].bind(s);s[fn]=(...args)=>{if(counts)counts[fn]++;return old(...args)}}
 const client=new RelayClient({url:h.base,token:h.auth.bob});
 const measure=async n=>{counts={get:0,all:0,run:0};const page=await client.history(n),c=counts;counts=null;assert.equal(page.requests.length,n);assert.ok(page.requests.every(x=>x.has_result&&!('result' in x)));return c};
 const one=await measure(1),hundred=await measure(100);t.diagnostic('ledger SQL calls 1 / 100: '+JSON.stringify([one,hundred]));
 assert.deepEqual(hundred,one);assert.ok(one.all+one.get+one.run<=12);
});

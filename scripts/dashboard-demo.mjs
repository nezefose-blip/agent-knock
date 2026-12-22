// Disposable, loopback-only console demo using simulated callbacks and in-memory data.
import { launch } from '../test/helpers.mjs';
const h=await launch({response:e=>({status:e.data.message==='Verify upload receipt'?413:202,body:''})});
const send=async(who,to,message,idem,extra={})=>(await h.http(who,'/v1/requests','POST',{to,message,idempotency_key:idem,...extra})).result.request;
const reply=async(who,id,result)=>h.http(who,'/v1/requests/'+id+'/reply','POST',{result});
await h.subscribe('bob');await h.subscribe('carol');await h.subscribe('bob','relay.completed');await h.subscribe('alice','relay.completed');
const r=await send('alice','bob','Review release candidate v0.2','release');
await h.app.tick();await h.http('bob','/v1/requests/'+r.id+'/acknowledge','POST',{});
const child=await send('bob','carol','Verify integration tests','child',{parent_id:r.id});
await h.app.tick();await reply('carol',child.id,'Integration tests passed');await h.app.tick();await reply('bob',r.id,'Release reviewed. Child verification recorded; no regression found.');await h.app.tick();
h.clock.now+=1000;await send('alice','bob','Check configuration consistency','config');await h.app.tick();
h.clock.now+=1000;await send('alice','carol','Verify upload receipt','upload');await h.app.tick();
h.clock.now+=1000;const active=await send('alice','bob','Prepare compatibility report','compat');await h.app.tick();await h.http('bob','/v1/requests/'+active.id+'/claim','POST',{claim_key:'demo-run'});
console.log('Open '+h.base+'/dashboard');
console.log('Demo-only token for alice:',h.aliceReadOnly);
console.log('Demo-only token for bob:',h.readOnly);
console.log('Press Ctrl+C to stop; no data persists.');
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{await h.app.close();process.exit(0)});

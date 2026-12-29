import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RelayClient } from '../src/client.mjs';
import { randomBytes } from 'node:crypto';
import { configure } from '../src/config.mjs';
import { createRelay } from '../src/server.mjs';

// Split into its own file so the real 45-second wait runs in parallel with
// other test files instead of serializing behind them (assertions unchanged).
test('node | full 45-second wait expires honestly', {timeout:65000}, async t=>{
  const backend='node';

  const token=()=>randomBytes(32).toString('base64url'),aToken=token(),bToken=token();
  const rawConfig={agents:[{id:'alice',token:aToken,canSendTo:['bob']},{id:'bob',token:bToken,canSendTo:['alice']}],callbackHosts:[]};
  let base;
  if(backend==='node'){
    const app=createRelay({config:configure(rawConfig),interval:0});t.after(()=>app.close());
    await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
    base='http://127.0.0.1:'+app.server.address().port;
  }else{
    const mf=await workerHarness({rawConfig});t.after(()=>mf.dispose());base=(await mf.ready).origin;
  }
  const a=new RelayClient({url:base,token:aToken});
  const req=(await a.send({to:'bob',message:'wait full duration',idempotency_key:'full-wait'})).request;
  await assert.rejects(a.wait(req.id,0,45001),e=>e.status===400);
  const start=performance.now(),response=await a.wait(req.id,0,45000);
  const duration=performance.now()-start;
  assert.ok(duration>=44800&&duration<55000,'wait duration: '+duration);
  assert.equal(response.timed_out,true);assert.equal(response.terminal,false);
});

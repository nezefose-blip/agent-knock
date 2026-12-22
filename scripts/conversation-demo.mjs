import assert from 'node:assert/strict';
import { launch } from '../test/helpers.mjs';
import { RelayClient } from '../src/client.mjs';
import { processStreamOnce } from '../src/stream-adapter.mjs';

const h = await launch();
try {
  await h.subscribe('alice','relay.updated');
  await h.subscribe('bob','relay.updated');
  const alice = new RelayClient({url:h.base,token:h.auth.alice});
  const bob = new RelayClient({url:h.base,token:h.auth.bob});
  const task = (await alice.send({to:'bob',message:'Review the release',idempotency_key:'demo-conversation'})).request;
  const lease = await bob.claim(task.id,'reviewer-attempt-1');
  const question = (await bob.update(task.id,{
    kind:'question',message:'Which branch?',idempotency_key:'demo-question',claim_token:lease.claim_token
  })).update;
  await bob.release(task.id,lease.claim_token);
  await h.app.tick();
  console.log('01  reviewer → operator | question:',question.message,'| request stays open');
  const answer = (await alice.update(task.id,{
    kind:'answer',message:'Release branch',idempotency_key:'demo-answer',question_id:question.id
  })).update;
  await h.app.tick();
  console.log('02  operator → reviewer | answer:',answer.message,'| same request');
  const result = await processStreamOnce(bob,async function*(_request,ctx){
    const {updates} = await ctx.updates();
    assert.equal(updates.at(-1).message,'Release branch');
    yield {type:'progress',message:'Review started'};
    yield {type:'delta',text:'Mock review of release branch: '};
    yield {type:'delta',text:'ready.'};
    yield {type:'done'};
  });
  await h.app.tick();
  const status = await alice.wait(task.id,answer.seq,0);
  assert.equal(status.terminal,true);assert.equal(status.request.result,'Mock review of release branch: ready.');
  // Unsent progress doorbells are superseded at completion; the update itself persists.
  assert.equal(h.deliveries.length,2);
  assert.equal(status.updates.at(-1).message,'Review started');
  assert.equal(status.deltas.map(d=>d.fragment).join(''),status.request.result);
  console.log('03  runtime → relay | automatic terminal receipt:',result.request.receipt_id);
  console.log('PASS — question, answer, progress, reacquired work claim and automatic result on one request.');
  console.log('Simulation only: no Gadget SDK or real AI connected.');
} finally { await h.app.close(); }

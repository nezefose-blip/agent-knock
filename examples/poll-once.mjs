import { RelayClient, processOne } from '../src/client.mjs';
// User must explicitly run this for an authorized, dedicated polling identity.
// The example handles message text as data; it never invokes a model or executes it.
const client=new RelayClient({url:process.env.AGENT_KNOCK_URL??'http://127.0.0.1:8787',token:process.env.AGENT_KNOCK_TOKEN});
const result=await processOne(client,async request=>{
  const count=request.message.trim().split(/\s+/u).length;
  return 'Example word-count adapter: '+count+' whitespace-delimited words. No external action performed.';
});
console.log(result?JSON.stringify({id:result.request.id,receipt_id:result.request.receipt_id,result:result.request.result}):'No claimable work.');

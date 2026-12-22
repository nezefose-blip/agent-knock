import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {RelayClient} from '../src/client.mjs';

export async function step(c,id){
 const r=await c.get(id);
 if(r.sender!=='muse'||r.recipient!=='chatgpt'||r.route!=='review'||r.message!=='AgentKnock colour check'||r.parent_id||r.id!==id)throw Error('Unexpected fixture');
 if(r.state==='completed'&&r.result==='青')return {receipt_id:r.receipt_id};
 const {updates,has_more}=await c.updates(id);
 const [q,a]=updates;
 if(has_more||updates.length>2||(q&&(q.kind!=='question'||q.message!=='何色ですか？'))||(a&&(a.kind!=='answer'||a.question_id!==q.id||a.message!=='青')))throw Error('Unexpected conversation');
 if(q&&!a)return {question_id:q.id};
 const {claim_token}=await c.claim(id,crypto.randomUUID());
 if(!q){
  const {update}=await c.update(id,{kind:'question',message:'何色ですか？',idempotency_key:'colour-question',claim_token});
  await c.release(id,claim_token);
  return {question_id:update.id};
 }
 await c.reply(id,'青',claim_token);
 return {receipt_id:(await c.get(id)).receipt_id};
}
if(pathToFileURL(process.argv[1]).href===import.meta.url){
 const [dir,id]=process.argv.slice(2);
 const {sub,suffix,chat}=JSON.parse(readFileSync(join(dir,'private.json')));
 if(!/^[a-z0-9-]+$/.test(sub)||!/^[a-f0-9]{16}$/.test(suffix))throw Error('Invalid installation');
 console.log(await step(new RelayClient({url:'https://akn-relay-'+suffix+'.'+sub+'.workers.dev',token:chat}),id));
}

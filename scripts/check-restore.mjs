// An explicit, synthetic offline rehearsal. Never open a user-supplied database,
// read deployment configuration, enroll a callback or contact an external peer.
import assert from 'node:assert/strict';
import {fork,spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,chmodSync,rmSync,statSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,basename} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {DatabaseSync,backup} from 'node:sqlite';
import {createRelay} from '../src/server.mjs';
import {configure} from '../src/config.mjs';
import {RelayClient} from '../src/client.mjs';

const self=fileURLToPath(import.meta.url);
const guard=fileURLToPath(new URL('../muse/update-check.mjs',import.meta.url));
const DAY=86400000,start=Date.UTC(2025,0,1),days=32;
const writeTypes=['plain','dialog','lease','cancel','expire'];
const expected={completed:96,cancelled:32,expired:32,receipts:96,questionAnswerPairs:32,lateWithoutReceipt:32,purgedDrafts:32};
function sandboxEnv(root){
  return {TMPDIR:root,TEMP:root,TMP:root,HOME:root,LANG:'C.UTF-8',
    ...(process.platform==='win32'&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})};
}
function runChild(root,input){
  return new Promise((resolve,reject)=>{
    const p=fork(self,['--private-drill-child'],{cwd:root,env:sandboxEnv(root),execArgv:[],stdio:['ignore','ignore','ignore','ipc']});
    let result;
    p.once('message',msg=>{result=msg});
    const timer=setTimeout(()=>p.kill(),30000);
    p.once('error',e=>{clearTimeout(timer);reject(e)});
    p.once('exit',(code,signal)=>{clearTimeout(timer);if(code!==0||signal||!result?.ok)reject(Error('Synthetic '+input.stage+' process did not complete (day '+input.day+')'));else resolve(result.value)});
    p.send(input);
  });
}
function checkOffline(root,mode,id,...files){
  const p=spawnSync(process.execPath,[guard,mode,id,...files],{cwd:root,env:sandboxEnv(root),encoding:'utf8',timeout:30000});
  if(p.status!==0)throw Error('Offline '+mode+' did not pass');return JSON.parse(p.stdout);
}
async function writeDay(day,a,b){
  const newRows=[];
  for(const type of writeTypes){
    const input={to:'bob',message:'Synthetic '+type+' '+day,idempotency_key:'day-'+day+'-'+type};
    const sent=await a.send(input);assert.equal(sent.duplicate,false);const id=sent.request.id,
      repeat=await a.send(input);assert.equal(repeat.duplicate,true);assert.equal(repeat.request.id,id);
    const row={day,type,id};
    if(type==='cancel'){
      await a.cancel(id);const late=await b.reply(id,'late '+day);
      assert.equal(late.late,true);assert.equal(late.request.receipt_id,null);
    }else if(type!=='expire'){
      let token;
      if(type==='dialog'){
        const q=await b.update(id,{kind:'question',message:'Synthetic question?',idempotency_key:'q'});
        await a.update(id,{kind:'answer',question_id:q.update.id,message:'green',idempotency_key:'a'});row.question=q.update.id;
      }else if(type==='lease'){
        const old=await b.claim(id,'initial');await b.delta(id,'old','d0',old.claim_token);await b.release(id,old.claim_token);
        const claim=await b.claim(id,'new');assert.equal(claim.generation,2);token=claim.claim_token;
        await b.delta(id,'new','d1',token);assert.deepEqual((await a.deltas(id)).deltas.map(d=>d.fragment),['new']);
      }
      row.result='durable '+type+' '+day;row.receipt=(await b.reply(id,row.result,token)).request.receipt_id;
    }
    newRows.push(row);
  }
  return newRows;
}
async function readRestored(rows,a){
  const receipts=new Set(),counts={completed:0,cancelled:0,expired:0,receipts:0,questionAnswerPairs:0,lateWithoutReceipt:0,purgedDrafts:0};
  for(const row of rows){
    const r=await a.get(row.id);const state=row.type==='cancel'?'cancelled':row.type==='expire'?'expired':'completed';
    assert.equal(r.id,row.id);assert.equal(r.state,state);counts[state]++;
    if(state==='completed'){assert.equal(r.result,row.result);assert.equal(r.receipt_id,row.receipt);receipts.add(r.receipt_id)}
    else{assert.equal(r.receipt_id,null);if(state==='cancelled'){assert.equal(r.late_result.result,'late '+row.day);counts.lateWithoutReceipt++}}
    if(row.type==='dialog'){const us=(await a.updates(row.id)).updates;assert.equal(us.length,2);assert.equal(us[0].id,row.question);assert.equal(us[1].question_id,row.question);assert.equal(us[1].message,'green');counts.questionAnswerPairs++}
    if(row.type==='lease'){assert.equal((await a.deltas(row.id)).deltas.length,0);assert.equal(r.work_lease.generation,2);assert.equal(r.work_lease.active,false);counts.purgedDrafts++}
  }
  counts.receipts=receipts.size;assert.deepEqual(counts,expected);
  const status=await a.status();assert.deepEqual(status.counts,{pending:0,acknowledged:0,completed:expected.completed,expired:expected.expired,cancelled:expected.cancelled});
  return counts;
}
async function session({raw,stage,day,rows,owner}){
  // Refuse accidental private-child use in an existing checkout or data directory.
  if(!basename(process.cwd()).startsWith('agentknock-synthetic-restore-')||
     typeof owner!=='string'||readFileSync('.drill-owner','utf8')!==process.ppid+':'+owner||
     !['day','settle','restore'].includes(stage))throw Error('Not the current private drill directory');
  const config=configure(raw),now=start+day*DAY;let outbound=0;
  const app=createRelay({config,dbPath:stage==='restore'?'rehearsed.sqlite':'relay.sqlite',now:()=>now,interval:0,
    post:async()=>{outbound++;throw Error('No external transport allowed')}});
  try{
    await new Promise((resolve,reject)=>{app.server.once('error',reject);app.server.listen(0,'127.0.0.1',resolve)});
    const url='http://127.0.0.1:'+app.server.address().port,[a,b]=raw.agents.map(v=>new RelayClient({url,token:v.token}));
    const id=(await a.status()).ledger_id;if(raw.expectedLedgerId)assert.equal(id,raw.expectedLedgerId);
    // The harness drives maintenance after each advance of simulated time.
    await app.tick();
    if(stage==='restore')return await readRestored(rows,a);
    if(stage==='settle'){const count=(await a.status()).counts;assert.equal(count.pending+count.acknowledged,0);return {quiet:true}}
    assert.equal(stage,'day');if(day){
      const previous=rows.find(r=>r.day===day-1&&r.type==='lease'),expiry=rows.find(r=>r.day===day-1&&r.type==='expire');
      assert.equal((await a.deltas(previous.id)).deltas.length,0);assert.equal((await a.get(previous.id)).receipt_id,previous.receipt);
      assert.equal((await a.get(expiry.id)).state,'expired');
    }
    return {ledgerId:id,rows:await writeDay(day,a,b)};
  }finally{await app.close();assert.equal(outbound,0)}
}
async function run(){
  const root=mkdtempSync(join(tmpdir(),'agentknock-synthetic-restore-'));
  try{
    const owner=randomBytes(32).toString('hex');
    writeFileSync(join(root,'.drill-owner'),process.pid+':'+owner,{mode:0o600,flag:'wx'});
    const raw={requestTtlMs:60000,agents:['alice','bob'].map((id,i)=>({id,token:randomBytes(36).toString('base64url'),canSendTo:i?[]:['bob']}))},rows=[];
    for(let i=0;i<days;i++){
      const r=await runChild(root,{raw,owner,stage:'day',day:i,rows:rows.slice(-writeTypes.length)});
      raw.expectedLedgerId??=r.ledgerId;rows.push(...r.rows);
    }
    await runChild(root,{raw,owner,stage:'settle',day:days+1,rows:[]});
    const file=join(root,'relay.sqlite'),copy=join(root,'backup.sqlite'),restored=join(root,'rehearsed.sqlite');
    const initial=readFileSync(file);const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1',{readOnly:true});
    try{await backup(db,copy)}finally{db.close()}chmodSync(copy,0o600);const checkpoint=readFileSync(copy);
    const id=raw.expectedLedgerId;
    assert.equal(checkOffline(root,'inspect',id,copy).quiet,true);assert.equal(checkOffline(root,'rehearse',id,copy,restored).ok,true);
    assert.equal(checkOffline(root,'compare',id,copy,restored).ok,true);
    const verified=await runChild(root,{raw,owner,stage:'restore',day:days+1,rows});
    assert.deepEqual(readFileSync(file),initial);assert.deepEqual(readFileSync(copy),checkpoint);
    return {ok:true,simulatedDays:days,dailyNodeProcesses:days,requests:rows.length,verified,
      backupBytes:statSync(copy).size,offlineChecks:['inspect','rehearse','compare'],originalUnchanged:true,backupUnchanged:true,externalPosts:0};
  }finally{rmSync(root,{recursive:true,force:true})}
}
process.umask(0o077);
if(process.argv.length===3&&process.argv[2]==='--private-drill-child'&&typeof process.send==='function'){
  process.once('message',async payload=>{try{const value=await session(payload);process.send({ok:true,value},()=>process.disconnect())}
    catch{process.exitCode=1;process.send({ok:false},()=>process.disconnect())}});
}else if(process.argv.length===2){try{console.log(JSON.stringify(await run(),null,2))}catch(e){console.error(e.message);process.exitCode=1}}
else{console.error('Use npm run check:restore with no arguments. Real database paths and configuration are not accepted.');process.exitCode=2}

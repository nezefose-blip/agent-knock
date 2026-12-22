import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
const entry=fileURLToPath(new URL('../scripts/check-restore.mjs',import.meta.url));
const read=(p)=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
function invoke(args,options){
  return new Promise((resolve,reject)=>{const c=spawn(process.execPath,[entry,...args],{...options,timeout:90000});
    let out='',err='';c.stdout.on('data',v=>out+=v);c.stderr.on('data',v=>err+=v);c.on('error',reject);c.on('close',(code,signal)=>resolve({code,signal,out,err}))});
}
test('offline restore acceptance uses only a fresh private workspace and ignores deployment configuration',async t=>{
 const root=mkdtempSync(join(tmpdir(),'knock-drill-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const cwd=join(root,'unrelated'),tmp=join(root,'scratch');mkdirSync(cwd,{mode:0o700});mkdirSync(tmp,{mode:0o700});
 const db=join(cwd,'relay.sqlite'),cfg=join(cwd,'config.json');writeFileSync(db,'untouched database sentinel');writeFileSync(cfg,'invalid configuration sentinel');
 const env={...process.env,TMPDIR:tmp,TMP:tmp,TEMP:tmp,HOME:cwd,AGENT_KNOCK_DB:db,AGENT_KNOCK_CONFIG:cfg,AGENT_KNOCK_URL:'https://invalid.invalid'};
 const denied=await invoke([db],{cwd,env});assert.equal(denied.code,2);assert.deepEqual(readdirSync(tmp),[]);
 const run=await invoke([],{cwd,env});assert.equal(run.signal,null);assert.equal(run.code,0,run.err);const o=JSON.parse(run.out);
 assert.deepEqual(o.verified,{completed:96,cancelled:32,expired:32,receipts:96,questionAnswerPairs:32,lateWithoutReceipt:32,purgedDrafts:32});
 assert.deepEqual([o.ok,o.simulatedDays,o.dailyNodeProcesses,o.requests,o.externalPosts,o.originalUnchanged,o.backupUnchanged],[true,32,32,160,0,true,true]);assert.deepEqual(o.offlineChecks,['inspect','rehearse','compare']);
 assert.equal(readFileSync(db,'utf8'),'untouched database sentinel');assert.equal(readFileSync(cfg,'utf8'),'invalid configuration sentinel');
 assert.deepEqual(readdirSync(cwd).sort(),['config.json','relay.sqlite']);assert.deepEqual(readdirSync(tmp),[]);
});
test('public historical evidence remains pinned; a later verification note cannot silently replace it',()=>{
 const changelog=read('CHANGELOG.md'),ja=read('docs/README.ja.md'),live=read('docs/live-test.md'),chat=read('docs/chatgpt.md'),muse=read('docs/muse-direct.md'),main=read('README.md');
 for(const i of [2,3,4,5,6,7,8])assert.match(changelog.split('# v0.16.'+i+' —')[1].split('\n# ')[0],new RegExp('docs/verification-v16'+i+'\\.md'));
 for(const [old,target] of [[11,12],[10,11],[3,4],[2,3],[1,2]])assert.ok(main.split('**From v0.16.'+old+' ')[1].split('\n')[0].includes('verification-v16'+target+'.md'));
 assert.ok(ja.includes('[実ChatGPT検証の記録](verification-v07.md)'));assert.ok(live.includes('](verification-v07.md)'));assert.ok(chat.includes('](verification-v07.md)'));
 assert.ok(read('docs/verification-v07.md').includes('Live ChatGPT E2E gate — PASS on v0.6.0'));
 assert.ok(read('docs/verification-v08.md').includes('v0.7'));assert.ok(muse.includes('[v0.16.2 verification](verification-v162.md)'));
});

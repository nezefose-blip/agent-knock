import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {workerModules,workerHarness} from './worker-modules.mjs';
const parser=fileURLToPath(new URL('../scripts/worker-module-graph.mjs',import.meta.url));
const link=fileURLToPath(new URL('../scripts/check-worker-links.mjs',import.meta.url));
const flags=['--no-warnings=ExperimentalWarning','--experimental-vm-modules'];

test('real Worker harness descriptors statically link normal and age fixtures, without executing Worker code',()=>{
  const normal=workerModules(),aged=workerModules({ageFixture:true});
  assert.equal(basename(normal[0].path),'worker.mjs');assert.deepEqual(normal.map(x=>x.path),aged.map(x=>x.path));
  assert.equal(normal.filter(m=>basename(m.path)==='text-page.mjs').length,1);
  for(let i=0;i<normal.length;i++){
    assert.equal(normal[i].contents,readFileSync(normal[i].path,'utf8'));
    assert.equal(aged[i].contents===normal[i].contents,i!==0);
  }
  assert.equal(typeof workerHarness,'function');
  const out=execFileSync(process.execPath,[...flags,link],{encoding:'utf8'});
  assert.match(out,/\(unaltered\); no execution/);assert.match(out,/\(aging fixture\); no execution/);
});

test('graph discovers transitive multiline exports and cycles once; ignores incidental text; missing module fails',t=>{
  const d=mkdtempSync(join(tmpdir(),'knock-static-'));t.after(()=>rmSync(d,{recursive:true,force:true}));mkdirSync(join(d,'sub'));
  writeFileSync(join(d,'worker.mjs'),"import{a}from'./sub/a.mjs';\nexport {a}; // import './bogus.mjs';\nconst s=\"import './bogus.mjs'\"; throw Error('must not evaluate');");
  writeFileSync(join(d,'sub/a.mjs'),"export {\n x as a\n} from '../shared.mjs'; import '../worker.mjs';");
  writeFileSync(join(d,'shared.mjs'),"export const x=1;");
  const parse=()=>JSON.parse(execFileSync(process.execPath,[...flags,parser,d],{encoding:'utf8'}));
  assert.deepEqual(parse(),['worker.mjs','sub/a.mjs','shared.mjs']);
  writeFileSync(join(d,'shared.mjs'),"export * from './absent.mjs';");
  const result=spawnSync(process.execPath,[...flags,parser,d],{encoding:'utf8'});
  assert.notEqual(result.status,0);assert.match(result.stderr,/absent\.mjs/);
});

test('source-link check fails for the previously omitted module and for mismatched named exports',()=>{
  const driver=new URL('../scripts/check-worker-links.mjs',import.meta.url).href;
  const list=new URL('./worker-modules.mjs',import.meta.url).href;
  const code=`
    import assert from 'node:assert/strict';
    import {linkWorkerModules} from ${JSON.stringify(driver)};
    import {workerModules} from ${JSON.stringify(list)};
    const descriptors=workerModules();
    const isText=item=>item.path.endsWith('text-page.mjs');
    await assert.rejects(linkWorkerModules(descriptors.filter(m=>!isText(m))),/Missing Worker module: .*text-page/);
    await assert.rejects(linkWorkerModules(descriptors.map(m=>isText(m)?{...m,contents:'export const wrongName=0;'}:m)),/does not provide an export named 'sliceText'/);
  `;
  execFileSync(process.execPath,[...flags,'--input-type=module','-e',code],{encoding:'utf8'});
});

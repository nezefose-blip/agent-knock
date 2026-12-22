// Shared by the actual Miniflare harness and its dependency-free packaging check.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../src/',import.meta.url));
const parser=fileURLToPath(new URL('../scripts/worker-module-graph.mjs',import.meta.url));
let names;
export function workerModules({ageFixture=false}={}){
  names??=JSON.parse(execFileSync(process.execPath,['--no-warnings=ExperimentalWarning','--experimental-vm-modules',parser,root],{encoding:'utf8'}));
  return names.map(name=>{
    const path=resolve(root,name);let contents=readFileSync(path,'utf8');
    if(ageFixture&&name==='worker.mjs'){
      const marker='async handle(req){';
      if(contents.split(marker).length!==2)throw Error('Worker aging fixture hook no longer matches the entrypoint exactly once');
      contents=contents.replace(marker,marker+`if(req.headers.get('x-fixture-age')){this.store.run("UPDATE deliveries SET accepted_at=accepted_at-3601000");this.store.run("DELETE FROM sink_pacing")}`);
    }
    return {type:'ESModule',path,contents};
  });
}

// Loading the helper must never require development dependencies. Only actual
// workerd test cases load Miniflare; they fail normally if it isn't installed.
export async function workerHarness(options){
  return (await import('./worker-harness.mjs')).createWorkerHarness(options);
}

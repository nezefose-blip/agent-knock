// Node's ESM linker checks the exact modules given to Miniflare, without running
// app code. cloudflare:workers is a link-only shim, not a substitute for workerd.
import {SourceTextModule,SyntheticModule} from 'node:vm';
import {resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import * as nodeCrypto from 'node:crypto';
import {workerModules} from '../test/worker-modules.mjs';

export async function linkWorkerModules(descriptors){
  const modules=new Map();
  for(const item of descriptors){
    if(item.type!=='ESModule'||modules.has(item.path))throw Error('Unexpected or duplicate Worker descriptor');
    modules.set(item.path,new SourceTextModule(item.contents,{identifier:item.path}));
  }
  const externals=new Map([['cloudflare:workers',new SyntheticModule(['DurableObject'],()=>{})],
    ['node:crypto',new SyntheticModule(Object.keys(nodeCrypto),()=>{})]]);
  await modules.get(descriptors[0].path).link((specifier,ref)=>{
    if(externals.has(specifier))return externals.get(specifier);
    const target=modules.get(resolve(dirname(ref.identifier),specifier));
    if(!target)throw Error('Missing Worker module: '+specifier+' from '+ref.identifier);
    return target;
  });
  if([...modules.values()].some(mod=>mod.status!=='linked'))throw Error('Worker fixture contains unreachable modules');
  return modules.size;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  for(const ageFixture of [false,true])console.log('Linked '+await linkWorkerModules(workerModules({ageFixture}))+' Worker modules ('+(ageFixture?'aging fixture':'unaltered')+'); no execution.');
}

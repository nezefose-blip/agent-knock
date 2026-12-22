// Parse this project's static ESM graph without evaluating Worker code. Run on Node 24+.
import {readFileSync} from 'node:fs';
import {resolve,relative,dirname,extname,isAbsolute,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SourceTextModule} from 'node:vm';

const root=resolve(process.argv[2]??fileURLToPath(new URL('../src/',import.meta.url)));
const seen=new Set(),externals=new Set(['cloudflare:workers','node:crypto']);
function visit(file){
  if(seen.has(file))return;
  const name=relative(root,file);
  if(isAbsolute(name)||name==='..'||name.startsWith('..'+sep)||extname(file)!=='.mjs')
    throw Error('Unexpected local Worker module: '+name);
  seen.add(file);
  const module=new SourceTextModule(readFileSync(file,'utf8'),{identifier:name});
  const specs=module.moduleRequests?.map(request=>request.specifier)??module.dependencySpecifiers;
  for(const spec of specs){
    if(externals.has(spec))continue;
    if(!spec.startsWith('./')&&!spec.startsWith('../'))throw Error('Unrecognized Worker external '+spec+' in '+name);
    visit(resolve(dirname(file),spec));
  }
}
visit(resolve(root,'worker.mjs'));
process.stdout.write(JSON.stringify([...seen].map(file=>relative(root,file).split(sep).join('/'))));

import test from 'node:test';
import { mkdtemp,rm,symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run=promisify(execFile);
for(const backend of ['Node','workerd'])for(const version of ['08','09','10','11','12','13','15'])test((backend==='Node'?'node':'workerd')+' | exact v0.'+Number(version)+' fixture → current: '+backend+' migration, waiting rebind and rollback fence',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'aknock-migration-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  await run('tar',['-xzf',resolve('test/fixtures/v'+version+'-source.tar.gz'),'-C',dir]);
  if(backend==='workerd')await symlink(resolve('node_modules'),join(dir,'node_modules'),'junction');
  const r=await run(process.execPath,['scripts/check-v08-upgrade.mjs',dir,backend],{timeout:60000});
  t.diagnostic(r.stdout.trim());
});

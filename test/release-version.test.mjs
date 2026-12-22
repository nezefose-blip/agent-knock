import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {VERSION} from '../src/version.mjs';
import {SCHEMA_VERSION} from '../src/schema.mjs';
import {RelayClient} from '../src/client.mjs';
import {launch} from './helpers.mjs';

test('release metadata, live Node health, modern discovery and legacy initialize agree', async t=>{
  const read=name=>JSON.parse(readFileSync(new URL('../'+name,import.meta.url),'utf8'));
  const pkg=read('package.json'),lock=read('package-lock.json');
  assert.equal(VERSION,pkg.version);
  assert.equal(lock.version,VERSION);assert.equal(lock.packages[''].version,VERSION);
  assert.equal(SCHEMA_VERSION,10);
  const h=await launch();t.after(()=>h.app.close());
  const client=new RelayClient({url:h.base,token:h.auth.bob});
  assert.equal((await client.health()).version,VERSION);
  const modern=await client.rpc('server/discover');
  assert.equal(modern._meta['io.modelcontextprotocol/serverInfo'].version,VERSION);
  const legacy=await client.rpc('initialize',{protocolVersion:'2025-11-25'},false);
  assert.equal(legacy.serverInfo.version,VERSION);
});

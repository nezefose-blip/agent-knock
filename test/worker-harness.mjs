import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { workerModules } from './worker-modules.mjs';
import { fileURLToPath } from 'node:url';

const src=fileURLToPath(new URL('../src/',import.meta.url));
const assets=fileURLToPath(new URL('../public/',import.meta.url));
export function createWorkerHarness({ageFixture=false,rawConfig, outboundService, resourcePersistencePath}={}){
  return new Miniflare(convertV4MiniflareOptions({
    name:'agent-knock-contract',
    modules:workerModules({ageFixture}),
    modulesRoot:src,compatibilityDate:'2026-12-16',compatibilityFlags:['nodejs_compat'],
    durableObjects:{RELAY:{className:'RelayLedger',useSQLite:true}},
    bindings:{AGENT_KNOCK_CONFIG:JSON.stringify(rawConfig)},
    assets:{directory:assets,binding:'ASSETS',run_worker_first:true,routerConfig:{has_user_worker:true},assetConfig:{html_handling:'none'}},
    outboundService:outboundService??(()=>new Response('unconfigured callback',{status:502})),
    ...(resourcePersistencePath?{resourcePersistencePath}:{}),logRequests:false,enableDevRegistry:false,
    cf:false
  }));
}

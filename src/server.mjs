import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { Store } from './store.mjs';
import { nodeDatabase } from './adapters/node-db.mjs';
import { securePost } from './adapters/node-post.mjs';
import { dashboard } from './dashboard.mjs';
import { createHandler } from './http.mjs';
import { drainLane } from './delivery.mjs';

export function createRelay({config,dbPath=':memory:',now=Date.now,post,interval=500,beforeLedgerWrite}){
  const store=new Store(nodeDatabase(dbPath,{mustExist:!!config.expectedLedgerId,beforeWrite:beforeLedgerWrite}),config,now);
  const transport=post??((url,headers,b,channel,mode)=>securePost(url,headers,b,channel==='sink'?config.sinkHosts:config.callbackHosts,mode));
  const handle=createHandler({store,post:transport,assets:dashboard});
  const processing=new Map();let stopped=false,closing;
  const tick=()=>{if(stopped)return Promise.resolve();
    try{if(!store.hasDueWork())return Promise.all(processing.values())}
    catch{console.error('AgentKnock outbox readiness check failed.');return Promise.all(processing.values())}
    for(const channel of ['mcp','sink'])if(!processing.has(channel))processing.set(channel,drainLane(store,transport,channel,undefined,undefined,()=>stopped).catch(()=>console.error('AgentKnock outbox tick failed.')).finally(()=>processing.delete(channel)));return Promise.all(processing.values())};
  const timer=interval>0?setInterval(tick,interval):null;timer?.unref();
  const server=createServer(async(req,res)=>{
    const abort=new AbortController();res.once('close',()=>abort.abort());
    try{
      const hasBody=!['GET','HEAD'].includes(req.method)&&(req.headers['content-length']!=null||req.headers['transfer-encoding']!=null);
      // Trust only exact configured public authority or explicit loopback;
      // do not derive a public origin from attacker-controlled Host/forwarded headers.
      const host=req.headers.host;
      const loopback=typeof host==='string'&&/^(localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/.test(host);
      const publicHost=config.publicOrigin&&new URL(config.publicOrigin).host;
      if(!loopback&&host!==publicHost||typeof req.url!=='string'||!req.url.startsWith('/')||req.url.startsWith('//')){
        res.writeHead(403,{'content-type':'application/json','cache-control':'no-store'});res.end('{"error":{"code":"host_not_allowed","message":"Configure publicOrigin and preserve Host at the TLS proxy"}}');return;
      }
      const origin=host===publicHost?config.publicOrigin:'http://'+host;
      const request=new Request(origin+req.url,{method:req.method,headers:req.headers,signal:abort.signal,...(hasBody?{body:Readable.toWeb(req),duplex:'half'}:{})});
      const response=await handle(request);
      if(res.destroyed)return;
      if(stopped)res.shouldKeepAlive=false;
      res.writeHead(response.status,Object.fromEntries(response.headers));
      if(response.body)Readable.fromWeb(response.body).pipe(res);else res.end();
    }catch{
      if(!res.headersSent&&!res.destroyed){res.writeHead(500,{'content-type':'application/json'});res.end('{"error":{"code":"internal_error","message":"Internal error"}}')}
    }
  });
  server.requestTimeout=60000;server.headersTimeout=10000;server.maxHeadersCount=64;
  function close(){
    if(!closing)closing=(async()=>{
      stopped=true;if(timer)clearInterval(timer);
      const closed=server.listening?new Promise(r=>server.close(r)):Promise.resolve();
      // Only long waits are interrupted. In-flight mutations are allowed to
      // complete; in-flight deliveries must settle and record their outcome.
      store.interruptWaitsForShutdown();
      await closed;await Promise.all(processing.values());store.close();
    })();
    return closing;
  }
  return {server,store,tick,close};
}

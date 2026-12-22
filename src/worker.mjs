import { DurableObject } from 'cloudflare:workers';
import { Store } from './store.mjs';
import { configure } from './config.mjs';
import { durableDatabase } from './adapters/do-db.mjs';
import { workerPost } from './adapters/worker-post.mjs';
import { workerAssets } from './adapters/worker-assets.mjs';
import { createHandler, authenticateRequest, checkOrigin, errorResponse, json } from './http.mjs';
import { VERSION } from './version.mjs';
import { RelayError } from './errors.mjs';
import { SCHEMA_VERSION } from './schema.mjs';
import { drainLane } from './delivery.mjs';

export class RelayLedger extends DurableObject {
  constructor(ctx, env){
    super(ctx,env);
    // One coordination atom per private installation, preserving cross-agent ACID.
    const config=configure(JSON.parse(env.AGENT_KNOCK_CONFIG));
    this.pendingAlarm=Promise.resolve();this.processing=new Map();
    this.store=new Store(durableDatabase(ctx.storage),config,Date.now,{
      onEnqueue:()=>{
        // Invoked synchronously after commit, before response. Ensure delivery is
        // immediately scheduled even when no other fetch ever arrives.
        const scheduled=ctx.storage.setAlarm(Date.now());
        this.pendingAlarm=scheduled;
        ctx.waitUntil(scheduled);
      }
    });
    this.post=(url,h,b,channel,mode)=>workerPost(url,h,b,channel==='sink'?config.sinkHosts:config.callbackHosts,mode);
    this.handleRequest=createHandler({store:this.store,post:this.post,assets:()=>null});
    // Migration or restart can make previously exhausted deliveries due.
    // Reconcile even when the first authenticated operation is a read.
    ctx.waitUntil(this.reconcile().catch(()=>{}));
  }
  async handle(req){
    try{authenticateRequest(this.store.cfg,req)}catch(e){return errorResponse(e)}
    // The HTTP dispatcher calls this after auth and (for MCP) wire validation,
    // before any ledger operation. Static metadata needs no recovery alarm.
    let armed=false;
    const response=await this.handleRequest(req,async()=>{
      try{
        const scheduled=await this.ctx.storage.getAlarm();
        if(scheduled===null||scheduled>Date.now()+30000)await this.ctx.storage.setAlarm(Date.now()+30000);
        armed=true;
      }catch{throw new RelayError('ledger_unavailable','Relay ledger unavailable',503)}
    });
    if(armed){
      // A successful durable commit must not become a false 503 because a
      // subsequent alarm reconciliation failed. Pre-arm already exists.
      this.ctx.waitUntil(this.pendingAlarm.then(()=>this.reconcile()).catch(()=>{}));
    }
    return response;
  }
  async reconcile(){
    const current=await this.ctx.storage.getAlarm();
    const due=this.store.nextWakeAt([...this.processing.keys()]);
    if(due===null){if(current!==null)await this.ctx.storage.deleteAlarm()}
    else{
      const target=Math.max(Date.now(),due);
      if(current!==target)await this.ctx.storage.setAlarm(target);
    }
  }
  async alarm(){
    // A watchdog survives interrupted drains; claim leases fence duplicate jobs.
    await this.ctx.storage.setAlarm(Date.now()+30000);
    for(const channel of ['mcp','sink'])if(!this.processing.has(channel)){
      const work=drainLane(this.store,this.post,channel).catch(()=>{}).finally(()=>{this.processing.delete(channel);return this.reconcile()});
      this.processing.set(channel,work);this.ctx.waitUntil(work);
    }
    await this.reconcile();
  }
}
export default {
  async fetch(req,env){
    try{checkOrigin(req)}catch(e){return errorResponse(e)}
    const path=new URL(req.url).pathname;
    // Static resources and sanitized configuration diagnosis never reach the DO.
    const asset=await workerAssets(env.ASSETS)(req,path);if(asset)return asset;
    let config;
    const diagnosis=()=>{
      if(typeof env.AGENT_KNOCK_CONFIG!=='string')return 'config_missing';
      try{config=configure(JSON.parse(env.AGENT_KNOCK_CONFIG));return 'config_ok'}catch{return 'config_invalid'}
    };
    const code=diagnosis();
    if(req.method==='GET'&&path==='/health')return json(code==='config_ok'?200:503,{ok:code==='config_ok',version:VERSION,code,schema_version:SCHEMA_VERSION,ledger_checked:false});
    if(code!=='config_ok')return json(503,{error:{code,message:'Relay configuration unavailable'}});
    try{authenticateRequest(config,req)}catch(e){return errorResponse(e)}
    try{return await env.RELAY.getByName('private-installation-v1').handle(req)}
    catch{return json(503,{error:{code:'ledger_unavailable',message:'Relay ledger unavailable'}})}
  }
};

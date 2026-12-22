import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {configure} from '../src/config.mjs';
const pin='bd3e36081aa1ff5372550ea0bdf223e829e7b730';
const [dir,sub,exported]=process.argv.slice(2);
if(!dir||!sub||!/^[a-z0-9][a-z0-9-]{0,61}$/.test(sub))throw Error('Pass new private directory and workers.dev account subdomain label');
process.umask(0o077);
const root=resolve(dir),up=exported?resolve(exported):join(root,'upstream');
if(root.startsWith(process.cwd()))throw Error('Choose private directory outside checkout');
const run=(cwd,cmd,...args)=>execFileSync(cmd,args,{cwd,stdio:'inherit'});
const token=()=>randomBytes(32).toString('base64url');
const save=(name,data)=>writeFileSync(join(root,name),JSON.stringify(data,null,2),{flag:'wx',mode:0o600});
if(!existsSync(root)){
 mkdirSync(root,{mode:0o700});
 save('private.json',{pin,sub,suffix:randomBytes(8).toString('hex'),admin:token(),hook:token(),encryption:randomBytes(32).toString('hex'),sign:'whsec_'+randomBytes(32).toString('base64'),muse:token(),chat:token(),cap:token(),operator:token()});
}
const v=JSON.parse(readFileSync(join(root,'private.json')));
if(v.pin!==pin||v.sub!==sub||!/^([a-f0-9]{16})$/.test(v.suffix))throw Error('Installation identity mismatch');
if(!existsSync(up))run(root,'git','clone','--no-checkout','https://github.com/Code-Hex/MuseKnock.git',up);
if(!existsSync(join(up,'src')))run(up,'git','checkout','--detach',pin);
if(!exported&&execFileSync('git',['rev-parse','HEAD'],{cwd:up,encoding:'utf8'}).trim()!==pin)throw Error('Upstream commit mismatch');
run(up,'sha256sum','-c',resolve('muse/upstream.sha256'));
const m='akn-muse-'+v.suffix,a='akn-relay-'+v.suffix;
const host=m+'.'+sub+'.workers.dev';
const config={routes:['review'],operatorToken:v.operator,callbackHosts:['connectors.api.openai.com'],sinkHosts:[host],agents:[
 {id:'muse',token:v.muse,canSendTo:['chatgpt'],notificationSink:{url:'https://'+host+'/v1/hooks/custom',secret:v.sign,museKnockToken:v.hook,events:['relay.updated','relay.completed','relay.expired','relay.late_result'],updateKinds:['question','blocked']}},
 {id:'chatgpt',token:v.chat,capabilityToken:v.cap,capabilityEvents:['relay.requested','relay.updated'],capabilityTools:['relay_get','relay_claim','relay_update','relay_updates','relay_renew','relay_release','relay_reply','relay_status']}]};
configure(config);
const common={compatibility_date:'2026-12-16',compatibility_flags:['nodejs_compat'],workers_dev:true,preview_urls:false,observability:{enabled:false},logpush:false};
const worker=(name,main,binding,cls)=>({...common,name,main,durable_objects:{bindings:[{name:binding,class_name:cls}]},migrations:[{tag:'v1',new_sqlite_classes:[cls]}]});
for(const [file,obj] of Object.entries({
 'relay.json':{...worker(a,resolve('src/worker.mjs'),'RELAY','RelayLedger'),assets:{directory:resolve('public'),binding:'ASSETS',run_worker_first:true,html_handling:'none'}},
 'muse.json':{...worker(m,join(up,'src/index.ts'),'INBOX','Inbox'),triggers:{crons:['*/5 * * * *']}},
 'relay-secrets.json':{AGENT_KNOCK_CONFIG:JSON.stringify(config)},
 'muse-secrets.json':{HOOK_TOKEN:v.hook,MCP_ADMIN_TOKEN:v.admin,CREDENTIAL_ENCRYPTION_KEY:v.encryption},
 'client.json':{agents:[{id:'muse',token:v.muse}]}
})){
 if(!existsSync(join(root,file)))save(file,obj);
 else if(JSON.stringify(JSON.parse(readFileSync(join(root,file))))!==JSON.stringify(obj))throw Error('Existing config differs: '+file);
}
console.log({muse:m,relay:a,host,relayOrigin:'https://'+a+'.'+sub+'.workers.dev'});

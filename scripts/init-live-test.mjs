import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
const dir=resolve(process.argv[2]??'data/live-test');
mkdirSync(dir,{recursive:true,mode:0o700});
const token=()=>randomBytes(32).toString('base64url');
const raw={
  agents:[
    {id:'test-sender',token:token(),canSendTo:['test-chatgpt'],readOnlyToken:token()},
    {id:'test-chatgpt',token:token(),canSendTo:[],capabilityToken:token(),readOnlyToken:token(),capabilityTools:['relay_get','relay_inbox','relay_claim','relay_renew','relay_release','relay_update','relay_updates','relay_wait','relay_reply','relay_status','relay_deltas'],capabilityEvents:['relay.requested','relay.updated','relay.cancelled','relay.expired']}
  ],operatorToken:token(),callbackHosts:[],publicOrigin:null,expectedLedgerId:null,maxHops:1
};
writeFileSync(join(dir,'config.json'),JSON.stringify(raw,null,2)+'\n',{flag:'wx',mode:0o600});
console.log('Created dedicated private test config. Set publicOrigin to exact public HTTPS origin for Node proxy access; configure only independently verified callback hostnames.');

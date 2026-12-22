import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
const token=()=>randomBytes(32).toString('base64url');
const cfg={agents:[{id:'operator',token:token(),canSendTo:['reviewer'],readOnlyToken:token()},{id:'reviewer',token:token(),canSendTo:['operator'],readOnlyToken:token()}],operatorToken:token(),callbackHosts:[],publicOrigin:null,expectedLedgerId:null,maxHops:3};
writeFileSync('config.json',JSON.stringify(cfg,null,2)+'\n',{flag:'wx',mode:0o600});
console.log('Generated private config.json with two unique credentials. For public TLS proxy access set publicOrigin to the exact HTTPS origin and preserve Host. Add approved callback hostnames before subscribing. Do not commit this file.');

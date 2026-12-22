// Setup operator only. Never install this command or its credentials in the receiver.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const tools=new Set(['get_setup_status','list_side_chats','create_browser_setup_link','send_test_notification','get_delivery_status','get_delivery_breaker']);
export async function callAdmin({sub,suffix,admin},name,args={},fetcher=fetch){
 if(!/^[a-z0-9][a-z0-9-]{0,61}$/.test(sub)||!/^[a-f0-9]{16}$/.test(suffix)||!/^[A-Za-z0-9_-]{43,128}$/.test(admin)||!tools.has(name))throw Error('Invalid installation or tool');
 const url='https://akn-muse-'+suffix+'.'+sub+'.workers.dev/mcp';
 const res=await fetcher(url,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+admin,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),signal:AbortSignal.timeout(60000)});
 if(!res.ok)throw Error('Muse admin HTTP '+res.status);
 const data=await res.json();
 if(data.error||data.result?.isError||!data.result?.structuredContent)throw Error('Muse admin tool failed; check setup status and host');
 return data.result.structuredContent;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 const [dir,name,arg='{}']=process.argv.slice(2);
 const data=await callAdmin(JSON.parse(readFileSync(join(dir,'private.json'))),name,JSON.parse(arg));
 // A setup link is an ephemeral credential. Show only in operator private console.
 console.log(JSON.stringify(data,null,2));
}

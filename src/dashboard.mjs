import { readFileSync } from 'node:fs';
const assets=new Map([
  ['/dashboard',['index.html','text/html; charset=utf-8']],
  ['/dashboard/',['index.html','text/html; charset=utf-8']],
  ['/dashboard/style.css',['style.css','text/css; charset=utf-8']],
  ['/dashboard/app.js',['app.js','application/javascript; charset=utf-8']]
]);
export function dashboard(req,path){
  if(req.method!=='GET'||!assets.has(path))return null;
  const [name,type]=assets.get(path);
  const headers={'content-type':type,'cache-control':'no-store','x-content-type-options':'nosniff','x-frame-options':'DENY','referrer-policy':'no-referrer','cross-origin-resource-policy':'same-origin','content-security-policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"};
  return new Response(readFileSync(new URL('../public/dashboard/'+name,import.meta.url)),{status:200,headers});
}

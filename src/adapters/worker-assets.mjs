export function workerAssets(binding){
  return async (req,path)=>{
    if(req.method!=='GET'||!['/dashboard','/dashboard/','/dashboard/style.css','/dashboard/app.js'].includes(path))return null;
    const u=new URL(req.url);
    if(path==='/dashboard'||path==='/dashboard/')u.pathname='/dashboard/index.html';
    u.search='';
    const asset=await binding.fetch(new Request(u));
    if(!asset.ok)return new Response('Asset unavailable',{status:asset.status});
    const headers=new Headers(asset.headers);
    for(const [k,v] of Object.entries({
      'cache-control':'no-store','x-content-type-options':'nosniff','x-frame-options':'DENY',
      'referrer-policy':'no-referrer','cross-origin-resource-policy':'same-origin',
      'content-security-policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    }))headers.set(k,v);
    return new Response(asset.body,{status:asset.status,headers});
  };
}

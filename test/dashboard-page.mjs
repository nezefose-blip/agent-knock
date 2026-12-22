import vm from 'node:vm';
import assert from 'node:assert/strict';
class E{
 constructor(){this.nodes=[];this.value='';this.hidden=false;this.handlers=new Map();this.dataset={}}
 set textContent(v){this.nodes=[String(v)]}
 get textContent(){return this.nodes.map(n=>typeof n==='string'?n:n.textContent).join(' ')}
 append(...v){this.nodes.push(...v)}
 prepend(...v){this.nodes.unshift(...v)}
 replaceChildren(...v){this.nodes=v}
 setAttribute(k,v){this[k]=v}
 addEventListener(k,fn){this.handlers.set(k,fn)}
 focus(){}
 *walk(){yield this;for(const n of this.nodes)if(typeof n!=='string')yield* n.walk()}
}
export async function page(origin,{intercept,clock}={}){
 const html=await(await fetch(origin+'/dashboard')).text(),js=await(await fetch(origin+'/dashboard/app.js')).text();
 const nodes=new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g),m=>[m[1],new E()]));
 const get=id=>{if(nodes.has(id))return nodes.get(id);for(const root of nodes.values())for(const n of root.walk())if(n.id===id)return n;return null};
 get('filter').value='all';const document={getElementById:get,createElement:()=>new E()};
 const seen=[];let interval=null;
 class ClockDate extends Date{static now(){return clock?.wall??Date.now()}}
 vm.runInNewContext(js,{document,window:{addEventListener(){}},Date:ClockDate,performance:{now:()=>clock?.mono??performance.now()},AbortSignal,AbortController,clearInterval(){interval=null},setInterval(fn){interval=fn;return 1},
  fetch:(path,options)=>{const url=new URL(path,origin);assert.equal(url.origin,origin);assert.equal(options.method,'GET');seen.push(url.pathname);return intercept?.(url.pathname,options,url.searchParams)??fetch(url,options)}});
 return {get,seen,tick:()=>interval?.(),logout:()=>get('logout').handlers.get('click')(),connect:async token=>{get('token').value=token;await get('connectForm').handlers.get('submit')({preventDefault(){}})},refresh:()=>get('refresh').handlers.get('click')()};
}

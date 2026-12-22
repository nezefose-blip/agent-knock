import { object } from './errors.mjs';
import { VERSION } from './version.mjs';
export const LEGACY_VERSIONS=['2025-03-26','2025-06-18','2025-11-25'];
export const MODERN_VERSION='2026-07-28';
export const SUPPORTED_VERSIONS=[MODERN_VERSION,...LEGACY_VERSIONS.slice().reverse()];
const versionKey='io.modelcontextprotocol/protocolVersion';
const capabilitiesKey='io.modelcontextprotocol/clientCapabilities';
const clientInfoKey='io.modelcontextprotocol/clientInfo';
const serverInfoKey='io.modelcontextprotocol/serverInfo';
const error=(id,status,code,message,data)=>({status,response:{jsonrpc:'2.0',id:(typeof id==='string'||Number.isFinite(id))?id:null,error:{code,message,...(data?{data}:{})}}});
function decodeName(value){
  if(typeof value!=='string')return undefined;
  if(value.startsWith('=?base64?')&&value.endsWith('?=')){
    const encoded=value.slice(9,-2);
    if(!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))return;
    const decoded=Buffer.from(encoded,'base64');
    if(decoded.toString('base64').replace(/=+$/,'')!==encoded.replace(/=+$/,''))return;
    try{return new TextDecoder('utf-8',{fatal:true}).decode(decoded)}catch{return}
  }
  if(!/^[\x09\x20-\x7e]+$/.test(value))return;
  return value;
}
export function inspectWire(headers,body){
  const header=headers['mcp-protocol-version'],meta=body?.params?._meta,declared=meta?.[versionKey];
  const modern=body?.method==='server/discover'||declared!==undefined||headers['mcp-method']!==undefined||headers['mcp-name']!==undefined||header===MODERN_VERSION;
  if(!modern)return {modern:false};
  // No dispatch occurs before the mirrored metadata has been checked.
  const fail=(field)=>error(body?.id,400,-32020,'Invalid or mismatched '+field);
  if(!object(body)||body.jsonrpc!=='2.0'||typeof body.method!=='string'||(body.id!==undefined&&typeof body.id!=='string'&&!Number.isFinite(body.id)))
    return error(body?.id,400,-32600,'Invalid Request');
  if(typeof header!=='string'||typeof declared!=='string'||header!==declared)return fail('MCP-Protocol-Version');
  if(header!==MODERN_VERSION)return error(body.id,400,-32022,'Unsupported modern protocol version',{supported:SUPPORTED_VERSIONS,requested:header});
  if(headers['mcp-method']!==body.method)return fail('Mcp-Method');
  if(['tools/call','resources/read','prompts/get'].includes(body.method)){
    const expected=body.method==='resources/read'?body.params?.uri:body.params?.name;
    if(typeof expected!=='string'||decodeName(headers['mcp-name'])!==expected)return fail('Mcp-Name');
  }
  if(!object(meta)||!object(meta[capabilitiesKey]))return error(body.id,400,-32602,'Missing client capabilities metadata');
  if(meta[clientInfoKey]!==undefined&&(!object(meta[clientInfoKey])||typeof meta[clientInfoKey].name!=='string'||typeof meta[clientInfoKey].version!=='string'))return error(body.id,400,-32602,'Invalid client info metadata');
  return {modern:true};
}
export function stampModern(response){
  if(response?.result)response.result={...response.result,resultType:'complete',_meta:{...response.result._meta,[serverInfoKey]:{name:'agent-knock',version:VERSION}}};
  return response;
}

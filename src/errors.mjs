export class RelayError extends Error {
  constructor(code, message, status = 400, retryAfterSeconds = 1) { super(message); this.code = code; this.status = status; if(status===429)this.retryAfterSeconds=Math.max(1,Math.ceil(retryAfterSeconds)); }
}
export function requireThat(ok, code, message, status=400,retryAfterSeconds) { if (!ok) throw new RelayError(code,message,status,retryAfterSeconds); }
export const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export function fields(v, allowed) { requireThat(object(v) && Object.keys(v).every(k=>allowed.includes(k)), 'invalid_arguments','Unexpected fields or invalid object'); }
export function text(v, name, max=8192) { requireThat(typeof v==='string' && v.isWellFormed() && v.trim().length>0 && Buffer.byteLength(v,'utf8')<=max,'invalid_arguments',`Invalid ${name} (max ${max} UTF-8 bytes)`); return v; }
export function key(v, name='id') { requireThat(typeof v==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v),'invalid_arguments',`Invalid ${name}`); return v; }

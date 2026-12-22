// A valid provider delay is a lower bound, not an upper bound. Only support
// HTTP-date shapes (including the two obsolete forms); Date.parse by itself
// interprets arbitrary numeric-looking strings as calendar dates.
const httpDate=/^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/i;
// Callers that expose a header to an operator may distinguish an absent or
// malformed instruction from an actual zero; existing schedulers default to 0.
export function retryAfter(value,now,invalid=0){
  if(typeof value!=='string')return invalid;
  const text=value.trim(),maxDelay=Math.max(0,8640000000000000-now);
  if(/^\d+$/.test(text))return Math.min(maxDelay,Number(text)*1000);
  if(!httpDate.test(text))return invalid;
  // asctime has no zone in its spelling; HTTP-date is always UTC.
  let source=/ GMT$/i.test(text)?text:text+' GMT';
  const obsolete=/^[A-Za-z]+, (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/i.exec(text);
  if(obsolete){
    const limit=new Date(now);limit.setUTCFullYear(limit.getUTCFullYear()+50);
    let year=Math.floor(limit.getUTCFullYear()/100)*100+Number(obsolete[3]);
    const date=()=>obsolete[1]+' '+obsolete[2]+' '+year+' '+obsolete[4]+' GMT';
    if(Date.parse(date())>+limit)year-=100;source=date();
  }
  const when=Date.parse(source);
  return Number.isFinite(when)?Math.min(maxDelay,Math.max(0,when-now)):invalid;
}

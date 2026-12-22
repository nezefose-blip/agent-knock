// Return a slice under a serialized JSON-string UTF-8 budget, with the
// protocol cursor in Unicode code points (never UTF-16 code units).
// Scan only the skipped prefix + emitted page; never allocate a full character
// array or serialize one tiny JSON document per code point.
export function sliceText(value, offset, budget){
  if(value==null)return {text:null,next_offset:0,has_more:false};
  let at=0,points=0;
  const advance=c=>c>0xffff?2:1;
  while(points<offset&&at<value.length){at+=advance(value.codePointAt(at));points++}
  const start=at;let bytes=2;
  while(at<value.length){
    const c=value.codePointAt(at);
    const size=c===34||c===92||c===8||c===9||c===10||c===12||c===13?2:
      c<32||c>=0xd800&&c<=0xdfff?6:c<=0x7f?1:c<=0x7ff?2:c<=0xffff?3:4;
    if(bytes+size>budget)break;
    bytes+=size;at+=advance(c);points++;
  }
  return {text:value.slice(start,at),next_offset:points,has_more:at<value.length};
}

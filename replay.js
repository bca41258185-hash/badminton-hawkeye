(function(root,factory){
  if(typeof module==='object' && module.exports) module.exports=factory();
  else root.HawkReplay=factory();
})(globalThis,function(){
'use strict';
function create({capacity=180,maxBytes=42*1024*1024,duration=6000}={}){
  return {frames:Array(capacity),head:0,size:0,bytes:0,maxBytes,duration};
}
function push(buffer,frame){
  const {frames,maxBytes,duration}=buffer;
  const bytes=frame.image.data.byteLength;
  if(bytes>maxBytes) return buffer;
  const next={...buffer,frames:frames.slice()};
  while(next.size&&(next.size===frames.length||next.bytes+bytes>maxBytes||
    frame.t-frames[next.head].t>duration)){
    next.bytes-=frames[next.head].image.data.byteLength;
    next.frames[next.head]=undefined;
    next.head=(next.head+1)%frames.length;
    next.size--;
  }
  next.frames[(next.head+next.size)%frames.length]=frame;
  next.size++;
  next.bytes+=bytes;
  return next;
}
function clip(buffer,t,radius=500){
  return Array.from({length:buffer.size},(_,i)=>buffer.frames[(buffer.head+i)%buffer.frames.length])
    .filter(f=>Math.abs(f.t-t)<=radius);
}
return {create,push,clip};
});

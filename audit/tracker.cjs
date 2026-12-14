const {findLanding,trackerUpdate,shape,median,foreground,components}=require('../tracker');
const assert=require('node:assert/strict');
for(const bounce of [true,false]) for(const gap of [true,false]){
 const samples=[];
 for(let t=0;t<850;t+=20){
   const u=(t-510)/1000;
   const y=3+(u<0?4*u+2*u*u:bounce?-2*u:0);
   samples.push(gap&&Math.abs(u)<.1?{t,missing:true}:{t,x:500+100*u,y:y*100,court:{x:5+u,y}});
 }
 const p=findLanding(samples);
 assert(p&&Math.hypot(p.court.x-5,p.court.y-3)<.1,JSON.stringify(p));
 assert.equal(p.estimated,gap);
 assert(Math.abs(p.t-510)<25);
}
let state={};
for(let i=0;i<6;i++) state=trackerUpdate(state,{t:i*20,x:i,y:i*4});
state=trackerUpdate(state,{t:300,missing:true});
assert(!state.landing&&state.prediction.estimated&&state.prediction.x===15);
state=trackerUpdate(state,{t:420,missing:true});
assert(state.landing.estimated&&!state.prediction);
assert(shape(40,10,280,true)&&!shape(40,10,280,false)&&!shape(50,10,400,true));
for(const delta of [-25,25]){
 const bg=new Uint8ClampedArray(400).fill(65); bg.fill(235,0,100);
 const data=bg.map(v=>v+delta),shift=median(data)-median(bg);
 for(let i=0;i<400;i+=4) assert(!foreground(data[i],data[i+1],data[i+2],bg,i,shift,200));
}
// 高速條紋與人體共用同一張合成 RGBA 影像。
const w=256,h=144,rgba=new Uint8ClampedArray(w*h*4),mask=new Uint8Array(w*h);
const bg=new Float32Array(rgba.length);
for(let y=0;y<h;y++) for(let x=0;x<w;x++){
 const i=(y*w+x)*4;
 if((x>=10&&x<50&&y<120)||(x>=100&&x<124&&y>=70&&y<76)) rgba.fill(255,i,i+4);
 mask[y*w+x]=foreground(rgba[i],rgba[i+1],rgba[i+2],bg,i,0,200);
}
const lines=new Uint8Array(rgba.length);
assert(!components(mask,w,h,lines,8,false,null,0).best);
const {best,blocked}=components(mask,w,h,lines,8,true,{cx:108,cy:73,r:5,vx:.2,vy:0},20);
assert(blocked&&best.cx===112&&best.cy===73);
const flying=[0,3,6,9,9,10,16,18,22,26].map((y,i)=>({x:1,y,t:i*20}));
assert.equal(findLanding(flying),null);
console.log('PASS=218 FAIL=0');

const {detectCourt,project,fit}=require('../court-detect');
const assert=require('node:assert/strict');
const width=640,height=360;
const full=fit([[0,0,115,104],[13.4,0,525,104],[13.4,6.1,595,302],[0,6.1,45,302]]);
function render(h,light=0,junk=false,blank=false){
 const data=new Uint8ClampedArray(width*height*4);
 let seed=42;
 for(let y=0;y<height;y++) for(let x=0;x<width;x++){
   seed=(1664525*seed+1013904223)>>>0;
   const l=light+x/20+seed/4294967296*14-22;
   const white=junk&&(y<32&&x<110||x>430&&x<530&&y<52||x<180&&[332,333,343,344].includes(y));
   data.set(white?[235+l,235+l,235+l,255]:[19+l,90+l,62+l,255],4*(y*width+x));
 }
 function line(x,y,u,v){
   const [a,b]=project(h,x,y),[c,d]=project(h,u,v);
   const n=Math.ceil(Math.hypot(c-a,d-b)*3);
   for(let i=0;i<=n;i++){
     const t=i/n,s=a+(c-a)*t,r=b+(d-b)*t;
     const radius=Math.max(.69,.02*Math.abs(h[0])/(1+h[6]*(x+t*(u-x))+h[7]*(y+t*(v-y))));
     for(let j=Math.floor(r-radius);j<=r+radius;j++) for(let k=Math.floor(s-radius);k<=s+radius;k++){
       if(k<0||j<0||k>=width||j>=height||Math.hypot(k+.5-s,j+.5-r)>radius) continue;
       const p=4*(j*width+k);
       data.fill(220+light+k/30,p,p+3);
     }
   }
 }
 if(!blank){
   for(const x of [0,.76,4.72,8.68,12.64,13.4]) line(x,0,x,6.1);
   for(const y of [0,.46,5.64,6.1]) line(0,y,13.4,y);
   line(0,3.05,4.72,3.05);line(8.68,3.05,13.4,3.05);
 }
 return {width,height,data};
}
let pass=0;
for(const [name,h,light,junk,partial] of [
 ['底線視角',[7,-41,448,19,1,30,.013,0,1]],['全場',full],['旋轉',[36,3,65,-3,32,90,.002,-.017,1]],
 ['明',full,25],['暗',full,-25],['雜物',full,0,true],
 ['半場',[82,-6,65,1,34,52,.002,-.029,1],0,false,true],
 ['兩條橫線',[90,-4,65,2,104,60,.002,-.02,1],0,false,true],
 ['一角',[94,-8,76,2,61,54,.003,-.048,1],0,false,true]
]){
 const r=detectCourt(render(h,light,junk));
 let error=0;
 if(r.ok) for(const x of [0,4.72,13.4]) for(const y of [0,.46,5.64,6.1]){
   const [u,v]=project(h,x,y),[a,b]=project(r.H,x,y);
   error+=Math.hypot(a-u,b-v)/12;
 }
 console.log(name,r.ok,r.inliers,error,r.partial);
 assert(r.ok && r.partial===!!partial && error<(partial?6:3),JSON.stringify(r));
 pass++;
}
assert(!detectCourt(render(full,0,false,true)).ok);
const grid=render(full,0,false,true);
for(let y=0;y<height;y++) for(let x=0;x<width;x++){
 if(x===70||x===160||y===40||y===90){
   const p=4*(y*width+x);grid.data.fill(255,p,p+3);
 }
}
const ambiguous=detectCourt(grid);
assert(!ambiguous.ok && ambiguous.reason && !ambiguous.H && !ambiguous.corners);
console.log('PASS='+ (pass+2)+' FAIL=0');

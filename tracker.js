(function(root,factory){
  if(typeof module==='object' && module.exports) module.exports=factory();
  else root.HawkTracker=factory();
})(globalThis,function(){
'use strict';
// t 為毫秒。x,y 是畫面座標，court 是選填的平面投影。
function predict(samples,t){
  const b=samples.at(-1),a=samples.at(-2);
  if(!b||t-b.t>300) return null;
  const k=a?(t-b.t)/(b.t-a.t):0;
  return {t,x:b.x+k*(b.x-(a||b).x),y:b.y+k*(b.y-(a||b).y),estimated:true};
}
function contact(a,b,c,d){
  const down=(b.y-a.y)/(b.t-a.t),after=(d.y-c.y)/(d.t-c.t);
  if(!(down>0 && after<down*.28)) return null;
  // 以前後兩段直線交會時間，限制在相鄰樣本之間。
  const gap=c.t-b.t;
  const fraction=((c.y-b.y)/gap-after)/(down-after);
  if(fraction>1.03) return null;
  const k=Math.max(0,Math.min(1,fraction));
  const mix=(p,q)=>p+k*(q-p);
  const estimated=!!c.gap||gap>1.8*Math.max(b.t-a.t,d.t-c.t);
  const out={t:mix(b.t,c.t),x:mix(b.x,c.x),y:b.y+down*k*gap,estimated,confidence:estimated ? .45:.9};
  if(b.court&&c.court){
    out.court={x:mix(b.court.x,c.court.x),y:mix(b.court.y,c.court.y)};
    if(a.court) out.court.y=b.court.y+(b.court.y-a.court.y)*gap*k/(b.t-a.t);
  }
  return out;
}
function trackerUpdate(state={},sample,threshold=2){
  let {samples=[],landing=null,missing=false}=state;
  const p=samples.at(-1),t=sample.t;
  if(p&&t<=p.t) return state;
  if(sample.missing){
    if(p&&t-p.t>300){
      const start=samples.at(-4);
      if(!landing&&start&&p.y-start.y>threshold&&p.y>samples.at(-2).y)
        landing={...p,estimated:true,confidence:.25};
      return {samples:[],landing,missing:true};
    }
    return {samples,landing,missing:true,prediction:predict(samples,t)};
  }
  if(p&&t-p.t>300) samples=[];
  samples=[...samples.slice(-63),{...sample,gap:missing}];
  const n=samples.length;
  if(landing&&t-landing.t>500 && sample.y<landing.y-threshold*3 &&
     (!p||sample.y<p.y)) {
    landing=null;
    samples=[sample];
  }else if(!landing&&n>=7){
    // 等待兩幀確認，避免經過白線時的質心偏移被當成反彈。
    const [start,a,b,c,d,e,f]=samples.slice(-7);
    if(b.y-start.y>threshold && a.y>=start.y &&
       Math.max(e.y,f.y)<=Math.max(b.y,c.y)+threshold*.65){
      landing=contact(a,b,c,d);
    }
  }
  return {samples,landing,missing:false};
}
function findLanding(samples,threshold=.01){
  let state={};
  for(const s of samples){
    state=trackerUpdate(state,s,threshold);
    if(state.landing) return state.landing;
  }
  return null;
}
function shape(w,h,count,fast){
  return count>=w*h*(fast ? .22:.42)&&Math.max(w,h)<=(fast?4.2:2.5)*Math.min(w,h);
}
function median(data){
  const bins=new Uint32Array(256);
  for(let i=0;i<data.length;i+=16) bins[Math.floor((data[i]+data[i+1]+data[i+2])/3)]++;
  let sum=0;
  for(let i=0;i<256;i++) if((sum+=bins[i])>=data.length/32) return i;
  return 0;
}
function foreground(r,g,b,background,i,shift,level){
  if((r+g+b)/3<Math.min(250,level+shift)||Math.max(r,g,b)-Math.min(r,g,b)>=38) return false;
  return Math.max(r-background[i],g-background[i+1],b-background[i+2])-shift>32;
}
function components(mask,w,h,lineMask,minArea,fast,track,dt){
  const gate=track ? track.r*2+.8*dt : Infinity;
  // 連通區域（四方向，迭代堆疊）
  const seen = new Uint8Array(w * h);
  const stack = [], steps = [-1,1,-w,w];
  let best = null, blocked=false;
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || seen[s]) continue;
    let count = 0, sx = 0, sy = 0;
    let minx = w, miny = h, maxx = 0, maxy = 0;
    stack.length = 0; stack.push(s); seen[s] = 1;
    while (stack.length) {
      const p = stack.pop();
      const px = p % w, py = (p - px) / w;
      count++; sx += px; sy += py;
      if (px < minx) minx = px; if (px > maxx) maxx = px;
      if (py < miny) miny = py; if (py > maxy) maxy = py;
      // 遮罩可將壓線球切成兩塊。跨過最多三個遮罩像素尋找另一側，
      // 不把被遮住的像素計入面積、質心或顏色。
      for (const step of steps) {
        let q = p + step;
        for (let gap=0;gap<=3;gap++,q+=step) {
          if (q<0 || q>=mask.length || (Math.abs(step)===1 && Math.floor(q/w)!==py)) break;
          if (mask[q]) {
            if (!seen[q]) { seen[q]=1; stack.push(q); }
            break;
          }
          if (lineMask[q*4+3]<=32) break;
        }
      }
    }
    if (count < minArea) continue;
    // 填充率與運動速度共同限制形狀
    const bw = maxx - minx + 1, bh = maxy - miny + 1;
    const fill = count / (bw * bh);
    const cx = sx/count+.5, cy = sy/count+.5;
    const maxArea = Math.max(w,h)**2 * (.002 + .003*cy/h);
    if(count>maxArea){blocked=true;continue;}
    if(!shape(bw,bh,count,fast)) continue;
    if (track && Math.hypot(cx-track.cx,cy-track.cy)>gate) continue;
    const predictionError = track ? Math.hypot(cx-track.cx-track.vx*dt,cy-track.cy-track.vy*dt) : 0;
    const score = Math.sqrt(count)*fill/(1+predictionError/5);
    if (!best || score>best.score) best = {score,cx,cy,r:Math.sqrt(count/Math.PI)};
  }
  return {best,blocked};
}
return {trackerUpdate,findLanding,predict,shape,median,foreground,components};
});

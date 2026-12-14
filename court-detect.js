(function(root,factory){
  if(typeof module==='object' && module.exports) module.exports=factory();
  else root.HawkCourtDetect=factory();
})(globalThis,function(){
'use strict';
const X=[0,.76,4.72,6.7,8.68,12.64,13.4], Y=[0,.46,3.05,5.64,6.1];
const outer=[[0,0],[13.4,0],[13.4,6.1],[0,6.1]];
function project(h,x,y){
  const d=h[6]*x+h[7]*y+1;
  return [(h[0]*x+h[1]*y+h[2])/d,(h[3]*x+h[4]*y+h[5])/d];
}
// 多交點最小平方法
function fit(points){
  const m=Array.from({length:8},()=>new Float64Array(9));
  for(const [x,y,u,v] of points){
    for(const row of [[x,y,1,0,0,0,-x*u,-y*u,u],[0,0,0,x,y,1,-x*v,-y*v,v]]){
      for(let i=0;i<8;i++) for(let j=0;j<9;j++) m[i][j]+=row[i]*row[j];
    }
  }
  for(let i=0;i<8;i++){
    let k=i;
    for(let j=i+1;j<8;j++) if(Math.abs(m[j][i])>Math.abs(m[k][i])) k=j;
    [m[i],m[k]]=[m[k],m[i]];
    const d=m[i][i];
    if(Math.abs(d)<1e-9) return null;
    for(let j=i;j<9;j++) m[i][j]/=d;
    for(let r=0;r<8;r++) if(r!==i){
      const a=m[r][i];
      for(let j=i;j<9;j++) m[r][j]-=a*m[i][j];
    }
  }
  return m.map(r=>r[8]).concat(1);
}
function maskImage({width:w,height:h,data},scale){
  const W=Math.floor(w/scale),H=Math.floor(h/scale),gray=new Float32Array(W*H);
  const mask=new Uint8Array(W*H), stride=W+1, sum=new Float64Array(stride*(H+1));
  for(let y=0;y<H;y++) for(let x=0;x<W;x++){
    const i=4*(Math.floor((y+.5)*scale)*w+Math.floor((x+.5)*scale)),p=y*W+x;
    const r=data[i],g=data[i+1],b=data[i+2],q=y*stride+x;
    gray[p]=(r+g+b)/3;
    mask[p]=gray[p]>105 && Math.max(r,g,b)-Math.min(r,g,b)<65;
    sum[q+stride+1]=gray[p]+sum[q+stride]+sum[q+1]-sum[q];
  }
  for(let y=0;y<H;y++) for(let x=0;x<W;x++){
    const p=y*W+x;
    if(!mask[p]) continue;
    const a=Math.max(0,x-8),b=Math.min(W,x+9),c=Math.max(0,y-8),d=Math.min(H,y+9);
    const mean=(sum[d*stride+b]-sum[d*stride+a]-sum[c*stride+b]+sum[c*stride+a])/((b-a)*(d-c));
    mask[p]=gray[p]>mean+32;
  }
  return {W,H,mask};
}
// 分方向擷取短白色游程的中心，再以斜率、截距累積 Hough 票數。
function family({W,H,mask},vertical){
  const n=vertical?H:W,m=vertical?W:H,points=[];
  for(let t=0;t<n;t++){
    let start=0;
    for(let u=0;u<=m;u++){
      if(u<m && mask[vertical?t*W+u:u*W+t]) continue;
      if(u>start && u-start<=11) points.push([t+.5,(start+u)/2]);
      start=u+1;
    }
  }
  const peaks=[],bins=new Uint16Array(m+n+8), offset=Math.ceil(n/2)+2;
  for(let k=-80;k<=80;k++){
    bins.fill(0);
    const a=k/100;
    for(const [t,u] of points) bins[Math.round(u-a*(t-n/2))+offset]++;
    for(let i=1;i<bins.length-1;i++){
      const votes=bins[i]+bins[i-1]+bins[i+1];
      if(votes>Math.max(20,n*.09) && bins[i]>=bins[i-1] && bins[i]>bins[i+1])
        peaks.push({a,b:i-offset-a*n/2,votes});
    }
  }
  const lines=[];
  for(let {a,b} of peaks.sort((p,q)=>q.votes-p.votes).slice(0,500)){
    if(lines.some(l=>Math.abs(l.a-a)*n<8 && Math.abs((l.a-a)*n/2+l.b-b)<4)) continue;
    let count,lo,hi;
    for(const tol of [3,1.5,1]){
      let x=0,y=0,xx=0,xy=0;
      lo=n;hi=count=0;
      for(const [t,u] of points) if(Math.abs(a*t+b-u)<tol){
        x+=t;y+=u;xx+=t*t;xy+=t*u;count++;lo=Math.min(lo,t);hi=Math.max(hi,t);
      }
      if(count<8) break;
      a=(xy*count-x*y)/(xx*count-x*x); b=(y-a*x)/count;
    }
    if(count<Math.max(22,n*.14,(hi-lo)*.36) || !Number.isFinite(a)) continue;
    if(lines.some(l=>Math.abs(l.a-a)*(hi-lo)<6 && Math.abs((l.a-a)*(hi+lo)/2+l.b-b)<3)) continue;
    lines.push({a,b,lo,hi,count,mid:a*n/2+b,vertical});
    if(lines.length===(vertical?10:8)) break;
  }
  return lines.sort((p,q)=>p.mid-q.mid);
}
function cross(v,h){
  const x=(v.a*h.b+v.b)/(1-v.a*h.a);
  return [x,h.a*x+h.b];
}
function pairs(list,min=0){
  return list.flatMap((a,i)=>list.slice(i+1).filter(b=>!min||b.mid-a.mid>min).map(b=>[a,b]));
}
// 在假設四邊形的單位座標中，各軸獨立搜尋模型間距。
// 比較兩端交點，並扣除畫面內預測可見卻缺失的線。
function match(lines,model,edges,inv,axis,W,H,span){
  const samples=lines.map(l=>edges.map(e=>{
    const pt=axis?cross(e,l):cross(l,e);
    return project(inv,...pt)[axis];
  }));
  const results=[];
  for(const [a,b] of pairs(model)){
    const matches=new Map();
    for(let i=0;i<lines.length;i++){
      const [u,v]=samples[i];
      const pos=a+(u+v)/2*(b-a);
      const value=model.reduce((p,q)=>Math.abs(pos-p)<Math.abs(pos-q)?p:q);
      const err=Math.max(Math.abs(a+u*(b-a)-value),Math.abs(a+v*(b-a)-value));
      const px=err/(b-a)*span;
      if(!(px<3.5)) continue;
      const weight=1-px*.08+lines[i].count/(axis?W:H)*.35;
      if(!matches.has(value)||matches.get(value).weight<weight) matches.set(value,{l:lines[i],weight});
    }
    if(matches.size<2||(matches.size===2&&lines.length>3)) continue;
    let score=0;
    for(const {weight} of matches.values()) score+=weight;
    const list=Array.from(matches,([value,{l}])=>[value,l]);
    results.push({score,list});
  }
  results.sort((a,b)=>b.score-a.score);
  return results.filter(r=>r.score>=results[0].score-.22);
}
function detectCourt(image,opts={}){
  const scale=Math.max(1,Math.max(image.width,image.height)/(opts.maxEdge||800));
  const raster=maskImage(image,scale),{W,H}=raster;
  const vs=family(raster,true),hs=family(raster,false);
  const lines=vs.concat(hs).map(({vertical,a,b,lo,hi})=>{
    const p=t=> (a*t+b)*scale;
    return vertical?{x1:p(lo),y1:lo*scale,x2:p(hi),y2:hi*scale}:
      {x1:lo*scale,y1:p(lo),x2:hi*scale,y2:p(hi)};
  });
  const fail=reason=>({ok:false,corners:null,H:null,lines,inliers:0,confidence:0,partial:false,reason});
  let best=null,second=null;
  // 底線視角時長軸朝畫面下方，短軸朝左，維持座標手性。
  for(const rotated of [false,true]){
    const seenModels=new Set();
    for(const vp of pairs(vs,W*(vs.length<=3 ? .055:.17))) for(const hp of pairs(hs,H*(hs.length<=3 ? .055:.16))){
      const inv=fit(vp.flatMap((v,i)=>hp.map((h,j)=>[...cross(v,h),i,j])));
      if(!inv) continue;
      const xs=match(vs,rotated?Y:X,hp,inv,0,W,H,vp[1].mid-vp[0].mid);
      if(!xs.length) continue;
      const ys=match(hs,rotated?X:Y,vp,inv,1,W,H,hp[1].mid-hp[0].mid);
      for(const mx of xs) for(const my of ys){
        const key=mx.list.map(([p,l])=>[p,l.mid]).join()+'|'+my.list.map(([p,l])=>[p,l.mid]).join();
        if(seenModels.has(key)) continue;
        seenModels.add(key);
        const points=mx.list.flatMap(([x,v])=>my.list.map(([y,h])=>
          rotated?[y,6.1-x,...cross(v,h)]:[x,y,...cross(v,h)]));
        const h=fit(points);
        if(!h||outer.some(([x,y])=>h[6]*x+h[7]*y+1<.15)) continue;
        let score=mx.score+my.score;
        for(const [x,y,u,v] of points){
          const [s,t]=project(h,x,y);
          score-=Math.min(5,Math.hypot(s-u,t-v))*.045;
        }
        // 以線段支持度排除裁切與中心線斷點造成的歧義，球網可省略。
        for(const axis of [0,1]) for(const value of axis?Y:X){
          if(!axis&&value===6.7) continue;
          let seen=0,hit=0;
          for(let k=0;k<=50;k++){
            const x=axis?13.4*k/50:value,y=axis?value:6.1*k/50;
            if(axis&&value===3.05&&x>4.72&&x<8.68) continue;
            const [u,v]=project(h,x,y).map(Math.floor);
            if(u<1||u>=W-1||v<1||v>=H-1) continue;
            seen++;
            const p=v*W+u,d=Boolean(axis)!==rotated?W:1;
            if(raster.mask[p]||raster.mask[p+d]||raster.mask[p-d]) hit++;
          }
          if(seen>=7) score+=1.5*hit/seen-.85;
        }
        const corners=outer.map(p=>project(h,...p));
        const candidate={score,h,corners,inliers:mx.list.length+my.list.length};
        const different=best&&corners.some(([x,y],i)=>Math.hypot(x-best.corners[i][0],y-best.corners[i][1])>18);
        if(!best||score>best.score){
          if(different) second=best;
          best=candidate;
        }else if(different&&(!second||score>second.score)) second=candidate;
      }
    }
  }
  if(!best||best.score<6.3||(second&&best.score-second.score<.25)) return fail('場線不足或對應不明，請擴大視野或手動校正');
  const h=best.h.map((v,i)=>i<6?v*scale:v);
  return {ok:true,H:h,corners:outer.map(p=>project(h,...p)),lines,inliers:best.inliers,
    partial:best.corners.some(([x,y])=>x<0||x>W||y<0||y>H),
    confidence:Math.min(.99,best.score/12),reason:'已對齊場線'};
}
return {detectCourt,project,fit};
});

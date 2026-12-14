'use strict';

/* ============================================================
   羽球鷹眼 — 純前端、零依賴
   流程：取得畫面(鏡頭或示範) → 縮圖做顏色偵測找球 →
         落地時反向 homography 換算場地座標 → 判定 IN/OUT → 繪製疊層
   ============================================================ */

const COURT_L = 13.4, COURT_W = 6.10, NET_X = 6.70, CENTER_Y = 3.05;
const COURT_CORNERS = [[0,0], [COURT_L,0], [COURT_L,COURT_W], [0,COURT_W]];
const defaultCorners = () => [[.18,.29],[.82,.29],[.93,.84],[.07,.84]];
const COURT_SEGMENTS = [
  ...[0,.46,5.64,COURT_W].map(y => [0,y,COURT_L,y]),
  ...[0,.76,4.72,NET_X,8.68,12.64,COURT_L].map(x => [x,0,x,COURT_W]),
  [0,CENTER_Y,4.72,CENTER_Y], [8.68,CENTER_Y,COURT_L,CENTER_Y]
];

/* ============================================================
   Homography：4 點對應，解 8x8 線性方程（自寫高斯消去）
   ============================================================ */

// 高斯消去（部分主元）；奇異回傳 null
function solveLinear(A, b, n) {
  const M = A.map((row, i) => row.slice().concat(b[i]));
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-9) return null; // 共線／重合 → 無解
    const tmp = M[col]; M[col] = M[piv]; M[piv] = tmp;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = new Array(n);
  for (let i = 0; i < n; i++) x[i] = M[i][n] / M[i][i];
  return x;
}

// 求 H：src[4] → dst[4]，回傳 [h0..h7]（h8=1）或 null
function computeHomography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [X, Y] = src[i];
    const [x, y] = dst[i];
    A.push([X, Y, 1, 0, 0, 0, -X * x, -Y * x]); b.push(x);
    A.push([0, 0, 0, X, Y, 1, -X * y, -Y * y]); b.push(y);
  }
  return solveLinear(A, b, 8);
}

// 以 H 投影單點
function applyH(h, X, Y) {
  const d = h[6] * X + h[7] * Y + 1;
  return [(h[0] * X + h[1] * Y + h[2]) / d, (h[3] * X + h[4] * Y + h[5]) / d];
}

/* ============================================================
   狀態
   ============================================================ */
const STORE_KEY = 'badminton-hawkeye:v1';

const state = {
  mode: 'demo',               // 'demo' | 'camera'
  corners: defaultCorners(), fps:0, autoCourt:{ok:false,confidence:0,manual:false},
  landing:null, score:{A:0,B:0,server:'A'},
  rules: {match:'singles', type:'rally', serverHalf:'left', serverScore:0},
  reason: null,
  demoShuttle: true,
  detection: 'white',
  brightness: 200,
  target: {r:255, g:255, b:255},
  threshold: 90,
  minArea: 8,
  picking: false,             // 取色模式
  ball: null,                 // {x,y,r} 畫面座標
  court: null,                // {x,y} 場地座標
  verdict: null,              // 'IN' | 'OUT' | null
  facing: 'environment',
  demoBall: null              // 固定假球場地座標；null = 來回移動
};

/* ---------- DOM ---------- */
const video = document.getElementById('video');
const view = document.getElementById('view');
const vctx = view.getContext('2d');
const mini = document.getElementById('minimap');
const mctx = mini.getContext('2d');
const elStatus = document.getElementById('statusMsg');
const elVerdict = document.getElementById('verdict');
const elCoord = document.getElementById('coord');
const elDist = document.getElementById('dist');
const elSwatch = document.getElementById('swatch');
const elThresh = document.getElementById('thresh');
const elMinArea = document.getElementById('minArea');

// 偵測用離屏小圖
const small = document.createElement('canvas');
const sctx = small.getContext('2d', { willReadFrequently: true });

let stream = null;         // 目前鏡頭串流
let cssW = 0, cssH = 0;    // 畫布邏輯尺寸（CSS 像素）
let dragging = -1;         // 正在拖曳的角點索引

/* ============================================================
   儲存 / 還原
   ============================================================ */
function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      corners: state.corners, manual:state.autoCourt.manual, score:state.score, target: state.target,
      rules: state.rules, detection: state.detection, brightness: state.brightness,
      threshold: state.threshold, minArea: state.minArea
    }));
  } catch (e) { /* 隱私模式等可能失敗，忽略 */ }
}
function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const o = JSON.parse(raw);
    if (Array.isArray(o.corners) && o.corners.length === 4) state.corners = o.corners;
    if(o.manual) state.autoCourt.manual=true;
    if(o.score) state.score=o.score;
    updateRules(o.rules || {});
    if (o.detection === 'custom') state.detection = o.detection;
    if (typeof o.brightness === 'number') state.brightness = o.brightness;
    if (o.target) state.target = o.target;
    if (typeof o.threshold === 'number') state.threshold = o.threshold;
    if (typeof o.minArea === 'number') state.minArea = o.minArea;
  } catch (e) { /* 損毀資料忽略 */ }
}

/* ============================================================
   畫布尺寸（devicePixelRatio 上限 2）
   ============================================================ */
function resize() {
  const rect = view.getBoundingClientRect();
  const changed=cssW && (cssW!==rect.width||cssH!==rect.height);
  if(changed){
    if(state.mode==='camera'){
      // 保留 contain 黑邊前的相機座標。
      if(video.videoWidth){
        const ratio=Math.min(rect.width/video.videoWidth,rect.height/video.videoHeight)/
          Math.min(cssW/video.videoWidth,cssH/video.videoHeight);
        const xMap=x=>.5+(x-.5)*cssW*ratio/rect.width;
        const yMap=y=>.5+(y-.5)*cssH*ratio/rect.height;
        state.corners=state.corners.map(([x,y])=>[xMap(x),yMap(y)]);
        detectedLines=detectedLines.map(([x,y,u,v])=>[xMap(x),yMap(y),xMap(u),yMap(v)]);
      }
    }
    trajectory={landing:trajectory.landing&&{...trajectory.landing,y:trajectory.landing.y*rect.height/cssH}};
    track=null;
  }
  cssW = rect.width; cssH = rect.height;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  view.width = Math.round(cssW * dpr);
  view.height = Math.round(cssH * dpr);
  vctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // 偵測小圖：最長邊約 512px，維持畫布比例
  const maxEdge = 512;
  const scale = maxEdge / Math.max(cssW, cssH || 1);
  small.width = Math.max(2, Math.round(cssW * scale));
  small.height = Math.max(2, Math.round((cssH || cssW) * scale));
}
window.addEventListener('resize', resize);

/* ---------- 角點：比例 → 畫面像素 ---------- */
function cornerPx(i) { return [state.corners[i][0] * cssW, state.corners[i][1] * cssH]; }
function cornersPx() { return [0, 1, 2, 3].map(cornerPx); }

/* ============================================================
   示範模式：以 canvas 程式產生透視球場 + 白色羽球
   示範場地獨立於可拖曳的校正框
   ============================================================ */
let shot=null,occlusion=false,lastCycle=-1,hideUntil=0;
function setDemoThrow({x=10,y=2,speed=1}={},fixed=false){
  nextBall();
  state.demoBall=[x,y];
  state.demoShuttle=true;
  shot={start:performance.now(),duration:fixed?320:1050/Math.max(.3,Math.min(3,speed)),fixed};
  background=null;
}
function demoPosition(h,now){
  const cycle=Math.floor(now/2400);
  if(!shot && cycle!==lastCycle){
    lastCycle=cycle;
    nextBall();
    background=Float32Array.from(sample());
  }
  const age=shot?now-shot.start:now%2400;
  const duration=shot?shot.duration:1550;
  const t=Math.max(0,Math.min(1,age/duration));
  const [x,y]=state.demoBall||[cycle%2?4:10,cycle%2 ? .18:4.5];
  const [cx,cy]=applyH(h,x,y);
  const rebound=shot?.fixed?0:Math.max(0,1-((age-duration-140)/140)**2);
  const height=Math.min(cy*.79,cssH*.32);
  const dx=shot?0:(cycle%2?1:-1)*cssW*.36*(1-t);
  const hidden=occlusion&&((age>duration*.35&&age<duration*.35+200)||(!shot&&now<hideUntil));
  return {cx:cx+dx,cy:cy-height*(1-t*t+.12*rebound),x,y,hidden,
    stretch:t<1&&duration<1300?1+t*.85:1};
}

function polygon(ctx, h, points, color) {
  ctx.beginPath();
  for (const pt of points) ctx.lineTo(...applyH(h, ...pt));
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

function line(ctx, h, [x,y,u,v], color, width) {
  ctx.beginPath();
  ctx.moveTo(...applyH(h,x,y));
  ctx.lineTo(...applyH(h,u,v));
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
}

function serveRect() {
  const {match,serverHalf,serverScore} = state.rules;
  return HawkRules.describeServeCourt(match,serverHalf,HawkRules.serverCourtFromScore(serverScore));
}

function drawCourt(ctx,h,miniature) {
  const {match,type} = state.rules;
  const {x0,x1,y0,y1} = type === 'serve' ? serveRect() :
    {x0:0,x1:COURT_L,y0:match==='singles' ? .46 : 0,y1:match==='singles'?5.64:COURT_W};
  const box = [[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
  if (type === 'serve') polygon(ctx,h,box,'rgba(255,201,54,.38)');
  for (const seg of COURT_SEGMENTS) {
    const net = seg[0] === NET_X;
    line(ctx,h,seg,net?'#66caff':miniature?'#9dbab1':'#284b4780',net?(miniature?2:4):1);
  }
  for (let i=0;i<4;i++) {
    line(ctx,h,[...box[i],...box[(i+1)%4]],type==='serve'?'#ffda65':'#80ffe0',miniature?2:3);
  }
}

function drawDemo(h, now) {
  vctx.fillStyle = '#0b302b';
  vctx.fillRect(0,0,cssW,cssH);
  polygon(vctx,h,COURT_CORNERS,'#105b47');
  for (const [x,y,u,v] of COURT_SEGMENTS) {
    const dx = x===u ? Math.max(.02,17/cssW) : 0, dy = y===v ? Math.max(.02,13/cssH) : 0;
    polygon(vctx,h,[[x-dx,y-dy],[u-dx,v-dy],[u+dx,v+dy],[x+dx,y+dy]],'#d3d9d8');
  }
  vctx.fillStyle = '#fff';
  vctx.fillRect(0,cssH*.21,cssW*.12,cssH*.05);
  vctx.fillRect(cssW*.94,cssH*.92,cssW*.04,cssH*.04);
  vctx.fillRect(cssW*.75,cssH*.19,cssW*.09,cssH*.065);
  vctx.fillStyle = '#173a33';
  vctx.textAlign = 'center';
  vctx.font = 'bold '+Math.min(cssW*.026,cssH*.043)+'px system-ui';
  vctx.fillText('12   09',cssW*.795,cssH*.238);

  // 示範場景可在首幀取得空場，不需把球的位置傳給偵測器。
  if (!background) background = Float32Array.from(sample());
  if (!state.demoShuttle) return;
  const {cx,cy,x,y,hidden,stretch}=demoPosition(h,now);
  const r=Math.max(cssW*.012,Math.abs(applyH(h,x+.27,y)[0]-applyH(h,x,y)[0]));
  for(const [offset,color] of [[.24,'#839c97'],[0,'#fff']]){
    vctx.beginPath();
    vctx.ellipse(cx,cy+r*offset,r/Math.sqrt(stretch),r*Math.sqrt(stretch),0,0,Math.PI*2);
    vctx.fillStyle=color;
    vctx.fill();
  }
  if(hidden){
    vctx.fillStyle='#12202c';
    vctx.fillRect(cx-3*r,cy-4*r,6*r,11*r);
    vctx.beginPath(); vctx.arc(cx,cy-5*r,1.6*r,0,2*Math.PI);vctx.fill();
  }
}

let background = null, track = null, lineMask, sceneKey;
const maskCanvas = document.createElement('canvas');
const maskCtx = maskCanvas.getContext('2d', {willReadFrequently:true});
function prepareScene() {
  const key = JSON.stringify([state.mode,cssW,cssH,state.corners,video.videoWidth,video.videoHeight]);
  if (sceneKey === key) return;
  sceneKey = key;
  background = track = null;
  maskCanvas.width = small.width;
  maskCanvas.height = small.height;
  const h = computeHomography(COURT_CORNERS,state.corners.map(([x,y])=>[x*small.width,y*small.height]));
  if (h) for (const seg of COURT_SEGMENTS) line(maskCtx,h,seg,'white',2);
  lineMask = maskCtx.getImageData(0,0,small.width,small.height).data;
}

function sample() {
  // 直接縮小已等比例置中的畫面，避免鏡頭黑邊使座標偏移。
  sctx.drawImage(view,0,0,small.width,small.height);
  return sctx.getImageData(0,0,small.width,small.height).data;
}

function detectBall(now) {
  const w = small.width, h = small.height;
  const d = sample(), t = state.target;
  if (!background) background = Float32Array.from(d);
  if (track && now-track.time > 300) track = null;
  const dt = track ? Math.max(1,now-track.time) : 0;
  const radius = track ? Math.max(9,track.r*2.5) : 0;
  const mask = new Uint8Array(w*h);
  const shift=byId('exposure').checked?HawkTracker.median(d)-HawkTracker.median(background):0;
  const fast=byId('fast').checked && track && Math.hypot(track.vx,track.vy)>.08;
  for (let p=0,i=0;p<mask.length;p++,i+=4) {
    const r=d[i], g=d[i+1], b=d[i+2];
    const near = track && (p%w+.5-track.cx)**2 + (Math.floor(p/w)+.5-track.cy)**2 <= radius**2;
    if (!near && lineMask[i+3]>32) continue;
    if (state.detection === 'white') {
      if (HawkTracker.foreground(r,g,b,background,i,shift,state.brightness)) mask[p]=1;
    } else if ((r-t.r)**2+(g-t.g)**2+(b-t.b)**2 <= state.threshold**2) mask[p]=1;
  }

  const {best,blocked}=HawkTracker.components(mask,w,h,lineMask,state.minArea,fast,track,dt);
  // 缺幀或大塊遮擋時凍結整張背景。
  if(!blocked && (best||!track)){
    for(let p=0,i=0;p<w*h;p++,i+=4){
      if(best&&(p%w-best.cx)**2+(Math.floor(p/w)-best.cy)**2<Math.max(10,best.r*3)**2) continue;
      for(let j=i;j<i+3;j++) background[j]+=.03*(d[j]-background[j]);
    }
  }
  if (best) {
    best.time = now;
    best.vx = track ? .5*track.vx+.5*(best.cx-track.cx)/dt : 0;
    best.vy = track ? .5*track.vy+.5*(best.cy-track.cy)/dt : 0;
    track = best;
  }
  if (!best) return null;
  return {x:track.cx*cssW/w,y:track.cy*cssH/h,r:Math.max(track.r*cssW/w,6)};
}

/* ============================================================
   出界判定 + HUD
   ============================================================ */
function judge(hinv,event) {
  const [x,y] = applyH(hinv,event.x,event.y);
  if(!Number.isFinite(x+y)) return;
  state.court = {x,y};
  const {match,type,serverHalf,serverScore} = state.rules;
  const result = type === 'serve'
    ? HawkRules.judgeServe(state.court,match,serverHalf,HawkRules.serverCourtFromScore(serverScore))
    : HawkRules.judgeRally(state.court,match);
  state.verdict = result.verdict;
  state.reason = result.reason;
  const {x0,x1,y0,y1}=type==='serve'?serveRect():{x0:0,x1:13.4,y0:match==='singles' ? .46:0,y1:match==='singles'?5.64:6.1};
  const edges=[[x0,y0,x0,y1],[x1,y0,x1,y1],[x0,y0,x1,y0],[x0,y1,x1,y1]];
  const dist=([a,b,c,d])=>Math.hypot(x-Math.max(a,Math.min(c,x)),y-Math.max(b,Math.min(d,y)));
  const edge=edges.sort((a,b)=>dist(a)-dist(b))[0];
  state.landing={...event,...result,court:state.court,edge,distance:dist(edge),corners:state.corners.map(c=>c.slice())};
  byId('askScore').hidden=false;
  byId('notice').textContent=event.estimated?'落點為推估，建議挑戰回放':'';
  trajectory={...trajectory,landing:state.landing};
  savedClip=HawkReplay.clip(buffer,event.t);

}

function drawOverlay(h, dEdge) {
  if (h) drawCourt(vctx,h,false);

  for(const [x,y,u,v] of detectedLines){
    vctx.strokeStyle='#18ecff';vctx.lineWidth=1;
    vctx.beginPath();vctx.moveTo(x*cssW,y*cssH);vctx.lineTo(u*cssW,v*cssH);vctx.stroke();
  }
  byId('landingLabel').textContent=state.landing?'落點判定':'';
  // 球圈
  if (state.ball) {
    const col = state.verdict === 'OUT' ? '#e5484d' : (state.verdict === 'IN' ? '#2ec27e' : '#cccccc');
    vctx.beginPath();
    if(state.ball.estimated) vctx.setLineDash([5,4]);
    vctx.arc(state.ball.x, state.ball.y, state.ball.r + 4, 0, Math.PI * 2);
    vctx.strokeStyle = col; vctx.lineWidth = 3; vctx.stroke(); vctx.setLineDash([]);
  }

  // 角點（大圓點，觸控目標 ≥44px）
  const pts = cornersPx();
  for (let i = 0; i < 4; i++) {
    vctx.beginPath();
    vctx.arc(pts[i][0], pts[i][1], 12, 0, Math.PI * 2);
    vctx.fillStyle = dragging === i ? 'rgba(47,129,247,0.95)' : 'rgba(47,129,247,0.65)';
    vctx.fill();
    vctx.strokeStyle = '#fff'; vctx.lineWidth = 2; vctx.stroke();
  }

  // HUD 文字 + 判定大字
  document.getElementById('reason').textContent = state.reason || '';
  elVerdict.className = 'verdict ' + (state.verdict === 'IN' ? 'in' : state.verdict === 'OUT' ? 'out' : 'none');
  elVerdict.textContent = state.verdict === 'IN' ? '界內' : state.verdict === 'OUT' ? '界外' : '—';
  if (state.court) {
    elCoord.textContent = `座標：x=${state.court.x.toFixed(2)}  y=${state.court.y.toFixed(2)} 公尺`;
    elDist.textContent = `距有效界線：${(dEdge == null ? 0 : dEdge).toFixed(2)} 公尺`;
  } else {
    elCoord.textContent = '座標：—';
    elDist.textContent = '距有效界線：—';
  }

  drawMiniMap();
}

function drawMiniMap() {
  const W = mini.width, H = mini.height, pad = 8;
  const sx = (W - 2 * pad) / COURT_L, sy = (H - 2 * pad) / COURT_W;
  mctx.clearRect(0, 0, W, H);
  mctx.fillStyle = 'rgba(20,40,20,0.6)'; mctx.fillRect(0, 0, W, H);
  drawCourt(mctx,[sx,0,pad,0,sy,pad,0,0],true);
  // 球點
  if (state.court) {
    const px = pad + state.court.x * sx, py = pad + state.court.y * sy;
    mctx.beginPath(); mctx.arc(px, py, 4, 0, Math.PI * 2);
    mctx.fillStyle = state.verdict === 'OUT' ? '#e5484d' : '#2ec27e';
    mctx.fill();
  }
}

/* ============================================================
   主迴圈
   ============================================================ */
let detectedLines=[],lastAttempt=-Infinity,trajectory={},buffer=HawkReplay.create(),savedClip=[];
let fpsStart=0,frames=0,lastVideo=-1;
const raw=document.createElement('canvas'), rawCtx=raw.getContext('2d',{willReadFrequently:true});
function manual(){
  state.autoCourt={ok:false,manual:true,confidence:0};
  detectedLines=[];
  byId('automatic').checked=false;
  byId('calibration').textContent='手動';
}
function redetectCourt(){
  if(!raw.width||!raw.height) return false;
  lastAttempt=performance.now();
  const {width:w,height:h}=raw;
  const r=HawkCourtDetect.detectCourt(rawCtx.getImageData(0,0,w,h));
  detectedLines=r.lines.map(l=>[l.x1/w,l.y1/h,l.x2/w,l.y2/h]);
  const ok=r.ok&&r.confidence>=.6;
  state.autoCourt={ok,confidence:r.confidence,manual:false};
  byId('calibration').textContent='自動偵測：信心 '+Math.round(r.confidence*100)+'%'+(ok?'':r.ok?'，請調整視野':'，'+r.reason);
  if(ok){
    byId('automatic').checked=true;
    state.corners=r.corners.map(([x,y])=>[x/w,y/h]);
    nextBall();save();
  }
  return ok;
}
function clearResult(){
  state.landing=state.court=state.verdict=state.reason=null;
  byId('askScore').hidden=true;
  byId('notice').textContent='';
  savedClip=[];
}
function nextBall(){
  clearResult();
  trajectory={};track=state.ball=null;
}
function schedule(){
  if(state.mode==='camera'&&video.requestVideoFrameCallback){
    videoCallback=video.requestVideoFrameCallback(frame);
  }else requestAnimationFrame(frame);
}
function frame(now) {
  if(state.mode==='camera'&&!video.requestVideoFrameCallback){
    if(video.currentTime===lastVideo) return schedule();
    lastVideo=video.currentTime;
  }
  prepareScene();
  if (state.mode === 'camera') {
    if (video.readyState >= 2 && video.videoWidth) {
      // 以 contain 方式等比例顯示，避免直式鏡頭畫面被拉伸
      vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cssW, cssH);
      const sc = Math.min(cssW / video.videoWidth, cssH / video.videoHeight);
      const dw = video.videoWidth * sc, dh = video.videoHeight * sc;
      vctx.drawImage(video, (cssW - dw) / 2, (cssH - dh) / 2, dw, dh);
    } else { vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cssW, cssH); }
  } else {
    drawDemo(computeHomography(COURT_CORNERS,defaultCorners().map(([x,y])=>[x*cssW,y*cssH])),now);
  }
  const w=Math.max(1,Math.round(Math.min(view.width,800*cssW/Math.max(cssW,cssH)))),height=Math.max(1,Math.round(w*cssH/cssW));
  if(raw.width!==w||raw.height!==height){raw.width=w;raw.height=height;}
  rawCtx.drawImage(view,0,0,w,height);
  if(state.mode==='camera'&&byId('automatic').checked&&!state.autoCourt.ok&&now-lastAttempt>=1000){
    redetectCourt();prepareScene();
  }
  const h=computeHomography(COURT_CORNERS,cornersPx());
  const hinv=computeHomography(cornersPx(), COURT_CORNERS);
  state.ball=detectBall(now);
  state.measured=!!state.ball;
  const prev=trajectory.landing;
  trajectory=HawkTracker.trackerUpdate(trajectory,state.ball?{t:now,...state.ball}:{t:now,missing:true},cssH*.004);
  if(!state.ball&&trajectory.prediction) state.ball={...trajectory.prediction,r:8};
  if(prev&&!trajectory.landing) clearResult();
  if(hinv&&trajectory.landing&&!state.landing&&(state.mode==='demo'||state.autoCourt.manual||state.autoCourt.ok))
    judge(hinv,trajectory.landing);
  record(now);
  drawOverlay(h,state.landing?.distToLine);
  frames++;
  if(now-fpsStart>=750){
    state.fps=Math.round(frames*1000/(now-fpsStart));
    frames=0;fpsStart=now;
    const camera=state.mode==='camera';
    byId('fps').textContent=state.fps+' fps · '+(camera?video.videoWidth:view.width)+' × '+(camera?video.videoHeight:view.height);
    byId('slow').textContent=state.fps<60?'幀率偏低，快球可能漏偵測，建議使用高幀率/慢動作相機模式':'';
  }
  if (!state.ball) {
    elStatus.textContent = (state.mode === 'demo' ? '示範模式' : '鏡頭模式') + '：未偵測到球';
  } else {
    elStatus.textContent = (state.mode === 'demo' ? '示範模式' : '鏡頭模式') + (state.ball.estimated?'：推估':'：偵測中');
  }

  schedule();
}

/* ============================================================
   鏡頭
   ============================================================ */
function noMedia() { return !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia); }

async function startCamera() {
  if (noMedia()) {
    elStatus.textContent = '此環境非安全來源或不支援鏡頭，已切換示範模式。';
    setMode('demo');
    return;
  }
  const switching=state.mode==='camera'&&video.requestVideoFrameCallback;
  stopStream();
  try {
    for(const ideal of [240,120,60,30]){
      try{
        stream=await navigator.mediaDevices.getUserMedia({
          video:{facingMode:{ideal:state.facing},width:{ideal:1280},height:{ideal:720},frameRate:{ideal}},audio:false
        });
        break;
      }catch(error){if(ideal===30||error.name==='NotAllowedError') throw error;}
    }
    const camera=stream.getVideoTracks()[0],max=camera.getCapabilities?.().frameRate?.max;
    if(max) await camera.applyConstraints({frameRate:{ideal:max}}).catch(()=>{});
    video.srcObject = stream;
    video.setAttribute('playsinline', '');
    video.muted = true;
    await video.play().catch(() => {});
    if(state.mode==='demo') demoCalibration={corners:state.corners,autoCourt:state.autoCourt};
    state.mode = 'camera';
    if(!guided){byId('setup').open=true;guided=true;}
    resetSource();
    if(switching) schedule();
    btnMode.textContent = '示範模式';
    elStatus.textContent = '鏡頭已啟動';
  } catch (e) {
    elStatus.textContent = '無法使用鏡頭（權限被拒或無裝置），已切換示範模式。';
    setMode('demo');
  }
}

let guided=false,videoCallback=null,demoCalibration=null;
function resetSource(){
  nextBall();lastAttempt=-Infinity;sceneKey=null;lastVideo=-1;
  buffer=HawkReplay.create();frames=0;fpsStart=performance.now();
  detectedLines=[];
  if(byId('automatic').checked){
    state.autoCourt={ok:false,confidence:0,manual:false};
    byId('calibration').textContent=state.mode==='demo'?'示範場地':'自動偵測：信心 0%';
  }else manual();
  byId('throwBall').hidden=state.mode==='camera';
}
function stopStream() {
  if(videoCallback!==null){video.cancelVideoFrameCallback(videoCallback);videoCallback=null;}
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  video.srcObject = null;
}

function setMode(m) {
  if (m === 'camera') { startCamera(); return; }
  const restart=state.mode==='camera'&&video.requestVideoFrameCallback;
  if(state.mode==='camera'&&demoCalibration){
    Object.assign(state,demoCalibration);
    byId('automatic').checked=!state.autoCourt.manual;
  }
  state.mode = 'demo';
  stopStream();
  resetSource();
  if(restart) schedule();
  btnMode.textContent = '使用鏡頭';
  elStatus.textContent = '示範模式';
}

/* ============================================================
   取色（5x5 平均）
   ============================================================ */
function pickColorAt(clientX, clientY) {
  const rect = view.getBoundingClientRect();
  const x = (clientX - rect.left) / rect.width * small.width;
  const y = (clientY - rect.top) / rect.height * small.height;

  let img;
  try { img = sctx.getImageData(Math.max(0, x - 2), Math.max(0, y - 2), 5, 5); }
  catch (e) { return; }
  const d = img.data; let r = 0, g = 0, b = 0, n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
  state.target = { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) };
  updateSwatch();
  save();
}

function updateSwatch() {
  elSwatch.style.background = `rgb(${state.target.r},${state.target.g},${state.target.b})`;
}

/* ============================================================
   Pointer 事件：取色模式取樣；否則拖曳角點
   ============================================================ */
function nearestCorner(clientX, clientY) {
  const rect = view.getBoundingClientRect();
  const px = clientX - rect.left, py = clientY - rect.top;
  let best = -1, bd = 24; // 命中半徑（≈44px 直徑目標）
  const pts = cornersPx();
  for (let i = 0; i < 4; i++) {
    const d = Math.hypot(pts[i][0] - px, pts[i][1] - py);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

view.addEventListener('pointerdown', (e) => {
  if (state.picking) { pickColorAt(e.clientX, e.clientY); return; }
  const i = nearestCorner(e.clientX, e.clientY);
  if (i >= 0) {
    manual();nextBall();
    dragging = i;
    view.setPointerCapture(e.pointerId);
    e.preventDefault();
  }
});
view.addEventListener('pointermove', (e) => {
  if (dragging < 0) return;
  const rect = view.getBoundingClientRect();
  let fx = (e.clientX - rect.left) / rect.width;
  let fy = (e.clientY - rect.top) / rect.height;
  fx = Math.min(1, Math.max(0, fx)); fy = Math.min(1, Math.max(0, fy));
  state.corners[dragging] = [fx, fy];
  e.preventDefault();
});
function endDrag(e) {
  if (dragging >= 0) {
    dragging = -1;
    try { view.releasePointerCapture(e.pointerId); } catch (x) {}
    save();
  }
}
view.addEventListener('pointerup', endDrag);
view.addEventListener('pointercancel', endDrag);

/* ============================================================
   控制列
   ============================================================ */
const btnMode = document.getElementById('btnMode');
const btnSwitch = document.getElementById('btnSwitch');
const btnReset = document.getElementById('btnReset');
const btnPick = document.getElementById('btnPick');

btnMode.addEventListener('click', () => setMode(state.mode === 'demo' ? 'camera' : 'demo'));
btnSwitch.addEventListener('click', () => {
  state.facing = state.facing === 'environment' ? 'user' : 'environment';
  if (state.mode === 'camera') startCamera();
  else elStatus.textContent = '鏡頭方向：' + (state.facing === 'environment' ? '後鏡頭' : '前鏡頭') + '（下次啟用鏡頭生效）';
});
btnReset.addEventListener('click', () => {
  manual();nextBall();
  state.corners = defaultCorners();
  save();
});
btnPick.addEventListener('click', () => {
  state.picking = !state.picking;
  btnPick.textContent = '取色：' + (state.picking ? '開' : '關');
  btnPick.classList.toggle('on', state.picking);
});
elThresh.addEventListener('input', () => { state.threshold = +elThresh.value; save(); });
elMinArea.addEventListener('input', () => { state.minArea = +elMinArea.value; save(); });

/* ============================================================
   測試掛鉤
   ============================================================ */
const byId = id => document.getElementById(id);
function updateRules(changes) {
  for (const key of ['match','type','serverHalf']) {
    if (Array.from(byId(key).options).some(o => o.value === changes[key])) state.rules[key] = changes[key];
  }
  const score = Number(changes.serverScore);
  if (Number.isSafeInteger(score) && score>=0) state.rules.serverScore = score;
}
function syncControls() {
  for (const [key,value] of Object.entries(state.rules)) byId(key).value = value;
  for (const el of document.querySelectorAll('.serve')) el.hidden = state.rules.type !== 'serve';
  byId('serverCourt').textContent = HawkRules.serverCourtFromScore(state.rules.serverScore)==='right'?'右發球區':'左發球區';
  const white = state.detection === 'white';
  byId('detection').value = state.detection;
  byId('whiteControl').hidden = !white;
  byId('brightness').value = byId('level').value = state.brightness;
  for (const el of document.querySelectorAll('.custom')) el.hidden = white;
}
function setRules(changes) {
  updateRules(changes);
  syncControls();
  save();
}
for (const key of Object.keys(state.rules)) {
  byId(key).addEventListener('change', e => setRules({[key]:e.target.value}));
}
byId('serverScore').addEventListener('input', e => {
  if (e.target.value && e.target.validity.valid) setRules({serverScore:e.target.value});
});
byId('brightness').addEventListener('input', e => {
  state.brightness = +e.target.value;
  byId('level').value = state.brightness;
  save();
});
byId('detection').addEventListener('change', e => {
  if (state.picking) btnPick.click();
  state.detection = e.target.value;
  track = null;
  syncControls();
  save();
});
new ResizeObserver(resize).observe(view);

// 回放獨立使用縮圖，不讀取含疊層的主畫面。
const thumb=document.createElement('canvas'),thumbCtx=thumb.getContext('2d',{willReadFrequently:true});
let recorded=-Infinity,review=null,playId=0;
function record(t){
  if(t-recorded<33) return;
  recorded=t;
  const scale=320/Math.max(raw.width,raw.height);
  const w=Math.round(raw.width*scale),h=Math.round(raw.height*scale);
  if(thumb.width!==w||thumb.height!==h){thumb.width=w;thumb.height=h;}
  thumbCtx.drawImage(raw,0,0,w,h);
  const f={t,image:thumbCtx.getImageData(0,0,w,h),ball:state.ball&&[state.ball.x/cssW,state.ball.y/cssH],court:state.court};
  buffer=HawkReplay.push(buffer,f);
  if(state.landing&&Math.abs(state.landing.t-t)<=500) savedClip.push(f);
}
function showFrame(){
  const {list,index,event}=review,f=list[index],canvas=byId('playback');
  const {width:w,height:h}=f.image;
  canvas.width=w;canvas.height=h;
  const ctx=canvas.getContext('2d');
  ctx.putImageData(f.image,0,0);
  const H=computeHomography(COURT_CORNERS,event.corners.map(([x,y])=>[x*w,y*h]));
  line(ctx,H,event.edge,'#ffdf58',2);
  const [x,y]=applyH(H,event.court.x,event.court.y);
  ctx.strokeStyle='#ff5353';ctx.lineWidth=2;
  ctx.beginPath();ctx.moveTo(x-8,y);ctx.lineTo(x+8,y);ctx.moveTo(x,y-8);ctx.lineTo(x,y+8);ctx.stroke();
  if(f.ball){
    ctx.strokeStyle='#59ffff';ctx.lineWidth=1;ctx.beginPath();ctx.arc(f.ball[0]*w,f.ball[1]*h,6,0,Math.PI*2);ctx.stroke();
  }
  byId('reviewReason').textContent='挑戰回放 · 0.25 倍速 · '+event.reason+' · 距最近界線 '+(event.distance*100).toFixed(1)+' 公分'+(event.estimated?'（推估）':'');
}
function pause(){
  cancelAnimationFrame(playId);playId=0;byId('play').textContent='播放';
}
function play(){
  const {list}=review;
  if(review.index===list.length-1) review.index=0;
  const start=performance.now(),base=list[review.index].t;
  byId('play').textContent='暫停';
  showFrame();
  function tick(t){
    while(review.index+1<list.length&&list[review.index+1].t<=base+(t-start)/4){
      review.index++;showFrame();
    }
    if(review.index===list.length-1) pause();
    else playId=requestAnimationFrame(tick);
  }
  playId=requestAnimationFrame(tick);
}
function challenge(){
  if(!state.landing||!savedClip.length){
    byId('notice').textContent='尚無落點事件';return false;
  }
  pause();
  review={list:savedClip,event:state.landing,index:0};
  byId('replay').hidden=false;
  play();return true;
}
byId('closeReplay').onclick=()=>{pause();review=null;byId('replay').hidden=true;};
byId('play').onclick=()=>playId?pause():play();
for(const [id,step] of [['prev',-1],['next',1]]) byId(id).onclick=()=>{
  pause();review.index=Math.max(0,Math.min(review.list.length-1,review.index+step));showFrame();
};
byId('challenge').onclick=challenge;
byId('nextBall').onclick=nextBall;
byId('throwBall').onclick=()=>setDemoThrow();
byId('redetect').onclick=()=>{byId('automatic').checked=true;redetectCourt();};
byId('automatic').onchange=e=>{
  if(e.target.checked) redetectCourt();
  else manual();
};
function showScore(){
  const {A,B,server}=state.score;
  byId('scoreA').textContent=A;byId('scoreB').textContent=B;
  byId('serving').textContent=server+' 發球';
}
for(const side of ['A','B']) byId('point'+side).onclick=()=>{
  state.score.server=side;state.score[side]++;
  showScore();
  setRules({serverHalf:side==='A'?'left':'right',serverScore:state.score[side]});
  byId('askScore').hidden=true;
};

window.__hawkeye = {
  setRules,redetectCourt,challenge,nextBall,setDemoThrow,
  setDemoOcclusion(on){occlusion=!!on;hideUntil=performance.now()+200;},
  setDemoShuttle(on) { state.demoShuttle = !!on; },
  getState() {
    return {
      fps:state.fps,autoCourt:{...state.autoCourt},landing:state.landing?structuredClone(state.landing):null,score:{...state.score},
      mode: state.mode, measured: state.measured,
      corners: state.corners.map(c => c.slice()),
      ball: state.ball ? { x: state.ball.x, y: state.ball.y, r: state.ball.r, estimated:!!state.ball.estimated } : null,
      court: state.court ? { x: state.court.x, y: state.court.y } : null,
      verdict: state.verdict, reason: state.reason, rules: {...state.rules},
      target: Object.assign({}, state.target),
      threshold: state.threshold
    };
  },
  setCorners(arr) {
    if (Array.isArray(arr) && arr.length === 4) { manual();nextBall();state.corners = arr.map(c => c.slice()); save(); }
  },
  setMode(m) { setMode(m === 'camera' ? 'camera' : 'demo'); },
  setDemoBall(x, y) { if(x==null){nextBall();shot=state.demoBall=null;lastCycle=-1;}else setDemoThrow({x,y},true); }
};

/* ============================================================
   啟動
   ============================================================ */
function init() {
  load();
  if(state.autoCourt.manual) manual();
  showScore();
  syncControls();
  resize();
  elThresh.value = state.threshold;
  elMinArea.value = state.minArea;
  updateSwatch();
  // 無鏡頭 → 預設示範模式；有則仍預設示範，使用者可自行切換
  if (noMedia()) {
    elStatus.textContent = '偵測不到安全鏡頭環境，已進入示範模式。';
  }
  setMode('demo');
  schedule();
}
init();

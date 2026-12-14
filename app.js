'use strict';

/* ============================================================
   羽球鷹眼 — 純前端、零依賴
   流程：取得畫面(鏡頭或示範) → 縮圖做顏色偵測找球 →
         反向 homography 換算場地座標 → 判定 IN/OUT → 繪製疊層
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
  corners: defaultCorners(),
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
      corners: state.corners, target: state.target,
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
   使用與目前角點一致的 homography，讓預設角點正好對齊
   ============================================================ */
function demoCourtXY(tSec) {
  if (state.demoBall) return state.demoBall;
  const w = 2 * Math.PI / 8; // 週期 8 秒
  // x 往返且明顯穿越底線（出界）再回來
  const x = NET_X + 7.0 * Math.sin(w * tSec);
  // y 正弦，振幅使其偶爾超出 0..6.10
  const y = CENTER_Y + 3.2 * Math.sin(w * 0.5 * tSec + 1.0);
  return [x, y];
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

function drawDemo(h, tSec) {
  vctx.fillStyle = '#0b302b';
  vctx.fillRect(0,0,cssW,cssH);
  polygon(vctx,h,COURT_CORNERS,'#105b47');
  for (const [x,y,u,v] of COURT_SEGMENTS) {
    const dx = x===u ? .02 : 0, dy = y===v ? .02 : 0;
    polygon(vctx,h,[[x-dx,y-dy],[u-dx,v-dy],[u+dx,v+dy],[x+dx,y+dy]],'#e1e5e4');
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
  const [x,y] = demoCourtXY(tSec);
  const [cx,cy] = applyH(h,x,y);
  const r = Math.max(Math.max(cssW,cssH)*.014, Math.abs(applyH(h,x+.27,y)[0]-cx));
  for (const [offset,color] of [[.24,'#839c97'],[0,'#fff']]) {
    vctx.beginPath();
    vctx.arc(cx,cy+r*offset,r,0,Math.PI*2);
    vctx.fillStyle = color;
    vctx.fill();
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
  if (track && now-track.time > 250) track = null;
  const dt = track ? Math.max(1,now-track.time) : 0;
  const gate = track ? track.r*2 + .8*dt : Infinity;
  const radius = track ? Math.max(9,track.r*2.5) : 0;
  const mask = new Uint8Array(w*h);
  for (let p=0,i=0;p<mask.length;p++,i+=4) {
    const r=d[i], g=d[i+1], b=d[i+2];
    const near = track && (p%w+.5-track.cx)**2 + (Math.floor(p/w)+.5-track.cy)**2 <= radius**2;
    const delta = Math.max(Math.abs(r-background[i]),Math.abs(g-background[i+1]),Math.abs(b-background[i+2]));
    if (!near) {
      for (let j=i;j<i+3;j++) background[j] += .03*(d[j]-background[j]);
    }
    if (!near && lineMask[i+3]>32) continue;
    if (state.detection === 'white') {
      if (delta>24 && (r+g+b)/3>=state.brightness && Math.max(r,g,b)-Math.min(r,g,b)<38) mask[p]=1;
    } else if ((r-t.r)**2+(g-t.g)**2+(b-t.b)**2 <= state.threshold**2) mask[p]=1;
  }

  // 連通區域（四方向，迭代堆疊）
  const seen = new Uint8Array(w * h);
  const stack = [], steps = [-1,1,-w,w];
  let best = null;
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
    if (count < state.minArea) continue;
    // 近圓度：面積 / 外接框面積，偏好接近圓形的塊
    const bw = maxx - minx + 1, bh = maxy - miny + 1;
    const fill = count / (bw * bh);
    const cx = sx/count+.5, cy = sy/count+.5;
    const maxArea = Math.max(w,h)**2 * (.002 + .003*cy/h);
    if (count>maxArea || fill<.42 || Math.max(bw,bh)>2.5*Math.min(bw,bh)) continue;
    if (track && Math.hypot(cx-track.cx,cy-track.cy)>gate) continue;
    const predictionError = track ? Math.hypot(cx-track.cx-track.vx*dt,cy-track.cy-track.vy*dt) : 0;
    const score = Math.sqrt(count)*fill/(1+predictionError/5);
    if (!best || score>best.score) best = {score,cx,cy,r:Math.sqrt(count/Math.PI)};
  }
  if (best) {
    best.time = now;
    best.vx = track ? .5*track.vx+.5*(best.cx-track.cx)/dt : 0;
    best.vy = track ? .5*track.vy+.5*(best.cy-track.cy)/dt : 0;
    track = best;
  }
  if (!track) return null;
  return {x:track.cx*cssW/w,y:track.cy*cssH/h,r:Math.max(track.r*cssW/w,6)};
}

/* ============================================================
   出界判定 + HUD
   ============================================================ */
function judge(hinv) {
  if (!state.ball || !hinv) {
    state.court = state.verdict = state.reason = null;
    return;
  }
  const [x,y] = applyH(hinv,state.ball.x,state.ball.y);
  state.court = {x,y};
  const {match,type,serverHalf,serverScore} = state.rules;
  const result = type === 'serve'
    ? HawkRules.judgeServe(state.court,match,serverHalf,HawkRules.serverCourtFromScore(serverScore))
    : HawkRules.judgeRally(state.court,match);
  state.verdict = result.verdict;
  state.reason = result.reason;
  return result.distToLine;
}

function drawOverlay(h, dEdge) {
  if (h) drawCourt(vctx,h,false);

  // 球圈
  if (state.ball) {
    const col = state.verdict === 'OUT' ? '#e5484d' : (state.verdict === 'IN' ? '#2ec27e' : '#cccccc');
    vctx.beginPath();
    vctx.arc(state.ball.x, state.ball.y, state.ball.r + 4, 0, Math.PI * 2);
    vctx.strokeStyle = col; vctx.lineWidth = 3; vctx.stroke();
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
function frame(now) {
  prepareScene();
  // 1) 畫背景（乾淨場景，先不畫疊層，讓偵測取樣不含線框）
  const h = computeHomography(COURT_CORNERS, cornersPx());

  if (state.mode === 'camera') {
    if (video.readyState >= 2 && video.videoWidth) {
      // 以 contain 方式等比例顯示，避免直式鏡頭畫面被拉伸
      vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cssW, cssH);
      const sc = Math.min(cssW / video.videoWidth, cssH / video.videoHeight);
      const dw = video.videoWidth * sc, dh = video.videoHeight * sc;
      vctx.drawImage(video, (cssW - dw) / 2, (cssH - dh) / 2, dw, dh);
    } else { vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cssW, cssH); }
  } else {
    if (h) drawDemo(h, now/1000);
    else { vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cssW, cssH); }
  }

  // 2) 偵測（取樣來源為乾淨背景）
  state.ball = detectBall(now);
  state.measured = track?.time === now;

  // 3) 判定（反向 H：畫面→場地）
  const hinv = computeHomography(cornersPx(), COURT_CORNERS);
  const dEdge = judge(hinv);

  // 4) 疊層
  drawOverlay(h, dEdge);

  if (!state.ball) {
    elStatus.textContent = (state.mode === 'demo' ? '示範模式' : '鏡頭模式') + '：未偵測到球';
  } else {
    elStatus.textContent = (state.mode === 'demo' ? '示範模式' : '鏡頭模式') + '：偵測中';
  }

  requestAnimationFrame(frame);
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
  stopStream();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: state.facing }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    video.srcObject = stream;
    video.setAttribute('playsinline', '');
    video.muted = true;
    await video.play().catch(() => {});
    state.mode = 'camera';
    btnMode.textContent = '示範模式';
    elStatus.textContent = '鏡頭已啟動';
  } catch (e) {
    elStatus.textContent = '無法使用鏡頭（權限被拒或無裝置），已切換示範模式。';
    setMode('demo');
  }
}

function stopStream() {
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  video.srcObject = null;
}

function setMode(m) {
  if (m === 'camera') { startCamera(); return; }
  state.mode = 'demo';
  stopStream();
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

window.__hawkeye = {
  setRules,
  setDemoShuttle(on) { state.demoShuttle = !!on; },
  getState() {
    return {
      mode: state.mode, measured: state.measured,
      corners: state.corners.map(c => c.slice()),
      ball: state.ball ? { x: state.ball.x, y: state.ball.y, r: state.ball.r } : null,
      court: state.court ? { x: state.court.x, y: state.court.y } : null,
      verdict: state.verdict, reason: state.reason, rules: {...state.rules},
      target: Object.assign({}, state.target),
      threshold: state.threshold
    };
  },
  setCorners(arr) {
    if (Array.isArray(arr) && arr.length === 4) { state.corners = arr.map(c => c.slice()); save(); }
  },
  setMode(m) { setMode(m === 'camera' ? 'camera' : 'demo'); },
  setDemoBall(x, y) { state.demoBall = (x == null) ? null : [x, y]; }
};

/* ============================================================
   啟動
   ============================================================ */
function init() {
  load();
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
  requestAnimationFrame(frame);
}
init();

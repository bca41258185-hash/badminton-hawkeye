'use strict';

/* ============================================================
   羽球鷹眼 — 純前端、零依賴
   流程：取得畫面(鏡頭或示範) → 縮圖做顏色偵測找球 →
         反向 homography 換算場地座標 → 判定 IN/OUT → 繪製疊層
   ============================================================ */

/* ---------- 常數：單打球場尺寸（公尺） ---------- */
const COURT_L = 13.4;   // 長邊（沿 x）
const COURT_W = 5.18;   // 寬邊（沿 y）
const NET_X = COURT_L / 2;        // 球網 x=6.7
const SERVE = 1.98;               // 前發球線距網
const CENTER_Y = COURT_W / 2;     // 中心線 y=2.59

// 場地四角（對應畫面四個可拖曳角點，順序 TL,TR,BR,BL）
const COURT_CORNERS = [[0, 0], [COURT_L, 0], [COURT_L, COURT_W], [0, COURT_W]];

/* ---------- 場地線段（公尺座標，供投影繪製） ---------- */
function buildCourtSegments() {
  const seg = [];
  // 外框
  seg.push([0, 0, COURT_L, 0], [COURT_L, 0, COURT_L, COURT_W],
           [COURT_L, COURT_W, 0, COURT_W], [0, COURT_W, 0, 0]);
  // 前發球線（網左右各 1.98m）
  seg.push([NET_X - SERVE, 0, NET_X - SERVE, COURT_W]);
  seg.push([NET_X + SERVE, 0, NET_X + SERVE, COURT_W]);
  // 單打中心線：前發球線到底線，左右兩半
  seg.push([0, CENTER_Y, NET_X - SERVE, CENTER_Y]);
  seg.push([NET_X + SERVE, CENTER_Y, COURT_L, CENTER_Y]);
  return seg;
}
const COURT_SEGMENTS = buildCourtSegments();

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
  corners: [                  // 以畫面比例儲存（0..1），與解析度無關
    [0.20, 0.30], [0.80, 0.30], [0.95, 0.85], [0.05, 0.85]
  ],
  target: { r: 245, g: 225, b: 50 }, // 預設亮黃，示範球同色 → 開箱即偵測成功
  threshold: 90,
  minArea: 8,
  picking: false,             // 取色模式
  ball: null,                 // {x,y,r} 畫面座標（平滑後）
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
  // 偵測小圖：最長邊約 220px，維持畫布比例
  const maxEdge = 320;
  const scale = maxEdge / Math.max(cssW, cssH || 1);
  small.width = Math.max(2, Math.round(cssW * scale));
  small.height = Math.max(2, Math.round((cssH || cssW) * scale));
}
window.addEventListener('resize', resize);

/* ---------- 角點：比例 → 畫面像素 ---------- */
function cornerPx(i) { return [state.corners[i][0] * cssW, state.corners[i][1] * cssH]; }
function cornersPx() { return [0, 1, 2, 3].map(cornerPx); }

/* ============================================================
   示範模式：以 canvas 程式產生透視球場 + 亮黃假球
   使用與目前角點一致的 homography，讓預設角點正好對齊
   ============================================================ */
function demoCourtXY(tSec) {
  if (state.demoBall) return state.demoBall;
  const w = 2 * Math.PI / 8; // 週期 8 秒
  // x 往返且明顯穿越底線（出界）再回來
  const x = NET_X + 7.0 * Math.sin(w * tSec);
  // y 正弦，振幅使其偶爾超出 0..5.18
  const y = CENTER_Y + 3.2 * Math.sin(w * 0.5 * tSec + 1.0);
  return [x, y];
}

function drawDemo(h, tSec) {
  // 深色地板底
  vctx.fillStyle = '#10300f';
  vctx.fillRect(0, 0, cssW, cssH);
  // 以 homography 鋪一點地板色塊（在場地範圍內取樣格點）帶雜訊
  const cols = 24, rows = 10;
  for (let i = 0; i < cols; i++) {
    for (let j = 0; j < rows; j++) {
      const X = (i / cols) * COURT_L, Y = (j / rows) * COURT_W;
      const p0 = applyH(h, X, Y);
      const p1 = applyH(h, (i + 1) / cols * COURT_L, (j + 1) / rows * COURT_W);
      const n = (Math.random() * 16) | 0;
      vctx.fillStyle = `rgb(${24 + n},${70 + n},${30 + n})`;
      vctx.fillRect(p0[0], p0[1], p1[0] - p0[0], p1[1] - p0[1]);
    }
  }
  // 假球（亮黃），半徑隨透視縮放
  const [bx, by] = demoCourtXY(tSec);
  const c = applyH(h, bx, by);
  const off = applyH(h, bx + 0.15, by);      // 0.15m 位移估算畫面半徑
  const r = Math.max(4, Math.hypot(off[0] - c[0], off[1] - c[1]) * 2.6);
  vctx.beginPath();
  vctx.arc(c[0], c[1], r, 0, Math.PI * 2);
  vctx.fillStyle = `rgb(${state.target.r},${state.target.g},${state.target.b})`;
  vctx.fill();
}

/* ============================================================
   偵測：縮圖取像素 → 顏色比對 → 連通區域找最大近圓塊
   回傳畫面座標 {x,y,r} 或 null
   ============================================================ */
function detectBall() {
  // 把目前主畫面的「背景」畫到小圖（示範或鏡頭皆可，取自 view 背景）
  // 為避免把疊層也取樣進去，這裡改由來源重繪：
  sctx.drawImage(sourceForSampling(), 0, 0, small.width, small.height);
  const w = small.width, h = small.height;
  let img;
  try { img = sctx.getImageData(0, 0, w, h); } catch (e) { return null; }
  const d = img.data;
  const t = state.target, th = state.threshold, th2 = th * th;

  // 建立遮罩
  const mask = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    const dr = d[i] - t.r, dg = d[i + 1] - t.g, db = d[i + 2] - t.b;
    if (dr * dr + dg * dg + db * db <= th2) mask[p] = 1;
  }

  // 連通區域（4 連通，迭代堆疊）找最大塊
  const seen = new Uint8Array(w * h);
  const stack = [];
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
      if (px > 0 && mask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
      if (px < w - 1 && mask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
      if (py > 0 && mask[p - w] && !seen[p - w]) { seen[p - w] = 1; stack.push(p - w); }
      if (py < h - 1 && mask[p + w] && !seen[p + w]) { seen[p + w] = 1; stack.push(p + w); }
    }
    if (count < state.minArea) continue;
    // 近圓度：面積 / 外接框面積，偏好接近圓形的塊
    const bw = maxx - minx + 1, bh = maxy - miny + 1;
    const fill = count / (bw * bh);
    const score = count * (0.4 + 0.6 * fill);
    if (!best || score > best.score) {
      best = { score, cx: sx / count, cy: sy / count, r: Math.sqrt(count / Math.PI) };
    }
  }
  if (!best) return null;
  // 小圖座標 → 畫面 CSS 座標
  const fx = cssW / w, fy = cssH / h;
  return { x: best.cx * fx, y: best.cy * fy, r: Math.max(best.r * fx, 6) };
}

// 取樣來源：示範模式用重繪的乾淨場景；鏡頭模式用 video
let demoH = null, demoT = 0;
function sourceForSampling() {
  if (state.mode === 'camera' && video.readyState >= 2) return video;
  return view; // 示範：view 已含乾淨場景（疊層尚未畫，見迴圈順序）
}

/* ============================================================
   出界判定 + HUD
   ============================================================ */
function judge(hinv) {
  if (!state.ball || !hinv) { state.court = null; state.verdict = null; return; }
  const [X, Y] = applyH(hinv, state.ball.x, state.ball.y);
  state.court = { x: X, y: Y };
  const inside = X >= 0 && X <= COURT_L && Y >= 0 && Y <= COURT_W;
  state.verdict = inside ? 'IN' : 'OUT';
  // 到最近邊線距離（界內取正，界外取越界量）
  const dEdge = Math.min(X, COURT_L - X, Y, COURT_W - Y);
  return dEdge;
}

/* ============================================================
   繪製疊層：場地線框、角點、球圈、HUD、mini-map
   ============================================================ */
function drawOverlay(h, hinv, dEdge) {
  // 場地線框
  if (h) {
    vctx.lineJoin = 'round';
    for (const sgm of COURT_SEGMENTS) {
      const a = applyH(h, sgm[0], sgm[1]), b = applyH(h, sgm[2], sgm[3]);
      vctx.beginPath();
      vctx.moveTo(a[0], a[1]); vctx.lineTo(b[0], b[1]);
      vctx.strokeStyle = 'rgba(255,255,255,0.9)';
      vctx.lineWidth = 2;
      vctx.stroke();
    }
    // 球網（粗線）+ 標字
    const n0 = applyH(h, NET_X, 0), n1 = applyH(h, NET_X, COURT_W);
    vctx.beginPath(); vctx.moveTo(n0[0], n0[1]); vctx.lineTo(n1[0], n1[1]);
    vctx.strokeStyle = 'rgba(80,180,255,0.95)'; vctx.lineWidth = 5; vctx.stroke();
    vctx.fillStyle = 'rgba(80,180,255,0.95)';
    vctx.font = '14px system-ui';
    vctx.fillText('網', (n0[0] + n1[0]) / 2 + 4, (n0[1] + n1[1]) / 2);
  }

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
  elVerdict.className = 'verdict ' + (state.verdict === 'IN' ? 'in' : state.verdict === 'OUT' ? 'out' : 'none');
  elVerdict.textContent = state.verdict === 'IN' ? 'IN 界內' : state.verdict === 'OUT' ? 'OUT 界外' : '—';
  if (state.court) {
    elCoord.textContent = `座標：x=${state.court.x.toFixed(2)}  y=${state.court.y.toFixed(2)} m`;
    elDist.textContent = `離最近邊線：${(dEdge == null ? 0 : dEdge).toFixed(2)} m`;
  } else {
    elCoord.textContent = '座標：—';
    elDist.textContent = '離最近邊線：—';
  }

  drawMiniMap();
}

function drawMiniMap() {
  const W = mini.width, H = mini.height, pad = 8;
  const sx = (W - 2 * pad) / COURT_L, sy = (H - 2 * pad) / COURT_W;
  mctx.clearRect(0, 0, W, H);
  mctx.fillStyle = 'rgba(20,40,20,0.6)'; mctx.fillRect(0, 0, W, H);
  // 場地框 + 網 + 前發球線
  mctx.strokeStyle = '#9fb'; mctx.lineWidth = 1;
  mctx.strokeRect(pad, pad, COURT_L * sx, COURT_W * sy);
  mctx.beginPath();
  mctx.moveTo(pad + NET_X * sx, pad); mctx.lineTo(pad + NET_X * sx, pad + COURT_W * sy);
  mctx.strokeStyle = '#6cf'; mctx.stroke();
  mctx.strokeStyle = 'rgba(255,255,255,0.4)';
  for (const d of [NET_X - SERVE, NET_X + SERVE]) {
    mctx.beginPath();
    mctx.moveTo(pad + d * sx, pad); mctx.lineTo(pad + d * sx, pad + COURT_W * sy);
    mctx.stroke();
  }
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
function smooth(prev, next, a) {
  if (!prev) return next;
  return { x: prev.x + (next.x - prev.x) * a, y: prev.y + (next.y - prev.y) * a,
           r: prev.r + (next.r - prev.r) * a };
}

function frame(now) {
  demoT = now / 1000;

  // 1) 畫背景（乾淨場景，先不畫疊層，讓偵測取樣不含線框）
  const h = computeHomography(COURT_CORNERS, cornersPx());
  demoH = h;
  if (state.mode === 'camera') {
    if (video.readyState >= 2 && video.videoWidth) {
      // 以 contain 方式等比例顯示，避免直式鏡頭畫面被拉伸
      vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cssW, cssH);
      const sc = Math.min(cssW / video.videoWidth, cssH / video.videoHeight);
      const dw = video.videoWidth * sc, dh = video.videoHeight * sc;
      vctx.drawImage(video, (cssW - dw) / 2, (cssH - dh) / 2, dw, dh);
    } else { vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cssW, cssH); }
  } else {
    if (h) drawDemo(h, demoT);
    else { vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cssW, cssH); }
  }

  // 2) 偵測（取樣來源為乾淨背景）
  const raw = detectBall();
  state.ball = raw ? smooth(state.ball, raw, 0.4) : null;

  // 3) 判定（反向 H：畫面→場地）
  const hinv = computeHomography(cornersPx(), COURT_CORNERS);
  const dEdge = judge(hinv);

  // 4) 疊層
  drawOverlay(h, hinv, dEdge);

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
  sctx.drawImage(sourceForSampling(), 0, 0, small.width, small.height);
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
  state.corners = [[0.20, 0.30], [0.80, 0.30], [0.95, 0.85], [0.05, 0.85]];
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
window.__hawkeye = {
  getState() {
    return {
      mode: state.mode,
      corners: state.corners.map(c => c.slice()),
      ball: state.ball ? { x: state.ball.x, y: state.ball.y, r: state.ball.r } : null,
      court: state.court ? { x: state.court.x, y: state.court.y } : null,
      verdict: state.verdict,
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

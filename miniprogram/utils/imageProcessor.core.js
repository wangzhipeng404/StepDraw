// 一笔一笔 StepDraw - 图片转涂色本核心管线（纯计算，不依赖 DOM / Worker 框架）
//
// 由 web/src/utils/imageProcessor.core.ts 经 esbuild --format=cjs 直接转译，
// 算法与 scripts/convert_image.py 同构：
//   去纸纹背景判定 → 颜色量化(k-means) → 轮廓提取 → 粗细分类(fill/stroke) → 归一化
// 由 worker 调用（见 workers/imageProcessor.worker.js），也方便 Node 离线跑样张对比。
//
// 导出：convertImageData, detectLineArt, downscaleRgba

var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var imageProcessor_core_exports = {};
__export(imageProcessor_core_exports, {
  convertImageData: () => convertImageData,
  detectLineArt: () => detectLineArt,
  downscaleRgba: () => downscaleRgba
});
module.exports = __toCommonJS(imageProcessor_core_exports);
const TARGET_SIZE = 512;
const PADDING = 8;
const BG_WHITE_THRESHOLD = 240;
const LINE_DARK_THRESHOLD = 110;
const LINE_CLOSE_SIZE = 2;

// 线稿判据：深色"细线网"的阈值。
// 用采样网格上的 3x3 腐蚀存活率区分"细线"与"实心黑块"：细线一腐蚀就没，
// 实心黑块擦不掉。线稿/涂色本黑色线条存活率低（实测 0.3~0.45），彩色插画
// 里的实心黑块存活率高（实测 >0.9）。
const INK_DARK_THRESHOLD = 180;
const INK_SAT_MAX = 26;
const INK_THIN_MIN_PX = 200;
const INK_THIN_SURVIVAL_MAX = 0.7;
const NUM_COLORS = 22;
const MEDIAN_PREFILTER = 5;
const MIN_CLUSTER_RATIO = 0.012;
const KMEANS_SAMPLE = 4e4;
const OVERLAP_CANVAS_PX = 0.3;
const MORPH_CLOSE_SIZE = 3;
const APPROX_EPS_CANVAS = 0.5;
const LINE_APPROX_EPS_CANVAS = 0.3;
const SMOOTH_WIN = 2;
const SMOOTH_ITERS = 1;
const SIMPLIFY_EPS = 0.45;
const MIN_AREA_BASE = 2;
const MIN_THICK_BASE = 0.9;
const MIN_AREA_RATIO = 4e-5;
const MAX_REGIONS_PER_COLOR = 60;
const MAX_REGIONS_TOTAL = 260;
const MAX_LINE_REGIONS = 350;
const MIN_LINE_PERIMETER_CANVAS = 2.5;
const SOLID_DARK_THICKNESS = 2;
const LINE_DARK_PERCENTILE = 0.2;
const ADD_BASE_LAYER = true;
const STROKE_WIDTH = 1.6;
const MIN_STROKE_LENGTH = 2;
const CANVAS_K = TARGET_SIZE / 256;
const MIN_CANVAS_AREA = MIN_AREA_BASE * CANVAS_K * CANVAS_K;
const MIN_CANVAS_THICKNESS = MIN_THICK_BASE * CANVAS_K;
const STEP_LABELS = [
  "\u586B\u5145\u5E95\u8272",
  "\u6D82\u4E3B\u8981\u8272\u5757",
  "\u6DFB\u52A0\u7EC6\u8282\u8272\u5757",
  "\u5B8C\u5584\u6B21\u8981\u5143\u7D20",
  "\u52FE\u753B\u8F6E\u5ED3",
  "\u63CF\u7ED8\u7EC6\u8282\u7EBF\u6761",
  "\u6DFB\u52A0\u7EB9\u7406",
  "\u6700\u7EC8\u4FEE\u9970\u5B8C\u5584"
];
function distPointSeg(p, a, b) {
  const [x, y] = p;
  const [x1, y1] = a;
  const [x2, y2] = b;
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) return Math.hypot(x - x1, y - y1);
  let t = ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy);
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}
function rdp(points, eps) {
  if (eps <= 0 || points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [i, j] = stack.pop();
    if (j <= i + 1) continue;
    let maxDist = 0;
    let maxIdx = -1;
    for (let k = i + 1; k < j; k++) {
      const d = distPointSeg(points[k], points[i], points[j]);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = k;
      }
    }
    if (maxIdx !== -1 && maxDist > eps) {
      keep[maxIdx] = 1;
      stack.push([i, maxIdx]);
      stack.push([maxIdx, j]);
    }
  }
  const out = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
  return out;
}
function smoothPolygon(pts, win = 2, iters = 1) {
  if (iters <= 0 || win <= 0) return pts;
  const closed = pts.length >= 2 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
  let p = closed ? pts.slice(0, -1) : pts.slice();
  const n = p.length;
  if (n < 2 * win + 3) return pts;
  for (let iter = 0; iter < iters; iter++) {
    const q = new Array(n);
    for (let i = 0; i < n; i++) {
      let sx = 0;
      let sy = 0;
      for (let k = -win; k <= win; k++) {
        const [x, y] = p[(i + k + n) % n];
        sx += x;
        sy += y;
      }
      q[i] = [sx / (2 * win + 1), sy / (2 * win + 1)];
    }
    p = q;
  }
  return [...p, p[0]];
}
function polylineLength(pts, closed = false) {
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  if (closed && pts.length >= 2) {
    len += Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]);
  }
  return len;
}
function polygonArea(pts) {
  const n = pts.length;
  if (n < 3) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % n];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) * 0.5;
}
function pointsToD(pts, closed) {
  if (pts.length === 0) return "";
  let d = `M ${fmt(pts[0][0])},${fmt(pts[0][1])}`;
  for (let i = 1; i < pts.length; i++) d += ` L ${fmt(pts[i][0])},${fmt(pts[i][1])}`;
  return closed ? `${d} Z` : d;
}
function fmt(v) {
  return (Math.round(v * 100) / 100).toString();
}
function rgbToHex(r, g, b) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${((1 << 24) + (c(r) << 16) + (c(g) << 8) + c(b)).toString(16).slice(1)}`;
}
function dilateCross(src, dst, w, h) {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      dst[i] = src[i] || x > 0 && src[i - 1] || x < w - 1 && src[i + 1] || y > 0 && src[i - w] || y < h - 1 && src[i + w] ? 1 : 0;
    }
  }
}
function erodeCross(src, dst, w, h) {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      dst[i] = src[i] && (x === 0 || src[i - 1]) && (x === w - 1 || src[i + 1]) && (y === 0 || src[i - w]) && (y === h - 1 || src[i + w]) ? 1 : 0;
    }
  }
}
function closeMask(mask, buf, w, h, r) {
  let src = mask;
  let dst = buf;
  for (let k = 0; k < r; k++) {
    dilateCross(src, dst, w, h);
    const t = src;
    src = dst;
    dst = t;
  }
  for (let k = 0; k < r; k++) {
    erodeCross(src, dst, w, h);
    const t = src;
    src = dst;
    dst = t;
  }
  return src;
}
function dilateMask(mask, buf, w, h, r) {
  let src = mask;
  let dst = buf;
  for (let k = 0; k < r; k++) {
    dilateCross(src, dst, w, h);
    const t = src;
    src = dst;
    dst = t;
  }
  return src;
}
function median5(a, b, c, d, e) {
  let t;
  if (a > b) {
    t = a;
    a = b;
    b = t;
  }
  if (d > e) {
    t = d;
    d = e;
    e = t;
  }
  if (c > e) {
    t = c;
    c = e;
    e = t;
  }
  if (c > d) {
    t = c;
    c = d;
    d = t;
  }
  if (b > e) {
    t = b;
    b = e;
    e = t;
  }
  if (a > d) {
    t = a;
    a = d;
    d = t;
  }
  if (a > c) {
    t = a;
    a = c;
    c = t;
  }
  if (b > d) {
    t = b;
    b = d;
    d = t;
  }
  if (b > c) {
    t = b;
    b = c;
    c = t;
  }
  return c;
}
function medianFilterRgb(rgb, w, h, k) {
  if (k < 3) return rgb;
  const r = Math.floor(k / 2);
  const tmp = new Uint8Array(rgb.length);
  const out = new Uint8Array(rgb.length);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = (row + x) * 3;
      const xm2 = Math.max(0, x - r) * 3;
      const xm1 = Math.max(0, x - 1) * 3;
      const xp1 = Math.min(w - 1, x + 1) * 3;
      const xp2 = Math.min(w - 1, x + r) * 3;
      for (let c = 0; c < 3; c++) {
        tmp[i + c] = median5(rgb[row * 3 + xm2 + c], rgb[row * 3 + xm1 + c], rgb[i + c], rgb[row * 3 + xp1 + c], rgb[row * 3 + xp2 + c]);
      }
    }
  }
  for (let y = 0; y < h; y++) {
    const ym2 = Math.max(0, y - r) * w;
    const ym1 = Math.max(0, y - 1) * w;
    const yp1 = Math.min(h - 1, y + 1) * w;
    const yp2 = Math.min(h - 1, y + r) * w;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      for (let c = 0; c < 3; c++) {
        out[i + c] = median5(tmp[(ym2 + x) * 3 + c], tmp[(ym1 + x) * 3 + c], tmp[i + c], tmp[(yp1 + x) * 3 + c], tmp[(yp2 + x) * 3 + c]);
      }
    }
  }
  return out;
}
function analyzeLayers(rgba, w, h) {
  const n = w * h;
  const nearWhite = new Uint8Array(n);
  const gray = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    nearWhite[i] = Math.min(r, g, b) >= BG_WHITE_THRESHOLD ? 1 : 0;
    gray[i] = 0.299 * r + 0.587 * g + 0.114 * b | 0;
  }
  const label = new Int32Array(n);
  const stack = new Int32Array(n);
  const touches = [false];
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!nearWhite[i] || label[i] !== 0) continue;
    count++;
    let sp = 0;
    let border = false;
    stack[sp++] = i;
    label[i] = count;
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % w;
      const y = (p - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true;
      if (x > 0 && nearWhite[p - 1] && label[p - 1] === 0) {
        label[p - 1] = count;
        stack[sp++] = p - 1;
      }
      if (x < w - 1 && nearWhite[p + 1] && label[p + 1] === 0) {
        label[p + 1] = count;
        stack[sp++] = p + 1;
      }
      if (y > 0 && nearWhite[p - w] && label[p - w] === 0) {
        label[p - w] = count;
        stack[sp++] = p - w;
      }
      if (y < h - 1 && nearWhite[p + w] && label[p + w] === 0) {
        label[p + w] = count;
        stack[sp++] = p + w;
      }
    }
    touches[count] = border;
  }
  const bg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    bg[i] = label[i] > 0 && touches[label[i]] ? 1 : 0;
  }
  let line = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    line[i] = gray[i] < LINE_DARK_THRESHOLD && !bg[i] ? 1 : 0;
  }
  if (LINE_CLOSE_SIZE > 1) {
    line = closeMask(line, new Uint8Array(n), w, h, Math.max(1, Math.floor(LINE_CLOSE_SIZE / 2)));
  }
  const valid = new Uint8Array(n);
  for (let i = 0; i < n; i++) valid[i] = bg[i] ? 0 : 1;
  return { bg, line, valid };
}
function kmeansQuantize(rgba, rgb, w, h, valid, k) {
  const n = w * h;
  const validIdx = [];
  for (let i = 0; i < n; i++) if (valid[i]) validIdx.push(i);
  if (validIdx.length < 100) return null;
  const sampleN = Math.min(KMEANS_SAMPLE, validIdx.length);
  const samples = new Array(sampleN);
  for (let i = 0; i < sampleN; i++) {
    samples[i] = validIdx[Math.floor(Math.random() * validIdx.length)];
  }
  const uniq = /* @__PURE__ */ new Set();
  for (const idx of samples) {
    uniq.add(rgb[idx * 3] << 16 | rgb[idx * 3 + 1] << 8 | rgb[idx * 3 + 2]);
  }
  const kk = Math.max(2, Math.min(k, uniq.size));
  if (uniq.size < 2) {
    const labels2 = new Int32Array(n).fill(-1);
    const mean = [0, 0, 0];
    for (const idx of validIdx) {
      mean[0] += rgb[idx * 3];
      mean[1] += rgb[idx * 3 + 1];
      mean[2] += rgb[idx * 3 + 2];
    }
    for (let c = 0; c < 3; c++) mean[c] /= validIdx.length;
    for (const idx of validIdx) labels2[idx] = 0;
    return { labels: labels2, centers: [Float64Array.from(mean)] };
  }
  const centers = [];
  const first = samples[Math.floor(Math.random() * samples.length)];
  centers.push(Float64Array.from([rgb[first * 3], rgb[first * 3 + 1], rgb[first * 3 + 2]]));
  const nearestDist = new Float64Array(sampleN).fill(Infinity);
  while (centers.length < kk) {
    const last = centers[centers.length - 1];
    let total = 0;
    for (let i = 0; i < sampleN; i++) {
      const idx2 = samples[i];
      const dr = rgb[idx2 * 3] - last[0];
      const dg = rgb[idx2 * 3 + 1] - last[1];
      const db = rgb[idx2 * 3 + 2] - last[2];
      const d = dr * dr + dg * dg + db * db;
      if (d < nearestDist[i]) nearestDist[i] = d;
      total += nearestDist[i];
    }
    let r = Math.random() * total;
    let pick = 0;
    for (let i = 0; i < sampleN; i++) {
      r -= nearestDist[i];
      if (r <= 0) {
        pick = i;
        break;
      }
    }
    const idx = samples[pick];
    centers.push(Float64Array.from([rgb[idx * 3], rgb[idx * 3 + 1], rgb[idx * 3 + 2]]));
  }
  const assign = new Int32Array(sampleN);
  let prev = new Int32Array(sampleN).fill(-1);
  for (let iter = 0; iter < 25; iter++) {
    let changed = false;
    for (let i = 0; i < sampleN; i++) {
      const idx = samples[i];
      const r = rgb[idx * 3];
      const g = rgb[idx * 3 + 1];
      const b = rgb[idx * 3 + 2];
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < kk; c++) {
        const dr = r - centers[c][0];
        const dg = g - centers[c][1];
        const db = b - centers[c][2];
        const d = dr * dr + dg * dg + db * db;
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      assign[i] = best;
      if (best !== prev[i]) changed = true;
    }
    if (!changed) break;
    const sums = new Float64Array(kk * 3);
    const counts = new Int32Array(kk);
    for (let i = 0; i < sampleN; i++) {
      const c = assign[i];
      const idx = samples[i];
      sums[c * 3] += rgb[idx * 3];
      sums[c * 3 + 1] += rgb[idx * 3 + 1];
      sums[c * 3 + 2] += rgb[idx * 3 + 2];
      counts[c]++;
    }
    for (let c = 0; c < kk; c++) {
      if (counts[c] > 0) {
        centers[c][0] = sums[c * 3] / counts[c];
        centers[c][1] = sums[c * 3 + 1] / counts[c];
        centers[c][2] = sums[c * 3 + 2] / counts[c];
      }
    }
    prev = assign.slice();
  }
  const labels = new Int32Array(n).fill(-1);
  for (const idx of validIdx) {
    const r = rgb[idx * 3];
    const g = rgb[idx * 3 + 1];
    const b = rgb[idx * 3 + 2];
    let best = 0;
    let bestD = Infinity;
    for (let c = 0; c < kk; c++) {
      const dr = r - centers[c][0];
      const dg = g - centers[c][1];
      const db = b - centers[c][2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    labels[idx] = best;
  }
  void rgba;
  return { labels, centers };
}
function mergeSmallClusters(rgb, labels, centers, valid, minRatio) {
  const n = labels.length;
  const counts = new Int32Array(centers.length);
  let totalValid = 0;
  for (let i = 0; i < n; i++) {
    if (valid[i] && labels[i] >= 0) {
      counts[labels[i]]++;
      totalValid++;
    }
  }
  if (totalValid === 0 || centers.length === 0) return { labels, centers };
  const keep = [];
  for (let c = 0; c < centers.length; c++) {
    if (counts[c] >= totalValid * minRatio) keep.push(c);
  }
  if (keep.length === 0 || keep.length === centers.length) return { labels, centers };
  const keepSet = new Set(keep);
  const newLabels = new Int32Array(n).fill(-1);
  const remap = new Int32Array(centers.length).fill(-1);
  const keptCenters = [];
  keep.forEach((c, i) => {
    remap[c] = i;
    keptCenters.push(centers[c]);
  });
  let keptIdx = null;
  for (let i = 0; i < n; i++) {
    if (!valid[i] || labels[i] < 0) continue;
    if (keepSet.has(labels[i])) {
      newLabels[i] = remap[labels[i]];
      continue;
    }
    if (!keptIdx) keptIdx = keep;
    const r = rgb[i * 3];
    const g = rgb[i * 3 + 1];
    const b = rgb[i * 3 + 2];
    let best = 0;
    let bestD = Infinity;
    for (let j = 0; j < keptIdx.length; j++) {
      const c = keptIdx[j];
      const dr = r - centers[c][0];
      const dg = g - centers[c][1];
      const db = b - centers[c][2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bestD) {
        bestD = d;
        best = j;
      }
    }
    newLabels[i] = best;
  }
  return { labels: newLabels, centers: keptCenters };
}
function componentsOf(mask, w, h, compBuf) {
  const n = w * h;
  const comp = compBuf != null ? compBuf : new Int32Array(n);
  comp.fill(0);
  const stack = new Int32Array(n);
  const starts = [];
  const areas = [];
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i] || comp[i] !== 0) continue;
    count++;
    starts.push(i);
    let area = 0;
    let sp = 0;
    stack[sp++] = i;
    comp[i] = count;
    while (sp > 0) {
      const p = stack[--sp];
      area++;
      const x = p % w;
      const y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        const row = yy * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const q = row + xx;
          if (mask[q] && comp[q] === 0) {
            comp[q] = count;
            stack[sp++] = q;
          }
        }
      }
    }
    areas.push(area);
  }
  return { comp, starts, areas, count };
}
const DIRS = [
  [0, -1],
  [1, -1],
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1]
];
function dirIndex(dx, dy) {
  for (let i = 0; i < 8; i++) if (DIRS[i][0] === dx && DIRS[i][1] === dy) return i;
  return -1;
}
function traceOuterContour(mask, w, h, startIdx) {
  const sx = startIdx % w;
  const sy = (startIdx - sx) / w;
  const contour = [];
  let cx = sx;
  let cy = sy;
  let bdir = 0;
  if (cy > 0 && mask[(cy - 1) * w + cx]) bdir = 6;
  const maxSteps = Math.max(64, w * h * 4);
  for (let step = 0; step < maxSteps; step++) {
    contour.push([cx, cy]);
    let found = -1;
    for (let k = 0; k < 8; k++) {
      const d = bdir + k & 7;
      const nx = cx + DIRS[d][0];
      const ny = cy + DIRS[d][1];
      if (nx >= 0 && ny >= 0 && nx < w && ny < h && mask[ny * w + nx]) {
        found = d;
        break;
      }
    }
    if (found < 0) break;
    const bd = found + 7 & 7;
    const bx = cx + DIRS[bd][0];
    const by = cy + DIRS[bd][1];
    cx += DIRS[found][0];
    cy += DIRS[found][1];
    const nd = dirIndex(bx - cx, by - cy);
    bdir = nd >= 0 ? nd : found + 6 & 7;
    if (cx === sx && cy === sy) break;
  }
  return contour;
}
function extractColorRegions(labels, centers, w, h, c2w) {
  const n = w * h;
  const total = n;
  const out = [];
  const eps = APPROX_EPS_CANVAS * c2w;
  const dil = Math.max(1, Math.round(OVERLAP_CANVAS_PX * c2w));
  const closeR = Math.max(1, Math.floor(MORPH_CLOSE_SIZE / 2));
  const mask = new Uint8Array(n);
  const buf = new Uint8Array(n);
  const compBuf = new Int32Array(n);
  for (let ci = 0; ci < centers.length; ci++) {
    let any = false;
    for (let i = 0; i < n; i++) {
      const on = labels[i] === ci;
      mask[i] = on ? 1 : 0;
      if (on) any = true;
    }
    if (!any) continue;
    let cur = closeMask(mask, buf, w, h, closeR);
    cur = dilateMask(cur, buf, w, h, dil);
    const { starts, areas } = componentsOf(cur, w, h, compBuf);
    const perColor = [];
    for (let c = 0; c < starts.length; c++) {
      if (areas[c] < total * MIN_AREA_RATIO) continue;
      const contour = traceOuterContour(cur, w, h, starts[c]);
      if (contour.length < 3) continue;
      const area = polygonArea(contour);
      if (area < total * MIN_AREA_RATIO) continue;
      const pts = rdp(contour, eps);
      if (pts.length < 3) continue;
      perColor.push({
        area,
        color: rgbToHex(centers[ci][0], centers[ci][1], centers[ci][2]),
        points: pts,
        kind: "fill"
      });
    }
    perColor.sort((a, b) => b.area - a.area);
    out.push(...perColor.slice(0, MAX_REGIONS_PER_COLOR));
  }
  out.sort((a, b) => b.area - a.area);
  return out.slice(0, MAX_REGIONS_TOTAL);
}
function hexOfPixels(rgb, mask, w, x0, y0, x1, y1) {
  const vals = [];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      const r = rgb[i * 3];
      const g = rgb[i * 3 + 1];
      const b = rgb[i * 3 + 2];
      vals.push([(r + g + b) / 3, r, g, b]);
    }
  }
  if (vals.length === 0) return "#2d2d37";
  vals.sort((a, b) => a[0] - b[0]);
  const k = Math.max(1, Math.floor(vals.length * LINE_DARK_PERCENTILE));
  const dark = vals.slice(0, k);
  const med = (idx) => {
    const arr = dark.map((v) => v[idx]).sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)];
  };
  return rgbToHex(med(1), med(2), med(3));
}
function extractDarkRegions(rgb, line, w, h, c2w) {
  const solid = [];
  const thin = [];
  if (!line.some((v) => v)) return { solid, thin };
  const total = w * h;
  const eps = LINE_APPROX_EPS_CANVAS * c2w;
  const minPeri = MIN_LINE_PERIMETER_CANVAS * c2w;
  const solidTh = SOLID_DARK_THICKNESS * c2w;
  const compBuf = new Int32Array(w * h);
  const { starts } = componentsOf(line, w, h, compBuf);
  for (const start of starts) {
    const contour = traceOuterContour(line, w, h, start);
    if (contour.length < 3) continue;
    const peri = polylineLength(contour, true);
    if (peri < minPeri) continue;
    const area = polygonArea(contour);
    const pts = rdp(contour, eps);
    if (pts.length < 2) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of contour) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    const color = hexOfPixels(rgb, line, w, minX, minY, maxX, maxY);
    const th = peri > 0 ? 2 * area / peri : 0;
    if (th >= solidTh && area >= total * MIN_AREA_RATIO && pts.length >= 3) {
      solid.push({ area, color, points: pts, kind: "fill" });
    } else if (pts.length >= 3) {
      thin.push({ area, color, points: pts, kind: "fill" });
    } else {
      thin.push({
        area,
        color,
        points: pts,
        kind: "stroke",
        width: Math.round(Math.max(0.8, Math.min(4, (th || 1.2) / c2w)) * 100) / 100
      });
    }
  }
  solid.sort((a, b) => b.area - a.area);
  thin.sort((a, b) => b.area - a.area);
  return { solid, thin: thin.slice(0, MAX_LINE_REGIONS) };
}
function extractBaseRegion(bg, labels, centers, w, h, c2w) {
  const n = w * h;
  const body = new Uint8Array(n);
  for (let i = 0; i < n; i++) body[i] = bg[i] ? 0 : 1;
  const closed = closeMask(body, new Uint8Array(n), w, h, 2);
  const compBuf = new Int32Array(n);
  const { starts, areas } = componentsOf(closed, w, h, compBuf);
  if (starts.length === 0) return null;
  let best = 0;
  for (let i = 1; i < areas.length; i++) if (areas[i] > areas[best]) best = i;
  const contour = traceOuterContour(closed, w, h, starts[best]);
  if (contour.length < 3) return null;
  const pts = rdp(contour, APPROX_EPS_CANVAS * c2w);
  if (pts.length < 3) return null;
  let color = "#e6e6eb";
  const counts = new Int32Array(centers.length);
  let maxCount = 0;
  let mode = -1;
  for (let i = 0; i < n; i++) {
    const l = labels[i];
    if (l < 0) continue;
    counts[l]++;
    if (counts[l] > maxCount) {
      maxCount = counts[l];
      mode = l;
    }
  }
  if (mode >= 0) color = rgbToHex(centers[mode][0], centers[mode][1], centers[mode][2]);
  return { area: polygonArea(contour) * 1.05, color, points: pts, kind: "fill" };
}
function buildItems(regions) {
  const items = [];
  for (const r of regions) {
    if (r.kind === "stroke") {
      const pts = r.points.map(([x, y]) => [x, y]);
      items.push({
        points: pts,
        d: pointsToD(pts, false),
        length: Math.round(polylineLength(pts) * 100) / 100,
        opacity: 1,
        fillRule: "nonzero",
        closed: false,
        type: "stroke",
        color: r.color,
        width: r.width
      });
      continue;
    }
    const cl = [...r.points, r.points[0]];
    items.push({
      points: cl,
      d: pointsToD(cl, true),
      length: Math.round(polylineLength(cl, true) * 100) / 100,
      opacity: 1,
      fillRule: "nonzero",
      closed: true,
      type: "fill",
      color: r.color,
      width: 0
    });
  }
  return items;
}
function normalizeItems(items, eps) {
  if (items.length === 0) return [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const it of items) {
    for (const [x, y] of it.points) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  const w = maxX - minX;
  const h = maxY - minY;
  if (w <= 0 || h <= 0) return [];
  const inner = TARGET_SIZE - 2 * PADDING;
  const sc = inner / Math.max(w, h);
  const ox = (TARGET_SIZE - w * sc) / 2 - minX * sc;
  const oy = (TARGET_SIZE - h * sc) / 2 - minY * sc;
  const res = [];
  for (const it of items) {
    let pts = it.points.map(([x, y]) => [x * sc + ox, y * sc + oy]);
    const isFill = it.type === "fill";
    if (isFill) pts = smoothPolygon(pts, SMOOTH_WIN, SMOOTH_ITERS);
    pts = pts.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100]);
    pts = rdp(pts, eps);
    const dd = [];
    for (const p of pts) {
      const last = dd[dd.length - 1];
      if (!last || p[0] !== last[0] || p[1] !== last[1]) dd.push(p);
    }
    const closed = it.closed || isFill;
    if (isFill && dd.length >= 3 && (dd[0][0] !== dd[dd.length - 1][0] || dd[0][1] !== dd[dd.length - 1][1])) {
      dd.push(dd[0]);
    }
    if (isFill) {
      if (dd.length < 3) continue;
      const a = polygonArea(dd);
      if (a < MIN_CANVAS_AREA) continue;
      const per = polylineLength(dd, true);
      if (per > 0 && 2 * a / per < MIN_CANVAS_THICKNESS) continue;
    } else if (dd.length < 2) {
      continue;
    }
    res.push({
      ...it,
      points: dd,
      d: pointsToD(dd, closed && dd.length >= 3),
      length: Math.round(polylineLength(dd, closed && dd.length >= 3) * 100) / 100,
      width: it.width == null ? void 0 : Math.round(it.width * sc * 100) / 100
    });
  }
  return res;
}
function buildSteps(items) {
  const steps = [];
  for (const it of items) {
    if (it.type === "stroke") {
      if ((it.length || 0) < MIN_STROKE_LENGTH) continue;
      steps.push({
        id: steps.length + 1,
        tip: "\u52FE\u753B\u8F6E\u5ED3",
        strokes: [{
          width: it.width || STROKE_WIDTH,
          color: it.color,
          fill: "none",
          points: it.points,
          d: it.d,
          length: it.length,
          opacity: it.opacity,
          type: "stroke",
          fillRule: "nonzero"
        }]
      });
    } else {
      steps.push({
        id: steps.length + 1,
        tip: STEP_LABELS[steps.length % STEP_LABELS.length],
        strokes: [{
          width: 0,
          color: "none",
          fill: it.color,
          points: it.points,
          d: it.d,
          length: it.length,
          opacity: it.opacity,
          type: "fill",
          fillRule: it.fillRule
        }]
      });
    }
  }
  return steps;
}
function convertImageData(rgba, w, h) {
  if (w <= 0 || h <= 0 || rgba.length < w * h * 4) {
    throw new Error("\u56FE\u7247\u6570\u636E\u65E0\u6548");
  }
  const n = w * h;
  const c2w = Math.max(w, h) / (TARGET_SIZE - 2 * PADDING);
  const rgb = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    rgb[i * 3] = rgba[p];
    rgb[i * 3 + 1] = rgba[p + 1];
    rgb[i * 3 + 2] = rgba[p + 2];
  }
  const { bg, line, valid } = analyzeLayers(rgba, w, h);
  const filtered = medianFilterRgb(rgb, w, h, MEDIAN_PREFILTER);
  const q = kmeansQuantize(rgba, filtered, w, h, valid, NUM_COLORS);
  if (!q) throw new Error("no-regions: 有效像素不足(有效区<100)");
  const merged = mergeSmallClusters(rgb, q.labels, q.centers, valid, MIN_CLUSTER_RATIO);
  const colorRegions = extractColorRegions(merged.labels, merged.centers, w, h, c2w);
  const { solid, thin } = extractDarkRegions(rgb, line, w, h, c2w);
  const body = [...colorRegions, ...solid];
  if (ADD_BASE_LAYER) {
    const base = extractBaseRegion(bg, merged.labels, merged.centers, w, h, c2w);
    if (base) body.push(base);
  }
  body.sort((a, b) => b.area - a.area);
  const regions = [...body, ...thin];
  if (regions.length === 0) throw new Error("no-regions: 未抽到色区(color=" + colorRegions.length + " solid=" + solid.length + " thin=" + thin.length + ")");
  const items = buildItems(regions);
  const normalized = normalizeItems(items, SIMPLIFY_EPS);
  if (normalized.length === 0) throw new Error("no-regions: 轮廓退化(regions=" + regions.length + " items=" + items.length + ")");
  const steps = buildSteps(normalized);
  if (steps.length === 0) throw new Error("no-regions: 步骤为空(normalized=" + normalized.length + ")");
  const difficulty = steps.length <= 6 ? 1 : steps.length <= 12 ? 2 : 3;
  return {
    viewBox: [0, 0, TARGET_SIZE, TARGET_SIZE],
    steps,
    difficulty
  };
}
function detectLineArt(rgba, w, h) {
  const total = w * h;
  const step = Math.max(1, Math.floor(Math.sqrt(total / 16e4)));
  let fg = 0;
  let colored = 0;
  let darkFg = 0;
  let darkNeutral = 0;
  const gw = Math.ceil(w / step);
  const gh = Math.ceil(h / step);
  const inkGrid = new Uint8Array(gw * gh);
  for (let y = 0; y < h; y += step) {
    const gy = (y / step) | 0;
    for (let x = 0; x < w; x += step) {
      const p = (y * w + x) * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const mn = r < g ? r < b ? r : b : g < b ? g : b;
      if (mn >= BG_WHITE_THRESHOLD) continue;
      fg++;
      const mx = r > g ? r > b ? r : b : g > b ? g : b;
      if (mx - mn >= 26) colored++;
      if (mn < INK_DARK_THRESHOLD) {
        darkFg++;
        if (mx - mn < INK_SAT_MAX) {
          darkNeutral++; // 中性黑灰（线条），非饱和彩色
          inkGrid[gy * gw + ((x / step) | 0)] = 1;
        }
      }
    }
  }
  if (fg < 40) return false;
  // 情况一：几乎无彩色（纯黑白线稿 / 铅笔草图）
  const nearlyGray = colored / fg < 0.06;
  // 情况二：深色前景大部分是中性黑（线条主体），即使带少量彩色点缀（红日、红旗等）
  // 也应按线稿处理，否则会被误判成彩色图送进 fill 管线、把线条填成墨团。
  const mostlyInk = darkFg >= 40 && darkNeutral / darkFg > 0.7;
  // 情况三：足够多的"细"黑色线条网（涂色本：彩色形状 + 黑色轮廓线）。
  // 用采样网格 3x3 腐蚀存活率判定：细线腐蚀后所剩无几，实心黑块擦不掉。
  let thinLine = false;
  if (darkNeutral >= INK_THIN_MIN_PX) {
    let surv = 0;
    for (let gy = 1; gy < gh - 1; gy++) {
      const row = gy * gw;
      for (let gx = 1; gx < gw - 1; gx++) {
        const c = row + gx;
        if (inkGrid[c] && inkGrid[c - 1] && inkGrid[c + 1] && inkGrid[row - gw + gx] && inkGrid[row + gw + gx]) surv++;
      }
    }
    thinLine = surv / darkNeutral < INK_THIN_SURVIVAL_MAX;
  }
  return nearlyGray || mostlyInk || thinLine;
}
function downscaleRgba(rgba, w, h, maxSize) {
  const scale = Math.min(1, maxSize / Math.max(w, h));
  if (scale >= 1) return { data: rgba, width: w, height: h };
  const tw = Math.max(1, Math.round(w * scale));
  const th = Math.max(1, Math.round(h * scale));
  const out = new Uint8ClampedArray(tw * th * 4);
  const sx = w / tw;
  const sy = h / th;
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor(ty * sy);
    const y1 = Math.max(y0 + 1, Math.min(h, Math.floor((ty + 1) * sy)));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor(tx * sx);
      const x1 = Math.max(x0 + 1, Math.min(w, Math.floor((tx + 1) * sx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        let p = (y * w + x0) * 4;
        for (let x = x0; x < x1; x++) {
          r += rgba[p];
          g += rgba[p + 1];
          b += rgba[p + 2];
          a += rgba[p + 3];
          p += 4;
          cnt++;
        }
      }
      const q = (ty * tw + tx) * 4;
      out[q] = r / cnt;
      out[q + 1] = g / cnt;
      out[q + 2] = b / cnt;
      out[q + 3] = a / cnt;
    }
  }
  return { data: out, width: tw, height: th };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  convertImageData,
  detectLineArt,
  downscaleRgba
});

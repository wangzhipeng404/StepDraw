// 一笔一笔 StepDraw - 图片转涂色本核心管线（纯计算，不依赖 DOM / Worker）
//
// 与 scripts/convert_image.py 同构：
//   去纸纹背景判定 → 颜色量化(k-means) → 轮廓提取 → 粗细分类(fill/stroke) → 归一化
// 放在单独文件里，既给 Worker 用，也方便 Node 脚本离线跑样张对比。

// ==================== 输出结构（与 web/src/types 的 Drawing 兼容） ====================

export type Pt = [number, number];

export interface ConvertedStroke {
  width: number;
  color: string;
  fill: string;
  points: Pt[];
  d?: string;
  length?: number;
  opacity?: number;
  type?: 'fill' | 'stroke';
  fillRule?: 'nonzero' | 'evenodd';
}

export interface ConvertedStep {
  id: number;
  tip: string;
  strokes: ConvertedStroke[];
}

export interface ConvertedDrawing {
  viewBox: [number, number, number, number];
  steps: ConvertedStep[];
  difficulty: 1 | 2 | 3;
}

// ==================== 配置（与 convert_image.py 对齐，画布单位 = 512） ====================

const TARGET_SIZE = 512;
const PADDING = 8;

const BG_WHITE_THRESHOLD = 240; // 近白：min(R,G,B) >= 此值
const LINE_DARK_THRESHOLD = 110; // 全局绝对暗度
const LINE_CLOSE_SIZE = 2;

const NUM_COLORS = 22;
const MEDIAN_PREFILTER = 5; // 中值预滤波窗口（吃抗锯齿过渡带），<3 关闭
const MIN_CLUSTER_RATIO = 0.012; // 占比过小的色簇并入主色
const KMEANS_SAMPLE = 40000;

const OVERLAP_CANVAS_PX = 0.3; // 相邻色块微量重叠，消缝
const MORPH_CLOSE_SIZE = 3;

const APPROX_EPS_CANVAS = 0.5;
const LINE_APPROX_EPS_CANVAS = 0.3;
const SMOOTH_WIN = 2;
const SMOOTH_ITERS = 1;
const SIMPLIFY_EPS = 0.45;
const MIN_AREA_BASE = 2.0; // 256 画布基准，随 TARGET_SIZE 换算
const MIN_THICK_BASE = 0.9;
const MIN_AREA_RATIO = 0.00004;
const MAX_REGIONS_PER_COLOR = 60;
const MAX_REGIONS_TOTAL = 260;
const MAX_LINE_REGIONS = 350;
const MIN_LINE_PERIMETER_CANVAS = 2.5;
const SOLID_DARK_THICKNESS = 2.0;
const LINE_DARK_PERCENTILE = 0.2;
const ADD_BASE_LAYER = true;
const STROKE_WIDTH = 1.6;
const MIN_STROKE_LENGTH = 2.0;

const CANVAS_K = TARGET_SIZE / 256.0;
const MIN_CANVAS_AREA = MIN_AREA_BASE * CANVAS_K * CANVAS_K;
const MIN_CANVAS_THICKNESS = MIN_THICK_BASE * CANVAS_K;

const STEP_LABELS = [
  '填充底色',
  '涂主要色块',
  '添加细节色块',
  '完善次要元素',
  '勾画轮廓',
  '描绘细节线条',
  '添加纹理',
  '最终修饰完善',
];

// ==================== 几何 ====================

function distPointSeg(p: Pt, a: Pt, b: Pt): number {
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

function rdp(points: Pt[], eps: number): Pt[] {
  if (eps <= 0 || points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];

  while (stack.length > 0) {
    const [i, j] = stack.pop()!;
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

  const out: Pt[] = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
  return out;
}

/** 闭合多边形滑动平均：压平针状毛刺，不改拓扑。返回首尾相同的闭合点列。 */
function smoothPolygon(pts: Pt[], win = 2, iters = 1): Pt[] {
  if (iters <= 0 || win <= 0) return pts;
  const closed = pts.length >= 2 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
  let p: Pt[] = closed ? pts.slice(0, -1) : pts.slice();
  const n = p.length;
  if (n < 2 * win + 3) return pts;

  for (let iter = 0; iter < iters; iter++) {
    const q: Pt[] = new Array(n);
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

function polylineLength(pts: Pt[], closed = false): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  if (closed && pts.length >= 2) {
    len += Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]);
  }
  return len;
}

function polygonArea(pts: Pt[]): number {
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

/** 点列 → SVG path（折线）。 */
function pointsToD(pts: Pt[], closed: boolean): string {
  if (pts.length === 0) return '';
  let d = `M ${fmt(pts[0][0])},${fmt(pts[0][1])}`;
  for (let i = 1; i < pts.length; i++) d += ` L ${fmt(pts[i][0])},${fmt(pts[i][1])}`;
  return closed ? `${d} Z` : d;
}

function fmt(v: number): string {
  return (Math.round(v * 100) / 100).toString();
}

// ==================== 颜色 ====================

function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${((1 << 24) + (c(r) << 16) + (c(g) << 8) + c(b)).toString(16).slice(1)}`;
}

// ==================== 二值形态学（十字核，边缘按 OpenCV 语义处理） ====================

function dilateCross(src: Uint8Array, dst: Uint8Array, w: number, h: number): void {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      dst[i] =
        src[i] ||
        (x > 0 && src[i - 1]) ||
        (x < w - 1 && src[i + 1]) ||
        (y > 0 && src[i - w]) ||
        (y < h - 1 && src[i + w])
          ? 1
          : 0;
    }
  }
}

function erodeCross(src: Uint8Array, dst: Uint8Array, w: number, h: number): void {
  // 图像外视为前景（与 OpenCV 腐蚀默认边界值一致），避免贴边结构被吃掉
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      dst[i] =
        src[i] &&
        (x === 0 || src[i - 1]) &&
        (x === w - 1 || src[i + 1]) &&
        (y === 0 || src[i - w]) &&
        (y === h - 1 || src[i + w])
          ? 1
          : 0;
    }
  }
}

/** 闭运算（半径 r 的十字核近似椭圆核）。in-place 需要两个缓冲区，返回结果数组。 */
function closeMask(mask: Uint8Array, buf: Uint8Array, w: number, h: number, r: number): Uint8Array {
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

function dilateMask(mask: Uint8Array, buf: Uint8Array, w: number, h: number, r: number): Uint8Array {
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

// ==================== 中值滤波（可分离 5 点中值） ====================

function median5(a: number, b: number, c: number, d: number, e: number): number {
  // 5 元素排序网络（9 比较器），取中值
  let t: number;
  if (a > b) { t = a; a = b; b = t; }
  if (d > e) { t = d; d = e; e = t; }
  if (c > e) { t = c; c = e; e = t; }
  if (c > d) { t = c; c = d; d = t; }
  if (b > e) { t = b; b = e; e = t; }
  if (a > d) { t = a; a = d; d = t; }
  if (a > c) { t = a; a = c; c = t; }
  if (b > d) { t = b; b = d; d = t; }
  if (b > c) { t = b; b = c; c = t; }
  return c;
}

/** 对 RGB（去掉 alpha）做可分离中值滤波，返回新的 RGB 数组。 */
function medianFilterRgb(rgb: Uint8Array, w: number, h: number, k: number): Uint8Array {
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

// ==================== 分层分析 ====================

interface LayerMasks {
  bg: Uint8Array;
  line: Uint8Array;
  valid: Uint8Array;
}

function analyzeLayers(rgba: Uint8ClampedArray, w: number, h: number): LayerMasks {
  const n = w * h;
  const nearWhite = new Uint8Array(n);
  const gray = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    nearWhite[i] = Math.min(r, g, b) >= BG_WHITE_THRESHOLD ? 1 : 0;
    gray[i] = (0.299 * r + 0.587 * g + 0.114 * b) | 0;
  }

  // 4 连通域标记近白像素，只有与边界连通的近白区域才算背景
  const label = new Int32Array(n);
  const stack = new Int32Array(n);
  const touches: boolean[] = [false];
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

      if (x > 0 && nearWhite[p - 1] && label[p - 1] === 0) { label[p - 1] = count; stack[sp++] = p - 1; }
      if (x < w - 1 && nearWhite[p + 1] && label[p + 1] === 0) { label[p + 1] = count; stack[sp++] = p + 1; }
      if (y > 0 && nearWhite[p - w] && label[p - w] === 0) { label[p - w] = count; stack[sp++] = p - w; }
      if (y < h - 1 && nearWhite[p + w] && label[p + w] === 0) { label[p + w] = count; stack[sp++] = p + w; }
    }
    touches[count] = border;
  }

  const bg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    bg[i] = label[i] > 0 && touches[label[i]] ? 1 : 0;
  }

  let line: Uint8Array = new Uint8Array(n);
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

// ==================== 颜色量化 ====================

interface QuantizeResult {
  labels: Int32Array;
  centers: Float64Array[];
}

function kmeansQuantize(
  rgba: Uint8ClampedArray,
  rgb: Uint8Array,
  w: number,
  h: number,
  valid: Uint8Array,
  k: number
): QuantizeResult | null {
  const n = w * h;
  const validIdx: number[] = [];
  for (let i = 0; i < n; i++) if (valid[i]) validIdx.push(i);
  if (validIdx.length < 100) return null;

  // 抽样
  const sampleN = Math.min(KMEANS_SAMPLE, validIdx.length);
  const samples: number[] = new Array(sampleN);
  for (let i = 0; i < sampleN; i++) {
    samples[i] = validIdx[Math.floor(Math.random() * validIdx.length)];
  }

  // 唯一色（抽样口径）决定实际 k
  const uniq = new Set<number>();
  for (const idx of samples) {
    uniq.add((rgb[idx * 3] << 16) | (rgb[idx * 3 + 1] << 8) | rgb[idx * 3 + 2]);
  }
  const kk = Math.max(2, Math.min(k, uniq.size));
  if (uniq.size < 2) {
    const labels = new Int32Array(n).fill(-1);
    const mean = [0, 0, 0];
    for (const idx of validIdx) {
      mean[0] += rgb[idx * 3];
      mean[1] += rgb[idx * 3 + 1];
      mean[2] += rgb[idx * 3 + 2];
    }
    for (let c = 0; c < 3; c++) mean[c] /= validIdx.length;
    for (const idx of validIdx) labels[idx] = 0;
    return { labels, centers: [Float64Array.from(mean)] };
  }

  // k-means++ 初始化
  const centers: Float64Array[] = [];
  const first = samples[Math.floor(Math.random() * samples.length)];
  centers.push(Float64Array.from([rgb[first * 3], rgb[first * 3 + 1], rgb[first * 3 + 2]]));

  const nearestDist = new Float64Array(sampleN).fill(Infinity);
  while (centers.length < kk) {
    const last = centers[centers.length - 1];
    let total = 0;
    for (let i = 0; i < sampleN; i++) {
      const idx = samples[i];
      const dr = rgb[idx * 3] - last[0];
      const dg = rgb[idx * 3 + 1] - last[1];
      const db = rgb[idx * 3 + 2] - last[2];
      const d = dr * dr + dg * dg + db * db;
      if (d < nearestDist[i]) nearestDist[i] = d;
      total += nearestDist[i];
    }
    let r = Math.random() * total;
    let pick = 0;
    for (let i = 0; i < sampleN; i++) {
      r -= nearestDist[i];
      if (r <= 0) { pick = i; break; }
    }
    const idx = samples[pick];
    centers.push(Float64Array.from([rgb[idx * 3], rgb[idx * 3 + 1], rgb[idx * 3 + 2]]));
  }

  // 迭代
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
        if (d < bestD) { bestD = d; best = c; }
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

  // 全量分配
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
      if (d < bestD) { bestD = d; best = c; }
    }
    labels[idx] = best;
  }

  void rgba;
  return { labels, centers };
}

function mergeSmallClusters(
  rgb: Uint8Array,
  labels: Int32Array,
  centers: Float64Array[],
  valid: Uint8Array,
  minRatio: number
): QuantizeResult {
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

  const keep: number[] = [];
  for (let c = 0; c < centers.length; c++) {
    if (counts[c] >= totalValid * minRatio) keep.push(c);
  }
  if (keep.length === 0 || keep.length === centers.length) return { labels, centers };

  const keepSet = new Set(keep);
  const newLabels = new Int32Array(n).fill(-1);
  const remap = new Int32Array(centers.length).fill(-1);
  const keptCenters: Float64Array[] = [];
  keep.forEach((c, i) => { remap[c] = i; keptCenters.push(centers[c]); });

  let keptIdx: number[] | null = null;
  for (let i = 0; i < n; i++) {
    if (!valid[i] || labels[i] < 0) continue;
    if (keepSet.has(labels[i])) {
      newLabels[i] = remap[labels[i]];
      continue;
    }
    // 丢弃簇：按像素真实颜色并入最近的主色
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
      if (d < bestD) { bestD = d; best = j; }
    }
    newLabels[i] = best;
  }

  return { labels: newLabels, centers: keptCenters };
}

// ==================== 连通域与轮廓 ====================

interface Components {
  comp: Int32Array;
  starts: number[];
  areas: number[];
  count: number;
}

function componentsOf(mask: Uint8Array, w: number, h: number, compBuf?: Int32Array): Components {
  const n = w * h;
  const comp = compBuf ?? new Int32Array(n);
  comp.fill(0);
  const stack = new Int32Array(n);
  const starts: number[] = [];
  const areas: number[] = [];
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

// 8 邻域：N, NE, E, SE, S, SW, W, NW（顺时针）
const DIRS: Array<[number, number]> = [
  [0, -1],
  [1, -1],
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
];

function dirIndex(dx: number, dy: number): number {
  for (let i = 0; i < 8; i++) if (DIRS[i][0] === dx && DIRS[i][1] === dy) return i;
  return -1;
}

/** Moore 邻域轮廓追踪：从某连通域最上最左像素出发，返回外轮廓点列（不重复起点）。 */
function traceOuterContour(mask: Uint8Array, w: number, h: number, startIdx: number): Pt[] {
  const sx = startIdx % w;
  const sy = (startIdx - sx) / w;
  const contour: Pt[] = [];

  let cx = sx;
  let cy = sy;
  // 起点上方是背景；若上方有前景（多连通域不会发生），退化为左边
  let bdir = 0;
  if (cy > 0 && mask[(cy - 1) * w + cx]) bdir = 6;

  const maxSteps = Math.max(64, w * h * 4);
  for (let step = 0; step < maxSteps; step++) {
    contour.push([cx, cy]);

    let found = -1;
    for (let k = 0; k < 8; k++) {
      const d = (bdir + k) & 7;
      const nx = cx + DIRS[d][0];
      const ny = cy + DIRS[d][1];
      if (nx >= 0 && ny >= 0 && nx < w && ny < h && mask[ny * w + nx]) {
        found = d;
        break;
      }
    }
    if (found < 0) break; // 孤立像素

    // 扫描中"命中前一个"的背景邻居
    const bd = (found + 7) & 7;
    const bx = cx + DIRS[bd][0];
    const by = cy + DIRS[bd][1];

    cx += DIRS[found][0];
    cy += DIRS[found][1];

    const nd = dirIndex(bx - cx, by - cy);
    bdir = nd >= 0 ? nd : (found + 6) & 7;

    // 回到起点即闭合（不再重复压入起点）
    if (cx === sx && cy === sy) break;
  }

  return contour;
}

// ==================== 区域提取 ====================

interface Region {
  area: number;
  color: string;
  points: Pt[];
  kind: 'fill' | 'stroke';
  width?: number;
}

function extractColorRegions(
  labels: Int32Array,
  centers: Float64Array[],
  w: number,
  h: number,
  c2w: number
): Region[] {
  const n = w * h;
  const total = n;
  const out: Region[] = [];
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
    const perColor: Region[] = [];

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
        kind: 'fill',
      });
    }

    perColor.sort((a, b) => b.area - a.area);
    out.push(...perColor.slice(0, MAX_REGIONS_PER_COLOR));
  }

  out.sort((a, b) => b.area - a.area);
  return out.slice(0, MAX_REGIONS_TOTAL);
}

function hexOfPixels(rgb: Uint8Array, mask: Uint8Array, w: number, x0: number, y0: number, x1: number, y1: number): string {
  const vals: Array<[number, number, number, number]> = [];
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
  if (vals.length === 0) return '#2d2d37';
  vals.sort((a, b) => a[0] - b[0]);
  const k = Math.max(1, Math.floor(vals.length * LINE_DARK_PERCENTILE));
  const dark = vals.slice(0, k);
  const med = (idx: number) => {
    const arr = dark.map((v) => v[idx]).sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)];
  };
  return rgbToHex(med(1), med(2), med(3));
}

function extractDarkRegions(
  rgb: Uint8Array,
  line: Uint8Array,
  w: number,
  h: number,
  c2w: number
): { solid: Region[]; thin: Region[] } {
  const solid: Region[] = [];
  const thin: Region[] = [];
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
    const th = peri > 0 ? (2 * area) / peri : 0;

    if (th >= solidTh && area >= total * MIN_AREA_RATIO && pts.length >= 3) {
      solid.push({ area, color, points: pts, kind: 'fill' });
    } else if (pts.length >= 3) {
      thin.push({ area, color, points: pts, kind: 'fill' });
    } else {
      thin.push({
        area,
        color,
        points: pts,
        kind: 'stroke',
        width: Math.round(Math.max(0.8, Math.min(4.0, (th || 1.2) / c2w)) * 100) / 100,
      });
    }
  }

  solid.sort((a, b) => b.area - a.area);
  thin.sort((a, b) => b.area - a.area);
  return { solid, thin: thin.slice(0, MAX_LINE_REGIONS) };
}

function extractBaseRegion(
  bg: Uint8Array,
  labels: Int32Array,
  centers: Float64Array[],
  w: number,
  h: number,
  c2w: number
): Region | null {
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

  let color = '#e6e6eb';
  const counts = new Int32Array(centers.length);
  let maxCount = 0;
  let mode = -1;
  for (let i = 0; i < n; i++) {
    const l = labels[i];
    if (l < 0) continue;
    counts[l]++;
    if (counts[l] > maxCount) { maxCount = counts[l]; mode = l; }
  }
  if (mode >= 0) color = rgbToHex(centers[mode][0], centers[mode][1], centers[mode][2]);

  return { area: polygonArea(contour) * 1.05, color, points: pts, kind: 'fill' };
}

// ==================== 归一化 ====================

interface Item {
  points: Pt[];
  d: string;
  length: number;
  opacity: number;
  fillRule: 'nonzero';
  closed: boolean;
  type: 'fill' | 'stroke';
  color: string;
  width?: number | null;
}

function buildItems(regions: Region[]): Item[] {
  const items: Item[] = [];
  for (const r of regions) {
    if (r.kind === 'stroke') {
      const pts = r.points.map(([x, y]) => [x, y] as Pt);
      items.push({
        points: pts,
        d: pointsToD(pts, false),
        length: Math.round(polylineLength(pts) * 100) / 100,
        opacity: 1,
        fillRule: 'nonzero',
        closed: false,
        type: 'stroke',
        color: r.color,
        width: r.width,
      });
      continue;
    }
    const cl = [...r.points, r.points[0]];
    items.push({
      points: cl,
      d: pointsToD(cl, true),
      length: Math.round(polylineLength(cl, true) * 100) / 100,
      opacity: 1,
      fillRule: 'nonzero',
      closed: true,
      type: 'fill',
      color: r.color,
      width: 0,
    });
  }
  return items;
}

function normalizeItems(items: Item[], eps: number): Item[] {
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

  const res: Item[] = [];
  for (const it of items) {
    let pts: Pt[] = it.points.map(([x, y]) => [x * sc + ox, y * sc + oy] as Pt);
    const isFill = it.type === 'fill';
    if (isFill) pts = smoothPolygon(pts, SMOOTH_WIN, SMOOTH_ITERS);
    pts = pts.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100] as Pt);
    pts = rdp(pts, eps);

    const dd: Pt[] = [];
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
      if (per > 0 && (2 * a) / per < MIN_CANVAS_THICKNESS) continue;
    } else if (dd.length < 2) {
      continue;
    }

    res.push({
      ...it,
      points: dd,
      d: pointsToD(dd, closed && dd.length >= 3),
      length: Math.round(polylineLength(dd, closed && dd.length >= 3) * 100) / 100,
      width: it.width == null ? undefined : Math.round(it.width * sc * 100) / 100,
    });
  }
  return res;
}

// ==================== 步骤构建 ====================

function buildSteps(items: Item[]): ConvertedStep[] {
  const steps: ConvertedStep[] = [];
  for (const it of items) {
    if (it.type === 'stroke') {
      if ((it.length || 0) < MIN_STROKE_LENGTH) continue;
      steps.push({
        id: steps.length + 1,
        tip: '勾画轮廓',
        strokes: [{
          width: it.width || STROKE_WIDTH,
          color: it.color,
          fill: 'none',
          points: it.points,
          d: it.d,
          length: it.length,
          opacity: it.opacity,
          type: 'stroke',
          fillRule: 'nonzero',
        }],
      });
    } else {
      steps.push({
        id: steps.length + 1,
        tip: STEP_LABELS[steps.length % STEP_LABELS.length],
        strokes: [{
          width: 0,
          color: 'none',
          fill: it.color,
          points: it.points,
          d: it.d,
          length: it.length,
          opacity: it.opacity,
          type: 'fill',
          fillRule: it.fillRule,
        }],
      });
    }
  }
  return steps;
}

// ==================== 主流程 ====================

/**
 * 把一张已缩放到工作分辨率的 RGBA 像素转成 Drawing 结构。
 * 顺序与 convert_image.py 一致：分层 → 量化 → 色块 → 深色/线条 → 底色 → 归一化 → 步骤。
 */
export function convertImageData(rgba: Uint8ClampedArray, w: number, h: number): ConvertedDrawing {
  if (w <= 0 || h <= 0 || rgba.length < w * h * 4) {
    throw new Error('图片数据无效');
  }

  const n = w * h;
  const c2w = Math.max(w, h) / (TARGET_SIZE - 2 * PADDING);

  // RGB（用于滤波与取色），alpha 预乘已由主线程铺白保证
  const rgb = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    rgb[i * 3] = rgba[p];
    rgb[i * 3 + 1] = rgba[p + 1];
    rgb[i * 3 + 2] = rgba[p + 2];
  }

  const { bg, line, valid } = analyzeLayers(rgba, w, h);

  // 中值预滤波：吃掉 1~2px 抗锯齿过渡带，减少"中间灰"色簇
  const filtered = medianFilterRgb(rgb, w, h, MEDIAN_PREFILTER);

  const q = kmeansQuantize(rgba, filtered, w, h, valid, NUM_COLORS);
  if (!q) throw new Error('no-regions');
  const merged = mergeSmallClusters(rgb, q.labels, q.centers, valid, MIN_CLUSTER_RATIO);

  const colorRegions = extractColorRegions(merged.labels, merged.centers, w, h, c2w);
  const { solid, thin } = extractDarkRegions(rgb, line, w, h, c2w);

  const body: Region[] = [...colorRegions, ...solid];
  if (ADD_BASE_LAYER) {
    const base = extractBaseRegion(bg, merged.labels, merged.centers, w, h, c2w);
    if (base) body.push(base);
  }
  body.sort((a, b) => b.area - a.area);

  const regions: Region[] = [...body, ...thin];
  if (regions.length === 0) throw new Error('no-regions');

  const items = buildItems(regions);
  const normalized = normalizeItems(items, SIMPLIFY_EPS);
  if (normalized.length === 0) throw new Error('no-regions');

  const steps = buildSteps(normalized);
  if (steps.length === 0) throw new Error('no-regions');

  const difficulty: 1 | 2 | 3 = steps.length <= 6 ? 1 : steps.length <= 12 ? 2 : 3;

  return {
    viewBox: [0, 0, TARGET_SIZE, TARGET_SIZE],
    steps,
    difficulty,
  };
}

// ==================== 模式检测 / 降采样（供 Worker 分流线稿与彩色图） ====================

// 线稿判据：深色"细线网"的阈值。
// 用采样网格上的 3x3 腐蚀存活率区分"细线"与"实心黑块"：细线（几像素宽）一腐蚀就没，
// 实心黑块擦不掉。线稿/涂色本的黑色线条存活率低（实测 0.3~0.45），彩色插画里的
// 实心黑块存活率高（实测 >0.9）。
const INK_DARK_THRESHOLD = 180; // 低于此 min(R,G,B) 视为深色
const INK_SAT_MAX = 26; // 饱和度低于此视为"中性黑灰"（线条），否则是饱和彩色
const INK_THIN_MIN_PX = 200; // 深色中性像素下限（足够多的线条网）
const INK_THIN_SURVIVAL_MAX = 0.7; // 腐蚀存活率上限：低于此才算"细线"

/**
 * 判断是否接近"线稿/涂色本"：走线稿管线（黑线轮廓 + 彩色实心块填充）。
 * 三种命中任一即为线稿：
 *   一、几乎无彩色（纯黑白线稿 / 铅笔草图）；
 *   二、深色前景大部分是中性黑（线条主体，即使带少量彩色点缀如红日）；
 *   三、含足够多的"细"黑色线条网（涂色本：彩色形状 + 黑色轮廓线，彩色占比可能很高）。
 * 彩色插画/照片（黑色多为实心块、擦不掉）走 fill 管线。
 */
export function detectLineArt(rgba: Uint8ClampedArray, w: number, h: number): boolean {
  const total = w * h;
  const step = Math.max(1, Math.floor(Math.sqrt(total / 160000)));

  let fg = 0;
  let colored = 0;
  let darkFg = 0;
  let darkNeutral = 0;

  // 采样网格上的深色中性像素位图，用于细线判定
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
      const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
      if (mn >= BG_WHITE_THRESHOLD) continue; // 近白背景不计入前景
      fg++;
      const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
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

  if (fg < 40) return false; // 几乎空白，交给 fill 管线报错

  // 情况一：几乎无彩色（纯黑白线稿 / 铅笔草图）
  const nearlyGray = colored / fg < 0.06;
  // 情况二：深色前景大部分是中性黑（线条主体），即使带少量彩色点缀（红日、红旗等）
  // 也应按线稿处理，否则会被误判成彩色图送进 fill 管线、把线条填成墨团。
  const mostlyInk = darkFg >= 40 && darkNeutral / darkFg > 0.7;

  // 情况三：足够多的"细"黑色线条网（涂色本）。用采样网格 3x3 腐蚀存活率判定：
  // 细线腐蚀后所剩无几，实心黑块擦不掉。
  let thinLine = false;
  if (darkNeutral >= INK_THIN_MIN_PX) {
    let surv = 0;
    for (let gy = 1; gy < gh - 1; gy++) {
      const row = gy * gw;
      for (let gx = 1; gx < gw - 1; gx++) {
        const c = row + gx;
        if (
          inkGrid[c] &&
          inkGrid[c - 1] &&
          inkGrid[c + 1] &&
          inkGrid[row - gw + gx] &&
          inkGrid[row + gw + gx]
        ) {
          surv++;
        }
      }
    }
    thinLine = surv / darkNeutral < INK_THIN_SURVIVAL_MAX;
  }

  return nearlyGray || mostlyInk || thinLine;
}

/**
 * 盒式降采样到最大边 maxSize（仅缩小，不放大）。
 * 无缩放时直接返回原数据。
 */
export function downscaleRgba(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  maxSize: number
): { data: Uint8ClampedArray; width: number; height: number } {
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

// 一笔一笔 StepDraw - 线稿管线（纯计算，无 DOM，供 Worker 调用）
//
// 算法参考 E:\otherCode\qwen-stepdraw\src\utils\imageProcessor.ts（与 Python 版
// img2json 同构）：灰度 -> 高斯模糊 -> Sobel 边缘 -> 非极大值抑制 -> 双阈值 ->
// 滞后连接 -> 清边缘伪影 -> Zhang-Suen 骨架细化 -> 路径追踪（端点/分支点出发、
// 方向连续性选路）-> 方向规范化 -> RDP 简化 -> 按"先大后小、自上而下"排序 ->
// 均分成 8 步（勾勒轮廓 -> 细节修饰）。
//
// 适用场景：黑白线稿 / 铅笔草图（彩色像素极少）。彩色插画与照片走
// imageProcessor.core.ts 的 fill 管线（见 worker 内的模式检测）。

import type { Stroke, Step } from '../types';

// 轻量 RGBA 图像（与 ImageData 结构兼容，但可在无 DOM 环境构造）
export type RgbaImage = {
  data: Uint8ClampedArray;
  width: number;
  height: number;
};

// 内部点类型（路径追踪用，最后统一转成 [x, y] 元组）
type Pt = { x: number; y: number };

// ==================== 配置（与参考实现/Python 版一致） ====================

// 双阈值：弱/强边缘相对最大边缘值的比例
const DOUBLE_THRESHOLD_LOW = 0.2;
const DOUBLE_THRESHOLD_HIGH = 0.6;

// 线稿中心线快路径：把"近白背景 + 深色线条"图二值化后，直接沿黑线中心走，
// 绕开 Canny 边缘检测（Sobel 会把每根黑线的左右两侧各当成一条边，造成"描边/双线"）。
// 判据用灰度直方图的"双峰"程度：大片近白 + 一条较实的深色带 + 几乎没有中间灰，
// 就是干净的线描（即使线条边缘有抗锯齿/JPEG 杂色，方差也可能很高，故不用方差判）。
// 灰度铅笔草图中间灰比例高，会退回 Canny 兜底。
const PURELINE_WHITE = 235; // 高于此值视为背景白（lightFrac 统计用）
const PURELINE_DARK = 160; // 低于此值视为线条（darkFrac 统计 & 二值化阈值）
const PURELINE_LIGHT_FRAC_MIN = 0.6; // 近白像素占比下限（大片留白才算线稿）
const PURELINE_MID_FRAC_MAX = 0.12; // 中间灰占比上限（>0.12 视为灰度草图，走 Canny）
const PURELINE_DARK_FRAC_MIN = 0.004; // 深色占比下限（防整张近白空图误判）

// 路径追踪：最短路径长度 / RDP 简化容差 / 最短保留点列
const TRACE_MIN_LENGTH = 6;
const SIMPLIFY_EPSILON = 1.8;
const MIN_PATH_POINTS = 3;

// 防边缘伪影：图片四周 N 像素内的边缘丢弃
const BORDER_CLEAR_PX = 3;

// 分 8 步线稿
const LINE_TOTAL_STEPS = 8;

// 线宽（600 基准，参考实现的调参结果）：前期粗、后期细，符合"先轮廓后细节"
const LINE_WIDTHS = [1.2, 1.2, 1.0, 1.0, 0.9, 0.9, 0.8, 0.8];

const LINE_COLOR = '#333333';

// 线稿管线里的"实心色块"填充（涂色本场景：黑线轮廓 + 少数实心色块，如红日）。
// 判据：彩色块按饱和度取色；黑色块须"实心"（3x3 腐蚀后仍有相当像素存活），
// 密集的细线网（如棕榈枝叶）腐蚀后所剩无几，不会被误判成实心块。
const FILL_SAT_MIN = 50; // 饱和度下限：>=此值视为彩色
const FILL_DARK_GRAY = 160; // 灰度下限：低于此值视为深色（与中心线阈值一致）
const FILL_MIN_ENCLOSED_FRAC = 0.0008; // 外轮廓包围面积下限（占整图比例）
const FILL_COL_FILL_MIN = 0.6; // 彩色块实色度下限（实际像素/包围面积）
const FILL_EROSION_SURVIVAL = 0.5; // 黑色块实心判定：3x3 腐蚀存活像素 / 包围面积

const LINE_STEP_LABELS = [
  '勾勒主要轮廓',
  '绘制大体结构',
  '添加主要细节',
  '细化局部特征',
  '描绘纹理细节',
  '完善次要元素',
  '添加精细线条',
  '最终修饰完善',
];

// ==================== 边缘检测（Canny 风格） ====================

function toGrayscale(imageData: RgbaImage): Float32Array {
  const { data, width, height } = imageData;
  const gray = new Float32Array(width * height);

  for (let i = 0; i < width * height; i++) {
    gray[i] =
      0.299 * data[i * 4] +
      0.587 * data[i * 4 + 1] +
      0.114 * data[i * 4 + 2];
  }

  return gray;
}

function gaussianBlur(gray: Float32Array, width: number, height: number): Float32Array {
  const result = new Float32Array(width * height);
  const kernel = [1, 2, 1, 2, 4, 2, 1, 2, 1];

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      let sum = 0;
      let ki = 0;

      for (let ky = -1; ky <= 1; ky++) {
        for (let kx = -1; kx <= 1; kx++) {
          sum += gray[(y + ky) * width + (x + kx)] * kernel[ki++];
        }
      }

      result[y * width + x] = sum / 16;
    }
  }

  return result;
}

function sobelEdgeDetection(
  gray: Float32Array,
  width: number,
  height: number
): { edges: Float32Array; directions: Float32Array } {
  const edges = new Float32Array(width * height);
  const directions = new Float32Array(width * height);

  const sobelX = [-1, 0, 1, -2, 0, 2, -1, 0, 1];
  const sobelY = [-1, -2, -1, 0, 0, 0, 1, 2, 1];

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      let gx = 0;
      let gy = 0;

      for (let ky = -1; ky <= 1; ky++) {
        for (let kx = -1; kx <= 1; kx++) {
          const idx = (y + ky) * width + (x + kx);
          const ki = (ky + 1) * 3 + (kx + 1);

          gx += gray[idx] * sobelX[ki];
          gy += gray[idx] * sobelY[ki];
        }
      }

      edges[y * width + x] = Math.sqrt(gx * gx + gy * gy);
      directions[y * width + x] = Math.atan2(gy, gx);
    }
  }

  return { edges, directions };
}

function nonMaxSuppression(
  edges: Float32Array,
  directions: Float32Array,
  width: number,
  height: number
): Float32Array {
  const result = new Float32Array(width * height);

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      const angle = ((directions[idx] * 180) / Math.PI + 180) % 180;

      let n1 = 0;
      let n2 = 0;

      if (angle < 22.5 || angle >= 157.5) {
        n1 = edges[idx - 1];
        n2 = edges[idx + 1];
      } else if (angle < 67.5) {
        n1 = edges[idx - width - 1];
        n2 = edges[idx + width + 1];
      } else if (angle < 112.5) {
        n1 = edges[idx - width];
        n2 = edges[idx + width];
      } else {
        n1 = edges[idx - width + 1];
        n2 = edges[idx + width - 1];
      }

      if (edges[idx] >= n1 && edges[idx] >= n2) {
        result[idx] = edges[idx];
      }
    }
  }

  return result;
}

function doubleThreshold(
  edges: Float32Array,
  lowRatio = DOUBLE_THRESHOLD_LOW,
  highRatio = DOUBLE_THRESHOLD_HIGH
): { strong: boolean[]; weak: boolean[] } {
  let maxVal = 0;

  for (let i = 0; i < edges.length; i++) {
    if (edges[i] > maxVal) maxVal = edges[i];
  }

  const highT = maxVal * highRatio;
  const lowT = maxVal * lowRatio;

  const strong = new Array(edges.length).fill(false);
  const weak = new Array(edges.length).fill(false);

  for (let i = 0; i < edges.length; i++) {
    if (edges[i] >= highT) {
      strong[i] = true;
    } else if (edges[i] >= lowT) {
      weak[i] = true;
    }
  }

  return { strong, weak };
}

function hysteresis(
  strong: boolean[],
  weak: boolean[],
  width: number,
  height: number
): boolean[] {
  const result = new Array(strong.length).fill(false);

  for (let i = 0; i < strong.length; i++) {
    result[i] = strong[i];
  }

  let changed = true;

  while (changed) {
    changed = false;

    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * width + x;

        if (weak[idx] && !result[idx]) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (result[(y + dy) * width + (x + dx)]) {
                result[idx] = true;
                changed = true;
                break;
              }
            }

            if (result[idx]) break;
          }
        }
      }
    }
  }

  return result;
}

// ==================== Zhang-Suen 骨架细化 ====================

function thinning(binary: boolean[], width: number, height: number): boolean[] {
  const img = new Uint8Array(width * height);

  for (let i = 0; i < binary.length; i++) {
    img[i] = binary[i] ? 1 : 0;
  }

  let changed = true;

  while (changed) {
    changed = false;

    // Step 1
    let markers: number[] = [];

    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * width + x;

        if (img[idx] !== 1) continue;

        const p2 = img[(y - 1) * width + x];
        const p3 = img[(y - 1) * width + x + 1];
        const p4 = img[y * width + x + 1];
        const p5 = img[(y + 1) * width + x + 1];
        const p6 = img[(y + 1) * width + x];
        const p7 = img[(y + 1) * width + x - 1];
        const p8 = img[y * width + x - 1];
        const p9 = img[(y - 1) * width + x - 1];

        const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;

        if (B < 2 || B > 6) continue;

        const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
        let A = 0;

        for (let i = 0; i < 8; i++) {
          if (seq[i] === 0 && seq[i + 1] === 1) {
            A++;
          }
        }

        if (A !== 1) continue;

        if (p2 * p4 * p6 !== 0) continue;
        if (p4 * p6 * p8 !== 0) continue;

        markers.push(idx);
      }
    }

    if (markers.length > 0) {
      changed = true;

      for (const idx of markers) {
        img[idx] = 0;
      }
    }

    // Step 2
    markers = [];

    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * width + x;

        if (img[idx] !== 1) continue;

        const p2 = img[(y - 1) * width + x];
        const p3 = img[(y - 1) * width + x + 1];
        const p4 = img[y * width + x + 1];
        const p5 = img[(y + 1) * width + x + 1];
        const p6 = img[(y + 1) * width + x];
        const p7 = img[(y + 1) * width + x - 1];
        const p8 = img[y * width + x - 1];
        const p9 = img[(y - 1) * width + x - 1];

        const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;

        if (B < 2 || B > 6) continue;

        const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
        let A = 0;

        for (let i = 0; i < 8; i++) {
          if (seq[i] === 0 && seq[i + 1] === 1) {
            A++;
          }
        }

        if (A !== 1) continue;

        if (p2 * p4 * p8 !== 0) continue;
        if (p2 * p6 * p8 !== 0) continue;

        markers.push(idx);
      }
    }

    if (markers.length > 0) {
      changed = true;

      for (const idx of markers) {
        img[idx] = 0;
      }
    }
  }

  const result = new Array(width * height).fill(false);

  for (let i = 0; i < img.length; i++) {
    result[i] = img[i] === 1;
  }

  return result;
}

// ==================== 路径追踪 ====================

function idxToPoint(idx: number, width: number): Pt {
  return {
    x: idx % width,
    y: Math.floor(idx / width),
  };
}

function tracePaths(binary: boolean[], width: number, height: number): Pt[][] {
  let skeleton = thinning(binary, width, height);

  // 如果骨架化失败或骨架为空，退回原二值图
  let skeletonCount = 0;

  for (let i = 0; i < skeleton.length; i++) {
    if (skeleton[i]) skeletonCount++;
  }

  if (skeletonCount === 0) {
    skeleton = binary.slice();
  }

  const dirs: Array<[number, number]> = [
    [-1, -1], [-1, 0], [-1, 1],
    [0, -1],           [0, 1],
    [1, -1],  [1, 0],  [1, 1],
  ];

  const isOn = (x: number, y: number): boolean => {
    return x >= 0 && x < width && y >= 0 && y < height && skeleton[y * width + x];
  };

  const getNeighborIndices = (idx: number): number[] => {
    const x = idx % width;
    const y = Math.floor(idx / width);

    const result: number[] = [];

    for (const [dx, dy] of dirs) {
      const nx = x + dx;
      const ny = y + dy;

      if (isOn(nx, ny)) {
        result.push(ny * width + nx);
      }
    }

    return result;
  };

  const pixels: number[] = [];
  const endpoints: number[] = [];
  const junctions: number[] = [];
  const degrees = new Int8Array(width * height);

  for (let idx = 0; idx < skeleton.length; idx++) {
    if (!skeleton[idx]) continue;

    const neighbors = getNeighborIndices(idx);
    const degree = neighbors.length;

    degrees[idx] = degree;
    pixels.push(idx);

    if (degree === 1) {
      endpoints.push(idx);
    } else if (degree >= 3) {
      junctions.push(idx);
    }
  }

  if (pixels.length === 0) {
    return [];
  }

  const usedEdges = new Set<string>();

  const edgeKey = (a: number, b: number): string => {
    return a < b ? `${a}_${b}` : `${b}_${a}`;
  };

  const traceFrom = (start: number, first: number): Pt[] => {
    const path: Pt[] = [
      idxToPoint(start, width),
      idxToPoint(first, width),
    ];

    usedEdges.add(edgeKey(start, first));

    let prev = start;
    let cur = first;

    while (true) {
      const curNeighbors = getNeighborIndices(cur);

      const cand = curNeighbors.filter((n) => {
        if (n === prev) return false;
        return !usedEdges.has(edgeKey(cur, n));
      });

      if (cand.length === 0) break;

      let best: number;

      const degree = degrees[cur];

      if (degree <= 2) {
        if (cand.length !== 1) {
          if (cand.includes(start)) {
            path.push(idxToPoint(start, width));
          }
          break;
        }

        best = cand[0];
      } else {
        let dxPrev = 0;
        let dyPrev = 0;

        if (path.length >= 3) {
          const p1 = path[path.length - 3];
          const p2 = path[path.length - 1];

          dxPrev = p2.x - p1.x;
          dyPrev = p2.y - p1.y;
        }

        const prevLen = Math.sqrt(dxPrev * dxPrev + dyPrev * dyPrev) + 1e-5;
        const vx = dxPrev / prevLen;
        const vy = dyPrev / prevLen;

        best = cand[0];
        let bestCos = -2;

        const curPoint = idxToPoint(cur, width);

        for (const n of cand) {
          const np = idxToPoint(n, width);

          let dx = np.x - curPoint.x;
          let dy = np.y - curPoint.y;

          const len = Math.sqrt(dx * dx + dy * dy) + 1e-5;
          dx /= len;
          dy /= len;

          const c = vx * dx + vy * dy;

          if (c > bestCos) {
            bestCos = c;
            best = n;
          }
        }
      }

      usedEdges.add(edgeKey(cur, best));

      prev = cur;
      cur = best;
      path.push(idxToPoint(cur, width));
    }

    return path;
  };

  const resultPaths: Pt[][] = [];

  const startCandidates = [
    ...endpoints,
    ...junctions,
    ...pixels,
  ];

  for (const start of startCandidates) {
    const neighbors = getNeighborIndices(start);

    for (const first of neighbors) {
      if (!usedEdges.has(edgeKey(start, first))) {
        const path = traceFrom(start, first);

        if (path.length >= TRACE_MIN_LENGTH) {
          resultPaths.push(path);
        }
      }
    }
  }

  return resultPaths;
}

// ==================== 方向规范化 ====================

function orientPath(points: Pt[]): Pt[] {
  const n = points.length;

  if (n < 3) return points;

  let totalLen = 0;

  for (let i = 0; i < n - 1; i++) {
    totalLen += Math.hypot(
      points[i + 1].x - points[i].x,
      points[i + 1].y - points[i].y
    );
  }

  if (totalLen === 0) return points;

  const start = points[0];
  const end = points[n - 1];

  const dist = Math.hypot(end.x - start.x, end.y - start.y);

  // 闭合路径
  if (dist < Math.max(2.0, totalLen * 0.1)) {
    const ring = points.map((p) => ({ x: p.x, y: p.y }));

    if (
      ring[0].x === ring[ring.length - 1].x &&
      ring[0].y === ring[ring.length - 1].y
    ) {
      ring.pop();
    }

    const m = ring.length;

    let idx = 0;

    for (let i = 1; i < m; i++) {
      if (
        ring[i].y < ring[idx].y - 0.5 ||
        (
          Math.abs(ring[i].y - ring[idx].y) <= 0.5 &&
          ring[i].x < ring[idx].x
        )
      ) {
        idx = i;
      }
    }

    let shoelace = 0;

    for (let i = 0; i < m; i++) {
      const p1 = ring[i];
      const p2 = ring[(i + 1) % m];

      shoelace += p1.x * p2.y - p2.x * p1.y;
    }

    const step = shoelace >= 0 ? -1 : 1;

    const rot: Pt[] = [];

    for (let k = 0; k < m; k++) {
      const index = ((idx + k * step) % m + m) % m;
      rot.push({ x: ring[index].x, y: ring[index].y });
    }

    rot.push({ x: rot[0].x, y: rot[0].y });

    return rot;
  }

  // 开放路径
  const netDx = end.x - start.x;
  const netDy = end.y - start.y;

  const keep =
    Math.abs(netDy) >= Math.abs(netDx)
      ? netDy > 0
      : netDx > 0;

  if (keep) {
    return points;
  }

  return [...points].reverse();
}

// ==================== RDP 简化 ====================

function pointToLineDistance(
  point: Pt,
  lineStart: Pt,
  lineEnd: Pt
): number {
  const dx = lineEnd.x - lineStart.x;
  const dy = lineEnd.y - lineStart.y;

  const lenSq = dx * dx + dy * dy;

  if (lenSq === 0) {
    return Math.hypot(point.x - lineStart.x, point.y - lineStart.y);
  }

  const t = Math.max(
    0,
    Math.min(
      1,
      ((point.x - lineStart.x) * dx +
        (point.y - lineStart.y) * dy) /
        lenSq
    )
  );

  const projX = lineStart.x + t * dx;
  const projY = lineStart.y + t * dy;

  return Math.hypot(point.x - projX, point.y - projY);
}

function simplifyPath(points: Pt[], epsilon = SIMPLIFY_EPSILON): Pt[] {
  if (points.length <= 2) return points;

  let maxDist = 0;
  let maxIdx = 0;

  const start = points[0];
  const end = points[points.length - 1];

  for (let i = 1; i < points.length - 1; i++) {
    const d = pointToLineDistance(points[i], start, end);

    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }

  if (maxDist > epsilon) {
    const left = simplifyPath(points.slice(0, maxIdx + 1), epsilon);
    const right = simplifyPath(points.slice(maxIdx), epsilon);

    return [...left.slice(0, -1), ...right];
  }

  return [{ x: start.x, y: start.y }, { x: end.x, y: end.y }];
}

// ==================== 按绘制顺序排序 ====================

function sortPathsByDrawingOrder(paths: Pt[][]): Pt[][] {
  const infos = paths.map((path) => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const p of path) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }

    const area = (maxX - minX) * (maxY - minY);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;

    return {
      path,
      area,
      cx,
      cy,
    };
  });

  infos.sort((a, b) => b.area - a.area);

  const total = infos.length;

  const g1 = Math.floor(total * 0.3);
  const g2 = Math.floor(total * 0.7);

  const groups = [
    infos.slice(0, g1),
    infos.slice(g1, g2),
    infos.slice(g2),
  ];

  const cmp = (
    a: { cy: number; cx: number },
    b: { cy: number; cx: number }
  ): number => {
    if (Math.abs(a.cy - b.cy) > 30) {
      return a.cy < b.cy ? -1 : 1;
    }

    if (a.cx < b.cx) return -1;
    if (a.cx > b.cx) return 1;

    return 0;
  };

  const result: Pt[][] = [];

  for (const group of groups) {
    group.sort(cmp);

    for (const item of group) {
      result.push(item.path);
    }
  }

  return result;
}

// ==================== 实心色块填充（涂色本场景） ====================

const FILL_DIRS: Array<[number, number]> = [
  [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1],
];

function fillRgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return '#' + ((1 << 24) + (c(r) << 16) + (c(g) << 8) + c(b)).toString(16).slice(1);
}

// 折线 -> SVG path 指令串（与 fill 管线一致，供播放器 Path2D 正确填充/挖洞/扫光揭示）
function fillPointsToD(pts: Array<[number, number]>, closed: boolean): string {
  if (pts.length === 0) return '';
  const f = (v: number) => (Math.round(v * 100) / 100).toString();
  let d = `M ${f(pts[0][0])},${f(pts[0][1])}`;
  for (let i = 1; i < pts.length; i++) d += ` L ${f(pts[i][0])},${f(pts[i][1])}`;
  if (closed) d += ' Z';
  return d;
}

function fillPolylineLength(pts: Array<[number, number]>, closed: boolean): number {
  let len = 0;
  const m = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < m; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    len += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return len;
}

function fillPolygonArea(pts: Array<[number, number]>): number {
  const m = pts.length;
  if (m < 3) return 0;
  let s = 0;
  for (let i = 0; i < m; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % m];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s) / 2;
}

function fillRdp(pts: Array<[number, number]>, eps: number): Array<[number, number]> {
  if (pts.length <= 2) return pts;
  const [x0, y0] = pts[0];
  const [x1, y1] = pts[pts.length - 1];
  const dx = x1 - x0;
  const dy = y1 - y0;
  const l2 = dx * dx + dy * dy;
  let md = 0;
  let mi = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    let t = 0;
    if (l2 > 0) t = Math.max(0, Math.min(1, ((pts[i][0] - x0) * dx + (pts[i][1] - y0) * dy) / l2));
    const px = x0 + t * dx;
    const py = y0 + t * dy;
    const d = Math.hypot(pts[i][0] - px, pts[i][1] - py);
    if (d > md) { md = d; mi = i; }
  }
  if (md > eps) {
    const a = fillRdp(pts.slice(0, mi + 1), eps);
    const b = fillRdp(pts.slice(mi), eps);
    return a.slice(0, -1).concat(b);
  }
  return [pts[0], pts[pts.length - 1]];
}

// Moore 邻域外轮廓（起点取连通域最上最左像素，回到起点即闭合、不重复压入）
function fillTraceContour(
  mask: Uint8Array,
  w: number,
  h: number,
  start: number
): Array<[number, number]> {
  const sx = start % w;
  const sy = (start - sx) / w;
  const contour: Array<[number, number]> = [];
  let cx = sx;
  let cy = sy;
  // 起始背景方向：取一个非前景方向
  let bdir = 0;
  for (let d = 0; d < 8; d++) {
    const nx = cx + FILL_DIRS[d][0];
    const ny = cy + FILL_DIRS[d][1];
    if (nx < 0 || ny < 0 || nx >= w || ny >= h || !mask[ny * w + nx]) { bdir = d; break; }
  }
  const maxSteps = Math.max(64, w * h * 4);
  for (let s = 0; s < maxSteps; s++) {
    contour.push([cx, cy]);
    let found = -1;
    for (let k = 0; k < 8; k++) {
      const d = (bdir + 1 + k) % 8;
      const nx = cx + FILL_DIRS[d][0];
      const ny = cy + FILL_DIRS[d][1];
      if (nx >= 0 && ny >= 0 && nx < w && ny < h && mask[ny * w + nx]) { found = d; break; }
    }
    if (found < 0) break;
    const bd = (found + 7) % 8;
    const bx = cx + FILL_DIRS[bd][0];
    const by = cy + FILL_DIRS[bd][1];
    cx += FILL_DIRS[found][0];
    cy += FILL_DIRS[found][1];
    let nd = -1;
    for (let i = 0; i < 8; i++) {
      if (FILL_DIRS[i][0] === bx - cx && FILL_DIRS[i][1] === by - cy) { nd = i; break; }
    }
    bdir = nd >= 0 ? nd : (found + 6) % 8;
    if (cx === sx && cy === sy) break;
  }
  return contour;
}

interface FillRegion { points: Array<[number, number]>; color: string; }

/**
 * 从线稿图的深色/彩色像素中提取"实心色块"（涂色本里的实心填充区，如红日、涂满黑的船帆）。
 * 判据：彩色块按饱和度取原色；黑色块须"实心"——3x3 腐蚀后仍有 >=FILL_EROSION_SURVIVAL
 * 比例的像素存活，密集细线网腐蚀后所剩无几，不会被误判。空心轮廓（车身、车轮）不填。
 */
function extractSolidFills(
  data: Uint8ClampedArray,
  width: number,
  height: number
): FillRegion[] {
  const n = width * height;
  const colMask = new Uint8Array(n);
  const darkMask = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
    const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
    if (mx - mn >= FILL_SAT_MIN) {
      colMask[i] = 1;
    } else {
      const gr = 0.299 * r + 0.587 * g + 0.114 * b;
      if (gr < FILL_DARK_GRAY) darkMask[i] = 1;
    }
  }

  const minEnclosed = Math.round(n * FILL_MIN_ENCLOSED_FRAC);
  const fills: FillRegion[] = [];

  const process = (mask: Uint8Array, kind: 'colored' | 'dark') => {
    const comp = new Int32Array(n);
    const stack = new Int32Array(n);
    let count = 0;
    const minArea = Math.max(1, minEnclosed);

    for (let i = 0; i < n; i++) {
      if (!mask[i] || comp[i] !== 0) continue;
      count++;
      let sp = 0;
      stack[sp++] = i;
      comp[i] = count;
      let area = 0;
      while (sp > 0) {
        const p = stack[--sp];
        area++;
        const x = p % width;
        const y = (p - x) / width;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= height) continue;
          const row = yy * width;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const xx = x + dx;
            if (xx < 0 || xx >= width) continue;
            const q = row + xx;
            if (mask[q] && comp[q] === 0) { comp[q] = count; stack[sp++] = q; }
          }
        }
      }
      if (area < minArea) continue;

      const contour = fillTraceContour(mask, width, height, i);
      if (contour.length < 4) continue;
      const enc = fillPolygonArea(contour);
      if (enc < minEnclosed) continue;

      // 实色度：实际像素 / 外轮廓包围面积
      let fillRatio = 0;
      for (let j = 0; j < n; j++) if (comp[j] === count) fillRatio++;
      fillRatio = Math.min(1, fillRatio / enc);

      let solid: boolean;
      if (kind === 'colored') {
        solid = fillRatio > FILL_COL_FILL_MIN;
      } else {
        // 黑色块：3x3 腐蚀存活像素 / 包围面积
        let surv = 0;
        for (let y = 1; y < height - 1; y++) {
          for (let x = 1; x < width - 1; x++) {
            const idx = y * width + x;
            if (comp[idx] !== count) continue;
            let all = true;
            for (let dy = -1; dy <= 1 && all; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                if (!mask[idx + dy * width + dx]) { all = false; break; }
              }
            }
            if (all) surv++;
          }
        }
        solid = surv / enc > FILL_EROSION_SURVIVAL;
      }
      if (!solid) continue;

      // 取色
      let mr = 0, mg = 0, mb = 0, cnt = 0;
      for (let j = 0; j < n; j++) {
        if (comp[j] !== count) continue;
        const p = j * 4;
        mr += data[p]; mg += data[p + 1]; mb += data[p + 2]; cnt++;
      }
      if (cnt === 0) continue;
      const color = kind === 'colored' ? fillRgbToHex(mr / cnt, mg / cnt, mb / cnt) : '#111111';

      let pts = fillRdp(contour, 0.6);
      if (pts.length < 3) continue;
      fills.push({ points: pts, color });
    }
  };

  process(colMask, 'colored');
  process(darkMask, 'dark');
  return fills;
}

// ==================== 生成步骤 ====================

/**
 * 把排序后的路径均分成 LINE_TOTAL_STEPS 步（前粗后细），转成本项目 Step 格式。
 * 线宽按 600 基准等比缩放到实际 viewBox（参考实现的调参基准是 600px 图片）。
 */
function buildLineSteps(paths: Pt[][], w: number, h: number): Step[] {
  const n = paths.length;

  if (n === 0) return [];

  const unit = Math.max(w, h) / 600;

  const buckets: Stroke[][] = Array.from({ length: LINE_TOTAL_STEPS }, () => []);

  for (let i = 0; i < n; i++) {
    const bucket = Math.min(LINE_TOTAL_STEPS - 1, Math.floor((i * LINE_TOTAL_STEPS) / n));

    const stroke: Stroke = {
      width: Math.round(LINE_WIDTHS[bucket] * unit * 100) / 100,
      color: LINE_COLOR,
      // 坐标保留 2 位小数（与库内数据精度一致）
      points: paths[i].map(p => [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100] as [number, number]),
    };

    buckets[bucket].push(stroke);
  }

  const steps: Step[] = [];

  for (let i = 0; i < LINE_TOTAL_STEPS; i++) {
    if (buckets[i].length === 0) continue;

    steps.push({
      id: steps.length + 1,
      tip: LINE_STEP_LABELS[i],
      strokes: buckets[i],
    });
  }

  return steps;
}

// ==================== 主流程 ====================

/**
 * 图片 -> 分步线稿图案。同步计算（调用方先显示 loading 并让出一帧）。
 * 返回本项目标准格式：viewBox（处理后图片的像素范围）+ steps（分步线条）。
 */
/**
 * 线稿中心线快路径：输入若已是"白底深色线条"（灰度直方图呈双峰：大片近白 +
 * 一条实的深色带、几乎无中间灰），把线条二值化后直接当中心线走，复用
 * thinning/tracePaths 等既有逻辑，避免 Canny 把每根线条描成双线。
 * 灰度铅笔草图中间灰占比高，返回 null 交由 Canny 兜底。
 */
function tryPureLineartBinary(gray: Float32Array): boolean[] | null {
  const n = gray.length;
  let light = 0;
  let dark = 0;

  for (let i = 0; i < n; i++) {
    const g = gray[i];
    if (g > PURELINE_WHITE) light++;
    else if (g < PURELINE_DARK) dark++;
  }

  const midFrac = (n - light - dark) / n;

  // 双峰：大片留白 + 有一定量的深色线条 + 中间灰很少
  if (light / n < PURELINE_LIGHT_FRAC_MIN) return null;
  if (dark / n < PURELINE_DARK_FRAC_MIN) return null;
  if (midFrac > PURELINE_MID_FRAC_MAX) return null;

  const binary = new Array(n).fill(false);

  for (let i = 0; i < n; i++) {
    if (gray[i] < PURELINE_DARK) binary[i] = true;
  }

  return binary;
}

export function processLineArt(
  imageData: RgbaImage,
  width: number,
  height: number
): { viewBox: [number, number, number, number]; steps: Step[] } {
  const gray = toGrayscale(imageData);

  // 线稿中心线快路径：白底深色线条直接二值化沿中心走，不产生描边
  const pure = tryPureLineartBinary(gray);
  const binary = pure ?? (() => {
    const blurred = gaussianBlur(gray, width, height);

    const { edges, directions } = sobelEdgeDetection(blurred, width, height);
    const suppressed = nonMaxSuppression(edges, directions, width, height);

    const { strong, weak } = doubleThreshold(
      suppressed,
      DOUBLE_THRESHOLD_LOW,
      DOUBLE_THRESHOLD_HIGH
    );

    return hysteresis(strong, weak, width, height);
  })();

  // 清除边缘伪影
  if (BORDER_CLEAR_PX > 0) {
    for (let y = 0; y < BORDER_CLEAR_PX; y++) {
      for (let x = 0; x < width; x++) {
        binary[y * width + x] = false;
      }
    }

    for (let y = height - BORDER_CLEAR_PX; y < height; y++) {
      for (let x = 0; x < width; x++) {
        binary[y * width + x] = false;
      }
    }

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < BORDER_CLEAR_PX; x++) {
        binary[y * width + x] = false;
      }

      for (let x = width - BORDER_CLEAR_PX; x < width; x++) {
        binary[y * width + x] = false;
      }
    }
  }

  let paths = tracePaths(binary, width, height);

  // 先方向规范化，再简化
  paths = paths.map((p) => orientPath(p));
  paths = paths.map((p) => simplifyPath(p, SIMPLIFY_EPSILON));

  paths = paths.filter((p) => p.length >= MIN_PATH_POINTS);

  // 按绘制顺序排序（先大后小、组内自上而下）
  paths = sortPathsByDrawingOrder(paths);

  // 生成步骤
  const steps = buildLineSteps(paths, width, height);

  // 涂色本场景：先填充实心色块（红日等彩色块按原色、涂满黑的块填黑），再画线稿轮廓
  const fills = extractSolidFills(imageData.data, width, height);
  const allSteps: Step[] = [];
  if (fills.length > 0) {
    const strokes: Stroke[] = fills.map((f) => {
      const closed: Array<[number, number]> = [...f.points, f.points[0]];
      return {
        width: 0,
        color: 'none',
        fill: f.color,
        type: 'fill',
        fillRule: 'nonzero',
        points: closed,
        d: fillPointsToD(closed, true),
        length: Math.round(fillPolylineLength(closed, true) * 100) / 100,
        opacity: 1,
      };
    });
    allSteps.push({ id: 1, tip: '填充色块', strokes });
  }
  for (const s of steps) allSteps.push(s);

  // 统一重排 step id（填充步前置后，保证 id 连续、从 1 开始）
  allSteps.forEach((s, i) => { s.id = i + 1; });

  return {
    viewBox: [0, 0, width, height],
    steps: allSteps,
  };
}

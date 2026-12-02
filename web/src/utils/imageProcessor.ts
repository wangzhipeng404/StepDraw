// 一笔一笔 StepDraw - 图片转线稿（上传图片 -> 提取线条 -> 分步图案 JSON）
//
// 算法参考 E:\otherCode\qwen-stepdraw\src\utils\imageProcessor.ts（与 Python 版
// img2json 同构）：灰度 -> 高斯模糊 -> Sobel 边缘 -> 非极大值抑制 -> 双阈值 ->
// 滞后连接 -> 清边缘伪影 -> Zhang-Suen 骨架细化 -> 路径追踪（端点/分支点出发、
// 方向连续性选路）-> 方向规范化 -> RDP 简化 -> 按"先大后小、自上而下"排序 ->
// 均分成 8 步（勾勒轮廓 -> 细节修饰）。
//
// 输出为本项目标准 Drawing 格式（viewBox + steps[].strokes），坐标系 = 处理后的
// 图片像素（最大边 <= 600，与参考实现一致），线宽按 600 基准等比缩放。
// 主线程同步计算（图片已限 600x600，通常 0.5~2s），调用方先显示 loading、
// 让出一帧再调本函数（见 DrawingStudio.handleImageFile）。

import type { Drawing, Stroke, Step } from '../types';

// 内部点类型（路径追踪用，最后统一转成 [x, y] 元组）
type Pt = { x: number; y: number };

// ==================== 配置（与参考实现/Python 版一致） ====================

// 双阈值：弱/强边缘相对最大边缘值的比例
const DOUBLE_THRESHOLD_LOW = 0.2;
const DOUBLE_THRESHOLD_HIGH = 0.6;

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

// ==================== 图片加载 ====================

/** 把图片按最大边 maxWidth/maxHeight 缩放到新画布（不放大原图），返回画布与尺寸。 */
export function loadImageToCanvas(
  img: HTMLImageElement,
  maxWidth: number = 600,
  maxHeight: number = 600
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; width: number; height: number } {
  const canvas = document.createElement('canvas');

  let { width, height } = img;

  const scale = Math.min(maxWidth / width, maxHeight / height, 1);
  width = Math.max(1, Math.floor(width * scale));
  height = Math.max(1, Math.floor(height * scale));

  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0, width, height);

  return { canvas, ctx, width, height };
}

/** 加载一个 URL 为 HTMLImageElement（失败 reject）。 */
export function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片加载失败'));
    img.src = url;
  });
}

// ==================== 边缘检测（Canny 风格） ====================

function toGrayscale(imageData: ImageData): Float32Array {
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
export function processLineArt(
  imageData: ImageData,
  width: number,
  height: number
): { viewBox: [number, number, number, number]; steps: Step[] } {
  const gray = toGrayscale(imageData);
  const blurred = gaussianBlur(gray, width, height);

  const { edges, directions } = sobelEdgeDetection(blurred, width, height);
  const suppressed = nonMaxSuppression(edges, directions, width, height);

  const { strong, weak } = doubleThreshold(
    suppressed,
    DOUBLE_THRESHOLD_LOW,
    DOUBLE_THRESHOLD_HIGH
  );

  const binary = hysteresis(strong, weak, width, height);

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

  return {
    viewBox: [0, 0, width, height],
    steps,
  };
}

/**
 * 上传图片文件 -> 本项目 Drawing（一步到位，供"图片转换"按钮使用）。
 * 流程：objectURL 加载 -> 限 600x600 画布 -> 边缘提取分步 -> Drawing。
 * 调用方负责 loading 状态与错误提示；无有效线条时抛错。
 */
export async function imageToDrawing(file: File): Promise<Drawing> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const { canvas, width, height } = loadImageToCanvas(img, 600, 600);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('画布初始化失败');
    const imageData = ctx.getImageData(0, 0, width, height);

    const { viewBox, steps } = processLineArt(imageData, width, height);

    const hasStrokes = steps.some(s => s.strokes.length > 0);
    if (!hasStrokes) {
      throw new Error('no-lines');
    }

    return {
      id: `image-${Date.now()}`,
      name: (file.name || '图片转换').replace(/\.[^.]+$/, '') || '图片转换',
      tags: [],
      difficulty: 1,
      viewBox,
      steps,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

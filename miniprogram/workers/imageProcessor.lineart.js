// 一笔一笔 StepDraw - 图片转线稿（上传图片 -> 提取线条 -> 分步图案）
//
// 与 web 端 utils/imageProcessor.ts 的算法同构：
//   灰度 -> 高斯模糊 -> Sobel 边缘 -> 非极大值抑制 -> 双阈值 -> 滞后连接 ->
//   清边缘伪影 -> Zhang-Suen 骨架细化 -> 路径追踪（端点/分支点出发、方向连续性选路）
//   -> 方向规范化 -> RDP 简化 -> 按"先大后小、自上而下"排序 -> 均分成 8 步（勾勒轮廓 -> 细节修饰）。
//
// 本模块纯函数、无 wx 依赖（小程序/Node 均可跑）：
//   图片解码（wx.chooseImage + wx.getImageInfo + 离屏画布采样到 Uint8ClampedArray）在页面侧完成，
//   这里只接收像素数据 (data, width, height) 并输出 { viewBox, steps }。
//
// 输出为项目标准格式（viewBox + steps[].strokes），坐标系 = 处理后的图片像素
// （最大边 <= 600，与参考实现一致），线宽按 600 基准等比缩放。

// ==================== 配置（与参考实现/Python 版一致） ====================

// 双阈值：弱/强边缘相对最大边缘值的比例
var DOUBLE_THRESHOLD_LOW = 0.2;
var DOUBLE_THRESHOLD_HIGH = 0.6;

// 线稿中心线快路径：把"近白背景 + 深色线条"图二值化后，直接沿黑线中心走，
// 绕开 Canny 边缘检测（Sobel 会把每根黑线的左右两侧各当成一条边，造成"描边/双线"）。
// 判据用灰度直方图的"双峰"程度：大片近白 + 一条较实的深色带 + 几乎没有中间灰，
// 就是干净的线描（即使线条边缘有抗锯齿/JPEG 杂色，方差也可能很高，故不用方差判）。
// 灰度铅笔草图中间灰比例高，会退回 Canny 兜底。
var PURELINE_WHITE = 235; // 高于此值视为背景白（lightFrac 统计用）
var PURELINE_DARK = 160; // 低于此值视为线条（darkFrac 统计 & 二值化阈值）
var PURELINE_LIGHT_FRAC_MIN = 0.6; // 近白像素占比下限（大片留白才算线稿）
var PURELINE_MID_FRAC_MAX = 0.12; // 中间灰占比上限（>0.12 视为灰度草图，走 Canny）
var PURELINE_DARK_FRAC_MIN = 0.004; // 深色占比下限（防整张近白空图误判）

// 路径追踪：最短路径长度 / RDP 简化容差 / 最短保留点列
var TRACE_MIN_LENGTH = 6;
var SIMPLIFY_EPSILON = 1.8;
var MIN_PATH_POINTS = 3;

// 防边缘伪影：图片四周 N 像素内的边缘丢弃
var BORDER_CLEAR_PX = 3;

// 分 8 步线稿
var LINE_TOTAL_STEPS = 8;

// 线宽（600 基准，参考实现的调参结果）：前期粗、后期细，符合"先轮廓后细节"
var LINE_WIDTHS = [1.2, 1.2, 1.0, 1.0, 0.9, 0.9, 0.8, 0.8];

var LINE_STEP_LABELS = [
  '勾勒主要轮廓',
  '绘制大体结构',
  '添加主要细节',
  '细化局部特征',
  '描绘纹理细节',
  '完善次要元素',
  '添加精细线条',
  '最终修饰完善'
];

// ==================== 边缘检测（Canny 风格） ====================

function toGrayscale(data, width, height) {
  var n = width * height;
  var gray = new Float32Array(n);
  for (var i = 0; i < n; i++) {
    gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  }
  return gray;
}

function gaussianBlur(gray, width, height) {
  var result = new Float32Array(width * height);
  var kernel = [1, 2, 1, 2, 4, 2, 1, 2, 1];
  for (var y = 1; y < height - 1; y++) {
    for (var x = 1; x < width - 1; x++) {
      var sum = 0;
      var ki = 0;
      for (var ky = -1; ky <= 1; ky++) {
        for (var kx = -1; kx <= 1; kx++) {
          sum += gray[(y + ky) * width + (x + kx)] * kernel[ki++];
        }
      }
      result[y * width + x] = sum / 16;
    }
  }
  return result;
}

function sobelEdgeDetection(gray, width, height) {
  var edges = new Float32Array(width * height);
  var directions = new Float32Array(width * height);
  var sobelX = [-1, 0, 1, -2, 0, 2, -1, 0, 1];
  var sobelY = [-1, -2, -1, 0, 0, 0, 1, 2, 1];
  for (var y = 1; y < height - 1; y++) {
    for (var x = 1; x < width - 1; x++) {
      var gx = 0;
      var gy = 0;
      for (var ky = -1; ky <= 1; ky++) {
        for (var kx = -1; kx <= 1; kx++) {
          var idx = (y + ky) * width + (x + kx);
          var ki = (ky + 1) * 3 + (kx + 1);
          gx += gray[idx] * sobelX[ki];
          gy += gray[idx] * sobelY[ki];
        }
      }
      edges[y * width + x] = Math.sqrt(gx * gx + gy * gy);
      directions[y * width + x] = Math.atan2(gy, gx);
    }
  }
  return { edges: edges, directions: directions };
}

function nonMaxSuppression(edges, directions, width, height) {
  var result = new Float32Array(width * height);
  for (var y = 1; y < height - 1; y++) {
    for (var x = 1; x < width - 1; x++) {
      var idx = y * width + x;
      var angle = ((directions[idx] * 180) / Math.PI + 180) % 180;
      var n1 = 0;
      var n2 = 0;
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

function doubleThreshold(edges, lowRatio, highRatio) {
  if (lowRatio == null) lowRatio = DOUBLE_THRESHOLD_LOW;
  if (highRatio == null) highRatio = DOUBLE_THRESHOLD_HIGH;
  var maxVal = 0;
  for (var i = 0; i < edges.length; i++) {
    if (edges[i] > maxVal) maxVal = edges[i];
  }
  var highT = maxVal * highRatio;
  var lowT = maxVal * lowRatio;
  var strong = new Array(edges.length).fill(false);
  var weak = new Array(edges.length).fill(false);
  for (var i = 0; i < edges.length; i++) {
    if (edges[i] >= highT) {
      strong[i] = true;
    } else if (edges[i] >= lowT) {
      weak[i] = true;
    }
  }
  return { strong: strong, weak: weak };
}

function hysteresis(strong, weak, width, height) {
  var result = new Array(strong.length).fill(false);
  for (var i = 0; i < strong.length; i++) {
    result[i] = strong[i];
  }
  var changed = true;
  while (changed) {
    changed = false;
    for (var y = 1; y < height - 1; y++) {
      for (var x = 1; x < width - 1; x++) {
        var idx = y * width + x;
        if (weak[idx] && !result[idx]) {
          for (var dy = -1; dy <= 1; dy++) {
            for (var dx = -1; dx <= 1; dx++) {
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

function thinning(binary, width, height) {
  var img = new Uint8Array(width * height);
  for (var i = 0; i < binary.length; i++) {
    img[i] = binary[i] ? 1 : 0;
  }
  var changed = true;
  while (changed) {
    changed = false;

    // Step 1
    var markers = [];
    for (var y = 1; y < height - 1; y++) {
      for (var x = 1; x < width - 1; x++) {
        var idx = y * width + x;
        if (img[idx] !== 1) continue;
        var p2 = img[(y - 1) * width + x];
        var p3 = img[(y - 1) * width + x + 1];
        var p4 = img[y * width + x + 1];
        var p5 = img[(y + 1) * width + x + 1];
        var p6 = img[(y + 1) * width + x];
        var p7 = img[(y + 1) * width + x - 1];
        var p8 = img[y * width + x - 1];
        var p9 = img[(y - 1) * width + x - 1];
        var B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
        if (B < 2 || B > 6) continue;
        var seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
        var A = 0;
        for (var k = 0; k < 8; k++) {
          if (seq[k] === 0 && seq[k + 1] === 1) A++;
        }
        if (A !== 1) continue;
        if (p2 * p4 * p6 !== 0) continue;
        if (p4 * p6 * p8 !== 0) continue;
        markers.push(idx);
      }
    }
    if (markers.length > 0) {
      changed = true;
      for (var m = 0; m < markers.length; m++) img[markers[m]] = 0;
    }

    // Step 2
    markers = [];
    for (var y = 1; y < height - 1; y++) {
      for (var x = 1; x < width - 1; x++) {
        var idx = y * width + x;
        if (img[idx] !== 1) continue;
        var p2 = img[(y - 1) * width + x];
        var p3 = img[(y - 1) * width + x + 1];
        var p4 = img[y * width + x + 1];
        var p5 = img[(y + 1) * width + x + 1];
        var p6 = img[(y + 1) * width + x];
        var p7 = img[(y + 1) * width + x - 1];
        var p8 = img[y * width + x - 1];
        var p9 = img[(y - 1) * width + x - 1];
        var B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
        if (B < 2 || B > 6) continue;
        var seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
        var A = 0;
        for (var k = 0; k < 8; k++) {
          if (seq[k] === 0 && seq[k + 1] === 1) A++;
        }
        if (A !== 1) continue;
        if (p2 * p4 * p8 !== 0) continue;
        if (p2 * p6 * p8 !== 0) continue;
        markers.push(idx);
      }
    }
    if (markers.length > 0) {
      changed = true;
      for (var m = 0; m < markers.length; m++) img[markers[m]] = 0;
    }
  }

  var result = new Array(width * height).fill(false);
  for (var i = 0; i < img.length; i++) {
    result[i] = img[i] === 1;
  }
  return result;
}

// ==================== 路径追踪 ====================

function idxToPoint(idx, width) {
  return { x: idx % width, y: Math.floor(idx / width) };
}

function tracePaths(binary, width, height) {
  var skeleton = thinning(binary, width, height);

  // 骨架化失败或骨架为空，退回原二值图
  var skeletonCount = 0;
  for (var i = 0; i < skeleton.length; i++) {
    if (skeleton[i]) skeletonCount++;
  }
  if (skeletonCount === 0) {
    skeleton = binary.slice();
  }

  var dirs = [
    [-1, -1], [-1, 0], [-1, 1],
    [0, -1], [0, 1],
    [1, -1], [1, 0], [1, 1]
  ];

  var isOn = function (x, y) {
    return x >= 0 && x < width && y >= 0 && y < height && skeleton[y * width + x];
  };

  var getNeighborIndices = function (idx) {
    var x = idx % width;
    var y = Math.floor(idx / width);
    var result = [];
    for (var d = 0; d < dirs.length; d++) {
      var nx = x + dirs[d][0];
      var ny = y + dirs[d][1];
      if (isOn(nx, ny)) result.push(ny * width + nx);
    }
    return result;
  };

  var pixels = [];
  var endpoints = [];
  var junctions = [];
  var degrees = new Int8Array(width * height);

  for (var idx = 0; idx < skeleton.length; idx++) {
    if (!skeleton[idx]) continue;
    var neighbors = getNeighborIndices(idx);
    var degree = neighbors.length;
    degrees[idx] = degree;
    pixels.push(idx);
    if (degree === 1) {
      endpoints.push(idx);
    } else if (degree >= 3) {
      junctions.push(idx);
    }
  }

  if (pixels.length === 0) return [];

  var usedEdges = new Set();
  var edgeKey = function (a, b) {
    return a < b ? a + '_' + b : b + '_' + a;
  };

  var traceFrom = function (start, first) {
    var path = [idxToPoint(start, width), idxToPoint(first, width)];
    usedEdges.add(edgeKey(start, first));
    var prev = start;
    var cur = first;
    while (true) {
      var curNeighbors = getNeighborIndices(cur);
      var cand = [];
      for (var ci = 0; ci < curNeighbors.length; ci++) {
        var n = curNeighbors[ci];
        if (n === prev) continue;
        if (usedEdges.has(edgeKey(cur, n))) continue;
        cand.push(n);
      }
      if (cand.length === 0) break;

      var best;
      var degree = degrees[cur];

      if (degree <= 2) {
        if (cand.length !== 1) {
          if (cand.indexOf(start) >= 0) path.push(idxToPoint(start, width));
          break;
        }
        best = cand[0];
      } else {
        var dxPrev = 0;
        var dyPrev = 0;
        if (path.length >= 3) {
          var p1 = path[path.length - 3];
          var p2 = path[path.length - 1];
          dxPrev = p2.x - p1.x;
          dyPrev = p2.y - p1.y;
        }
        var prevLen = Math.sqrt(dxPrev * dxPrev + dyPrev * dyPrev) + 1e-5;
        var vx = dxPrev / prevLen;
        var vy = dyPrev / prevLen;

        best = cand[0];
        var bestCos = -2;
        var curPoint = idxToPoint(cur, width);
        for (var ni = 0; ni < cand.length; ni++) {
          var np = idxToPoint(cand[ni], width);
          var dx = np.x - curPoint.x;
          var dy = np.y - curPoint.y;
          var len = Math.sqrt(dx * dx + dy * dy) + 1e-5;
          dx /= len;
          dy /= len;
          var c = vx * dx + vy * dy;
          if (c > bestCos) {
            bestCos = c;
            best = cand[ni];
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

  var resultPaths = [];
  var startCandidates = endpoints.concat(junctions, pixels);
  for (var s = 0; s < startCandidates.length; s++) {
    var start = startCandidates[s];
    var neighbors = getNeighborIndices(start);
    for (var f = 0; f < neighbors.length; f++) {
      var first = neighbors[f];
      if (!usedEdges.has(edgeKey(start, first))) {
        var path = traceFrom(start, first);
        if (path.length >= TRACE_MIN_LENGTH) {
          resultPaths.push(path);
        }
      }
    }
  }

  return resultPaths;
}

// ==================== 方向规范化 ====================

function orientPath(points) {
  var n = points.length;
  if (n < 3) return points;

  var totalLen = 0;
  for (var i = 0; i < n - 1; i++) {
    totalLen += Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
  }
  if (totalLen === 0) return points;

  var start = points[0];
  var end = points[n - 1];
  var dist = Math.hypot(end.x - start.x, end.y - start.y);

  // 闭合路径
  if (dist < Math.max(2.0, totalLen * 0.1)) {
    var ring = points.map(function (p) { return { x: p.x, y: p.y }; });
    if (ring[0].x === ring[ring.length - 1].x && ring[0].y === ring[ring.length - 1].y) {
      ring.pop();
    }
    var m = ring.length;
    var idx = 0;
    for (var i = 1; i < m; i++) {
      if (ring[i].y < ring[idx].y - 0.5 ||
        (Math.abs(ring[i].y - ring[idx].y) <= 0.5 && ring[i].x < ring[idx].x)) {
        idx = i;
      }
    }
    var shoelace = 0;
    for (var i = 0; i < m; i++) {
      var p1 = ring[i];
      var p2 = ring[(i + 1) % m];
      shoelace += p1.x * p2.y - p2.x * p1.y;
    }
    var step = shoelace >= 0 ? -1 : 1;
    var rot = [];
    for (var k = 0; k < m; k++) {
      var index = (((idx + k * step) % m) + m) % m;
      rot.push({ x: ring[index].x, y: ring[index].y });
    }
    rot.push({ x: rot[0].x, y: rot[0].y });
    return rot;
  }

  // 开放路径
  var netDx = end.x - start.x;
  var netDy = end.y - start.y;
  var keep = Math.abs(netDy) >= Math.abs(netDx) ? netDy > 0 : netDx > 0;
  if (keep) return points;
  return points.slice().reverse();
}

// ==================== RDP 简化 ====================

function pointToLineDistance(point, lineStart, lineEnd) {
  var dx = lineEnd.x - lineStart.x;
  var dy = lineEnd.y - lineStart.y;
  var lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    return Math.hypot(point.x - lineStart.x, point.y - lineStart.y);
  }
  var t = Math.max(0, Math.min(1, ((point.x - lineStart.x) * dx + (point.y - lineStart.y) * dy) / lenSq));
  var projX = lineStart.x + t * dx;
  var projY = lineStart.y + t * dy;
  return Math.hypot(point.x - projX, point.y - projY);
}

function simplifyPath(points, epsilon) {
  if (epsilon == null) epsilon = SIMPLIFY_EPSILON;
  if (points.length <= 2) return points;

  var maxDist = 0;
  var maxIdx = 0;
  var start = points[0];
  var end = points[points.length - 1];

  for (var i = 1; i < points.length - 1; i++) {
    var d = pointToLineDistance(points[i], start, end);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }

  if (maxDist > epsilon) {
    var left = simplifyPath(points.slice(0, maxIdx + 1), epsilon);
    var right = simplifyPath(points.slice(maxIdx), epsilon);
    return left.slice(0, -1).concat(right);
  }

  return [{ x: start.x, y: start.y }, { x: end.x, y: end.y }];
}

// ==================== 按绘制顺序排序 ====================

function sortPathsByDrawingOrder(paths) {
  var infos = paths.map(function (path) {
    var minX = Infinity;
    var minY = Infinity;
    var maxX = -Infinity;
    var maxY = -Infinity;
    for (var i = 0; i < path.length; i++) {
      var p = path[i];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    var area = (maxX - minX) * (maxY - minY);
    var cx = (minX + maxX) / 2;
    var cy = (minY + maxY) / 2;
    return { path: path, area: area, cx: cx, cy: cy };
  });

  infos.sort(function (a, b) { return b.area - a.area; });

  var total = infos.length;
  var g1 = Math.floor(total * 0.3);
  var g2 = Math.floor(total * 0.7);

  var groups = [
    infos.slice(0, g1),
    infos.slice(g1, g2),
    infos.slice(g2)
  ];

  var cmp = function (a, b) {
    if (Math.abs(a.cy - b.cy) > 30) return a.cy < b.cy ? -1 : 1;
    if (a.cx < b.cx) return -1;
    if (a.cx > b.cx) return 1;
    return 0;
  };

  var result = [];
  for (var gi = 0; gi < groups.length; gi++) {
    groups[gi].sort(cmp);
    for (var ii = 0; ii < groups[gi].length; ii++) {
      result.push(groups[gi][ii].path);
    }
  }
  return result;
}

// ==================== 生成步骤 ====================

/**
 * 把排序后的路径均分成 LINE_TOTAL_STEPS 步（前粗后细），转成项目 Step 格式。
 * 线宽按 600 基准等比缩放到实际 viewBox（参考实现的调参基准是 600px 图片）。
 */
function buildLineSteps(paths, w, h) {
  var n = paths.length;
  if (n === 0) return [];

  var unit = Math.max(w, h) / 600;
  var buckets = [];
  for (var b = 0; b < LINE_TOTAL_STEPS; b++) buckets.push([]);

  for (var i = 0; i < n; i++) {
    var bucket = Math.min(LINE_TOTAL_STEPS - 1, Math.floor((i * LINE_TOTAL_STEPS) / n));
    var pts = paths[i].map(function (p) {
      return [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100];
    });
    // 不带 color：本页 drawStroke 以 stroke.color 是否有值区分"用户笔画 vs 图案笔画"，
    // 图案笔画（无 color）走 `width / canvasWidth * 256` 分支——width 在 viewBox 空间、随视图
    // 等比缩放，与 web 端 renderStroke 的 `lineWidth = stroke.width`（在 fit 变换下）一致（细线）。
    // 若带 color 会被当作用户笔画走 `width / userScale`，线宽变成恒定屏幕像素（约 2 倍偏粗）。
    buckets[bucket].push({
      width: Math.round(LINE_WIDTHS[bucket] * unit * 100) / 100,
      points: pts
    });
  }

  var steps = [];
  for (var i = 0; i < LINE_TOTAL_STEPS; i++) {
    if (buckets[i].length === 0) continue;
    steps.push({
      id: steps.length + 1,
      tip: LINE_STEP_LABELS[i],
      strokes: buckets[i]
    });
  }
  return steps;
}

// ==================== 主流程 ====================

/**
 * 像素数据 -> 分步线稿图案。同步计算（调用方先显示 loading 并让出一帧）。
 * @param {Uint8ClampedArray|Uint8Array} data RGBA 像素（长度 = width*height*4）
 * @param {number} width 像素宽
 * @param {number} height 像素高
 * @returns {{viewBox:[number,number,number,number], steps:Array}} 标准 Drawing 的 viewBox + steps
 */
// 线稿中心线快路径：输入若已是"白底深色线条"（灰度直方图呈双峰：大片近白 +
// 一条实的深色带、几乎无中间灰），把线条二值化后直接当中心线走，复用
// thinning/tracePaths 等既有逻辑，避免 Canny 把每根线条描成双线。
// 灰度铅笔草图中间灰占比高，返回 null 交由 Canny 兜底。
function tryPureLineartBinary(gray) {
  var n = gray.length;
  var light = 0;
  var dark = 0;
  for (var i = 0; i < n; i++) {
    var g = gray[i];
    if (g > PURELINE_WHITE) light++;
    else if (g < PURELINE_DARK) dark++;
  }
  var midFrac = (n - light - dark) / n;

  // 双峰：大片留白 + 有一定量的深色线条 + 中间灰很少
  if (light / n < PURELINE_LIGHT_FRAC_MIN) return null;
  if (dark / n < PURELINE_DARK_FRAC_MIN) return null;
  if (midFrac > PURELINE_MID_FRAC_MAX) return null;

  var binary = new Array(n).fill(false);
  for (var j = 0; j < n; j++) {
    if (gray[j] < PURELINE_DARK) binary[j] = true;
  }

  return binary;
}

/**
 * 像素数据 -> 分步线稿图案。同步计算（调用方先显示 loading 并让出一帧）。
 * @param {Uint8ClampedArray|Uint8Array} data RGBA 像素（长度 = width*height*4）
 * @param {number} width 像素宽
 * @param {number} height 像素高
 * @returns {{viewBox:[number,number,number,number], steps:Array}} 标准 Drawing 的 viewBox + steps
 */
function processLineArt(data, width, height) {
  var gray = toGrayscale(data, width, height);

  // 线稿中心线快路径：白底深色线条直接二值化沿中心走，不产生描边
  var pure = tryPureLineartBinary(gray);
  var binary;
  if (pure) {
    binary = pure;
  } else {
    var blurred = gaussianBlur(gray, width, height);
    var sobel = sobelEdgeDetection(blurred, width, height);
    var suppressed = nonMaxSuppression(sobel.edges, sobel.directions, width, height);
    var thresholds = doubleThreshold(suppressed, DOUBLE_THRESHOLD_LOW, DOUBLE_THRESHOLD_HIGH);
    binary = hysteresis(thresholds.strong, thresholds.weak, width, height);
  }

  // 清除边缘伪影
  if (BORDER_CLEAR_PX > 0) {
    for (var y = 0; y < BORDER_CLEAR_PX; y++) {
      for (var x = 0; x < width; x++) binary[y * width + x] = false;
    }
    for (var y = height - BORDER_CLEAR_PX; y < height; y++) {
      for (var x = 0; x < width; x++) binary[y * width + x] = false;
    }
    for (var y = 0; y < height; y++) {
      for (var x = 0; x < BORDER_CLEAR_PX; x++) binary[y * width + x] = false;
      for (var x = width - BORDER_CLEAR_PX; x < width; x++) binary[y * width + x] = false;
    }
  }

  var paths = tracePaths(binary, width, height);

  // 先方向规范化，再简化
  paths = paths.map(function (p) { return orientPath(p); });
  paths = paths.map(function (p) { return simplifyPath(p, SIMPLIFY_EPSILON); });

  paths = paths.filter(function (p) { return p.length >= MIN_PATH_POINTS; });

  // 按绘制顺序排序（先大后小、组内自上而下）
  paths = sortPathsByDrawingOrder(paths);

  var steps = buildLineSteps(paths, width, height);

  return {
    viewBox: [0, 0, width, height],
    steps: steps
  };
}

module.exports = {
  processLineArt: processLineArt,
  // 调参常量（页面侧按 600 基准缩放图片时参考）
  MAX_SIDE: 600
};

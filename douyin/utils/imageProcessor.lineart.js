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

// 线稿管线里的"实心色块"填充（涂色本场景：黑线轮廓 + 少数实心色块，如红日）。
// 判据：彩色块按饱和度取色；黑色块须"实心"（3x3 腐蚀后仍有相当像素存活），
// 密集的细线网（如棕榈枝叶）腐蚀后所剩无几，不会被误判成实心块。
var FILL_SAT_MIN = 50; // 饱和度下限：>=此值视为彩色
var FILL_DARK_GRAY = 160; // 灰度下限：低于此值视为深色（与中心线阈值一致）
var FILL_MIN_ENCLOSED_FRAC = 0.0008; // 外轮廓包围面积下限（占整图比例）
var FILL_COL_FILL_MIN = 0.6; // 彩色块实色度下限（实际像素/包围面积）
var FILL_EROSION_SURVIVAL = 0.5; // 黑色块实心判定：3x3 腐蚀存活像素 / 包围面积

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

// ==================== 实心色块填充（涂色本场景） ====================

var FILL_DIRS = [
  [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]
];

function fillRgbToHex(r, g, b) {
  function c(v) { return Math.max(0, Math.min(255, Math.round(v))); }
  return '#' + ((1 << 24) + (c(r) << 16) + (c(g) << 8) + c(b)).toString(16).slice(1);
}

// 折线 -> SVG path 指令串（供播放器 Path2D 正确填充/扫光揭示；points 作 Path2D 失败回退）
function fillPointsToD(pts, closed) {
  if (pts.length === 0) return '';
  function f(v) { return (Math.round(v * 100) / 100).toString(); }
  var d = 'M ' + f(pts[0][0]) + ',' + f(pts[0][1]);
  for (var i = 1; i < pts.length; i++) d += ' L ' + f(pts[i][0]) + ',' + f(pts[i][1]);
  if (closed) d += ' Z';
  return d;
}

function fillPolylineLength(pts, closed) {
  var len = 0;
  var m = closed ? pts.length : pts.length - 1;
  for (var i = 0; i < m; i++) {
    var a = pts[i], b = pts[(i + 1) % pts.length];
    len += Math.sqrt((b[0] - a[0]) * (b[0] - a[0]) + (b[1] - a[1]) * (b[1] - a[1]));
  }
  return len;
}

function fillPolygonArea(pts) {
  var m = pts.length;
  if (m < 3) return 0;
  var s = 0;
  for (var i = 0; i < m; i++) {
    var a = pts[i], b = pts[(i + 1) % m];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s) / 2;
}

function fillRdp(pts, eps) {
  if (pts.length <= 2) return pts;
  var x0 = pts[0][0], y0 = pts[0][1];
  var x1 = pts[pts.length - 1][0], y1 = pts[pts.length - 1][1];
  var dx = x1 - x0, dy = y1 - y0;
  var l2 = dx * dx + dy * dy;
  var md = 0, mi = 0;
  for (var i = 1; i < pts.length - 1; i++) {
    var t = 0;
    if (l2 > 0) t = Math.max(0, Math.min(1, ((pts[i][0] - x0) * dx + (pts[i][1] - y0) * dy) / l2));
    var px = x0 + t * dx, py = y0 + t * dy;
    var d = Math.sqrt((pts[i][0] - px) * (pts[i][0] - px) + (pts[i][1] - py) * (pts[i][1] - py));
    if (d > md) { md = d; mi = i; }
  }
  if (md > eps) {
    var a = fillRdp(pts.slice(0, mi + 1), eps);
    var b = fillRdp(pts.slice(mi), eps);
    a.pop();
    return a.concat(b);
  }
  return [pts[0], pts[pts.length - 1]];
}

function fillTraceContour(mask, w, h, start) {
  var sx = start % w, sy = (start - sx) / w;
  var contour = [];
  var cx = sx, cy = sy;
  var bdir = 0;
  for (var d0 = 0; d0 < 8; d0++) {
    var nx0 = cx + FILL_DIRS[d0][0], ny0 = cy + FILL_DIRS[d0][1];
    if (nx0 < 0 || ny0 < 0 || nx0 >= w || ny0 >= h || !mask[ny0 * w + nx0]) { bdir = d0; break; }
  }
  var maxSteps = Math.max(64, w * h * 4);
  for (var s = 0; s < maxSteps; s++) {
    contour.push([cx, cy]);
    var found = -1;
    for (var k = 0; k < 8; k++) {
      var d = (bdir + 1 + k) % 8;
      var nx = cx + FILL_DIRS[d][0], ny = cy + FILL_DIRS[d][1];
      if (nx >= 0 && ny >= 0 && nx < w && ny < h && mask[ny * w + nx]) { found = d; break; }
    }
    if (found < 0) break;
    var bd = (found + 7) % 8;
    var bx = cx + FILL_DIRS[bd][0], by = cy + FILL_DIRS[bd][1];
    cx += FILL_DIRS[found][0];
    cy += FILL_DIRS[found][1];
    var nd = -1;
    for (var i = 0; i < 8; i++) {
      if (FILL_DIRS[i][0] === bx - cx && FILL_DIRS[i][1] === by - cy) { nd = i; break; }
    }
    bdir = nd >= 0 ? nd : (found + 6) % 8;
    if (cx === sx && cy === sy) break;
  }
  return contour;
}

/**
 * 从线稿图的深色/彩色像素中提取"实心色块"（涂色本里的实心填充区，如红日、涂满黑的船帆）。
 * 彩色块按饱和度取原色；黑色块须"实心"（3x3 腐蚀存活比 > FILL_EROSION_SURVIVAL）。
 * 空心轮廓（车身、车轮）不填。
 * @returns {Array<{points:Array<[number,number]>, color:string}>}
 */
function extractSolidFills(data, width, height) {
  var n = width * height;
  var colMask = new Uint8Array(n);
  var darkMask = new Uint8Array(n);

  for (var i = 0; i < n; i++) {
    var p = i * 4;
    var r = data[p], g = data[p + 1], b = data[p + 2];
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx - mn >= FILL_SAT_MIN) {
      colMask[i] = 1;
    } else {
      var gr = 0.299 * r + 0.587 * g + 0.114 * b;
      if (gr < FILL_DARK_GRAY) darkMask[i] = 1;
    }
  }

  var minEnclosed = Math.round(n * FILL_MIN_ENCLOSED_FRAC);
  var fills = [];

  function process(mask, kind) {
    var comp = new Int32Array(n);
    var stack = new Int32Array(n);
    var count = 0;

    for (var s0 = 0; s0 < n; s0++) {
      if (!mask[s0] || comp[s0] !== 0) continue;
      count++;
      var sp = 0;
      stack[sp++] = s0;
      comp[s0] = count;
      var area = 0;
      while (sp > 0) {
        var q0 = stack[--sp];
        area++;
        var qx = q0 % width, qy = (q0 - qx) / width;
        for (var dy = -1; dy <= 1; dy++) {
          var yy = qy + dy;
          if (yy < 0 || yy >= height) continue;
          var row = yy * width;
          for (var dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            var xx = qx + dx;
            if (xx < 0 || xx >= width) continue;
            var q = row + xx;
            if (mask[q] && comp[q] === 0) { comp[q] = count; stack[sp++] = q; }
          }
        }
      }
      if (area < minEnclosed) continue;

      var contour = fillTraceContour(mask, width, height, s0);
      if (contour.length < 4) continue;
      var enc = fillPolygonArea(contour);
      if (enc < minEnclosed) continue;

      var solid;
      if (kind === 'colored') {
        var fr = 0;
        for (var j0 = 0; j0 < n; j0++) if (comp[j0] === count) fr++;
        solid = Math.min(1, fr / enc) > FILL_COL_FILL_MIN;
      } else {
        var surv = 0;
        for (var y = 1; y < height - 1; y++) {
          for (var x = 1; x < width - 1; x++) {
            var idx = y * width + x;
            if (comp[idx] !== count) continue;
            var all = true;
            for (var ey = -1; ey <= 1 && all; ey++) {
              for (var ex = -1; ex <= 1; ex++) {
                if (!mask[idx + ey * width + ex]) { all = false; break; }
              }
            }
            if (all) surv++;
          }
        }
        solid = surv / enc > FILL_EROSION_SURVIVAL;
      }
      if (!solid) continue;

      var mr = 0, mg = 0, mb = 0, cnt = 0;
      for (var j1 = 0; j1 < n; j1++) {
        if (comp[j1] !== count) continue;
        var pp = j1 * 4;
        mr += data[pp]; mg += data[pp + 1]; mb += data[pp + 2]; cnt++;
      }
      if (cnt === 0) continue;
      var color = kind === 'colored' ? fillRgbToHex(mr / cnt, mg / cnt, mb / cnt) : '#111111';

      var pts = fillRdp(contour, 0.6);
      if (pts.length < 3) continue;
      fills.push({ points: pts, color: color });
    }
  }

  process(colMask, 'colored');
  process(darkMask, 'dark');
  return fills;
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

  // 涂色本场景：先填充实心色块（红日等彩色块按原色、涂满黑的块填黑），再画线稿轮廓
  var fills = extractSolidFills(data, width, height);
  var allSteps = [];
  if (fills.length > 0) {
    var strokes = [];
    for (var fi = 0; fi < fills.length; fi++) {
      var closedPts = fills[fi].points.slice();
      closedPts.push(fills[fi].points[0]);
      strokes.push({
        width: 0,
        color: 'none',
        fill: fills[fi].color,
        type: 'fill',
        fillRule: 'nonzero',
        points: closedPts,
        d: fillPointsToD(closedPts, true),
        length: Math.round(fillPolylineLength(closedPts, true) * 100) / 100,
        opacity: 1
      });
    }
    allSteps.push({ id: 1, tip: '填充色块', strokes: strokes });
  }
  for (var si = 0; si < steps.length; si++) allSteps.push(steps[si]);

  // 统一重排 step id（填充步前置后，保证 id 连续、从 1 开始）
  for (var ri = 0; ri < allSteps.length; ri++) allSteps[ri].id = ri + 1;

  return {
    viewBox: [0, 0, width, height],
    steps: allSteps
  };
}

module.exports = {
  processLineArt: processLineArt,
  // 调参常量（页面侧按 600 基准缩放图片时参考）
  MAX_SIDE: 600
};

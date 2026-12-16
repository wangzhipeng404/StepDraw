// 一笔一笔 StepDraw - 原生 SVG 路径（新格式 d 属性），抖音（TMA）版。
//
// 新版转换器（convert_cocomaterial.py）的 stroke 同时带：
//  - points：折线采样（播放端做"生长"动画，肉眼平滑）
//  - d：原生 SVG path 指令（真实曲线，渲染/填充直接吃它）
//  - length：路径总长（转换器预计算，播放速度基准）
// 渲染优先级：d（真曲线）→ points（旧格式兼容，行为完全不变）。
//
// ★★ TMA 的 Path2D 踩坑记录（真机验证）★★
//   · new Path2D(dString) 字符串构造：构造不抛错，但产出的对象不被
//     ctx.fill/stroke 认可（"parameter 1 is not of type 'Path2D'"，每帧每笔
//     都报、d 渲染完全失效）—— 不可用。
//   · 可用形式（按优先级）：
//       1) canvas.createPath2D(dString)：节点方法（微信同款 API，TMA 2d 画布
//          与微信对齐、官方示例即此用法）。存在即优先用。
//       2) 无参 new Path2D() + 指令 replay：官方示例形式（path.moveTo 等），
//          确定性最稳，作为兜底。把 d 字符串解析成指令序列 replay 进去。
//   · Path2D 与画布无关（TMA 2d 画布与 web 一致）→ 全局一个 WeakMap 缓存
//     （每个 stroke 只构造一次；stroke 对象不可变，缓存安全）。
//
//   注意：若 createPath2D 在某些版本存在但产出"假对象"（同字符串构造的坑），
//   页面 drawStroke 里 ctx.stroke(path)/fill 已包 try/catch，会回退 points
//   折线，不会崩、不会丢笔。
//
// 注意：生长动画（progress<1）不走 Path2D —— 走 points 折线前缀，因为
// 播放速度/步长/墙图口径全部按 points 折线弧长走，Path2D 拿不到逐点参数化，
// 且曲线弧长与折线弦长口径会错位（同 web 端 renderStroke 的取舍）。

// ==================== d 字符串解析（标准 SVG path 语法） ====================
// 支持 M L H V C S Q T A Z 全部大小写（绝对/相对）+ M 后多组坐标隐式 L。
// 转换器（svgelements）实际产出 Inkscape 风格：m/c/l/h/v/z 小写相对 + 隐式重复，
// 已覆盖。A（椭圆弧）按 SVG 规范 F.6.5/F.6.6 转成 ≤90° 三次贝塞尔。

const NUM = '-?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?';
const TOKEN_RE = new RegExp('[MLHVCSQTAZmlhvcsqtaz]|' + NUM, 'g');

function parseCommands(d) {
  const tokens = d.match(TOKEN_RE);
  const cmds = [];
  if (!tokens) return cmds;
  const isLetter = (t) => t.length === 1 && /[a-zA-Z]/.test(t);
  let i = 0;
  let cur = '';
  while (i < tokens.length) {
    if (isLetter(tokens[i])) {
      cur = tokens[i];
      i++;
    }
    if (!cur) break; // 数字开头（无指令）不合法，停
    const upper = cur.toUpperCase();
    const rel = cur !== upper;
    let n;
    switch (upper) {
      case 'M': case 'L': case 'T': n = 2; break;
      case 'H': case 'V': n = 1; break;
      case 'S': case 'Q': n = 4; break;
      case 'C': n = 6; break;
      case 'A': n = 7; break;
      case 'Z': n = 0; break;
      default: return cmds;
    }
    if (n === 0) {
      cmds.push({ cmd: upper });
      continue;
    }
    const nums = [];
    for (let k = 0; k < n; k++) {
      if (i >= tokens.length || isLetter(tokens[i])) break;
      nums.push(parseFloat(tokens[i++]));
    }
    if (nums.length !== n) return cmds; // 尾部不完整指令丢弃
    cmds.push({ cmd: upper, rel, nums });
    // M 后跟多组坐标 = 隐式 L
    if (upper === 'M' && i < tokens.length && !isLetter(tokens[i])) {
      cur = rel ? 'l' : 'L';
    }
  }
  return cmds;
}

// 椭圆弧 → ≤90° 三次贝塞尔段（SVG 规范 F.6.5 端点→中心参数化 + F.6.6 分段）。
// 只用 bezierCurveTo，不依赖 ellipse() 的跨端一致性。
function arcToBeziers(P, x1, y1, x2, y2, rx, ry, phi, laf, sf) {
  if (x1 === x2 && y1 === y2) return; // 退化：无操作
  if (rx === 0 || ry === 0) { P.lineTo(x2, y2); return; }
  const cosPhi = Math.cos(phi), sinPhi = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;
  // 半径修正（F.6.6 的 lambda）
  let rx2 = rx * rx, ry2 = ry * ry;
  const lam = (x1p * x1p) / rx2 + (y1p * y1p) / ry2;
  if (lam > 1) {
    const s = Math.sqrt(lam);
    rx *= s; ry *= s;
    rx2 = rx * rx; ry2 = ry * ry;
  }
  const sign = (laf === sf) ? -1 : 1;
  const num = rx2 * ry2 - rx2 * y1p * y1p - ry2 * x1p * x1p;
  const den = rx2 * y1p * y1p + ry2 * x1p * x1p;
  const co = sign * Math.sqrt(Math.max(0, num / (den === 0 ? 1 : den)));
  const cxp = co * (rx * y1p / ry);
  const cyp = -co * (ry * x1p / rx);
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;
  // 参数空间（单位圆）上的起止角
  const u1 = (x1p - cxp) / rx, v1 = (y1p - cyp) / ry;
  const u2 = (-x1p - cxp) / rx, v2 = (-y1p - cyp) / ry;
  const a1 = Math.atan2(v1, u1);
  let dtheta = Math.atan2(v2, u2) - a1;
  while (dtheta < -Math.PI) dtheta += 2 * Math.PI;
  while (dtheta > Math.PI) dtheta -= 2 * Math.PI;
  if (!sf && dtheta > 0) dtheta -= 2 * Math.PI;
  else if (sf && dtheta < 0) dtheta += 2 * Math.PI;
  if (Math.abs(dtheta) < 1e-9) return;
  const segs = Math.max(1, Math.ceil(Math.abs(dtheta) / (Math.PI / 2)));
  const delta = dtheta / segs;
  const K = (4 / 3) * Math.tan(delta / 4);
  // 参数空间点 (u,v) -> 实际坐标
  const map = (u, v) => [
    cx + rx * cosPhi * u - ry * sinPhi * v,
    cy + rx * sinPhi * u + ry * cosPhi * v
  ];
  for (let s = 0; s < segs; s++) {
    const a = a1 + s * delta;
    const b = a + delta;
    const ca = Math.cos(a), sa = Math.sin(a);
    const cb = Math.cos(b), sb = Math.sin(b);
    const c1 = map(ca - K * sa, sa + K * ca);
    const c2 = map(cb + K * sb, sb - K * cb);
    const p3 = map(cb, sb);
    P.bezierCurveTo(c1[0], c1[1], c2[0], c2[1], p3[0], p3[1]);
  }
}

// 把 d 指令序列 replay 到无参 Path2D 对象上（维护当前点/起点/S/T 反射控制点）。
function replayTo(P, d) {
  const cmds = parseCommands(d);
  let x = 0, y = 0, sx = 0, sy = 0;
  let prevC = null, prevQ = null;
  for (let ci = 0; ci < cmds.length; ci++) {
    const c = cmds[ci];
    const n = c.nums;
    switch (c.cmd) {
      case 'M': {
        const tx = c.rel ? x + n[0] : n[0];
        const ty = c.rel ? y + n[1] : n[1];
        P.moveTo(tx, ty);
        x = tx; y = ty; sx = tx; sy = ty;
        prevC = null; prevQ = null;
        break;
      }
      case 'L': {
        const tx = c.rel ? x + n[0] : n[0];
        const ty = c.rel ? y + n[1] : n[1];
        P.lineTo(tx, ty);
        x = tx; y = ty;
        prevC = null; prevQ = null;
        break;
      }
      case 'H': {
        const tx = c.rel ? x + n[0] : n[0];
        P.lineTo(tx, y);
        x = tx;
        prevC = null; prevQ = null;
        break;
      }
      case 'V': {
        const ty = c.rel ? y + n[0] : n[0];
        P.lineTo(x, ty);
        y = ty;
        prevC = null; prevQ = null;
        break;
      }
      case 'C': {
        const x1 = c.rel ? x + n[0] : n[0];
        const y1 = c.rel ? y + n[1] : n[1];
        const x2 = c.rel ? x + n[2] : n[2];
        const y2 = c.rel ? y + n[3] : n[3];
        const tx = c.rel ? x + n[4] : n[4];
        const ty = c.rel ? y + n[5] : n[5];
        P.bezierCurveTo(x1, y1, x2, y2, tx, ty);
        x = tx; y = ty;
        prevC = [x2, y2]; prevQ = null;
        break;
      }
      case 'S': {
        // 第一控制点 = 上一 C/S 控制点关于当前点的反射
        const x1 = prevC ? 2 * x - prevC[0] : x;
        const y1 = prevC ? 2 * y - prevC[1] : y;
        const x2 = c.rel ? x + n[0] : n[0];
        const y2 = c.rel ? y + n[1] : n[1];
        const tx = c.rel ? x + n[2] : n[2];
        const ty = c.rel ? y + n[3] : n[3];
        P.bezierCurveTo(x1, y1, x2, y2, tx, ty);
        x = tx; y = ty;
        prevC = [x2, y2]; prevQ = null;
        break;
      }
      case 'Q': {
        const x1 = c.rel ? x + n[0] : n[0];
        const y1 = c.rel ? y + n[1] : n[1];
        const tx = c.rel ? x + n[2] : n[2];
        const ty = c.rel ? y + n[3] : n[3];
        P.quadraticCurveTo(x1, y1, tx, ty);
        x = tx; y = ty;
        prevQ = [x1, y1]; prevC = null;
        break;
      }
      case 'T': {
        // 控制点 = 上一 Q/T 控制点关于当前点的反射
        const x1 = prevQ ? 2 * x - prevQ[0] : x;
        const y1 = prevQ ? 2 * y - prevQ[1] : y;
        const tx = c.rel ? x + n[0] : n[0];
        const ty = c.rel ? y + n[1] : n[1];
        P.quadraticCurveTo(x1, y1, tx, ty);
        x = tx; y = ty;
        prevQ = [x1, y1]; prevC = null;
        break;
      }
      case 'A': {
        const rot = (n[2] * Math.PI) / 180;
        const tx = c.rel ? x + n[5] : n[5];
        const ty = c.rel ? y + n[6] : n[6];
        arcToBeziers(P, x, y, tx, ty, Math.abs(n[0]), Math.abs(n[1]), rot, n[3] ? 1 : 0, n[4] ? 1 : 0);
        x = tx; y = ty;
        prevC = null; prevQ = null;
        break;
      }
      case 'Z': {
        P.closePath();
        x = sx; y = sy;
        prevC = null; prevQ = null;
        break;
      }
    }
  }
}

// 无 Path2D 环境兜底：把 d 的全部子路径直接描到 2D 上下文的当前路径上
// （调用方随后用 ctx.fill(rule) / ctx.clip(rule) 或单参版本消费当前路径）。
function tracePathToCtx(ctx, d) {
  if (!ctx || typeof d !== 'string' || d === '') return false;
  try {
    ctx.beginPath();
    replayTo(ctx, d);
    return true;
  } catch (e) {
    return false;
  }
}

// ==================== 构造策略探测（只探测一次） ====================
// 字符串 new Path2D(d) 已证不可用（构造不抛错但 ctx 拒收，见文件头）。
// 策略：ctx.canvas 节点上有 createPath2D 即优先（与微信对齐的官方用法）；
// 否则无参 new Path2D() + replay（官方示例形式，确定性最稳）。
// 能力是设备级 -> 第一次调用探测后全局固定（TMA 2d 画布与 web 一致，
// Path2D 与画布无关，全局一个 WeakMap 缓存即可）。
let _buildStrategy = null; // 'node' | 'replay'

function detectStrategy(canvas) {
  if (_buildStrategy) return _buildStrategy;
  _buildStrategy = (canvas && typeof canvas.createPath2D === 'function') ? 'node' : 'replay';
  return _buildStrategy;
}

// 按策略构造一个 Path2D；失败返回 null
function buildPath(canvas, d) {
  if (detectStrategy(canvas) === 'node') {
    try {
      const p = canvas.createPath2D(d);
      if (p) return p;
    } catch (e) { /* 尝试 replay */ }
  }
  try {
    if (typeof Path2D !== 'function') return null;
    const p = new Path2D(); // 无参构造（TMA 官方示例形式）
    replayTo(p, d);
    return p;
  } catch (e) {
    return null;
  }
}

// ==================== 对外接口（与微信版签名一致：(ctx, stroke)） ====================

const pathCache = new WeakMap();

/**
 * 取笔画的 Path2D（在 ctx 所属画布上构造；带缓存）。
 * 无 d / 构造失败返回 null（调用方走旧折线/多边形逻辑）。
 */
function getStrokePath(ctx, stroke) {
  if (!stroke || typeof stroke.d !== 'string' || stroke.d === '') return null;
  if (pathCache.has(stroke)) return pathCache.get(stroke);
  const canvas = (ctx && ctx.canvas) || (ctx && typeof ctx.createPath2D === 'function' ? ctx : null);
  const p = buildPath(canvas, stroke.d);
  pathCache.set(stroke, p);
  return p;
}

/**
 * 用 Path2D 填充（带 fillRule 挖洞）。返回 true = 已用 Path2D 填充；
 * false = 失败（调用方回退 points 多边形）。
 * 分级降级：两参 fill(path, fillRule) 若抛错则退回单参（按 nonzero 填充），
 * 再不行才算失败。
 */
function fillStrokePath(ctx, path, fillRule) {
  if (!path) return false;
  const rule = fillRule === 'evenodd' ? 'evenodd' : 'nonzero';
  try {
    try {
      ctx.fill(path, rule);
    } catch (e) {
      ctx.fill(path);
    }
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { getStrokePath, fillStrokePath, tracePathToCtx };

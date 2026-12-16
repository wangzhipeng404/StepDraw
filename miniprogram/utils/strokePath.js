// 一笔一笔 StepDraw - 原生 SVG 路径（新格式 d 属性），与 web 端 utils/canvas.ts 同口径。
//
// 新版转换器（convert_cocomaterial.py）的 stroke 同时带：
//  - points：折线采样（播放端做"生长"动画，肉眼平滑）
//  - d：原生 SVG path 指令（真实曲线，渲染/填充直接吃它）
//  - length：路径总长（转换器预计算，播放速度基准）
// 渲染优先级：d（真曲线）→ points（旧格式兼容，行为完全不变）。
//
// ★★ 真机踩坑记录（2026-12-16）★★
//   · Path2D 在微信真机上不可靠：离屏画布绑定节点时静默不绘制；页面可见画布上
//     用的 Path2D 同样会出现"当前 step 内已画完的笔画切到 Path2D 后消失、推进
//     下一步进 doneCache 才重新出现"的现象。ctx.stroke(path)/fill(path) 都不抛错，
//     调用方会误判成功跳过回退。
//   · 所以微信端不再使用 Path2D（getStrokePath 恒返回 null），统一走 tracePathToCtx：
//     把 d 指令回放到当前 ctx 路径再 stroke()/fill(rule)/clip(rule)，真曲线与
//     evenodd 挖洞都保留；d 不可用/解析失败时回退 points 折线。
//   · 本文件保留 getStrokePath/fillStrokePath/bindCanvas 旧接口仅为兼容调用方。
//
// 注意：生长动画（progress<1）不走 d —— 走 points 折线前缀，因为
// 播放速度/步长/墙图口径全部按 points 折线弧长走，d 拿不到逐点参数化，
// 且曲线弧长与折线弦长口径会错位（同 web 端 renderStroke 的取舍）。

/**
 * 把 2D 上下文与创建它的页面画布节点绑定（微信端 ctx.canvas 不是画布节点，
 * 上面没有 createPath2D，必须由调用方显式绑定节点）。
 * ★ 只对页面可见画布（#outlineCanvas 等）调用；离屏画布不要绑定，否则真机 Path2D 静默失效。
 */
function bindCanvas(ctx, canvas) {
  if (ctx && canvas) {
    try { ctx.__spCanvas = canvas; } catch (e) { /* ignore */ }
  }
  return ctx;
}

/**
 * 微信端禁用 Path2D：真机无论页面画布还是离屏画布都可能静默不绘制且不抛错。
 * 恒返回 null，让所有调用方走 tracePathToCtx/fillTracedPath/clipTracedPath → points 回退。
 */
function getStrokePath(ctx, stroke) {
  return null;
}

/**
 * 用 Path2D 填充（带 fillRule 挖洞）。返回 true = 已用 Path2D 填充；
 * false = 失败（调用方回退 trace/points）。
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

// 把已解析指令序列回放到 ctx/Path2D（维护当前点/起点/S/T 反射控制点）。
function replayCmds(P, cmds) {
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

// 解析结果按 stroke 对象缓存（WeakMap），逐帧重绘时只回放不重复 tokenize。
const cmdCache = new WeakMap();

function getCmds(dOrStroke) {
  if (dOrStroke && typeof dOrStroke === 'object') {
    const d = typeof dOrStroke.d === 'string' ? dOrStroke.d : '';
    if (!d) return null;
    let entry = cmdCache.get(dOrStroke);
    if (!entry || entry.d !== d) {
      entry = { d: d, cmds: parseCommands(d) };
      cmdCache.set(dOrStroke, entry);
    }
    return entry.cmds;
  }
  if (typeof dOrStroke !== 'string' || dOrStroke === '') return null;
  return parseCommands(dOrStroke);
}

/**
 * 把 d 的全部子路径描到 2D 上下文的当前路径上（beginPath + 指令回放）。
 * @param {Object} ctx 2d 上下文
 * @param {string|Object} dOrStroke d 字符串，或带 d 属性的 stroke（带解析缓存）
 * 返回 true = 已描到 ctx 当前路径（调用方随后 ctx.stroke()/fill(rule)/clip(rule)）。
 */
function tracePathToCtx(ctx, dOrStroke) {
  if (!ctx) return false;
  try {
    const cmds = getCmds(dOrStroke);
    if (!cmds || cmds.length === 0) return false;
    ctx.beginPath();
    replayCmds(ctx, cmds);
    return true;
  } catch (e) {
    return false;
  }
}

// 探测当前环境 ctx 路径上的 fill('evenodd') 是否真正生效（只探一次）。
// 离屏画布 drawImage 到主画布本身工作正常（旧版 points 渲染已验证），
// 用它 4x4 画两个嵌套方框按 evenodd 填充，中心 alpha 应为 0（挖洞）。
let _evenoddOk = null;
function evenoddCtxPathSupported() {
  if (_evenoddOk !== null) return _evenoddOk;
  try {
    if (typeof wx === 'undefined' || typeof wx.createOffscreenCanvas !== 'function') {
      _evenoddOk = true;
      return true;
    }
    const c = wx.createOffscreenCanvas({ type: '2d', width: 4, height: 4 });
    const g = c && c.getContext ? c.getContext('2d') : null;
    if (!g || typeof g.getImageData !== 'function') {
      _evenoddOk = true;
      return true;
    }
    g.fillStyle = '#000000';
    g.beginPath();
    g.moveTo(0, 0); g.lineTo(4, 0); g.lineTo(4, 4); g.lineTo(0, 4); g.closePath();
    g.moveTo(1, 1); g.lineTo(3, 1); g.lineTo(3, 3); g.lineTo(1, 3); g.closePath();
    try {
      g.fill('evenodd');
    } catch (e) {
      _evenoddOk = false;
      return false;
    }
    const px = g.getImageData(2, 2, 1, 1).data;
    _evenoddOk = !(px && px[3] >= 128);
  } catch (e) {
    _evenoddOk = true;
  }
  return _evenoddOk;
}

/**
 * 用 d 回放当前路径 + fillRule 填充（不依赖 Path2D）。返回 true = 成功填充；
 * false = 不支持/失败（调用方回退 points 多边形）。
 * 注意：调用方需先设置好 ctx.fillStyle / globalAlpha 再调用。
 */
function fillTracedPath(ctx, dOrStroke, fillRule) {
  const rule = fillRule === 'evenodd' ? 'evenodd' : 'nonzero';
  if (rule === 'evenodd' && !evenoddCtxPathSupported()) return false;
  if (!tracePathToCtx(ctx, dOrStroke)) return false;
  try {
    if (rule === 'evenodd') {
      ctx.fill('evenodd');
    } else {
      try { ctx.fill('nonzero'); } catch (e) { ctx.fill(); }
    }
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 用 d 回放当前路径 + fillRule 裁剪（不依赖 Path2D）。返回 true = 已裁剪；
 * false = 不支持/失败（调用方回退 points 多边形裁剪）。
 */
function clipTracedPath(ctx, dOrStroke, fillRule) {
  const rule = fillRule === 'evenodd' ? 'evenodd' : 'nonzero';
  if (rule === 'evenodd' && !evenoddCtxPathSupported()) return false;
  if (!tracePathToCtx(ctx, dOrStroke)) return false;
  try {
    if (rule === 'evenodd') {
      ctx.clip('evenodd');
    } else {
      try { ctx.clip('nonzero'); } catch (e) { ctx.clip(); }
    }
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = {
  getStrokePath,
  fillStrokePath,
  bindCanvas,
  tracePathToCtx,
  fillTracedPath,
  clipTracedPath
};

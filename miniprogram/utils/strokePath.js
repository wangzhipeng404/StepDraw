// 一笔一笔 StepDraw - 原生 SVG 路径（新格式 d 属性），与 web 端 utils/canvas.ts 同口径。
//
// 新版转换器（convert_cocomaterial.py）的 stroke 同时带：
//  - points：折线采样（播放端做"生长"动画，肉眼平滑）
//  - d：原生 SVG path 指令（真实曲线，渲染/填充直接吃它）
//  - length：路径总长（转换器预计算，播放速度基准）
// 渲染优先级：d（真曲线）→ points（旧格式兼容，行为完全不变）。
//
// ★★ 小程序 Path2D 的正确用法（本次修复的根因）★★
//   1) 必须用【画布节点】的 canvas.createPath2D(d)（基础库 2.11.0+）创建，
//      不能用 new Path2D(d)（那是 web 写法，小程序端解析不出路径 -> stroke 画不出东西）。
//   2) Path2D 与创建它的【画布节点绑定】：主画布 / doneCache / outlineCache /
//      墙图 / 探针 是不同的画布，共用同一个 Path2D 会"换到别的画布上画不出来"，
//      表现为详情页/放映"每画一笔之前的都丢失"（doneCache 里已完成线条画不出来）。
//      所以缓存必须【按画布节点隔离】：每个节点各自一套（挂在 node.__spCache，
//      WeakMap 以 stroke 为键）。离屏画布每次重建都是新节点 -> 自动重解析（重建本就低频）；
//      主画布常驻 -> 热路径命中缓存。
//
//   从 2d 上下文反查所属节点：标准 2D 上下文的 .canvas 属性（小程序 2D 与 web 一致）。
//   拿不到节点或方法时返回 null -> 调用方回退 points 旧逻辑（安全降级，不崩）。
//
// 注意：生长动画（progress<1）不走 Path2D —— 走 points 折线前缀，因为
// 播放速度/步长/墙图口径全部按 points 折线弧长走，Path2D 拿不到逐点参数化，
// 且曲线弧长与折线弦长口径会错位（同 web 端 renderStroke 的取舍）。

/**
 * 把 2D 上下文与创建它的真实画布节点绑定（微信端 ctx.canvas 不是画布节点，
 * 上面没有 createPath2D，必须由调用方显式绑定节点）。
 */
function bindCanvas(ctx, canvas) {
  if (ctx && canvas) {
    try { ctx.__spCanvas = canvas; } catch (e) { /* ignore */ }
  }
  return ctx;
}

/**
 * 取笔画的 Path2D（在 ctx 所属画布上），无 d / 拿不到节点 / 解析失败返回 null（走旧折线逻辑）。
 * @param {Object} ctx 2d 上下文（优先用 bindCanvas 绑定的节点，其次尝试 .canvas / ctx 自身）
 * @param {Object} stroke 笔画（需有 d 字符串）
 */
function getStrokePath(ctx, stroke) {
  if (!stroke || typeof stroke.d !== 'string' || stroke.d === '') return null;

  let node = null;
  if (ctx) {
    if (ctx.__spCanvas && typeof ctx.__spCanvas.createPath2D === 'function') node = ctx.__spCanvas;
    else if (ctx.canvas && typeof ctx.canvas.createPath2D === 'function') node = ctx.canvas;
    else if (typeof ctx.createPath2D === 'function') node = ctx;
  }
  if (!node) return null;

  // 按画布节点隔离缓存（每个节点一套 Path2D，WeakMap 以 stroke 为键）
  let cache = node.__spCache;
  if (!cache) {
    cache = new WeakMap();
    node.__spCache = cache;
  }
  if (cache.has(stroke)) return cache.get(stroke);

  let p = null;
  try {
    p = node.createPath2D(stroke.d);
  } catch (e) {
    p = null;
  }
  cache.set(stroke, p);
  return p;
}

/**
 * 用 Path2D 填充（带 fillRule 挖洞）。返回 true = 已用 Path2D 填充；
 * false = 失败（调用方回退 points 多边形）。
 * 分级降级：官方示例只展示了单参 ctx.fill(path)，两参 fill(path, fillRule)
 * 在个别基础库若抛错则退回单参（按 nonzero 填充），再不行才算失败。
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

module.exports = { getStrokePath, fillStrokePath, bindCanvas };

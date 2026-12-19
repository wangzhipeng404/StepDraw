// 计算两点之间的距离
function distance(p1, p2) {
  const dx = p2[0] - p1[0];
  const dy = p2[1] - p1[1];
  return Math.sqrt(dx * dx + dy * dy);
}

// 计算一个笔画的总长度
function getStrokeLength(stroke) {
  const points = (stroke && stroke.points) || [];
  if (points.length < 2) return 0;

  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += distance(points[i - 1], points[i]);
  }
  return length;
}

// 填色步骤（涂色本数据）：width===0 且 fill 为具体颜色（"none" 是字符串、不是颜色），
// points 是封闭多边形（首尾点相同）。播放时按多边形填色、不描边，按高度折算过渡
// 时长（与 web 端 isPatternFillStroke / fillFadeSeconds 一致）。
function isPatternFillStroke(stroke) {
  if (!stroke) return false;
  if (stroke.type === 'fill') return true;
  return stroke.width === 0
    && typeof stroke.fill === 'string'
    && stroke.fill !== 'none';
}

// 擦除笔画（分步教程"画了又擦"的辅助线）：type==='erase'，只带 targetId（指向被擦线的
// 唯一 id）与 targetStep（被擦线首现步号），本身无 points/几何，不直接画到画布。
function isEraseStroke(stroke) {
  return !!(stroke && stroke.type === 'erase');
}

// 截至 currentStep（含）为止已触发的擦除目标 id 集合：遍历步骤 0..currentStep 的 erase
// 笔画，把其 targetId 收进 Set。被擦的线在各步的渲染处按 id 命中即跳过。
function collectErasedIds(drawing, currentStep) {
  const set = new Set();
  const last = Math.min(currentStep, drawing.steps.length - 1);
  for (let i = 0; i <= last; i++) {
    const step = drawing.steps[i];
    if (!step) continue;
    for (const s of step.strokes) {
      if (isEraseStroke(s) && s.targetId) set.add(s.targetId);
    }
  }
  return set;
}

// 一个笔画的静态播放时长长度：填色记 0（其过渡时长动态、依赖 baseSpeed，走
// getFillPlayLength/getStepLength），普通笔画 = 弧长（新格式优先用转换器预计算的
// d 总长 stroke.length，曲线弧长比折线弦长更接近真实手感；缺省回退 points 折线弧长）。
// 与 web 端 getStrokePlayLength 一致。
function getStrokePlayLength(stroke) {
  if (isEraseStroke(stroke) || isPatternFillStroke(stroke)) return 0;
  if (typeof stroke.length === 'number' && stroke.length > 0) return stroke.length;
  return getStrokeLength(stroke);
}

// 计算一个步骤的总播放长度 = 线条弧长 + 填色过渡时长（每条 = fillFadeSeconds*baseSpeed）。
// 播放推进/步长/进度映射统一用这个（含填色时长）；baseSpeed 仅由线条弧长决定。
function getStepLength(strokes, baseSpeed) {
  if (!strokes) return 0;
  let total = 0;
  for (let i = 0; i < strokes.length; i++) {
    const s = strokes[i];
    total += isPatternFillStroke(s) ? getFillPlayLength(s, baseSpeed) : getStrokePlayLength(s);
  }
  return total;
}

// 画一个填色步骤：viewBox 坐标系，调用方已 apply 变换。
// 新格式优先用 d 走 Path2D（真曲线 + fillRule 正确挖洞），旧格式走 points 多边形。
// 整块填充、不描边（与 web 端 renderPatternFillStroke 一致）。
// 注意：不碰 globalAlpha——半透明度由 renderPatternFillStrokeWithOpacity 统一设置。
function renderPatternFillStroke(ctx, stroke) {
  const color = stroke.fill || stroke.color;
  if (!color || color === 'none') return;
  ctx.fillStyle = color;
  let path = null;
  try { path = getStrokePath(ctx, stroke); } catch (e) { path = null; }
  if (path) {
    try { if (fillStrokePath(ctx, path, stroke.fillRule)) return; } catch (e) { /* 继续降级 */ }
  }
  // Path2D 不可用（离屏画布 / 个别基础库）：把 d 回放到当前路径按 fillRule 填充，保留 evenodd 挖洞
  if (typeof stroke.d === 'string' && stroke.d) {
    try { if (fillTracedPath(ctx, stroke, stroke.fillRule)) return; } catch (e) { /* 回退 points */ }
  }
  if (!Array.isArray(stroke.points) || stroke.points.length < 3) return;
  ctx.beginPath();
  ctx.moveTo(stroke.points[0][0], stroke.points[0][1]);
  for (let i = 1; i < stroke.points.length; i++) {
    ctx.lineTo(stroke.points[i][0], stroke.points[i][1]);
  }
  ctx.closePath();
  ctx.fill();
}

// 填色笔画的播放/引导渲染入口：应用新格式的 stroke.opacity（半透明图层叠加）
// 后调 renderPatternFillStroke，再恢复。所有播放端调用统一走这里（与 web 端一致）。
function renderPatternFillStrokeWithOpacity(ctx, stroke) {
  const opacity = typeof stroke.opacity === 'number' ? stroke.opacity : 1;
  ctx.save();
  if (opacity < 1) ctx.globalAlpha *= opacity;
  renderPatternFillStroke(ctx, stroke);
  ctx.restore();
}

// ---- 填色过渡动画（与 show 页 _fillPattern / _fillPatternSweep、web 端同口径）----

// hex 颜色 → [r,g,b]；非 hex 返回 null（供扫光遮罩构造同色透明端）。
function hexToRgb(color) {
  const c = String(color).trim();
  if (c[0] !== '#') return null;
  let h = c.slice(1);
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (h.length !== 6) return null;
  const n = parseInt(h, 16);
  if (Number.isNaN(n)) return null;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// 填色过渡秒数：按色块包围盒高度线性折算（扫光前沿恒定 8 viewBox 单位/秒，限幅 0.15~1.5）。
const FILL_FADE_SPEED = 8;
const FILL_FADE_MIN = 0.15;
const FILL_FADE_MAX = 1.5;
function fillFadeSeconds(stroke) {
  const pts = Array.isArray(stroke.points) ? stroke.points : null;
  let h = 0;
  if (pts && pts.length >= 2) {
    let minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      if (pts[i][1] < minY) minY = pts[i][1];
      if (pts[i][1] > maxY) maxY = pts[i][1];
    }
    h = Math.max(0, maxY - minY);
  }
  const s = h / FILL_FADE_SPEED;
  return Math.max(FILL_FADE_MIN, Math.min(FILL_FADE_MAX, s));
}

// 填色笔画的播放长度（单位同线条弧长）= 过渡秒数 × 基础速度。
function getFillPlayLength(stroke, baseSpeed) {
  if (!isPatternFillStroke(stroke)) return 0;
  return fillFadeSeconds(stroke) * (baseSpeed || config.MIN_BASE_PLAY_SPEED);
}

// 淡入式填色：p<1 时整体透明度按 p 由浅到深（progress=1 即整块）。
function renderPatternFillStrokeWithProgress(ctx, stroke, progress) {
  const color = stroke.fill || stroke.color;
  if (!color || color === 'none') return;
  const p = typeof progress === 'number' ? progress : 1;
  if (p <= 0) return;
  const op = typeof stroke.opacity === 'number' ? stroke.opacity : 1;
  ctx.save();
  ctx.globalAlpha *= op;
  if (p < 1) ctx.globalAlpha *= p; // 淡入
  ctx.fillStyle = color;
  let path = null;
  try { path = getStrokePath(ctx, stroke); } catch (e) { path = null; }
  let done = false;
  if (path) {
    try { done = fillStrokePath(ctx, path, stroke.fillRule); } catch (e) { done = false; }
  }
  if (!done && typeof stroke.d === 'string' && stroke.d) {
    try { done = fillTracedPath(ctx, stroke, stroke.fillRule); } catch (e) { done = false; }
  }
  if (!done) {
    const pts = stroke.points || [];
    if (pts.length >= 3) {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.restore();
}

// 扫光式填色：p<1 时 clip 到填充路径，在包围盒上画自上而下软边竖向渐变作 alpha 遮罩，
// 让不透明区从顶部向下扫入；p=1 走整块。非 hex/无 points 时回退淡入式。
function renderPatternFillStrokeWithSweep(ctx, stroke, progress) {
  const p = typeof progress === 'number' ? progress : 1;
  if (p >= 1) { renderPatternFillStrokeWithProgress(ctx, stroke, 1); return; }
  if (p <= 0) return;
  const color = stroke.fill || stroke.color;
  if (!color || color === 'none') return;
  const pts = stroke.points || [];
  const rgb = hexToRgb(color);
  if (pts.length < 2 || !rgb) { renderPatternFillStrokeWithProgress(ctx, stroke, p); return; }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    if (pts[i][0] < minX) minX = pts[i][0];
    if (pts[i][0] > maxX) maxX = pts[i][0];
    if (pts[i][1] < minY) minY = pts[i][1];
    if (pts[i][1] > maxY) maxY = pts[i][1];
  }
  const top = minY, height = Math.max(1, maxY - minY);
  const front = top + p * height;
  const band = Math.max(1, height * 0.6);
  const op = typeof stroke.opacity === 'number' ? stroke.opacity : 1;
  const r = rgb[0], g = rgb[1], b = rgb[2];
  ctx.save();
  ctx.globalAlpha = op;
  let path = null;
  try { path = getStrokePath(ctx, stroke); } catch (e) { path = null; }
  const rule = stroke.fillRule === 'evenodd' ? 'evenodd' : 'nonzero';
  ctx.save();
  let clipped = false;
  if (path) {
    try { ctx.clip(path, rule); clipped = true; } catch (e) { clipped = false; }
  }
  if (!clipped && typeof stroke.d === 'string' && stroke.d) {
    try { clipped = clipTracedPath(ctx, stroke, stroke.fillRule); } catch (e) { clipped = false; }
  }
  if (!clipped) {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.clip();
  }
  let grad = null;
  try { grad = ctx.createLinearGradient(0, front - band, 0, front); } catch (e) { grad = null; }
  if (!grad) { ctx.restore(); ctx.restore(); renderPatternFillStrokeWithProgress(ctx, stroke, p); return; }
  grad.addColorStop(0, 'rgba(' + r + ',' + g + ',' + b + ',1)');
  grad.addColorStop(1, 'rgba(' + r + ',' + g + ',' + b + ',0)');
  ctx.fillStyle = grad;
  ctx.fillRect(minX - 1, top - 1, (maxX - minX) + 2, height + 2);
  ctx.restore();
  ctx.restore();
}

// 颜色加透明度：#RRGGBB 或 #RRGGBBAA -> rgba() 字符串。
// 不能直接 hex + '00' 拼透明度 —— 自定义 8 位色拼完是 10 位，addColorStop 会抛错。
function withAlpha(hex, alpha) {
  let r, g, b;
  if (hex && hex.length === 9) {
    r = parseInt(hex.slice(1, 3), 16);
    g = parseInt(hex.slice(3, 5), 16);
    b = parseInt(hex.slice(5, 7), 16);
  } else if (hex && hex.length === 7) {
    r = parseInt(hex.slice(1, 3), 16);
    g = parseInt(hex.slice(3, 5), 16);
    b = parseInt(hex.slice(5, 7), 16);
  } else {
    return hex; // 无法解析的原样返回（调用方用标准 hex 时不会走到这）
  }
  return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
}

// 一笔一笔 StepDraw - 小程序详情页
const config = require('../../config');
const { floodFill, isPointInMask, tintMask, lassoFill } = require('../../utils/fill');
const { convertImage } = require('../../utils/imageConvert');
const { getStrokePath, fillStrokePath, bindCanvas, tracePathToCtx, fillTracedPath, clipTracedPath } = require('../../utils/strokePath');
const { request } = require('../../utils/request');

Page({
  data: {
    drawing: null,
    currentStep: 0,
    progress: 0,
    playing: false,
    speed: 1,
    speedIndex: 2, // 与 speed=1 在 config.PLAY_SPEED_STEPS 中的下标对齐（1 在 12 档里是下标 2）
    speedText: '1',
    loopCurrentStep: false, // 单步循环：播放只覆盖当前步骤，播完停在该步末尾
    showOutline: true,
    // 是否播放填色步骤（涂色本数据里 width:0 的封闭多边形）。默认开启：
    // 开启时按多边形整块填色（到达即整块出现）；关闭时填色步骤整步跳过（不占时长、不出现）。
    playFills: true,
    totalSteps: 0,
    globalProgress: 0,
    canvasW: 0,
    canvasH: 0,
    // 绘图模式相关
    strokeColor: '#000000',
    strokeWidth: 4,
    strokeType: 'pen', // pen, pencil, marker, brush
    strokeTypes: [
      { key: 'pen', name: '钢笔', icon: '/images/fountain_pen.png', iconActive: '/images/fountain_active.png' },
      { key: 'pencil', name: '铅笔', icon: '/images/pencil.png', iconActive: '/images/pencil_active.png' },
      { key: 'marker', name: '马克笔', icon: '/images/markpen.png', iconActive: '/images/mark_pen_active.png' },
      { key: 'brush', name: '毛笔', icon: '/images/ink_brush.png', iconActive: '/images/ink_brush_active.png' },
      { key: 'fill', name: '填充', icon: '/images/bucket.png', iconActive: '/images/bucket_active.png' },
      { key: 'lassofill', name: '套索填充', icon: '/images/scope.png', iconActive: '/images/scope_active.png' },
      { key: 'eraser', name: '橡皮擦', icon: '/images/erayz.png', iconActive: '/images/erayz_active.png' },
      { key: 'colorpick', name: '取色器', icon: '/images/color-picker.png', iconActive: '/images/color-picker_active.png' }
    ],
    // 绘制模式：进入页面即处于绘制模式（点右上角切换按钮可退到缩放/移动）
    drawingMode: true,
    colorOptions: ['#E53935', '#1E88E5', '#43A047', '#FB8C00', '#8E24AA', '#000000', '#FFFFFF'],
    // 自定义颜色弹层
    showColorPicker: false,
    isCustomColor: false, // 当前颜色是否为自定义（不在预设色板中）
    // 自定义画笔粗细（滑动条）
    isCustomWidth: false, // 当前粗细是否为自定义（不在预设档位中）
    // 预设档位精简（精确值用 popover 里的滑动条调），减少默认选项
    presetWidths: [2, 6, 12, 24],
    minWidth: 1,
    maxWidth: 40,
    // 填充失败提示（不封闭等），画布上轻量显示，自动消失
    fillHint: '',
    // ==== 顶部工具（明牌类别行 + popover 直达）====
    // 类别行（播放栏上方）：轮廓 / 笔 / 颜色 / 粗细 / 更多
    //   轮廓 => 直接开关；笔/颜色/粗细/更多 => 弹出对应 popover（颜色=预设色板+自定义入口，粗细=预设档+滑动条）
    menuAnchorRect: null, // 触发按钮的 { left, top, width, height }，点按钮时实测，popover 据此定位
    menuOpen: false,
    menuRing: '', // 当前 popover：'' | 'color' | 'brush' | 'width' | 'more'
    menuRingItems: [],
    menuSlider: null, // 仅"粗细"环传入滑动条 { min, max, step, value, unit }
    categories: [], // 类别行图标（实时反映当前轮廓/画笔/颜色/粗细）
    converting: false // 图片转线稿：转换中（loading），期间入口按钮不可再点
  },

  // ========== 三层画布 ==========
  // 底层 outlineCanvas：JSON 图案数据（轮廓底图 + 已完成步骤 + 当前动画步骤）
  // 中层 historyCanvas：用户已完成的笔画（增量绘制，仅撤销/清除时重建）
  // 顶层 brushCanvas：当前正在绘制的笔画（每帧重画，但只有一笔）
  // 只有导出时才会把三层合并
  outlineCanvas: null,
  outlineCtx: null,
  historyCanvas: null,
  historyCtx: null,
  brushCanvas: null,
  brushCtx: null,
  canvasesReady: false,
  canvasRect: null, // 存储 Canvas 位置信息

  // 离屏缓存：轮廓底图（灰色全图案）、用户填充（图案线之下）、已完成步骤、用户笔画（图案线之上）
  outlineCache: null,
  fillCache: null,
  doneCache: null,
  strokeCache: null,

  // 用户操作放在实例上，避免每次触摸都走 setData 序列化。
  // 笔画与填充按时间序混排（{kind:'stroke',stroke} | {kind:'fill',fill}），撤销/清除按序弹出。
  userActions: [],
  currentStroke: null,

  onLoad(options) {
    // 分享链接的 query 会按 / 截断路径，所以分享时对 id 做了 encodeURIComponent，这里先解码
    const drawingId = options.id ? decodeURIComponent(options.id) : '';
    this.drawingId = drawingId; // 保存 drawingId 用于分享
    this.loadDrawing(drawingId);
    // 画布尺寸不在这里计算：onReady 按容器实际可用区域测量（自适应旋转/分屏）
  },

  // 屏幕尺寸变化（旋转、iPad 分屏）：重新测量容器并重建画布与缓存
  onResize() {
    if (!this.canvasesReady) return; // 首次初始化完成前交给 onReady 处理
    if (this._resizeTimer) clearTimeout(this._resizeTimer);
    this._resizeTimer = setTimeout(() => this._relayoutCanvas(), 150);
  },

  // 画布铺满剩余空间（矩形）：宽 = 屏幕宽，高 = 容器高 —— 整块都是可手绘区域。
  // 图案本身限制在"以屏幕宽为边长的正方形"内居中（见 getTransform），正方形之外的
  // 上下留白同样可以画（同 web DrawingStudio：canvas 填满整块、图案居中留边）。
  // 与 show 页同一口径，保证放映回放时用户笔画/填充（按画布像素坐标存储）严格对齐。
  // 画布 backing store 直接设成我们算出的尺寸（不读回节点 size）——读回依赖 60ms 内的
  // 重排完成，时序脆弱；自己设值则确定。
  _relayoutCanvas() {
    const sys = wx.getSystemInfoSync();
    const q = wx.createSelectorQuery().in(this);
    q.select('#canvasWrapper').boundingClientRect().exec((res) => {
      const wrap = res && res[0];
      if (!wrap) return;
      const w = Math.max(80, Math.floor(sys.windowWidth));
      const h = Math.max(80, Math.floor(wrap.height));
      // 尺寸没变就不用重建（旋转后可能回到原尺寸）。
      // 环的锚点不在这设：圆心 = 被点中的类别按钮中心（见 onCategoryTap 测量）。
      if (w === this._lastCanvasW && h === this._lastCanvasH && this.canvasesReady) {
        return;
      }
      this.setData({
        canvasW: w,
        canvasH: h
      });

      // 等 stack 按新尺寸布局完成后再取节点
      setTimeout(() => {
        const query = wx.createSelectorQuery().in(this);
        query.select('#outlineCanvas').fields({ node: true });
        query.select('#historyCanvas').fields({ node: true });
        query.select('#brushCanvas').fields({ node: true });
        query.exec((r2) => {
          if (!r2 || !r2[0] || !r2[0].node) return;

          // 三层画布 backing store 统一设为 w×h（CSS 像素，无需乘 devicePixelRatio）
          const setup = (node) => {
            node.width = w;
            node.height = h;
            return bindCanvas(node.getContext('2d'), node);
          };

          this.outlineCanvas = r2[0].node;
          this.outlineCtx = setup(this.outlineCanvas);
          if (r2[1] && r2[1].node) {
            this.historyCanvas = r2[1].node;
            this.historyCtx = setup(this.historyCanvas);
          }
          if (r2[2] && r2[2].node) {
            this.brushCanvas = r2[2].node;
            this.brushCtx = setup(this.brushCanvas);
          }
          this.canvasWidth = w;
          this.canvasHeight = h;
          this._lastCanvasW = w;
          this._lastCanvasH = h;
          // 兼容旧导出逻辑
          this.canvasContext = this.outlineCtx;
          this.canvas = this.outlineCanvas;

          // 尺寸变化后旧离屏缓存不可用，全部作废、按需重建
          this.outlineCache = null;
          this.fillCache = null;
          this.doneCache = null;
          this.strokeCache = null;
          this._doneKey = null;
          this._outlineKey = undefined;
          this._actionCount = -1;
          this._fillTintCache = {};
          // 视图变换复位
          this.viewScale = 1;
          this.viewTx = 0;
          this.viewTy = 0;

          const rq = wx.createSelectorQuery().in(this);
          rq.select('#outlineCanvas').boundingClientRect().exec((rr) => {
            if (rr && rr[0]) {
              this.canvasRect = { left: rr[0].left, top: rr[0].top };
            }
            this.canvasesReady = true;
            if (this.data.drawing) {
              this.drawOutlineLayer();
              this.drawHistoryLayer();
              this.drawBrushLayer();
            }
          });
        });
      }, 60);
    });
  },

  onReady() {
    // 类别行初始图标
    this.setData({ categories: this._buildCategories() });
    // 手势状态初始值（实例上保存，避免每帧 setData）
    this._panLastX = 0;
    this._panLastY = 0;
    this._pinchLastDist = 0;
    // 绘制模式双指缩放/平移：手势起始状态（距离/中点/视图），见 onTouchStart 的 pinchpan 分支
    this._pinchStartDist = 0;
    this._pinchStartMidX = 0;
    this._pinchStartMidY = 0;
    this._pinchStartView = null;

    // 画布自适应初始化：按容器实际大小测量并初始化三层 Canvas
    // （loading 的图案数据可能后于画布就绪到达，_relayoutCanvas 内会按需补画）
    this._relayoutCanvas();
  },

  async loadDrawing(id) {
    wx.showLoading();
    try {
      // id 形如 "group/cat/xxx" 或 "linedrawer/xxx"，直接整段拼 URL 即可
      // utils/request 已带失败重试，最多 5 次
      const drawing = await request(config.getDrawingUrl(id));
      wx.hideLoading();
      this.setData({
        drawing,
        totalSteps: drawing.steps.length,
        globalProgress: 0
      }, () => {
        // 如果 Canvas 已初始化，立即绘制
        if (this.canvasesReady) {
          this.drawOutlineLayer();
        }
      });

      // 设置导航栏标题为当前图案名称
      wx.setNavigationBarTitle({
        title: drawing.name || '图案详情'
      });
    } catch (err) {
      wx.hideLoading();
      console.error('加载图案失败:', err);
      wx.showToast({ title: '加载失败', icon: 'none' });
    }
  },

  // 图转涂色本：选一张图 -> worker 里颜色量化 + 轮廓提取（线稿/彩色自动分流）-> 设为当前图案（内存态，替换当前画面）。
  // 计算在 worker 线程执行，先显示 loading 再算，避免"点了没反应直接卡住"，也不阻塞主线程。
  // 与原图案不同：这是本地转换结果，不进服务端，也不改动 this.drawingId（分享仍指向原图案）。
  onImageToLineart() {
    // 仅开发版允许选图上传；体验版/正式版直接拦截（入口本身也已隐藏）
    if (!config.isDevelopVersion()) return;
    if (this.data.converting) return;
    wx.chooseImage({
      count: 1,
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const src = res.tempFilePaths && res.tempFilePaths[0];
        if (!src) return;
        this._runImageToLineart(src);
      },
      fail: () => { /* 用户取消，忽略 */ }
    });
  },

  // 解码选中的图 -> worker 里做颜色量化 + 轮廓提取（线稿/彩色自动分流）-> 设为当前图案。
  // 计算在 worker 线程执行，loading 全程可见，不阻塞主线程。
  _runImageToLineart(src) {
    this.setData({ converting: true });
    wx.showLoading({ title: '图片转换中...', mask: true });
    wx.getImageInfo({
      src,
      success: (info) => {
        // 1) 按最长边 <= 1024 缩放到离屏画布（小图会上采样到工作分辨率）
        const MAX = 1024;
        let w = info.width, h = info.height;
        const scale = Math.min(MAX / w, MAX / h);
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
        // 抖音/微信 2d 离屏画布的 options 宽高不保证生效，创建后显式再赋一次
        // 位图尺寸（与抖音侧一致），确保 getImageData 拿到的是目标分辨率。
        const canvas = wx.createOffscreenCanvas({ type: '2d', width: w, height: h });
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        const img = canvas.createImage();
        // 先挂 onload/onerror 再赋 src：本地临时图可能极快/同步触发 onload，
        // 若先赋 src 会错过事件（与抖音侧写法保持一致）。
        img.onload = () => {
          try {
            // 透明区域铺白：与 web/Python 的 alpha_composite 白底一致，避免透明像素被当成黑色线条
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            const imageData = ctx.getImageData(0, 0, w, h);
            // 传显式拷贝的 Uint8ClampedArray（不传 canvas 的共享底层 .buffer，
            // 避免引擎复用/清零底层 buffer）；主线程兜底与 worker 都基于这份拷贝。
            this._runImageConvert(new Uint8ClampedArray(imageData.data), w, h, info.path);
          } catch (err) {
            wx.hideLoading();
            this.setData({ converting: false });
            console.error('图片转换失败:', err);
            wx.showToast({ title: '图片转换失败，请换一张图试试', icon: 'none' });
          }
        };
        img.onerror = (err) => {
          wx.hideLoading();
          this.setData({ converting: false });
          console.error('图片解码失败:', err);
          wx.showToast({ title: '图片读取失败，请换一张图试试', icon: 'none' });
        };
        img.src = info.path;
      },
      fail: (err) => {
        wx.hideLoading();
        this.setData({ converting: false });
        console.error('读取图片信息失败:', err);
        wx.showToast({ title: '图片读取失败', icon: 'none' });
      }
    });
  },

  // 把像素交给 worker 转换（worker 线程计算，不阻塞主线程）。
  _runImageConvert(buffer, w, h, srcName) {
    convertImage(buffer, w, h).then((res) => {
      wx.hideLoading();
      const hasStrokes = res.steps.some(s => s.strokes.length > 0);
      if (!hasStrokes) {
        this.setData({ converting: false });
        wx.showModal({
          title: '图片转换',
          content: '没能从图片里提取到有效区域，换一张主体清晰、对比明显的图片试试',
          showCancel: false
        });
        return;
      }
      const drawing = {
        id: 'image-' + Date.now(),
        name: (srcName || '图片转换').replace(/\.[^.]+$/, '').split('/').pop() || '图片转换',
        tags: [],
        difficulty: res.difficulty || 1,
        viewBox: res.viewBox,
        steps: res.steps
      };
      this.applyConvertedDrawing(drawing);
      this.setData({ converting: false });
      wx.showToast({ title: '已转为涂色本', icon: 'success' });
    }).catch((err) => {
      wx.hideLoading();
      this.setData({ converting: false });
      console.error('图片转换失败:', err);
      wx.showToast({ title: (err && err.message) || '图片转换失败，请换一张图试试', icon: 'none' });
    });
  },

  // 把转换得到的 Drawing 设为当前图案（内存态）：换 drawing、停播放、清空用户内容与缓存、
  // 复位视图/步骤/进度。强制作废所有离屏缓存（缓存键不含 drawing 身份，须手动失效）。
  applyConvertedDrawing(drawing) {
    // 停止播放（若有）
    if (this.playTimer) { clearInterval(this.playTimer); this.playTimer = null; }
    // 清空用户绘制与撤销栈
    this.userActions = [];
    this._undoStack = [];
    this.currentStroke = null;
    this._lassoPoints = [];
    // 强制作废离屏缓存：outlineCache 只在 showOutline 变化时失效，换图后须重建
    this.outlineCache = null;
    this._outlineKey = null;
    this.doneCache = null;
    this._doneKey = null;
    this.fillCache = null;
    this.strokeCache = null;
    this._actionCount = -1;
    // 复位视图/播放状态
    this.viewScale = 1;
    this.viewTx = 0;
    this.viewTy = 0;
    this._currentTouchMode = null;
    this.setData({
      drawing,
      totalSteps: drawing.steps.length,
      currentStep: 0,
      progress: 0,
      playing: false,
      globalProgress: 0
    }, () => {
      if (this.canvasesReady) {
        this.drawOutlineLayer();
        this.drawHistoryLayer();
        this.drawBrushLayer();
      }
    });
    wx.setNavigationBarTitle({ title: drawing.name || '图片转换' });
    this.invalidateShareCover();
  },

  // 获取画布变换矩阵（viewBox -> 画布 CSS 像素）。
  // 图案限制在"以屏幕宽为边长的正方形"内：正方形边长 = min(画布宽, 画布高)
  // （竖屏即屏幕宽），居中放在画布中心 —— 正方形之外的上下留白也能画。
  // 与 show 页同一公式，放映回放时图案与用户内容位置严格一致。
  getTransform() {
    const width = this.canvasWidth;
    const height = this.canvasHeight;
    const { viewBox } = this.data.drawing;

    const square = Math.min(width, height);
    const patternWidth = viewBox[2] - viewBox[0];
    const patternHeight = viewBox[3] - viewBox[1];
    const scale = Math.min(square / patternWidth, square / patternHeight);
    // 正方形相对画布中心居中（竖屏正方形占满全宽，横向偏移为 0）
    const squareLeft = (width - square) / 2;
    const squareTop = (height - square) / 2;
    const offsetX = squareLeft + (square - patternWidth * scale) / 2 - viewBox[0] * scale;
    const offsetY = squareTop + (square - patternHeight * scale) / 2 - viewBox[1] * scale;
    return { scale, offsetX, offsetY };
  },

  // 创建离屏画布
  createLayer() {
    return wx.createOffscreenCanvas({
      type: '2d',
      width: this.canvasWidth,
      height: this.canvasHeight
    });
  },

  // 重建已完成步骤的离屏缓存（只在步骤切换时调用）
  rebuildDoneCache() {
    if (!this.outlineCtx) return;
    const { drawing, currentStep, playFills } = this.data;
    const { scale, offsetX, offsetY } = this.getTransform();

    const cache = this.createLayer();
    const ctx = cache.getContext('2d');
    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);
    const erased = collectErasedIds(drawing, currentStep);
    for (let i = 0; i < currentStep; i++) {
      const step = drawing.steps[i];
      if (!step) continue;
      for (const stroke of step.strokes) {
        if (isEraseStroke(stroke)) continue;
        if (stroke.id && erased.has(stroke.id)) continue;
        // 填色步骤：playFills 关时整步跳过；开时整块填色（垫在黑线之下，涂色本效果）
        if (isPatternFillStroke(stroke)) {
          if (playFills) renderPatternFillStrokeWithOpacity(ctx, stroke);
          continue;
        }
        this.drawStroke(ctx, stroke, 1, '#000', false, scale);
      }
    }
    ctx.restore();
    this.doneCache = cache;
  },

  // 重建轮廓底图的离屏缓存（切换轮廓显隐时调用）
  rebuildOutlineCache() {
    if (!this.outlineCtx) return;
    const { drawing, showOutline, playFills } = this.data;
    if (!showOutline) {
      this.outlineCache = null;
      return;
    }
    const { scale, offsetX, offsetY } = this.getTransform();

    const cache = this.createLayer();
    const ctx = cache.getContext('2d');
    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);
    ctx.globalAlpha = 0.15;
    const erased = collectErasedIds(drawing, drawing.steps.length - 1);
    for (const step of drawing.steps) {
      for (const stroke of step.strokes) {
        if (isEraseStroke(stroke)) continue;
        if (stroke.id && erased.has(stroke.id)) continue;
        if (isPatternFillStroke(stroke)) {
          // 填色步骤的引导形态 = 淡色块（playFills 关时不显示填充内容，整步不画）
          if (playFills) renderPatternFillStrokeWithOpacity(ctx, stroke);
          continue;
        }
        this.drawStroke(ctx, stroke, 1, '#333', false, scale);
      }
    }
    ctx.restore();
    this.outlineCache = cache;
  },

  // ========== 视图变换（缩放/移动） ==========
  // 图像坐标系：viewScale=1、viewTx=0、viewTy=0 时与画布像素坐标一致
  // 非绘制模式：双指捏合缩放（画布中心为锚点），单指拖动平移整个图像
  // 绘制模式：双指也可缩放/平移（起始中点为锚点），单指绘制
  withViewTransform(ctx, fn) {
    const width = this.canvasWidth;
    const height = this.canvasHeight;
    const { viewScale, viewTx, viewTy } = this;
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(width / 2 + viewTx, height / 2 + viewTy);
    ctx.scale(viewScale, viewScale);
    ctx.translate(-width / 2, -height / 2);
    fn();
    ctx.restore();
  },

  // 坐标换算：视口坐标 -> 图像坐标（视图变换的逆变换，绘制时用）
  toImagePoint(clientX, clientY) {
    const width = this.canvasWidth;
    const height = this.canvasHeight;
    const { viewScale, viewTx, viewTy } = this;
    const cx = clientX - this.canvasRect.left - width / 2;
    const cy = clientY - this.canvasRect.top - height / 2;
    return [
      (cx - viewTx) / viewScale + width / 2,
      (cy - viewTy) / viewScale + height / 2
    ];
  },

  // 两层手指之间的距离
  getTouchDistance(touches) {
    const dx = touches[1].clientX - touches[0].clientX;
    const dy = touches[1].clientY - touches[0].clientY;
    return Math.sqrt(dx * dx + dy * dy);
  },

  // 缩放/移动后重绘全部三层
  renderView() {
    this.drawOutlineLayer();
    this.drawHistoryLayer();
    this.drawBrushLayer();
  },

  // 复位视图：缩放/平移恢复原始大小与位置。
  // 用户笔画以图像坐标存储，视图复位后自动按比例缩回、位置复原，无需额外处理。
  onViewReset() {
    this.viewScale = 1;
    this.viewTx = 0;
    this.viewTy = 0;
    this._pinchLastDist = 0;
    this._currentTouchMode = null;
    this.renderView();
  },

  // 快捷切换模式：绘制模式 <-> 缩放/移动模式。
  // 进入绘制模式时沿用当前选中的画笔。
  onToggleDrawMode() {
    // 退出绘制模式时丢弃进行中的套索圈选
    if (this.data.drawingMode) this._discardLasso();
    this.setData({ drawingMode: !this.data.drawingMode });
    this._refreshCategories();
  },

  // ========== 圆弧菜单（明牌类别行 + 直达环）==========
  // 类别行：笔 / 颜色 / 粗细 / 更多（图标实时反映当前状态）
  //   笔/粗细/更多 => 弹出对应圆弧环；颜色 => 直接弹颜色选择器（内含预设色板，不进环）
  // 分享走原生 button open-type="share"（组件内对 tag==='share' 的项渲染 <button>）。

  // 类别行数据：图标/色块/圆点实时反映当前画笔、颜色、粗细
  _buildCategories() {
    const { strokeType, strokeColor, strokeWidth, isCustomColor, isCustomWidth, showOutline, playFills } = this.data;
    const brush = this.data.strokeTypes.find(t => t.key === strokeType) || this.data.strokeTypes[0];
    // 笔：用当前选中画笔的图标；绘制模式时高亮
    const brushIcon = this.data.drawingMode ? brush.iconActive : brush.icon;
    // 粗细：圆点大小映射线宽（1px -> 20rpx, 40px -> 56rpx），自定义时加紫环
    const widthDot = Math.max(20, Math.min(56, Math.round(strokeWidth * 1.1 + 14)));
    const categories = [
      // 轮廓：放第一位，直接开关（不走 popover），高亮 = 当前显示轮廓
      { key: 'outline', name: '轮廓', icon: '/images/cat-solid.png', iconActive: '/images/cat-solid-active.png', active: showOutline },
      { key: 'brush', name: brush.name, icon: brushIcon, active: this.data.drawingMode },
      {
        key: 'color', name: '颜色',
        color: strokeColor,
        active: isCustomColor
      },
      {
        key: 'width', name: '粗细',
        widthDot,
        active: isCustomWidth
      },
      // 填色：直接开关（不走 popover），控制播放时是否出现填色步骤，高亮 = 已开启
      { key: 'fill', name: '填色', icon: '/images/bucket.png', iconActive: '/images/bucket_active.png', active: playFills }
    ];
    // 图转涂色本：仅在开发版保留入口；体验版/正式版隐藏（避免未过审的选图上传入口对外）
    if (config.isDevelopVersion()) {
      categories.push({ key: 'convert', name: '图转涂色本', icon: '/images/icon-image-convert.png', active: this.data.converting });
    }
    categories.push({ key: 'more', name: '更多', text: '⋯' });
    return categories;
  },

  // 按当前打开的环，构建环上项列表（笔 / 粗细 / 更多；颜色走独立 color-popover）
  _buildRingItems(ring) {
    const { strokeType, strokeWidth, presetWidths, isCustomWidth } = this.data;
    if (ring === 'brush') {
      return this.data.strokeTypes.map(t => ({
        key: t.key,
        name: t.name,
        icon: t.icon,
        iconActive: t.iconActive,
        active: this.data.drawingMode && strokeType === t.key
      }));
    }
    if (ring === 'width') {
      // 粗细档：圆点大小映射线宽（不放 color —— popover 里 color 会渲染成固定 32px 色块，压掉尺寸）
      const dots = presetWidths.map(w => ({
        key: 'width-' + w,
        sizeRpx: Math.max(20, Math.min(56, Math.round(w * 1.1 + 14))),
        name: w + 'px',
        active: !isCustomWidth && w === strokeWidth
      }));
      // 当前粗细不在预设档位时，把中间一项换成当前值
      if (isCustomWidth) {
        const idx = Math.min(dots.length - 1, 2);
        dots.splice(idx, 1, {
          key: 'width-' + strokeWidth,
          sizeRpx: Math.max(20, Math.min(56, Math.round(strokeWidth * 1.1 + 14))),
          name: strokeWidth + 'px',
          active: true
        });
      }
      return dots;
    }
    if (ring === 'more') {
      return [
        { key: 'undo', name: '撤销', icon: '/images/undo.png' },
        { key: 'clear', name: '清除', icon: '/images/clear.png' },
        { key: 'save', name: '保存', icon: '/images/save.png' },
        { key: 'show', name: '放映', icon: '/images/showroom.png' },
        { key: 'share', name: '分享', icon: '/images/share.png', tag: 'share' }
      ];
    }
    return [];
  },

// 类别行点击：轮廓 => 直接开关；颜色 => 弹颜色 popover；笔/粗细/更多 => 弹 popover 环
onCategoryTap(e) {
  const key = e.currentTarget.dataset.key;

  // 轮廓：直接开关（不走 popover），即时反馈
  if (key === 'outline') {
    this.onToggleOutline();
    this._refreshCategories();
    return;
  }

  // 填色：直接开关（不走 popover），控制播放时是否出现填色步骤
  if (key === 'fill') {
    this.onTogglePlayFills();
    this._refreshCategories();
    return;
  }

  // 图转涂色本：弹图选择 -> worker 提取色块与线条设为当前图案（转换中不重复触发）
  // 仅开发版开放；体验版/正式版入口已隐藏，这里再做一次兜底拦截
  if (key === 'convert') {
    if (!config.isDevelopVersion() || this.data.converting) return;
    this.onImageToLineart();
    return;
  }

  // 颜色：直接弹自定义颜色 popover（锚到"颜色"按钮上方，收起即生效，无确认按钮、不回退）
  if (key === 'color') {
    if (this.data.showColorPicker) {
      this.onCancelColorPicker();
      return;
    }
    const q = wx.createSelectorQuery().in(this);
    q.select('#cat-color').boundingClientRect().exec((res) => {
      const r = res && res[0];
      if (r) {
        this.setData({
          menuAnchorRect: {
            left: r.left,
            top: r.top,
            width: r.width,
            height: r.height
          },
          showColorPicker: true,
          menuOpen: false // 与网格 popover 互斥：开颜色时收起笔/粗细/更多环
        });
      }
    });
    return;
  }

  // 笔 / 粗细 / 更多：弹 popover 环
  const { menuRing, menuOpen } = this.data;
  if (menuOpen && menuRing === key) {
    this._closeMenu();
    return;
  }

  const q = wx.createSelectorQuery().in(this);
  q.select('#cat-' + key).boundingClientRect().exec((res) => {
    const r = res && res[0];
    if (r) {
      this.setData({
        menuAnchorRect: {
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height
        },
        menuRing: key,
        menuOpen: true,
        showColorPicker: false, // 与颜色 popover 互斥：开环时收起颜色
        menuRingItems: this._buildRingItems(key),
        // 仅"粗细"环附带滑动条（精确调粗细）
        menuSlider: key === 'width'
          ? {
              min: this.data.minWidth,
              max: this.data.maxWidth,
              step: 1,
              value: this.data.strokeWidth,
              unit: 'px'
            }
          : null
      });
    }
  });
},

  // 收起环：关环（项飞回锚点并淡出），动画结束后清空 ring。
  // 不能同时清 ring —— 正在退场的环项会被替换，退场动画直接消失。
  _closeMenu() {
    this.setData({ menuOpen: false });
    if (this._menuCloseTimer) clearTimeout(this._menuCloseTimer);
    this._menuCloseTimer = setTimeout(() => {
      if (!this.data.menuOpen) this.setData({ menuRing: '', menuRingItems: [], menuSlider: null });
    }, 720);
  },

  onMenuClose() {
    this._closeMenu();
  },

  // 环上选项点击（笔 / 粗细 / 更多）
  onMenuSelect(e) {
    const key = e.detail.key;
    const ring = this.data.menuRing;

    if (ring === 'brush') {
      // 选中画笔 = 进入绘制模式（同原页语义，点同一支退出）
      const same = this.data.drawingMode && this.data.strokeType === key;
      // 圈选中的套索在换工具时丢弃（半截圈选无意义）
      this._discardLasso();
      this.setData({ drawingMode: !same, strokeType: key });
      this._refreshCategories();
      this._closeMenu();
      return;
    }

    if (ring === 'width') {
      const w = Number(key.slice('width-'.length));
      this.setData({
        strokeWidth: w,
        isCustomWidth: !this.data.presetWidths.includes(w),
        // 点预设档 => 滑动条同步到该值，保持 popover 打开便于微调
        menuSlider: {
          min: this.data.minWidth,
          max: this.data.maxWidth,
          step: 1,
          value: w,
          unit: 'px'
        }
      });
      this._refreshCategories();
      this.setData({ menuRingItems: this._buildRingItems('width') });
      return;
    }

    if (ring === 'more') {
      // 撤销/清除/保存不收起（可连续用）；放映/分享收起
      if (key === 'undo') {
        this.onUndo();
      } else if (key === 'clear') {
        this.onClearUserDrawings();
      } else if (key === 'save') {
        this.onExportDrawing();
      } else if (key === 'show') {
        this.onShowAction();
        this._closeMenu();
      } else if (key === 'share') {
        this.onShareButtonTap();
        this._closeMenu();
      }
      return;
    }
  },

  // 粗细 popover 里的滑动条：拖动实时改粗细（不收起 popover，松手后仍可点预设档）
  onMenuSlider(e) {
    const w = Number(e.detail.value);
    this.setData({
      strokeWidth: w,
      isCustomWidth: !this.data.presetWidths.includes(w),
      menuSlider: {
        min: this.data.minWidth,
        max: this.data.maxWidth,
        step: 1,
        value: w,
        unit: 'px'
      }
    });
    this._refreshCategories();
  },

  // 画笔/颜色/粗细/模式变化后，刷新类别行图标（实时反馈）
  _refreshCategories() {
    this.setData({ categories: this._buildCategories() });
  },

  // 底层：绘制 JSON 图案数据（轮廓底图 + 已完成步骤 + 当前动画笔画）
  // 性能要点：静态内容走离屏缓存，每帧只在缓存间 drawImage 一次全图 + 一笔动画笔画
  drawOutlineLayer() {
    if (!this.outlineCtx || !this.data.drawing) return;

    const { drawing, currentStep, progress } = this.data;
    const ctx = this.outlineCtx;

    // 失效检查：步骤或（轮廓 / 填色开关）变化后重建静态缓存。
    // 填色开关改变"哪些填色块可见"，doneCache / outlineCache 都要随之重建，故纳入 key。
    const doneKey = currentStep + (this.data.playFills ? ':f' : '');
    if (this.doneCache === null || this._doneKey !== doneKey) {
      this.rebuildDoneCache();
      this._doneKey = doneKey;
    }
    const outlineKey = this.data.showOutline + (this.data.playFills ? ':f' : '');
    if (this._outlineKey !== outlineKey) {
      this.rebuildOutlineCache();
      this._outlineKey = outlineKey;
    }
    // 用户操作数变化（新增/撤销/清除填充或笔画）时重建填充+笔画缓存
    const actionCount = this.userActions.length;
    if (this._actionCount !== actionCount) {
      this.rebuildFillCache();
      this.rebuildStrokeCache();
      this._actionCount = actionCount;
    }

    this.withViewTransform(ctx, () => {
      if (this.outlineCache) ctx.drawImage(this.outlineCache, 0, 0);
      // 填充在图案线条之下：颜色垫底，黑色轮廓压在上面（涂色本效果）
      if (this.fillCache) ctx.drawImage(this.fillCache, 0, 0);
      if (this.doneCache) ctx.drawImage(this.doneCache, 0, 0);

      // 当前步骤的动画部分
      const { scale, offsetX, offsetY } = this.getTransform();
      const currentStepData = drawing.steps[currentStep];
      if (!currentStepData || currentStepData.strokes.length === 0) return;

      const erased = collectErasedIds(drawing, currentStep);
      const strokes = currentStepData.strokes.filter(
        s => !isEraseStroke(s) && !(s.id && erased.has(s.id))
      );
      if (strokes.length === 0) return;
      const totalStrokes = strokes.length;
      ctx.save();
      ctx.translate(offsetX, offsetY);
      ctx.scale(scale, scale);

      // 当前步骤按笔画【长度】映射进度（与 startPlay 同口径）：线条=弧长、填色=
      // 按高度折算过渡时长，填色在自身窗口内 0→1 渐变（扫光揭示）；playFills 关不画。
      const bs = this._baseSpeedFor(drawing);
      const progresses = this._stepStrokeProgresses(strokes, progress, bs);
      for (let i = 0; i < totalStrokes; i++) {
        const s = strokes[i];
        const p = progresses[i];
        if (isPatternFillStroke(s)) {
          // 填色步骤：p 在窗口内 0→1，扫光揭示（与 show 页一致）
          if (this.data.playFills) renderPatternFillStrokeWithSweep(ctx, s, p);
          continue;
        }
        if (p <= 0) continue;
        this.drawStroke(ctx, s, p, p < 1 ? config.PLAY_STROKE_COLOR : '#000', p < 1, scale);
      }
      ctx.restore();
    });
  },

  // 中层：用户已完成的笔画（画在图案线条之上）
  // 性能要点：已完成的笔画先整体画到离屏缓存 strokeCache（仅笔画增删时重建），
  // 每帧/每次缩放移动只在视图变换下 drawImage 一次缓存
  drawHistoryLayer() {
    if (!this.historyCtx) return;
    const actionCount = this.userActions.length;

    // 操作数变化（新增/撤销/清除）时重建用户笔画离屏缓存
    if (this._actionCount !== actionCount) {
      this.rebuildStrokeCache();
      this._actionCount = actionCount;
    }
    this.withViewTransform(this.historyCtx, () => {
      if (this.strokeCache) this.historyCtx.drawImage(this.strokeCache, 0, 0);
    });
  },

  // 重建"用户填充"离屏缓存（画在图案线条之下，涂色本效果）。
  // 同一区域再次喷涂 = 多一层 (mask, color)，共享同一份 mask；按时间序叠色。
  // tintMask 开销大（整幅逐像素上色），fill 对象不可变（key 唯一、创建后不改），
  // 按 fill.key 缓存上色结果（同 show 页 _fillTintCache），整层重建只需 drawImage。
  rebuildFillCache() {
    const cache = this.createLayer();
    const ctx = cache.getContext('2d');
    if (!this._fillTintCache) this._fillTintCache = {};
    for (const a of this.userActions) {
      if (a.kind === 'fill') {
        let tinted = this._fillTintCache[a.fill.key];
        if (!tinted) {
          tinted = tintMask(a.fill.mask, a.fill.color, () => this.createLayer());
          this._fillTintCache[a.fill.key] = tinted;
        }
        ctx.drawImage(tinted, 0, 0);
      }
    }
    this.fillCache = cache;
  },

  // 重建"用户笔画"离屏缓存（画在图案线条之上；撤销/清除/完成一笔时调用）
  rebuildStrokeCache() {
    const cache = this.createLayer();
    const ctx = cache.getContext('2d');
    for (const a of this.userActions) {
      if (a.kind === 'stroke') this.drawUserStroke(ctx, a.stroke);
    }
    this.strokeCache = cache;
  },

  // 合成"填充用底图"（墨线合成图，透明底，画布 CSS 像素尺寸）。
  // 墙 = 屏幕上实际可见的线条：已完成步骤（全量）+ 当前步骤已生长部分 + 用户笔画。
  // 不把未播放步骤画进墙：油漆桶的封闭区域应和用户在画布上看到的一致，
  // 未画出来的线条不该围出"隐形区域"（与 web 端 buildUnderlay 同逻辑）。
  buildUnderlay() {
    const { drawing, currentStep, progress } = this.data;
    if (!drawing) return null;
    const { scale, offsetX, offsetY } = this.getTransform();
    const under = this.createLayer();
    const ctx = under.getContext('2d');
    if (!ctx) return null;

    // 前序步骤：完整画浓（作为墙）
    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);
    const erased = collectErasedIds(drawing, currentStep);
    for (let i = 0; i < currentStep; i++) {
      const step = drawing.steps[i];
      if (!step) continue;
      for (const stroke of step.strokes) {
        if (isEraseStroke(stroke)) continue;
        if (stroke.id && erased.has(stroke.id)) continue;
        if (isPatternFillStroke(stroke)) continue; // 填色块是"色块"不是"线"，不作墙
        this.drawStroke(ctx, stroke, 1, '#000', false, scale);
      }
    }
    // 当前步骤：只画已生长到的线条部分。进度映射与 drawOutlineLayer 完全一致
    // （按笔画长度均分，填色块记 0 不占时长），保证墙 = 屏幕所见。
    // 填色块不是墙（同上方注释），只画线条笔画。progress >= 1 时当前步线条已完整画出。
    const currentStepData = drawing.steps[currentStep];
    if (currentStepData && currentStepData.strokes.length > 0 && progress > 0) {
      const activeStrokes = currentStepData.strokes.filter(
        s => !isEraseStroke(s) && !(s.id && erased.has(s.id))
      );
      if (activeStrokes.length > 0) {
        const progresses = this._stepStrokeProgresses(activeStrokes, progress, this._baseSpeedFor(drawing));
        activeStrokes.forEach((stroke, i) => {
          if (isPatternFillStroke(stroke)) return; // 填色块不是墙
          const p = progresses[i];
          if (p > 0) this.drawStroke(ctx, stroke, p, '#000', p < 1, scale);
        });
      }
    }
    ctx.restore();

    // 用户手绘笔画作为墙（自由线条也能围出区域）。
    // 注意：已喷涂的填充是"色块"不是"线"，不作墙——否则已涂区域会被当成
    // 线条挡在新填充前面，导致"已经喷过的地方喷不上"。
    for (const a of this.userActions) {
      if (a.kind === 'stroke') this.drawUserStroke(ctx, a.stroke);
    }
    return under;
  },

  // 当前手绘笔画数（墙版本标记）：线条增删后已喷涂区域的形状可能变化，旧掩码作废
  getStrokeCount() {
    let n = 0;
    for (const a of this.userActions) if (a.kind === 'stroke') n++;
    return n;
  },

  // 拾取点 (imageX, imageY)（图像 CSS 像素）下最上层的一条线条，返回"复制换色"后
  // 的 UserStroke（图像坐标、新颜色）；点不到线条返回 null。
  // 拾取顺序：用户笔迹（上层，后画的优先）→ 图案线条（只取已播放的步骤，从顶层往底层）。
  // 油漆桶点中线条改色：复制一份线盖在原线上，撤销时副本消失、原线还原。
  // currentStep/stepProgress 限定图案线条的"可点范围"：前序步骤整条、当前步只到已生长
  // 部分（副本也只复制已生长前缀），未播放步骤不参与——否则点在淡色引导轮廓上，
  // 会把一根看不见的线复制成彩线冒出来（与 buildUnderlay 的墙范围一致）。
  // 仅在点击时调用一次（逐条画到探针画布查像素 alpha），开销可忽略。
  // 副本用 drawUserStroke 绘制（图像 CSS 像素坐标），宽度按原线实际渲染宽度换算以对齐。
  pickLineForRecolor(imageX, imageY, newColor) {
    const { drawing, currentStep, progress } = this.data;
    if (!drawing || !drawing.steps || drawing.steps.length === 0) return null;
    const w = this.canvasWidth, h = this.canvasHeight;
    const probeX = Math.floor(imageX), probeY = Math.floor(imageY);
    if (probeX < 0 || probeY < 0 || probeX >= w || probeY >= h) return null;

    const probe = this.createLayer();
    const ctx = probe.getContext('2d');
    if (!ctx) return null;

    // 画一条线后采样探针像素：alpha ≥ 60 视为命中（兼容 marker/brush 半透明核心）
    const probeHit = (draw) => {
      ctx.clearRect(0, 0, w, h);
      draw();
      return ctx.getImageData(probeX, probeY, 1, 1).data[3] >= 60;
    };

    // 1) 用户笔迹（最上层）：同几何同类型，只换色
    for (let i = this.userActions.length - 1; i >= 0; i--) {
      const a = this.userActions[i];
      if (a.kind !== 'stroke') continue;
      const s = a.stroke;
      if (!s.points || s.points.length < 1) continue;
      if (probeHit(() => this.drawUserStroke(ctx, s))) {
        return {
          points: s.points.map(p => [p[0], p[1]]),
          width: s.width,
          color: newColor,
          type: s.type
        };
      }
    }

    // 2) 图案线条（viewBox 坐标 -> 图像坐标，宽度换算成原线实际渲染宽度以对齐）
    //    当前步按 progress 映射到笔（与 drawOutlineLayer 同口径 _stepStrokeProgresses），取已生长前缀。
    //    填色块是"色块"不是"线条"，不参与改色拾取（同 web 端）。
    const { scale, offsetX, offsetY } = this.getTransform();
    const topStep = Math.min(currentStep, drawing.steps.length - 1);
    const bs = this._baseSpeedFor(drawing);
    const erased = collectErasedIds(drawing, currentStep);
    for (let si = topStep; si >= 0; si--) {
      const step = drawing.steps[si];
      if (!step) continue;
      const activeStrokes = step.strokes.filter(
        s => s && !isEraseStroke(s) && !(s.id && erased.has(s.id))
      );
      const progresses = this._stepStrokeProgresses(activeStrokes, si === currentStep ? progress : 1, bs);
      for (let li = activeStrokes.length - 1; li >= 0; li--) {
        const stroke = activeStrokes[li];
        if (!stroke.points || stroke.points.length < 2) continue;
        if (isPatternFillStroke(stroke)) continue; // 填色块不是线条，不参与改色
        const p = progresses[li];
        if (p <= 0) continue; // 当前步未生长到的笔画：不拾取
        // 当前步正在生长的笔画：只取已生长前缀
        let visible = stroke;
        if (p < 1) {
          visible = this.sliceStrokeByProgress(stroke, p);
          if (!visible || visible.points.length < 2) continue;
        }
        const hit = probeHit(() => {
          ctx.save();
          ctx.translate(offsetX, offsetY);
          ctx.scale(scale, scale);
          this.drawStroke(ctx, visible, 1, '#000', false, scale);
          ctx.restore();
        });
        if (hit) {
          return {
            points: visible.points.map(([vx, vy]) => [vx * scale + offsetX, vy * scale + offsetY]),
            // 原图案线 drawStroke 的渲染宽度 = stroke.width / canvasWidth * 256 * scale
            width: stroke.width / this.canvasWidth * 256 * scale,
            color: newColor,
            type: 'pen'
          };
        }
      }
    }
    return null;
  },

  // 按进度截取笔画的已生长前缀（0 < progress < 1）：保留原始路径形状（折线，
  // 不是起点到端点的直线弦），端点插值与 drawStroke 的长度映射一致；
  // progress >= 1 返回原笔画。供油漆桶"改色拾取"使用。
  sliceStrokeByProgress(stroke, progress) {
    if (progress >= 1) return stroke;
    const points = stroke.points;
    if (!points || points.length < 2) return stroke;
    const totalLength = this.getStrokeLength(points);
    const prefix = [points[0]];
    if (totalLength === 0) return { width: stroke.width, points: prefix };

    const targetLength = progress * totalLength;
    let accumulatedLength = 0;
    for (let i = 1; i < points.length; i++) {
      const dx = points[i][0] - points[i - 1][0];
      const dy = points[i][1] - points[i - 1][1];
      const segmentLength = Math.sqrt(dx * dx + dy * dy);
      if (accumulatedLength + segmentLength >= targetLength) {
        const segmentProgress = (targetLength - accumulatedLength) / segmentLength;
        prefix.push([
          points[i - 1][0] + (points[i][0] - points[i - 1][0]) * segmentProgress,
          points[i - 1][1] + (points[i][1] - points[i - 1][1]) * segmentProgress
        ]);
        break;
      }
      prefix.push(points[i]);
      accumulatedLength += segmentLength;
    }
    return { width: stroke.width, points: prefix };
  },

  // 拾取点 (imageX, imageY)（图像 CSS 像素）处最上层的一个用户操作，
  // 返回其在 userActions 中的下标（后画的优先），点不到返回 -1。
  // 与 pickLineForRecolor 同一套探针法，但只查用户内容（笔画 + 填充），供橡皮擦使用。
  // 命中阈值比改色拾取更宽松（alpha ≥ 30）：铅笔/马克笔/毛笔是半透明笔触，
  // 边缘 alpha 低，擦得掉才算好用。
  pickUserActionIndex(imageX, imageY) {
    const w = this.canvasWidth, h = this.canvasHeight;
    const probeX = Math.floor(imageX), probeY = Math.floor(imageY);
    if (probeX < 0 || probeY < 0 || probeX >= w || probeY >= h) return -1;

    const probe = this.createLayer();
    const ctx = probe.getContext('2d');
    if (!ctx) return -1;

    const probeHit = (draw) => {
      ctx.clearRect(0, 0, w, h);
      draw();
      return ctx.getImageData(probeX, probeY, 1, 1).data[3] >= 30;
    };

    // 从后往前（最上层优先）：先查笔画，再查填充
    for (let i = this.userActions.length - 1; i >= 0; i--) {
      const a = this.userActions[i];
      if (a.kind === 'stroke') {
        if (!a.stroke.points || a.stroke.points.length < 1) continue;
        if (probeHit(() => this.drawUserStroke(ctx, a.stroke))) return i;
      } else if (a.kind === 'fill') {
        if (probeHit(() => ctx.drawImage(tintMask(a.fill.mask, a.fill.color, () => this.createLayer()), 0, 0))) return i;
      }
    }
    return -1;
  },

  // 橡皮擦：整笔擦除。点击/拖动落点处命中的最上层用户操作（笔画或填充）整块移除。
  // 记录 {index, action} 增量：橡皮擦删的可能是中间某条，撤销时按原下标放回，
  // 而不是简单删最后一条（那样会删错对象）。
  applyErase(clientX, clientY) {
    if (!this.canvasRect) return;
    const [x, y] = this.toImagePoint(clientX, clientY);
    const idx = this.pickUserActionIndex(x, y);
    if (idx < 0) return;
    const action = this.userActions[idx];
    if (!action) return;
    this.userActions.splice(idx, 1);
    if (!this._undoStack) this._undoStack = [];
    this._undoStack.push({ type: 'erase', index: idx, action });
    this.drawOutlineLayer();
    this.drawHistoryLayer();
    this.invalidateShareCover();
  },

  // 油漆桶：点击落点处漫水填充当前颜色。落点经 toImagePoint 换算到图像坐标
  // （画布 CSS 像素），与 underlay 同坐标系，直接喂给 floodFill。
  // 再次喷涂同一区域：复用该区域已有掩码（共享位图，不重算），只叠一层新颜色。
  applyFill(clientX, clientY) {
    if (!this.canvasRect) return;
    const [x, y] = this.toImagePoint(clientX, clientY);
    const strokeCount = this.getStrokeCount();

    // 0) 点中线条：复制一份线盖在原线上、换成喷涂色（撤销时副本消失、原线还原）
    const recolor = this.pickLineForRecolor(x, y, this.data.strokeColor);
    if (recolor) {
      this.pushUserAction({ kind: 'stroke', stroke: recolor });
      this.invalidateShareCover();
      return;
    }

    // 1) 命中已有填充区域：复用其掩码（墙没变过时），直接叠一层新颜色
    for (let i = this.userActions.length - 1; i >= 0; i--) {
      const a = this.userActions[i];
      if (a.kind !== 'fill') continue;
      if (a.fill.strokeCount !== strokeCount) continue; // 线条变过，旧区域形状不可信
      if (isPointInMask(a.fill.mask, x, y)) {
        this.pushFill([x, y], this.data.strokeColor, a.fill.mask, strokeCount);
        return;
      }
    }

    // 2) 未命中：对"线条墙"做漫水填充，算出区域掩码
    const under = this.buildUnderlay();
    if (!under) return;
    const res = floodFill(under, x, y, () => this.createLayer());
    if (!res.ok) {
      if (res.reason === 'border') {
        this.setFillHint('这个区域不封闭（线条有缺口），颜色会流出去');
      } else if (res.reason === 'online') {
        this.setFillHint('点这里的是线条，请点在线条围出的空白处');
      }
      return;
    }
    this.pushFill([x, y], this.data.strokeColor, res.canvas, strokeCount);
  },

  // 把一个填充操作压栈并刷新画面
  pushFill(seed, color, mask, strokeCount) {
    this.pushUserAction({
      kind: 'fill',
      fill: {
        key: 'fill-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        seed,
        color,
        mask,
        strokeCount
      }
    });
    this.invalidateShareCover();
  },

  // 套索填充收尾：套索点列（图像坐标）与可见线条取交集，封闭在区域内的块填入当前色
  // （区域外/不封闭部分不填，与油漆桶共用 buildUnderlay 的"墙"）。
  // 掩码与颜色解耦（同 pushFill），撤销/再涂改色走既有填充路径。
  commitLasso() {
    const pts = this._lassoPoints;
    this._lassoPoints = [];
    if (!pts || pts.length < 3) return;

    const under = this.buildUnderlay();
    if (!under) return;
    const res = lassoFill(under, pts, () => this.createLayer());
    if (!res.ok) {
      if (res.reason === 'empty') this.setFillHint('套索区域太小');
      else if (res.reason === 'nothing') this.setFillHint('圈住的区域没有被线条封闭（线条有缺口）');
      return;
    }

    // 落点取套索内首个掩码像素（回放/拾取参考点），否则取套索首点。
    // 小程序无 dpr：掩码画布尺寸 = 图像尺寸，掩码像素坐标即图像坐标，无需换算。
    const maskCtx = res.canvas.getContext('2d');
    let seed = pts[0];
    if (maskCtx) {
      const mw = res.canvas.width, mh = res.canvas.height;
      const md = maskCtx.getImageData(0, 0, mw, mh).data;
      for (let i = 0; i < mw * mh; i++) {
        if (md[i * 4 + 3] >= 128) { seed = [i % mw, Math.floor(i / mw)]; break; }
      }
    }
    this.pushFill(seed, this.data.strokeColor, res.canvas, this.getStrokeCount());
  },

  // 丢弃进行中的套索圈选（换工具/退出绘制模式时）：清点列 + 复位手势 + 清顶层预览
  _discardLasso() {
    if (this._lassoPoints && this._lassoPoints.length) {
      this._lassoPoints = [];
      if (this._currentTouchMode === 'lasso') this._currentTouchMode = null;
      this._drawFingerId = null;
      this.drawBrushLayer();
    }
  },

  // 取色器：在落点处采样当前画面颜色，设为当前画笔颜色。
  // 采样源 = 三层可见画布（outline/history/brush）+ 当前动画笔画的临时合成图，
  // 与屏幕所见一致；命中纯白（图案外背景/纯白区域）时无义，提示后不改变颜色。
  applyColorPick(clientX, clientY) {
    if (!this.canvasRect || !this.outlineCanvas) return;
    // 采样坐标必须是【画布/视口坐标】（client - rect），不能过 toImagePoint：
    // 三层可见画布上的内容是经过视图变换（缩放/平移）的，所见即所采；
    // 图像坐标只在恒等视图下与画布坐标重合，缩放/平移后会取错位置。
    const probeX = Math.floor(clientX - this.canvasRect.left);
    const probeY = Math.floor(clientY - this.canvasRect.top);
    const w = this.canvasWidth, h = this.canvasHeight;
    if (probeX < 0 || probeY < 0 || probeX >= w || probeY >= h) return;

    const probe = this.createLayer();
    const ctx = probe.getContext('2d');
    if (!ctx) return;

    // 与屏幕同层次合成：底层 -> 中层 -> 顶层。
    // 三层可见画布已含全部内容（图案 + 当前动画笔画 + 用户内容，且已应用视图变换），
    // 所见即所采，无需再补画任何一层。
    for (const layer of [this.outlineCanvas, this.historyCanvas, this.brushCanvas]) {
      if (layer) ctx.drawImage(layer, 0, 0);
    }

    const d = ctx.getImageData(probeX, probeY, 1, 1).data;
    // 画布空白区是透明的（alpha=0，RGB 无意义，背景由容器白色 CSS 提供）。
    // 采到透明 = 点在空白上，无颜色可取，提示而非取黑。
    if (d[3] < 16) {
      this.setFillHint('这里没有颜色（是空白）');
      return;
    }
    const [r, g, b] = [d[0], d[1], d[2]];
    const hex = '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
    this.setData({
      strokeColor: hex,
      // 吸出来的颜色不在预设色板里：色板高亮取消，自定义入口显示该色
      isCustomColor: !this.data.colorOptions.includes(hex)
    });
  },

  // 填充失败提示：画布上轻量显示，2.6s 后自动消失
  setFillHint(msg) {
    this.setData({ fillHint: msg });
    if (this._fillHintTimer) clearTimeout(this._fillHintTimer);
    this._fillHintTimer = setTimeout(() => this.setData({ fillHint: '' }), 2600);
  },

  // 顶层：当前正在绘制的笔画 + 套索圈选预览（每帧重画，开销很小）
  drawBrushLayer() {
    if (!this.brushCtx) return;
    const stroke = this.currentStroke;
    this.withViewTransform(this.brushCtx, () => {
      if (stroke && stroke.points.length >= 1) {
        this.drawUserStroke(this.brushCtx, stroke);
      }
      this._drawLassoPreview(this.brushCtx);
    });
  },

  // 套索圈选中的实时预览：顶层画虚线多边形 + 淡填充（图像坐标，跟随视图缩放/平移）。
  // 线宽/虚线段长按当前视图缩放反缩（除以 viewScale），保持屏幕像素恒定、不随放大变粗。
  _drawLassoPreview(ctx) {
    const pts = this._lassoPoints;
    if (this._currentTouchMode !== 'lasso' || !pts || pts.length < 2) return;
    const s = this.viewScale || 1;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.fillStyle = 'rgba(229, 57, 53, 0.12)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(229, 57, 53, 0.9)';
    ctx.lineWidth = 1.5 / s;
    ctx.setLineDash([6 / s, 4 / s]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  },

  drawStroke(ctx, stroke, progress, color, isCurrent, userScale) {
    if (!stroke || isEraseStroke(stroke)) return;
    // 彩色线：静态绘制用笔画自带颜色；当前正在生长的笔画沿用高亮色
    const ownColor = typeof stroke.color === 'string' ? stroke.color.trim() : '';
    if (!(isCurrent && progress < 1) && ownColor && ownColor.toLowerCase() !== 'none') {
      color = ownColor;
    }
    const points = Array.isArray(stroke.points) ? stroke.points : [];
    let path = null;
    try { path = getStrokePath(ctx, stroke); } catch (e) { path = null; }
    const hasD = typeof stroke.d === 'string' && stroke.d !== '';
    if (points.length < 2 && !path && !hasD) return;

    // 原生 SVG 路径（新格式 d）：Path2D 直接吃真曲线。
    // progress=1 时整条 stroke(path)；progress<1 走 points 折线前缀
    // （同 web 端 renderStroke 的取舍）。Path2D 不可用（离屏画布 / 个别基础库）时
    // 先把 d 回放到当前 ctx 路径再 stroke()，仍失败才回退 points 折线。
    if (progress >= 1) {
      if (path) {
        ctx.save();
        const opacity = typeof stroke.opacity === 'number' ? stroke.opacity : 1;
        if (opacity < 1) ctx.globalAlpha *= opacity;
        ctx.strokeStyle = color;
        const isUserStroke = stroke.color !== undefined;
        ctx.lineWidth = isUserStroke ? stroke.width / userScale : stroke.width / this.canvasWidth * 256;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        let ok = false;
        try {
          ctx.stroke(path);
          ok = true;
        } catch (e) {
          ok = false;
        }
        ctx.restore();
        if (ok) return;
      }
      if (hasD) {
        ctx.save();
        const opacity = typeof stroke.opacity === 'number' ? stroke.opacity : 1;
        if (opacity < 1) ctx.globalAlpha *= opacity;
        ctx.strokeStyle = color;
        const isUserStroke = stroke.color !== undefined;
        ctx.lineWidth = isUserStroke ? stroke.width / userScale : stroke.width / this.canvasWidth * 256;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        let ok = false;
        if (tracePathToCtx(ctx, stroke)) {
          try { ctx.stroke(); ok = true; } catch (e) { ok = false; }
        }
        ctx.restore();
        if (ok) return;
      }
      if (points.length < 2) return;
    }

    if (points.length < 2) return;

    const opacity = typeof stroke.opacity === 'number' ? stroke.opacity : 1;
    ctx.save();
    if (opacity < 1) ctx.globalAlpha *= opacity;
    ctx.beginPath();
    ctx.strokeStyle = color;
    // 用户绘制的笔画：stroke.width 是 CSS 像素值
    // 原始图案的笔画：stroke.width 是 viewBox 中的值
    const isUserStroke = stroke.color !== undefined;
    if (isUserStroke) {
      // 用户笔画的宽度已经是 CSS 像素，但绘制时会被 scale 缩放，所以需要除以 scale
      ctx.lineWidth = stroke.width / userScale;
    } else {
      // 原始图案笔画按 viewBox 比例转换
      ctx.lineWidth = stroke.width / this.canvasWidth * 256;
    }
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (isCurrent && progress < 1) {
      // 进度为 0 时不绘制（零长度线段 + round 线帽会画出一个起点圆点）
      if (progress <= 0) { ctx.restore(); return; }

      // 按进度绘制（基于长度而非点数）
      const totalLength = this.getStrokeLength(points);
      if (totalLength === 0) { ctx.restore(); return; }

      const targetLength = progress * totalLength;
      let accumulatedLength = 0;

      ctx.moveTo(points[0][0], points[0][1]);

      for (let i = 1; i < points.length; i++) {
        const dx = points[i][0] - points[i - 1][0];
        const dy = points[i][1] - points[i - 1][1];
        const segmentLength = Math.sqrt(dx * dx + dy * dy);

        if (accumulatedLength + segmentLength >= targetLength) {
          // 插值当前线段
          const remaining = targetLength - accumulatedLength;
          const segmentProgress = remaining / segmentLength;
          ctx.lineTo(
            points[i - 1][0] + (points[i][0] - points[i - 1][0]) * segmentProgress,
            points[i - 1][1] + (points[i][1] - points[i - 1][1]) * segmentProgress
          );
          break;
        }
        ctx.lineTo(points[i][0], points[i][1]);
        accumulatedLength += segmentLength;
      }
    } else {
      // 完整绘制
      ctx.moveTo(points[0][0], points[0][1]);
      for (let i = 1; i < points.length; i++) {
        ctx.lineTo(points[i][0], points[i][1]);
      }
    }

    ctx.stroke();
    ctx.restore();
  },

  // 绘制用户笔画（不使用 viewBox 变换，直接使用 CSS 像素坐标）
  drawUserStroke(ctx, stroke) {
    const points = stroke.points;
    if (points.length < 1) return;

    const color = stroke.color || '#E53935';
    const width = stroke.width || 4;
    const strokeType = stroke.type || 'pen';

    ctx.beginPath();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (points.length === 1) {
      // 单个点：绘制一个圆形
      const [x, y] = points[0];
      const radius = width / 2;

      if (strokeType === 'pencil') {
        // 铅笔：绘制不规则的小点
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.8;
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
        // 添加一些噪点效果
        for (let i = 0; i < 3; i++) {
          const angle = Math.random() * Math.PI * 2;
          const dist = Math.random() * radius * 0.5;
          const nx = x + Math.cos(angle) * dist;
          const ny = y + Math.sin(angle) * dist;
          ctx.beginPath();
          ctx.arc(nx, ny, radius * 0.3, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      } else if (strokeType === 'marker') {
        // 马克笔：绘制椭圆形（模拟斜头笔）
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.4;
        ctx.ellipse(x, y, radius * 1.5, radius, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      } else if (strokeType === 'brush') {
        // 毛笔：绘制有渐变效果的圆
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.6;
        const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
        gradient.addColorStop(0, color);
        gradient.addColorStop(1, withAlpha(color, 0)); // 透明（8 位自定义色不能直接 + '00'）
        ctx.fillStyle = gradient;
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      } else {
        // 钢笔：实心圆
        ctx.fillStyle = color;
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      // 多个点：绘制路径
      // 平滑：中点二次贝塞尔（控制点=采样点、曲线过相邻点中点）。
      // 原始触摸点是锯齿折线，中点法在贴着原轨迹的前提下把笔画抹平，
      // 与 web 端 renderUserStroke 同算法（双端画出来一致）。
      ctx.moveTo(points[0][0], points[0][1]);

      if (points.length === 2) {
        ctx.lineTo(points[1][0], points[1][1]);
      } else {
        for (let i = 1; i < points.length - 1; i++) {
          const midX = (points[i][0] + points[i + 1][0]) / 2;
          const midY = (points[i][1] + points[i + 1][1]) / 2;
          ctx.quadraticCurveTo(points[i][0], points[i][1], midX, midY);
        }
        const last = points[points.length - 1];
        ctx.lineTo(last[0], last[1]);
      }

      if (strokeType === 'pencil') {
        // 铅笔：虚线效果
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.setLineDash([width, width / 2]);
        ctx.globalAlpha = 0.7;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      } else if (strokeType === 'marker') {
        // 马克笔：半透明粗线
        ctx.strokeStyle = color;
        ctx.lineWidth = width * 2;
        ctx.globalAlpha = 0.4;
        ctx.stroke();
        ctx.globalAlpha = 1;
      } else if (strokeType === 'brush') {
        // 毛笔：沿笔迹方向由淡入浓（起笔淡、收笔浓）。
        // 旧实现是"首点->末点"的单一渐变：画 Z 字形/折返笔时浓淡方向与手势错位。
        // 现按段绘制，每段透明度按它在笔迹中的位置插值（0.15 -> 0.6），
        // 淡浓永远跟着手走；段与段之间用中点二次曲线衔接（平滑，同钢笔路径）。
        ctx.strokeStyle = color;
        ctx.lineWidth = width * 1.5;
        const n = points.length;
        const mid = (i, j) => [(points[i][0] + points[j][0]) / 2, (points[i][1] + points[j][1]) / 2];
        for (let i = 0; i < n - 1; i++) {
          const t = n > 2 ? i / (n - 2) : 1;
          ctx.beginPath();
          const from = i === 0 ? points[0] : mid(i - 1, i);
          const to = i === n - 2 ? points[n - 1] : mid(i, i + 1);
          if (i === 0) {
            ctx.moveTo(from[0], from[1]);
            ctx.lineTo(to[0], to[1]);
          } else {
            ctx.moveTo(from[0], from[1]);
            ctx.quadraticCurveTo(points[i][0], points[i][1], to[0], to[1]);
          }
          ctx.globalAlpha = 0.6 * (0.25 + 0.75 * t);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      } else {
        // 钢笔：实线
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.stroke();
      }
    }
  },

  // 计算笔画的总长度
  getStrokeLength(points) {
    if (points.length < 2) return 0;

    let length = 0;
    for (let i = 1; i < points.length; i++) {
      const dx = points[i][0] - points[i - 1][0];
      const dy = points[i][1] - points[i - 1][1];
      length += Math.sqrt(dx * dx + dy * dy);
    }
    return length;
  },

  // 基础速度只按线条弧长自适应（不含填色过渡时长，避免与填色时长循环依赖）。
  // 按 drawing 引用缓存（每帧 drawOutlineLayer 复用），drawing 变化才重算。
  _baseSpeedFor(drawing) {
    if (!drawing) return config.MIN_BASE_PLAY_SPEED;
    if (this._bsDrawing !== drawing) {
      let t = 0;
      for (const st of drawing.steps) {
        for (const s of st.strokes) {
          if (isEraseStroke(s) || isPatternFillStroke(s)) continue;
          t += typeof s.length === 'number' && s.length > 0 ? s.length : getStrokeLength(s);
        }
      }
      this._bsBase = config.adaptiveBaseSpeed(t);
      this._bsDrawing = drawing;
    }
    return this._bsBase;
  },

  // 当前步骤内各笔画的进度（0~1 数组），与 startPlay 的播放口径一致（线条=弧长、
  // 填色=按高度折算过渡秒数×baseSpeed）。供 drawOutlineLayer / 墙 / 改色 / 导出共用，
  // 保证"屏幕所见 = 墙 = 播放进度"严格一致（同 web 端 / show 端）。
  _stepStrokeProgresses(strokes, stepProgress, baseSpeed) {
    const n = strokes.length;
    if (stepProgress >= 1) return strokes.map(() => 1);
    if (stepProgress <= 0) return strokes.map(() => 0);

    const lengths = strokes.map(s =>
      isPatternFillStroke(s) ? getFillPlayLength(s, baseSpeed) : getStrokePlayLength(s)
    );
    const totalLength = lengths.reduce((a, b) => a + b, 0);
    if (totalLength === 0) {
      // 零长度步骤：按数量均分
      const sp = stepProgress * n;
      return strokes.map((_, i) => Math.max(0, Math.min(1, sp - i)));
    }
    const target = stepProgress * totalLength;
    const progresses = new Array(n).fill(0);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      if (acc + lengths[i] >= target) {
        progresses[i] = lengths[i] > 0 ? (target - acc) / lengths[i] : 1;
        break;
      }
      progresses[i] = 1;
      acc += lengths[i];
    }
    return progresses;
  },

  onPrevStep() {
    const { currentStep, progress } = this.data;
    if (progress > 0) {
      this.setData({ progress: 0 });
    } else if (currentStep > 0) {
      this.setData({
        currentStep: currentStep - 1,
        progress: 0,
        globalProgress: (currentStep - 1) / this.data.totalSteps
      });
    }
    this.drawOutlineLayer();
  },

  onNextStep() {
    const { currentStep, progress, totalSteps } = this.data;
    if (progress < 1) {
      this.setData({ progress: 1 });
      this.drawOutlineLayer();
    } else if (currentStep < totalSteps - 1) {
      this.setData({
        currentStep: currentStep + 1,
        progress: 0,
        globalProgress: (currentStep + 1) / totalSteps
      });
      this.drawOutlineLayer();
    }
  },

  onReset() {
    this.setData({ currentStep: 0, progress: 0, playing: false, globalProgress: 0 });
    this.drawOutlineLayer();
  },

  onTogglePlay() {
    const { currentStep, progress, totalSteps, playing, loopCurrentStep } = this.data;

    // 单步循环模式：当前步已画完时点播放，重播当前步
    if (loopCurrentStep && !playing && progress >= 1) {
      this.setData({ progress: 0, playing: true });
      this.drawOutlineLayer();
      this.startPlay();
      return;
    }

    // 如果已全部绘制完成，点击播放则重新开始
    if (!playing && currentStep === totalSteps - 1 && progress >= 1) {
      this.setData({
        currentStep: 0,
        progress: 0,
        globalProgress: 0,
        playing: true
      });
      this.drawOutlineLayer();
      this.startPlay();
      return;
    }

    const newPlaying = !playing;
    this.setData({ playing: newPlaying });

    if (newPlaying) {
      this.startPlay();
    } else {
      // 暂停时清除定时器
      if (this.playTimer) {
        clearInterval(this.playTimer);
        this.playTimer = null;
      }
    }
  },

  startPlay() {
    const { speed, loopCurrentStep, drawing } = this.data;

    // baseSpeed 只按线条弧长算（不含填色时长）；步长含填色过渡时长（按高度折算）
    const bs = this._baseSpeedFor(drawing);
    const stepLengths = drawing.steps.map(step => getStepLength(step.strokes, bs));

    const interval = 50; // 50ms 间隔
    const pixelsPerInterval = (bs * speed) * (interval / 1000);

    this.playTimer = setInterval(() => {
      const { currentStep, progress, totalSteps } = this.data;
      const currentStepLength = stepLengths[currentStep] || 1;

      if (progress < 1) {
        // 根据当前步骤长度计算进度增量
        // 步骤越长，每次增加的进度越小
        const progressIncrement = pixelsPerInterval / currentStepLength;
        const newProgress = progress + progressIncrement;

        if (newProgress >= 1) {
          // 当前步骤完成
          const { loopCurrentStep } = this.data;
          if (loopCurrentStep) {
            // 单步循环：停在本步末尾，不再前进到下一步
            this.setData({
              progress: 1,
              globalProgress: (currentStep + 1) / this.data.totalSteps
            });
          } else if (currentStep < totalSteps - 1) {
            this.setData({
              currentStep: currentStep + 1,
              progress: 0,
              globalProgress: (currentStep + 1) / totalSteps
            });
          } else {
            // 全部完成
            this.setData({
              progress: 1,
              globalProgress: 1
            });
          }
        } else {
          // 计算全局进度：已完成步骤 + 当前步骤进度
          const globalProgress = (currentStep + newProgress) / totalSteps;
          this.setData({ progress: newProgress, globalProgress });
        }
        this.drawOutlineLayer();
      } else if (this.data.loopCurrentStep) {
        // 单步循环：当前步已画完，停止（onTogglePlay 负责重播当前步）
        this.setData({ playing: false });
        clearInterval(this.playTimer);
      } else if (currentStep < totalSteps - 1) {
        this.setData({
          currentStep: currentStep + 1,
          progress: 0,
          globalProgress: (currentStep + 1) / totalSteps
        });
        this.drawOutlineLayer();
      } else {
        // 播放结束
        this.setData({ playing: false });
        clearInterval(this.playTimer);
      }
    }, interval);
  },

  onSpeedChange(e) {
    const speeds = config.PLAY_SPEED_STEPS;
    const speedIndex = (this.data.speedIndex + 1) % speeds.length;
    this.setData({
      speedIndex,
      speed: speeds[speedIndex],
      speedText: speeds[speedIndex]
    });
  },

  onToggleOutline() {
    this.setData({ showOutline: !this.data.showOutline });
    this.drawOutlineLayer();
  },

  // 填色开关：是否播放填色步骤。切换后步长（填色步骤是否计 0）与缓存都变，
  // 正在播放则按新步长重启定时器；drawOutlineLayer 里 key 含 playFills 会自动重建缓存。
  onTogglePlayFills() {
    this.setData({ playFills: !this.data.playFills });
    this.drawOutlineLayer();
    if (this.data.playing) {
      if (this.playTimer) {
        clearInterval(this.playTimer);
        this.playTimer = null;
      }
      this.startPlay();
    }
  },

  // 单步循环：只循环播放当前步骤，方便反复看某一笔
  onToggleLoop() {
    const loop = !this.data.loopCurrentStep;
    this.setData({ loopCurrentStep: loop });
    // 开关切换时若正在播放，用新规则重启定时器（速度/循环参数在 startPlay 内读取）
    if (this.data.playing) {
      if (this.playTimer) {
        clearInterval(this.playTimer);
        this.playTimer = null;
      }
      this.startPlay();
    }
  },

  onProgressChange(e) {
    const globalProgress = e.detail.value;
    const { totalSteps } = this.data;
    const step = Math.min(Math.floor(globalProgress * totalSteps), totalSteps - 1);
    const stepProgress = globalProgress - (step / totalSteps);

    this.setData({
      currentStep: step,
      progress: stepProgress * totalSteps,
      globalProgress
    });
    this.drawOutlineLayer();
  },

  onUnload() {
    if (this.playTimer) {
      clearInterval(this.playTimer);
    }
  },

  // ========== 绘图模式相关方法 ==========

  // 触摸开始
  onTouchStart(e) {
    if (!this.canvasRect || e.touches.length < 1) return;
    const touches = e.touches;

    if (this.data.drawingMode) {
      // 绘制模式双指：收尾当前笔，转入双指缩放/平移（画着画着想挪画面/放大细节）
      if (touches.length >= 2) {
        if (this.currentStroke) {
          // 只有一个点 = 手指刚落下还没移动：直接丢弃，避免在落点留下杂点
          // （第二指落下说明是捏合手势，第一笔多半是误触）
          if (this.currentStroke.points.length > 1) {
            this.commitCurrentStroke();
          } else {
            this.currentStroke = null;
            this._drawFingerId = null;
            this.drawBrushLayer();
          }
        }
        // 套索中落下第二指：放弃圈选，交给缩放/平移
        if (this._currentTouchMode === 'lasso') {
          this._lassoPoints = [];
          this._drawFingerId = null;
          this.drawBrushLayer();
        }
        const midX = (touches[0].clientX + touches[1].clientX) / 2;
        const midY = (touches[0].clientY + touches[1].clientY) / 2;
        this._pinchMidX = midX;
        this._pinchMidY = midY;
        // 记录手势起始状态：缩放按起始距离比（锚定起始中点），
        // 平移按中点位移，二者都基于起始视图合成，避免逐帧累加漂移
        this._pinchStartDist = this.getTouchDistance(touches);
        this._pinchStartMidX = midX;
        this._pinchStartMidY = midY;
        this._pinchStartView = { scale: this.viewScale, tx: this.viewTx, ty: this.viewTy };
        this._currentTouchMode = 'pinchpan';
        return;
      }
      const t = touches[0];
      // 取色器：单指单击落点吸色（采样画布该处颜色设为当前色），不拖拽
      if (this.data.strokeType === 'colorpick') {
        this.applyColorPick(t.clientX, t.clientY);
        return;
      }
      // 填充工具：单指单击落点即填充当前颜色，不拖拽（第二指落下忽略）
      if (this.data.strokeType === 'fill') {
        this.applyFill(t.clientX, t.clientY);
        return;
      }
      // 套索填充：按下开始圈选，拖动连续记录点列，抬起与线条取交集填充
      if (this.data.strokeType === 'lassofill') {
        const [x, y] = this.toImagePoint(t.clientX, t.clientY);
        this._lassoPoints = [[x, y]];
        this._drawFingerId = t.identifier;
        this._currentTouchMode = 'lasso';
        this.drawBrushLayer(); // 首个圈选点立即预览
        return;
      }
      // 橡皮擦：按下即擦一次，之后拖动持续擦（见 move 分支）
      if (this.data.strokeType === 'eraser') {
        this.applyErase(t.clientX, t.clientY);
        this._drawFingerId = t.identifier;
        this._currentTouchMode = 'erase';
        return;
      }
      // 其他画笔：只用第一支手指绘制，忽略后续手指
      if (!this.currentStroke) {
        const [x, y] = this.toImagePoint(t.clientX, t.clientY);
        const { strokeColor, strokeWidth, strokeType } = this.data;
        this.currentStroke = {
          points: [[x, y]],
          width: strokeWidth,
          color: strokeColor,
          type: strokeType
        };
        this._drawFingerId = t.identifier;
        this._currentTouchMode = 'draw';
        this.drawBrushLayer();
      }
      return;
    }

    // 非绘制模式
    if (touches.length === 2) {
      // 双指：进入捏合缩放
      this._currentTouchMode = 'pinch';
      this._pinchLastDist = this.getTouchDistance(touches);
      return;
    }
    // 单指：进入平移
    this._panLastX = touches[0].clientX;
    this._panLastY = touches[0].clientY;
    this._currentTouchMode = 'pan';
  },

  // 收尾当前笔画：入操作栈并刷新画面（绘制/双指平移交接共用）。
  // 提交前做两步后处理（对显示/导出/放映回放全链路一致生效）：
  //  抽稀 —— 去掉离上一个点 <2px 的采样点（触摸抖动点，纯噪声），数据量减小、线更干净；
  //  直线化 —— 想画直线时手抖是常态，整体几乎沿一条线（偏差 <6%）就替换成首尾直线段。
  commitCurrentStroke() {
    const stroke = this.currentStroke;
    this.currentStroke = null;
    this._drawFingerId = null;
    if (stroke) {
      if (stroke.points.length > 2) {
        const thinned = this.thinStrokePoints(stroke.points);
        const snapped = this.trySnapToLine(thinned);
        stroke.points = snapped || thinned;
      }
      // 抽稀后可能只剩单点（短笔画抖动点全被滤掉），单点画笔仍能画成圆点，保留
      this.pushUserAction({ kind: 'stroke', stroke });
      this.drawBrushLayer(); // currentStroke 已置空，清掉顶层正在绘制的笔
      this.invalidateShareCover();
    }
  },

  // 抽稀：相邻两点距离 <2px 的采样点直接丢弃（保留首点；移动超过阈值才记录）。
  // 返回新点列（首点保留；可能只剩 1 个点）。
  thinStrokePoints(points) {
    const out = [points[0]];
    for (let i = 1; i < points.length; i++) {
      const [px, py] = out[out.length - 1];
      const [x, y] = points[i];
      const dx = x - px, dy = y - py;
      if (dx * dx + dy * dy >= 4) out.push([x, y]);
    }
    return out;
  },

  // 直线化：笔画整体几乎沿一条直线（每个采样点离首尾连线的距离都 < max(2px, 6%总长)）
  // 时，替换成首尾两点 —— 手绘直线变得平直。明显弯曲的笔画原样返回 null。
  trySnapToLine(points) {
    if (points.length < 3) return null;
    const [x1, y1] = points[0];
    const [x2, y2] = points[points.length - 1];
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len < 12) return null; // 太短的笔画没有"直线化"的意义
    const tol = Math.max(2, len * 0.06);
    const tol2 = tol * tol;
    for (let i = 1; i < points.length - 1; i++) {
      const [x, y] = points[i];
      // 点到线段距离的平方（避免开方）：d = |cross| / len
      const cross = dx * (y - y1) - dy * (x - x1);
      const d2 = (cross * cross) / (len * len);
      if (d2 > tol2) return null;
    }
    return [[x1, y1], [x2, y2]];
  },

  // 追加一个用户操作（笔画/填充），并记录撤销增量（add 的逆操作=删最后一条）
  pushUserAction(action) {
    this.userActions.push(action);
    if (!this._undoStack) this._undoStack = [];
    this._undoStack.push({ type: 'add' });
    // 先把操作数对齐到最新：drawOutlineLayer/drawHistoryLayer 的缓存失配检查
    // 才不会触发全量重建（增量路径的前提；删/换操作不会预对齐，仍走全量重建）
    this._actionCount = this.userActions.length;
    if (action.kind === 'stroke') {
      // 增量优化：append 时不重画全部笔画 —— 只把这一条画进现有 strokeCache
      // （画 50 笔后每笔提交都 O(n) 全量重绘，低端机会卡）
      this._appendStrokeToCache(action);
    } else {
      // 填充：重建填充缓存（stroke 缓存不受影响）
      this.rebuildFillCache();
    }
    this.drawOutlineLayer();
    this.drawHistoryLayer();
  },

  // 把一条新追加的笔画画进现有 strokeCache（append 专用增量路径）。
  // 只有缓存"已包含全部既有操作"时才能直接追加；缓存缺失/尺寸不符则整层
  // 重建一次（重建本身会画全部操作，含这条新笔画），不能追加后再补画。
  _appendStrokeToCache(action) {
    if (action.kind !== 'stroke') return;
    const cache = this.strokeCache;
    const valid = !!(cache && cache.getContext && cache.width === this.canvasWidth && cache.height === this.canvasHeight);
    if (!valid) {
      this.rebuildStrokeCache();
      return;
    }
    const ctx = cache.getContext('2d');
    ctx.save();
    this.drawUserStroke(ctx, action.stroke);
    ctx.restore();
  },

  // 触摸移动
  onTouchMove(e) {
    if (!this.canvasRect) return;
    const touches = e.touches;
    const mode = this._currentTouchMode;

    if (mode === 'draw' && this.currentStroke && touches.length >= 1) {
      // 绘制：找到当前绘图手指（identifier 可能变化），追加坐标点，只重画顶层
      const t = touches.find(tt => tt.identifier === this._drawFingerId) || touches[0];
      const [x, y] = this.toImagePoint(t.clientX, t.clientY);
      this.currentStroke.points.push([x, y]);
      this.drawBrushLayer();
      return;
    }

    if (mode === 'lasso' && touches.length >= 1) {
      // 套索圈选：找当前圈选手指，追加坐标点（图像坐标），只重画顶层预览。
      // 第二指落下的情况已在 onTouchStart 处理（清预览并转 pinchpan），这里只兜底。
      const t = touches.find(tt => tt.identifier === this._drawFingerId);
      if (!t) {
        if (touches.length >= 2) { this._lassoPoints = []; this.drawBrushLayer(); }
        return;
      }
      const [x, y] = this.toImagePoint(t.clientX, t.clientY);
      const pts = this._lassoPoints;
      const last = pts[pts.length - 1];
      if (last) {
        const jump = Math.hypot(x - last[0], y - last[1]);
        // 防呆：相邻点距离超过画布对角线一半 = 坏坐标事件，丢弃，
        // 否则单个野点会把套索多边形撑成跨画布的大块
        const diag = Math.hypot(this.canvasWidth, this.canvasHeight) / 2;
        if (jump > diag) return;
      }
      pts.push([x, y]);
      this.drawBrushLayer();
      return;
    }

    if (mode === 'pinch' && touches.length >= 2) {
      // 捏合缩放：以画布中心为缩放中心，两指间距变化 -> 缩放倍率变化
      const dist = this.getTouchDistance(touches);
      if (this._pinchLastDist > 0 && dist > 0) {
        const ratio = dist / this._pinchLastDist;
        this.viewScale = Math.min(5, Math.max(0.3, this.viewScale * ratio));
        this._pinchLastDist = dist;
        this.renderView();
      }
      return;
    }

    if (mode === 'pinchpan' && touches.length >= 2) {
      // 绘制模式双指缩放/平移：缩放倍率来自两指间距变化（锚定起始中点），
      // 平移来自两指中点位移；都基于"起始视图"合成，不逐帧累加
      const dist = this.getTouchDistance(touches);
      const midX = (touches[0].clientX + touches[1].clientX) / 2;
      const midY = (touches[0].clientY + touches[1].clientY) / 2;
      const startView = this._pinchStartView;
      if (startView && this._pinchStartDist > 0 && dist > 0 && this.canvasRect) {
        const newScale = Math.min(5, Math.max(0.3, (startView.scale * dist) / this._pinchStartDist));
        // 锚点 = 起始中点（相对画布中心）：缩放时该点处的图像内容保持不动
        const anchorX = this._pinchStartMidX - this.canvasRect.left - this.canvasWidth / 2;
        const anchorY = this._pinchStartMidY - this.canvasRect.top - this.canvasHeight / 2;
        const factor = newScale / startView.scale;
        this.viewScale = newScale;
        this.viewTx = anchorX - factor * (anchorX - startView.tx) + (midX - this._pinchStartMidX);
        this.viewTy = anchorY - factor * (anchorY - startView.ty) + (midY - this._pinchStartMidY);
        this.renderView();
      }
      this._pinchMidX = midX;
      this._pinchMidY = midY;
      return;
    }

    if (mode === 'erase' && touches.length >= 1) {
      // 橡皮擦拖动：持续擦除经过之处命中的用户内容
      const t = touches.find(tt => tt.identifier === this._drawFingerId) || touches[0];
      this.applyErase(t.clientX, t.clientY);
      return;
    }

    if (mode === 'pan' && touches.length === 1) {
      // 平移：单指拖动
      const dx = touches[0].clientX - this._panLastX;
      const dy = touches[0].clientY - this._panLastY;
      this.viewTx += dx;
      this.viewTy += dy;
      this._panLastX = touches[0].clientX;
      this._panLastY = touches[0].clientY;
      this.renderView();
    }
  },

  // 触摸结束
  onTouchEnd(e) {
    const mode = this._currentTouchMode;
    const remaining = (e.touches && e.touches.length) || 0;

    if (mode === 'draw' && this.currentStroke) {
      // 仅当绘图手指本身抬起时才收尾（第二只多余手指抬起不应结束当前笔）
      const stillDrawing = e.touches.some(t => t.identifier === this._drawFingerId);
      if (!stillDrawing) {
        this.commitCurrentStroke();
      }
    }

    if (mode === 'lasso') {
      // 仅当圈选手指本身抬起时才收尾（套索模式同一时刻只有一指）
      const stillLasso = e.touches.some(t => t.identifier === this._drawFingerId);
      if (!stillLasso) {
        if (this._lassoPoints && this._lassoPoints.length >= 3) {
          this._drawFingerId = null;
          this.commitLasso(); // 圈内与线条取交集，封闭块填充
        } else {
          // 圈得太小（拖成了一次点击）：不产生填充，直接丢弃
          this._lassoPoints = [];
          this._drawFingerId = null;
        }
        this.drawBrushLayer(); // 清掉顶层的套索预览
      }
      return;
    }

    if (mode === 'pinch') {
      // 双指中仍有一指：转为单指平移（从剩余指开始）
      if (remaining === 1) {
        this._panLastX = e.touches[0].clientX;
        this._panLastY = e.touches[0].clientY;
        this._currentTouchMode = 'pan';
        this._pinchLastDist = 0;
        return;
      }
    }

    if (mode === 'pinchpan') {
      // 绘制模式双指缩放/移动结束：不在剩余手指处自动起新笔（会落下杂点），
      // 新的一笔从下次 touchstart 开始
    }

    if (remaining === 0) {
      this._currentTouchMode = null;
      this._pinchLastDist = 0;
      this._pinchStartDist = 0;
      this._pinchStartView = null;
    }
  },

  // 切换画笔类型：点击某支画笔进入绘制模式；再点同一支则退出绘制模式
  onStrokeTypeSelect(e) {
    const strokeType = e.currentTarget.dataset.type;
    const isSameBrush = this.data.drawingMode && this.data.strokeType === strokeType;

    if (isSameBrush) {
      // 退出绘制模式
      this.setData({ drawingMode: false });
    } else {
      // 选中画笔，进入绘制模式
      this.setData({ drawingMode: true, strokeType });
    }
  },

  // 切换颜色
  onColorSelect(e) {
    const strokeColor = e.currentTarget.dataset.color;
    const isCustomColor = !this.data.colorOptions.includes(strokeColor);
    this.setData({ strokeColor, isCustomColor });
  },

  // 打开自定义颜色 popover（点"颜色"入口时由 onCategoryTap 触发）
  // 注：颜色选择器以 popover 形式直接弹出，收起即当前色，无确认按钮、不回退。

  // 关闭颜色 popover：收起即生效，当前选中什么颜色就是什么颜色（不回退）
  onCancelColorPicker() {
    this.setData({ showColorPicker: false });
  },

  // 颜色实时变化（组件内拖动/输入/点预设时触发，实时预览到画笔；收起时即为该色）
  onColorPickerChange(e) {
    const hex = e.detail.hex;
    this.setData({
      strokeColor: hex,
      isCustomColor: !this.data.colorOptions.includes(hex)
    });
    this._refreshCategories();
  },

  // 确定选择自定义颜色
  onConfirmColorPicker() {
    this.setData({ showColorPicker: false });
  },

  // 切换笔画粗细
  onStrokeWidthSelect(e) {
    const strokeWidth = Number(e.currentTarget.dataset.width);
    const isCustomWidth = !this.data.presetWidths.includes(strokeWidth);
    this.setData({ strokeWidth, isCustomWidth });
  },

  // 滑动条调整粗细（拖动中 bindchanging 与结束时 bindchange 都会触发，更新预览）
  onWidthSliderChange(e) {
    const strokeWidth = Number(e.detail.value);
    const isCustomWidth = !this.data.presetWidths.includes(strokeWidth);
    this.setData({ strokeWidth, isCustomWidth });
    this._refreshCategories();
  },

  // 清除用户绘制
  onClearUserDrawings() {
    wx.showModal({
      title: '确认清除',
      content: '确定要清除所有绘制内容吗？',
      success: (res) => {
        if (res.confirm) {
          if (this.userActions.length > 0) {
            if (!this._undoStack) this._undoStack = [];
            this._undoStack.push({ type: 'clear', actions: this.userActions.slice() });
          }
          this.userActions = [];
          this.currentStroke = null;
          this._lassoPoints = [];
          this._actionCount = -1;
          this.drawOutlineLayer();
          this.drawHistoryLayer();
          this.drawBrushLayer();
          this.invalidateShareCover();
          wx.showToast({
            title: '已清除',
            icon: 'success'
          });
        }
      }
    });
  },

  // 合并三层画布 + 当前动画笔画 + Logo 到一张离屏画布（保存/分享封面共用）
  // 完成后回调 (offscreenCanvas, tempFilePath)
  buildMergedOffscreenCanvas(callback) {
    if (!this.canvasContext || !this.canvas) {
      wx.showToast({ title: 'Canvas 未初始化', icon: 'none' });
      return;
    }
    if (!this.data.drawing) {
      wx.showToast({ title: '暂无图案内容', icon: 'none' });
      return;
    }

    // 等待一小段时间确保绘制完成
    setTimeout(() => {
      try {
        // 先刷新底层缓存，确保 outlineCache/doneCache 为最新（步骤/轮廓可能已变化）
        this.drawOutlineLayer();

        // 创建离屏 2D canvas 实例（尺寸与画布相同），用于合并
        const offscreenCanvas = wx.createOffscreenCanvas({
          type: '2d',
          width: this.canvasWidth,
          height: this.canvasHeight
        });
        const offscreenCtx = offscreenCanvas.getContext('2d');

        // 填充白色背景
        offscreenCtx.fillStyle = '#FFFFFF';
        offscreenCtx.fillRect(0, 0, this.canvasWidth, this.canvasHeight);

        // 按层序合成（使用离屏缓存，导出不受当前缩放/平移视图影响，始终为完整原图）
        if (this.outlineCache) offscreenCtx.drawImage(this.outlineCache, 0, 0);
        // 填充在图案线条之下（涂色本效果）
        if (this.fillCache) offscreenCtx.drawImage(this.fillCache, 0, 0);
        if (this.doneCache) offscreenCtx.drawImage(this.doneCache, 0, 0);
        // 用户手绘笔画在图案线条之上
        if (this.strokeCache) offscreenCtx.drawImage(this.strokeCache, 0, 0);

        // 当前动画笔画（按 viewBox 变换绘制到导出画布）
        this.drawCurrentStepToCtx(offscreenCtx);

        // 使用 wx.getImageInfo 加载 Logo 图片
        const logoPath = `${config.BASE_URL}/../stepdraw.png`;

        wx.getImageInfo({
          src: logoPath,
          success: (info) => {
            const logoImage = offscreenCanvas.createImage();
            logoImage.src = info.path;

            logoImage.onload = () => {
              // 绘制 Logo（右下角），按原始宽高比缩放，只限制高度
              const logoHeight = this.canvasHeight * 0.03;
              const logoWidth = logoHeight * (info.width / info.height);
              const logoX = this.canvasWidth - logoWidth;
              const logoY = this.canvasHeight - logoHeight;

              offscreenCtx.drawImage(logoImage, logoX, logoY, logoWidth, logoHeight);

              this.offscreenToTempFile(offscreenCanvas, (tempFilePath) => {
                callback(offscreenCanvas, tempFilePath);
              });
            };

            logoImage.onerror = () => {
              this.offscreenToTempFile(offscreenCanvas, (tempFilePath) => {
                callback(offscreenCanvas, tempFilePath);
              });
            };
          },
          fail: () => {
            this.offscreenToTempFile(offscreenCanvas, (tempFilePath) => {
              callback(offscreenCanvas, tempFilePath);
            });
          }
        });
      } catch (err) {
        console.error('合并画布异常:', err);
        wx.showToast({ title: '图片生成失败', icon: 'none' });
      }
    }, 100);
  },

  // 将当前步骤（已完成笔画 + 正在动画的笔画）绘制到目标 ctx
  drawCurrentStepToCtx(ctx) {
    const { drawing, currentStep, progress } = this.data;
    const { scale, offsetX, offsetY } = this.getTransform();
    const currentStepData = drawing.steps[currentStep];
    if (!currentStepData || currentStepData.strokes.length === 0) return;

    const erased = collectErasedIds(drawing, currentStep);
    const strokes = currentStepData.strokes.filter(
      s => !isEraseStroke(s) && !(s.id && erased.has(s.id))
    );
    if (strokes.length === 0) return;
    const totalStrokes = strokes.length;
    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);
    // 与 drawOutlineLayer 同口径（线条=弧长、填色=按高度折算过渡时长）
    const progresses = this._stepStrokeProgresses(strokes, progress, this._baseSpeedFor(drawing));
    for (let i = 0; i < totalStrokes; i++) {
      const s = strokes[i];
      const p = progresses[i];
      if (isPatternFillStroke(s)) {
        if (this.data.playFills) renderPatternFillStrokeWithSweep(ctx, s, p);
        continue;
      }
      if (p <= 0) continue;
      this.drawStroke(ctx, s, p, p < 1 ? config.PLAY_STROKE_COLOR : '#000', p < 1, scale);
    }
    ctx.restore();
  },

  // 离屏画布导出临时文件
  offscreenToTempFile(offscreenCanvas, cb) {
    wx.canvasToTempFilePath({
      canvas: offscreenCanvas,
      x: 0,
      y: 0,
      width: this.canvasWidth,
      height: this.canvasHeight,
      destWidth: this.canvasWidth,
      destHeight: this.canvasHeight,
      success: (res) => cb(res && res.tempFilePath),
      fail: (err) => {
        console.error('导出失败:', err);
        cb(null);
      }
    });
  },

  // 导出图片
  onExportDrawing() {
    wx.showLoading({ title: '导出中...' });
    this.buildMergedOffscreenCanvas((offscreenCanvas, tempFilePath) => {
      wx.hideLoading();
      if (!tempFilePath) {
        wx.showToast({ title: '导出失败', icon: 'none' });
        return;
      }
      // 保存的图片即最新画面，直接作为分享封面缓存
      this._shareImagePath = tempFilePath;
      this.saveTempImage(tempFilePath);
    });
  },

  // 保存临时图片到相册
  saveTempImage(tempFilePath) {
    wx.saveImageToPhotosAlbum({
      filePath: tempFilePath,
      success: () => {
        wx.showToast({ title: '已保存到相册', icon: 'success' });
      },
      fail: (err) => {
        console.error('保存失败:', err);
        wx.showToast({ title: '保存失败', icon: 'none' });
      }
    });
  },

  // 放映：跳转到 show 页，先播放参考图案，再按时间序回放用户内容（笔画+填充）。
  // 数据经 globalData 传递（笔画点列可能上百个、填充掩码是位图，走 URL query 又长又丑）。
  // 传完整的 userActions（时间序混排的笔画与填充）：show 页回放时笔画按弧长生长、
  // 填充直接填入，且填充垫在图案黑线之下（与详情页涂色本效果一致）。
  onShowAction() {
    if (!this.data.drawing) return;
    const app = getApp();
    app.globalData.replayPayload = {
      drawing: this.data.drawing,
      userActions: this.userActions.slice(),
      // 放映上限：show 页只回放 detail 已播到的步骤（含该步），不提前露出未播步骤
      playedStep: this.data.currentStep,
      id: this.drawingId // show 页分享用（放映分享只回放图案，用户内容是本地数据无法随链接走）
    };
    wx.navigateTo({ url: '/pages/show/show' });
  },

  // 用户笔画/画面变化后，缓存的分享封面作废，延时后台重新生成
  invalidateShareCover() {
    this._shareImagePath = null;
    if (this._coverRegenTimer) clearTimeout(this._coverRegenTimer);
    this._coverRegenTimer = setTimeout(() => this.generateShareCover(), 800);
  },

  // 后台生成分享封面（复用保存图片的合并逻辑），完成后缓存临时文件路径
  // 分享回调必须同步返回，所以封面要提前/后台生成好
  generateShareCover() {
    if (this._shareGenerating || !this.canvasesReady) return;
    this._shareGenerating = true;
    this.buildMergedOffscreenCanvas((offscreenCanvas, tempFilePath) => {
      this._shareGenerating = false;
      if (tempFilePath) this._shareImagePath = tempFilePath;
    });
  },

  // 工具栏分享按钮点击：标记本次分享来自按钮，用用户绘制画面作封面。
  // bindtap 先于 onShareAppMessage 触发；右上角菜单分享不会走这里，仍用 JSON 缩略图。
  onShareButtonTap() {
    this._shareFromButton = true;
  },

  /**
   * 分享给朋友
   * - 工具栏分享按钮：封面 = 用户绘制画面 + Logo（保存逻辑生成的合成图）
   * - 右上角菜单分享：封面 = JSON 数据里的图案缩略图
   */
  onShareAppMessage() {
    const { drawing } = this.data;
    const drawingId = this.drawingId || "";
    const fromButton = this._shareFromButton;
    this._shareFromButton = false;

    const shareInfo = {
      title: drawing ? `我发现一个宝藏小程序 Step Draw，一起来画${drawing.name}吧！` : "我发现一个宝藏小程序 Step Draw，一起来画画吧",
      // id 含多级路径（如 quickdraw/cat/xxx），必须整体编码，否则微信分享会按 / 截断
      path: `/pages/detail/detail?id=${encodeURIComponent(drawingId)}`
    };

    if (fromButton && this._shareImagePath) {
      shareInfo.imageUrl = this._shareImagePath;
    } else {
      shareInfo.imageUrl = drawing && drawing.thumbnail ? config.getAssetUrl(drawing.thumbnail) : undefined;
      // 按钮分享但封面还没生成好：兜底缩略图，后台补生成，下次按钮分享即可使用
      if (fromButton && !this._shareImagePath) this.generateShareCover();
    }
    console.log(shareInfo)
    return shareInfo;
  },

  /**
   * 分享到朋友圈（与菜单分享一致，用 JSON 缩略图）
   */
  onShareTimeline() {
    const { drawing } = this.data;
    const drawingId = this.drawingId || "";

    return {
      title: drawing ? `我发现一个宝藏小程序 Step Draw，一起来画${drawing.name}吧！` : "我发现一个宝藏小程序 Step Draw，一起来画画吧！",
      query: `id=${encodeURIComponent(drawingId)}`,
      imageUrl: drawing && drawing.thumbnail ? config.getAssetUrl(drawing.thumbnail) : undefined
    };
  },

  // 撤销上一操作（笔画/填充/擦除共用增量栈）。
  // add 的逆操作=删最后一条；erase 的逆操作=把擦掉的按原下标放回；
  // clear 的逆操作=整体恢复。与橡皮擦"删中间某条"配合，撤销才不会删错对象。
  onUndo() {
    if (!this._undoStack || this._undoStack.length === 0) return;
    const delta = this._undoStack.pop();
    if (delta.type === 'add') {
      this.userActions.pop();
    } else if (delta.type === 'erase') {
      this.userActions.splice(delta.index, 0, delta.action);
    } else if (delta.type === 'clear') {
      this.userActions = delta.actions;
    }
    // 操作数变化后，drawOutlineLayer/drawHistoryLayer 会自动重建填充+笔画缓存
    this.drawOutlineLayer();
    this.drawHistoryLayer();
    this.invalidateShareCover();
  }
})

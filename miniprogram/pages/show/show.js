function distance(p1, p2) {
  const dx = p2[0] - p1[0];
  const dy = p2[1] - p1[1];
  return Math.sqrt(dx * dx + dy * dy);
}

function getStrokeLength(stroke) {
  const points = stroke && stroke.points;
  if (!points || points.length < 2) return 0;
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += distance(points[i - 1], points[i]);
  }
  return length;
}

function isPatternFillStroke(stroke) {
  if (!stroke) return false;
  if (stroke.type === 'fill') return true;
  return stroke.width === 0
    && typeof stroke.fill === 'string'
    && stroke.fill !== 'none';
}

// 擦除笔画（分步教程"画了又擦"的辅助线）：type==='erase'，只带 targetId（指向被擦线的
// 唯一 id）与 targetStep（被擦线首现步号），本身无 points/几何，不直接画到画布。
// 回放时收集已触发（所在步骤已播放到）的 erase，把对应 targetId 从当前画面移除。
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

// 填色笔画的扫光过渡时长（墙钟秒，1× 档）：按填色块"高度"折算，让扫光前沿以恒定
// 速度自上而下扫过——大色块填满久一点、小的快一点，避免"大的显得很快、小的又偏慢"。
// 时长 = clamp(高度 / FILL_FADE_SPEED, MIN, MAX)，高度用包围盒高（扫光方向），无
// points 时退回 MIN。与 web 端 fillFadeSeconds 同值同口径（三端一致）。
const FILL_FADE_SPEED = 8;   // 扫光前沿速度（viewBox 单位 / 秒）
const FILL_FADE_MIN = 0.15;  // 下限：极小色块仍保留可感知过渡
const FILL_FADE_MAX = 1.5;   // 上限：极大色块不拖太久
function fillFadeSeconds(stroke) {
  const pts = Array.isArray(stroke.points) ? stroke.points : null;
  let h = 0;
  if (pts && pts.length >= 2) {
    let minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < pts.length; i++) { if (pts[i][1] < minY) minY = pts[i][1]; if (pts[i][1] > maxY) maxY = pts[i][1]; }
    h = Math.max(0, maxY - minY);
  }
  const s = h / FILL_FADE_SPEED;
  return Math.max(FILL_FADE_MIN, Math.min(FILL_FADE_MAX, s));
}

// 单条笔画的"线条弧长"（不含填色时长）。算基础速度时只用线条弧长，避免"填色时长
// 依赖 baseSpeed、baseSpeed 又依赖填色时长"的循环。隐藏笔画记 0。
function getLineLength(stroke) {
  if (stroke.hidden) return 0;
  if (isEraseStroke(stroke) || isPatternFillStroke(stroke)) return 0;
  if (typeof stroke.length === 'number' && stroke.length > 0) return stroke.length;
  return getStrokeLength(stroke);
}

// 填色笔画的播放长度（单位同线条弧长）= 按高度折算的过渡秒数 × 基础速度。
function getFillPlayLength(stroke, baseSpeed) {
  if (stroke.hidden) return 0;
  if (!isPatternFillStroke(stroke)) return 0;
  return fillFadeSeconds(stroke) * (baseSpeed || config.MIN_BASE_PLAY_SPEED);
}

// 笔画的静态播放长度（不含填色过渡时长）：填色记 0（其过渡时长动态、依赖 baseSpeed，
// 走 getFillPlayLength/getStepLength），普通笔画 = 弧长。
function getStrokePlayLength(stroke) {
  if (stroke.hidden) return 0; // 隐藏笔画不占播放时间（填色块也在此归零）
  if (isEraseStroke(stroke) || isPatternFillStroke(stroke)) return 0;
  if (typeof stroke.length === 'number' && stroke.length > 0) return stroke.length;
  return getStrokeLength(stroke);
}

// 一个步骤的播放长度：线条弧长 + 填色过渡时长（每条 = fillFadeSeconds*baseSpeed）。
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

// 整幅线条总弧长（不含填色时长）：算基础速度的输入（adaptiveBaseSpeed 只吃线条长度）。
function lineTotalLength(steps) {
  let t = 0;
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    for (let j = 0; j < st.strokes.length; j++) t += getLineLength(st.strokes[j]);
  }
  return t;
}

// hex 颜色 → [r,g,b]；非 hex（rgba()/命名色等）返回 null（供扫光遮罩构造同色透明端）。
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

// 折线累计弧长数组（polylineCumLens）：lens[i] = 前 i 段总长，lens[0]=0
function polylineCumLens(pts) {
  const lens = [0];
  for (let i = 1; i < pts.length; i++) lens.push(lens[i - 1] + distance(pts[i - 1], pts[i]));
  return lens;
}

// 弧长比例 t(0..1) 对应的切点：si=落点段下标、f=段内比例、cut=切点坐标（供拆线滑块/最大转折定位）
function pointAtRatio(pts, t) {
  if (!pts || pts.length < 2) return { si: 1, f: 0, cut: pts ? pts[pts.length - 1] : null };
  const lens = polylineCumLens(pts);
  const total = lens[lens.length - 1];
  if (total <= 0) return { si: 1, f: 0, cut: pts[1] || pts[0] };
  const target = Math.max(0, Math.min(1, t)) * total;
  let si = 1;
  for (let i = 1; i < pts.length; i++) { if (lens[i] >= target) { si = i; break; } }
  const segLen = lens[si] - lens[si - 1];
  const f = segLen > 0 ? (target - lens[si - 1]) / segLen : 0;
  const a = pts[si - 1], b = pts[si];
  const cut = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  return { si: si, f: f, cut: cut };
}

// 折线转折最大的内部顶点：相邻两段转向角最大的顶点，返回 {idx, ratio}；无有效转折返回 null
function maxTurnPoint(pts) {
  if (!pts || pts.length < 3) return null;
  const lens = polylineCumLens(pts);
  const total = lens[lens.length - 1];
  if (total <= 0) return null;
  let bestIdx = -1, bestTurn = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const ax = pts[i][0] - pts[i - 1][0], ay = pts[i][1] - pts[i - 1][1];
    const bx = pts[i + 1][0] - pts[i][0], by = pts[i + 1][1] - pts[i][1];
    const la = Math.sqrt(ax * ax + ay * ay), lb = Math.sqrt(bx * bx + by * by);
    if (la <= 0 || lb <= 0) continue;
    let cos = (ax * bx + ay * by) / (la * lb);
    cos = Math.max(-1, Math.min(1, cos));
    const turn = Math.acos(cos); // 0=顺直, π=掉头
    if (turn > bestTurn) { bestTurn = turn; bestIdx = i; }
  }
  if (bestIdx < 0) return null;
  return { idx: bestIdx, ratio: lens[bestIdx] / total };
}

const config = require('../../config');
const { tintMask } = require('../../utils/fill');
const { getStrokePath, fillStrokePath, bindCanvas, tracePathToCtx, fillTracedPath, clipTracedPath } = require('../../utils/strokePath');
const { request } = require('../../utils/request');

// 录制字幕排版：底部固定留出字幕区，图案整体等比缩到上方区域，避免文字压图案。
const REC_TIP_FONT_DIV = 20;
const REC_TIP_MAX_W_RATIO = 0.86;
const REC_TIP_LINE_H_RATIO = 1.32;

function measureRecTip(ctx, text, w) {
  const baseSize = Math.max(12, Math.round(w / REC_TIP_FONT_DIV));
  const maxW = w * REC_TIP_MAX_W_RATIO;
  ctx.font = '500 ' + baseSize + 'px sans-serif';
  if (ctx.measureText(text).width <= maxW) {
    const lineH = Math.round(baseSize * REC_TIP_LINE_H_RATIO);
    return { lines: [text], size: baseSize, lineH: lineH, height: lineH };
  }
  const mid = Math.ceil(text.length / 2);
  const l1 = text.slice(0, mid), l2 = text.slice(mid);
  const maxLine = Math.max(ctx.measureText(l1).width, ctx.measureText(l2).width, 1);
  const size = Math.max(10, Math.round(baseSize * Math.max(0.6, maxW / maxLine)));
  const lineH = Math.round(size * REC_TIP_LINE_H_RATIO);
  return { lines: [l1, l2], size: size, lineH: lineH, height: lineH * 2 };
}

function recTipFooterHeight(w, maxLines) {
  const baseSize = Math.max(12, Math.round(w / REC_TIP_FONT_DIV));
  const lineH = baseSize * REC_TIP_LINE_H_RATIO;
  const gap = Math.max(8, Math.round(w * 0.025));
  return Math.ceil(lineH * maxLines + gap);
}

Page({
  data: {
    drawing: null,
    currentStep: 0,
    progress: 0,
    playing: false,
    speed: 1,
    totalSteps: 0,
    globalProgress: 0,
    canvasW: 0,
    canvasH: 0,
    showOutline: false,
    playFills: true,
    // 填充渐变（扫光揭示）开关：开=填色块自上而下渐显；关=到达即整块直接填充。
    // 默认开。不影响播放时长口径，只改当前步的过渡渲染。
    fillSweep: true,
    recShowTip: true,
    hasUserStrokes: false,
    phaseText: '',
    showRecordBtn: false,
    recording: false,
    recordProgress: 0,
    showSortBtn: false,
    showSortPanel: false,
    editor: null
  },

  outlineCanvas: null,
  outlineCtx: null,
  canvasesReady: false,
  outlineCache: null,
  doneCache: null,

  userActions: [],
  userIndex: 0,
  userProgress: 0,
  _phase: 'pattern',
  _fillTintCache: {},
  _patternEndStep: null,

  // 录制状态
  _recorder: null,
  _recordMirror: null,
  _recording: false,
  _recordStarting: false,
  _rec: null,
  _recErr: null,
  _recMaxDurSec: 600,
  _recDone: false,
  _recSpeed: 1,
  _recLastTick: 0,
  _recShiftX: 0,
  _recShiftY: 0,
  _pausedForRecord: false,

  onLoad(options) {
    const drawingId = options.id ? decodeURIComponent(options.id) : '';
    this.drawingId = drawingId;

    const app = getApp();
    const payload = app.globalData.replayPayload;
    app.globalData.replayPayload = null;

    if (payload && payload.drawing) {
      this.userActions = payload.userActions || [];
      if (payload.id) this.drawingId = payload.id;
      this._patternEndStep = typeof payload.playedStep === 'number'
        ? payload.playedStep
        : payload.drawing.steps.length - 1;
      this.setData({
        drawing: payload.drawing,
        totalSteps: payload.drawing.steps.length,
        globalProgress: 0,
        hasUserStrokes: this.userActions.length > 0
      });
      wx.setNavigationBarTitle({ title: payload.drawing.name || '放映' });
    } else {
      this._patternEndStep = null;
      this.loadDrawing(drawingId);
    }

    const systemInfo = wx.getSystemInfoSync();
    this.setData({
      canvasW: Math.max(80, Math.floor(systemInfo.windowWidth)),
      canvasH: Math.max(80, Math.floor(systemInfo.windowHeight))
    });
  },

  onReady() {
    const query = wx.createSelectorQuery().in(this);
    query.select('#outlineCanvas').fields({ node: true, size: true });
    query.exec((res) => {
      if (!res || !res[0]) return;
      const canvas = res[0].node;
      canvas.width = Math.floor(res[0].width);
      canvas.height = Math.floor(res[0].height);
      this.outlineCanvas = canvas;
      this.outlineCtx = bindCanvas(canvas.getContext('2d'), canvas);
      this.canvasWidth = Math.floor(res[0].width);
      this.canvasHeight = Math.floor(res[0].height);
      this.canvasesReady = true;
      if (this.data.drawing) {
        this.drawOutlineLayer();
        this.startAutoPlay();
      }
    });
  },

  onUnload() {
    if (this.playTimer) clearInterval(this.playTimer);
    if (this._tapTimer) clearTimeout(this._tapTimer);
    if (this._recording || this._recorder) {
      this._stopRecording(true);
    } else {
      this._recording = false;
      this.releaseRecordMirror();
    }
  },

  onShareAppMessage() {
    const { drawing } = this.data;
    const drawingId = this.drawingId || '';
    return {
      title: drawing ? `我发现一个宝藏小程序 Step Draw，一起来看${drawing.name}怎么画！` : '我发现一个宝藏小程序 Step Draw，一起来看吧',
      path: `/pages/show/show?id=${encodeURIComponent(drawingId)}`,
      imageUrl: drawing && drawing.thumbnail ? config.getAssetUrl(drawing.thumbnail) : undefined
    };
  },

  loadDrawing(id) {
    wx.showLoading();
    wx.request({
      url: config.getDrawingUrl(id),
      success: (res) => {
        const drawing = res.data;
        wx.hideLoading();
        this.setData({ drawing: drawing, totalSteps: drawing.steps.length, globalProgress: 0 }, () => {
          if (this.canvasesReady) {
            this.drawOutlineLayer();
            this.startAutoPlay();
          }
        });
      },
      fail: (err) => {
        wx.hideLoading();
        console.error('加载图案失败:', err);
        wx.showToast({ title: '加载失败', icon: 'none' });
      }
    });
  },

  startAutoPlay() {
    if (this._autoPlayStarted) return;
    if (!this.data.drawing || !this.canvasesReady) return;
    this._autoPlayStarted = true;
    this.setData({ playing: true });
    this.startPlay();
  },

  getTransform() {
    const width = this.canvasWidth;
    const height = this.canvasHeight;
    const viewBox = this.data.drawing.viewBox;
    const square = Math.min(width, height);
    const patternWidth = viewBox[2] - viewBox[0];
    const patternHeight = viewBox[3] - viewBox[1];
    const scale = Math.min(square / patternWidth, square / patternHeight);
    const squareLeft = (width - square) / 2;
    const squareTop = (height - square) / 2;
    const offsetX = squareLeft + (square - patternWidth * scale) / 2 - viewBox[0] * scale;
    const offsetY = squareTop + (square - patternHeight * scale) / 2 - viewBox[1] * scale;
    return { scale: scale, offsetX: offsetX, offsetY: offsetY };
  },

  createLayer() {
    return wx.createOffscreenCanvas({ type: '2d', width: this.canvasWidth, height: this.canvasHeight });
  },

  rebuildDoneCache() {
    if (!this.outlineCtx) return;
    const drawing = this.data.drawing;
    const currentStep = this.data.currentStep;
    const t = this.getTransform();
    const cache = this.createLayer();
    // 离屏画布不绑定 Path2D（真机 OffscreenCanvas 无 createPath2D，绑了会静默不绘制）
    const ctx = cache.getContext('2d');
    ctx.save();
    ctx.translate(t.offsetX, t.offsetY);
    ctx.scale(t.scale, t.scale);
    // 擦除"在其所在步骤播放到时生效"：截至本步（含本步）已触发的 erase 都算数，
    // 进第 N 步时该步内的擦除立即生效，前序步的被擦线此刻就从画面消失。
    const erased = collectErasedIds(drawing, currentStep);
    for (let i = 0; i < currentStep; i++) {
      const strokes = drawing.steps[i].strokes;
      for (let j = 0; j < strokes.length; j++) {
        const s = strokes[j];
        if (isEraseStroke(s)) continue;
        if (s.id && erased.has(s.id)) continue;
        this.drawStroke(ctx, s, 1, '#000', false, t.scale);
      }
    }
    ctx.restore();
    this.doneCache = cache;
  },

  rebuildOutlineCache() {
    if (!this.outlineCtx) return;
    const drawing = this.data.drawing;
    const t = this.getTransform();
    const cache = this.createLayer();
    const ctx = cache.getContext('2d');
    ctx.save();
    ctx.translate(t.offsetX, t.offsetY);
    ctx.scale(t.scale, t.scale);
    ctx.globalAlpha = 0.15;
    const erased = collectErasedIds(drawing, drawing.steps.length - 1);
    for (let i = 0; i < drawing.steps.length; i++) {
      const strokes = drawing.steps[i].strokes;
      for (let j = 0; j < strokes.length; j++) {
        const s = strokes[j];
        if (isEraseStroke(s)) continue;
        if (s.id && erased.has(s.id)) continue;
        this.drawStroke(ctx, s, 1, '#333', false, t.scale);
      }
    }
    ctx.restore();
    this.outlineCache = cache;
  },

  // 基础速度只按线条弧长自适应（不含填色过渡时长，避免与填色时长循环依赖）。
  // 按 drawing 引用缓存（每帧 drawOutlineLayer 复用），drawing 变化才重算。
  _baseSpeedFor(drawing) {
    if (this._bsDrawing !== drawing) {
      this._bsBase = config.adaptiveBaseSpeed(lineTotalLength(drawing.steps));
      this._bsDrawing = drawing;
    }
    return this._bsBase;
  },

  drawOutlineLayer() {
    if (!this.outlineCtx || !this.data.drawing) return;
    const drawing = this.data.drawing;
    const currentStep = this.data.currentStep;
    const progress = this.data.progress;
    const ctx = this.outlineCtx;
    const doneKey = currentStep + (this.data.playFills ? ':f' : '');
    if (this.doneCache === null || this._doneKey !== doneKey) {
      this.rebuildDoneCache();
      this._doneKey = doneKey;
    }
    const outlineKey = this.data.playFills ? 'f' : '';
    if (this._outlineKey !== outlineKey) {
      this.rebuildOutlineCache();
      this._outlineKey = outlineKey;
    }
    ctx.clearRect(0, 0, this.canvasWidth, this.canvasHeight);
    if (this.outlineCache && this.data.showOutline) ctx.drawImage(this.outlineCache, 0, 0);
    const inUserPhase = this._phase === 'user' || this._phase === 'done';
    if (inUserPhase) this.drawUserFills(ctx);
    if (this.doneCache) ctx.drawImage(this.doneCache, 0, 0);

    const t = this.getTransform();
    const cur = drawing.steps[currentStep];
    if (cur && cur.strokes && cur.strokes.length > 0) {
      const erased = collectErasedIds(drawing, currentStep);
      const strokes = cur.strokes.filter(
        s => !isEraseStroke(s) && !(s.id && erased.has(s.id))
      );
      if (strokes.length > 0) {
        const progresses = this._stepStrokeProgresses(strokes, progress, this._baseSpeedFor(drawing));
        ctx.save();
        ctx.translate(t.offsetX, t.offsetY);
        ctx.scale(t.scale, t.scale);
        for (let i = 0; i < strokes.length; i++) {
          const s = strokes[i];
          const p = progresses[i];
          if (isPatternFillStroke(s)) {
            // 填色占按高度折算的时长，p 在其窗口内 0→1。渐变开=扫光揭示；关=到达即整块。
            if (this.data.playFills) {
              if (this.data.fillSweep) this._fillPatternSweep(ctx, s, p);
              else if (p > 0) this._fillPattern(ctx, s, 1);
            }
            continue;
          }
          if (p <= 0) continue;
          this.drawStroke(ctx, s, p, p < 1 ? config.PLAY_STROKE_COLOR : '#000', p < 1, t.scale);
        }
        ctx.restore();
      }
    }
    if (inUserPhase) this.drawUserStrokes(ctx);
  },

  drawUserFills(ctx) {
    const actions = this.userActions;
    const limit = this._phase === 'done' ? actions.length : this.userIndex + 1;
    for (let i = 0; i < limit && i < actions.length; i++) {
      const a = actions[i];
      if (a.kind !== 'fill' || !a.fill || !a.fill.mask) continue;
      let tinted = this._fillTintCache[a.fill.key];
      if (!tinted) {
        tinted = tintMask(a.fill.mask, a.fill.color, () => this.createLayer());
        this._fillTintCache[a.fill.key] = tinted;
      }
      ctx.drawImage(tinted, 0, 0);
    }
  },

  drawUserStrokes(ctx) {
    const actions = this.userActions;
    const doneCount = this._phase === 'done' ? actions.length : this.userIndex;
    for (let i = 0; i < doneCount && i < actions.length; i++) {
      const a = actions[i];
      if (a.kind === 'stroke') this.drawUserStroke(ctx, a.stroke, 1);
    }
    if (this._phase === 'user' && this.userIndex < actions.length) {
      const cur = actions[this.userIndex];
      if (cur && cur.kind === 'stroke' && this.userProgress > 0) {
        this.drawUserStroke(ctx, cur.stroke, this.userProgress);
      }
    }
  },

  drawStroke(ctx, stroke, progress, color, isCurrent, userScale) {
    if (stroke.hidden) return; // 隐藏笔画不绘制（播放/缓存/录制三处共用此入口）
    const points = stroke.points || [];
    let path = null;
    try { path = getStrokePath(ctx, stroke); } catch (e) { path = null; }
    const hasD = typeof stroke.d === 'string' && stroke.d !== '';
    if (points.length < 2 && !path && !hasD) return;

    if (isPatternFillStroke(stroke)) {
      if (this.data.playFills) this._fillPattern(ctx, stroke, progress);
      return;
    }

    // 彩色线：静态绘制用笔画自带颜色；当前正在生长的笔画沿用高亮色
    const ownColor = typeof stroke.color === 'string' ? stroke.color.trim() : '';
    if (!(isCurrent && progress < 1) && ownColor && ownColor.toLowerCase() !== 'none') {
      color = ownColor;
    }

    if (progress >= 1) {
      // 1) 页面画布节点上的 Path2D（真曲线）
      if (path) {
        ctx.save();
        const op = typeof stroke.opacity === 'number' ? stroke.opacity : 1;
        if (op < 1) ctx.globalAlpha *= op;
        ctx.strokeStyle = color;
        ctx.lineWidth = stroke.width / this.canvasWidth * 256;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        let ok = false;
        try { ctx.stroke(path); ok = true; } catch (e) { ok = false; }
        ctx.restore();
        if (ok) return;
      }
      // 2) 离屏画布（未绑定 Path2D）或 Path2D 不可用：把 d 回放到当前路径再描边
      if (hasD) {
        ctx.save();
        const op = typeof stroke.opacity === 'number' ? stroke.opacity : 1;
        if (op < 1) ctx.globalAlpha *= op;
        ctx.strokeStyle = color;
        ctx.lineWidth = stroke.width / this.canvasWidth * 256;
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
    ctx.save();
    const op2 = typeof stroke.opacity === 'number' ? stroke.opacity : 1;
    if (op2 < 1) ctx.globalAlpha *= op2;
    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.lineWidth = stroke.width / this.canvasWidth * 256;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (isCurrent && progress < 1) {
      if (progress <= 0) { ctx.restore(); return; }
      const total = getStrokeLength({ points: points });
      if (total === 0) { ctx.restore(); return; }
      const target = progress * total;
      let acc = 0;
      ctx.moveTo(points[0][0], points[0][1]);
      for (let i = 1; i < points.length; i++) {
        const dx = points[i][0] - points[i - 1][0];
        const dy = points[i][1] - points[i - 1][1];
        const seg = Math.sqrt(dx * dx + dy * dy);
        if (acc + seg >= target) {
          const t = (target - acc) / seg;
          ctx.lineTo(points[i - 1][0] + dx * t, points[i - 1][1] + dy * t);
          break;
        }
        ctx.lineTo(points[i][0], points[i][1]);
        acc += seg;
      }
    } else {
      ctx.moveTo(points[0][0], points[0][1]);
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
    }
    ctx.stroke();
    ctx.restore();
  },

  _fillPattern(ctx, stroke, progress) {
    const color = stroke.fill || stroke.color;
    if (!color || color === 'none') return;
    const p = typeof progress === 'number' ? progress : 1;
    if (p <= 0) return;
    const pts = stroke.points || [];
    const hasD = typeof stroke.d === 'string' && stroke.d !== '';
    ctx.save();
    const op = typeof stroke.opacity === 'number' ? stroke.opacity : 1;
    if (op < 1) ctx.globalAlpha *= op;
    if (p < 1) ctx.globalAlpha *= p; // 淡入：由浅变深（与 web 端同口径）
    ctx.fillStyle = color;
    let path = null;
    try { path = getStrokePath(ctx, stroke); } catch (e) { path = null; }
    let done = false;
    if (path) {
      try { done = fillStrokePath(ctx, path, stroke.fillRule); } catch (e) { done = false; }
    }
    if (!done && hasD) {
      try { done = fillTracedPath(ctx, stroke, stroke.fillRule); } catch (e) { done = false; }
    }
    if (!done && pts.length >= 3) {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  },

  // 填色"扫光"揭示（与 web 端 renderPatternFillStrokeWithSweep 同口径）：progress<1 时
  // 先 clip 到填充路径，再在包围盒上画自上而下的软边竖向渐变作 alpha 遮罩，让不透明
  // 区从顶部向下扫入。progress=1 走整块 _fillPattern。非 hex/无 points 时回退 _fillPattern。
  _fillPatternSweep(ctx, stroke, progress) {
    const p = typeof progress === 'number' ? progress : 1;
    if (p >= 1) { this._fillPattern(ctx, stroke, 1); return; }
    if (p <= 0) return;
    const color = stroke.fill || stroke.color;
    if (!color || color === 'none') return;
    const pts = stroke.points || [];
    const rgb = hexToRgb(color);
    if (pts.length < 2 || !rgb) { this._fillPattern(ctx, stroke, p); return; }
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
    if (!clipped && typeof stroke.d === 'string' && stroke.d !== '') {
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
    if (!grad) { ctx.restore(); ctx.restore(); this._fillPattern(ctx, stroke, p); return; }
    grad.addColorStop(0, 'rgba(' + r + ',' + g + ',' + b + ',1)');
    grad.addColorStop(1, 'rgba(' + r + ',' + g + ',' + b + ',0)');
    ctx.fillStyle = grad;
    ctx.fillRect(minX - 1, top - 1, (maxX - minX) + 2, height + 2);
    ctx.restore();
    ctx.restore();
  },

  getStrokeLength(points) {
    if (!points || points.length < 2) return 0;
    let length = 0;
    for (let i = 1; i < points.length; i++) {
      const dx = points[i][0] - points[i - 1][0];
      const dy = points[i][1] - points[i - 1][1];
      length += Math.sqrt(dx * dx + dy * dy);
    }
    return length;
  },

  _stepStrokeProgresses(strokes, stepProgress, baseSpeed) {
    const n = strokes.length;
    if (stepProgress >= 1) { const a = []; for (let i = 0; i < n; i++) a.push(1); return a; }
    if (stepProgress <= 0) { const a = []; for (let i = 0; i < n; i++) a.push(0); return a; }
    // 线条 = 弧长，填色 = 按高度折算的过渡秒数 × baseSpeed（与 getStepLength 同口径）
    const lengths = strokes.map(function (s) {
      return isPatternFillStroke(s) ? getFillPlayLength(s, baseSpeed) : getStrokePlayLength(s);
    });
    let total = 0;
    for (let i = 0; i < lengths.length; i++) total += lengths[i];
    if (total === 0) {
      const sp = stepProgress * n;
      return strokes.map(function (_, i) { return Math.max(0, Math.min(1, sp - i)); });
    }
    const target = stepProgress * total;
    const progresses = new Array(n);
    for (let i = 0; i < n; i++) progresses[i] = 0;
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

  drawUserStroke(ctx, stroke, progress) {
    const points = stroke.points;
    if (!points || points.length < 2) return;
    const color = stroke.color || '#000000';
    const width = stroke.width || 4;
    const type = stroke.type || 'pen';
    let target = points;
    if (progress < 1) {
      if (progress <= 0) return;
      const total = this.getStrokeLength(points);
      if (total === 0) return;
      const targetLength = progress * total;
      target = [points[0]];
      let acc = 0;
      for (let i = 1; i < points.length; i++) {
        const dx = points[i][0] - points[i - 1][0];
        const dy = points[i][1] - points[i - 1][1];
        const seg = Math.sqrt(dx * dx + dy * dy);
        if (acc + seg >= targetLength) {
          const t = (targetLength - acc) / seg;
          target.push([points[i - 1][0] + dx * t, points[i - 1][1] + dy * t]);
          break;
        }
        target.push(points[i]);
        acc += seg;
      }
    }
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(target[0][0], target[0][1]);
    if (target.length === 2) {
      ctx.lineTo(target[1][0], target[1][1]);
    } else {
      for (let i = 1; i < target.length - 1; i++) {
        const midX = (target[i][0] + target[i + 1][0]) / 2;
        const midY = (target[i][1] + target[i + 1][1]) / 2;
        ctx.quadraticCurveTo(target[i][0], target[i][1], midX, midY);
      }
      const last = target[target.length - 1];
      ctx.lineTo(last[0], last[1]);
    }
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (type === 'pencil') {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash([width, width / 2]);
      ctx.globalAlpha = 0.7;
      ctx.stroke();
    } else if (type === 'marker') {
      ctx.strokeStyle = color;
      ctx.lineWidth = width * 2;
      ctx.globalAlpha = 0.4;
      ctx.stroke();
    } else if (type === 'brush') {
      ctx.strokeStyle = color;
      ctx.lineWidth = width * 1.5;
      const n = target.length;
      for (let i = 0; i < n - 1; i++) {
        const t = n > 2 ? i / (n - 2) : 1;
        ctx.beginPath();
        if (i === 0) {
          ctx.moveTo(target[0][0], target[0][1]);
          ctx.lineTo(target[1][0], target[1][1]);
        } else {
          const midPrevX = (target[i - 1][0] + target[i][0]) / 2;
          const midPrevY = (target[i - 1][1] + target[i][1]) / 2;
          const midNextX = (i < n - 1) ? (target[i][0] + target[i + 1][0]) / 2 : target[n - 1][0];
          const midNextY = (i < n - 1) ? (target[i][1] + target[i + 1][1]) / 2 : target[n - 1][1];
          ctx.moveTo(midPrevX, midPrevY);
          ctx.quadraticCurveTo(target[i][0], target[i][1], midNextX, midNextY);
        }
        ctx.globalAlpha = 0.6 * (0.25 + 0.75 * t);
        ctx.stroke();
      }
    } else {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    }
    ctx.restore();
  },

  startPlay() {
    const speed = this.data.speed;
    const drawing = this.data.drawing;
    const totalSteps = this.data.totalSteps;
    const endStep = this._patternEndStep != null
      ? Math.min(this._patternEndStep, totalSteps - 1)
      : totalSteps - 1;
    // baseSpeed 只按线条弧长算（不含填色时长）；步长含填色过渡时长（按高度折算）
    const bs = this._baseSpeedFor(drawing);
    const stepLengths = drawing.steps.map(st => getStepLength(st.strokes, bs));
    const interval = 50;
    const base = bs * speed * (interval / 1000);

    if (this.playTimer) clearInterval(this.playTimer);
    this.playTimer = setInterval(() => {
      const cur = this.data.currentStep;
      const pr = this.data.progress;
      const len = stepLengths[cur] || 1;

      if (pr < 1) {
        const np = pr + base / len;
        if (np >= 1) {
          if (cur < endStep) {
            this.setData({ currentStep: cur + 1, progress: 0, globalProgress: (cur + 1) / (endStep + 1) });
          } else {
            this.setData({ progress: 1, globalProgress: 1 });
          }
        } else {
          this.setData({ progress: np, globalProgress: (cur + np) / (endStep + 1) });
        }
        this.drawOutlineLayer();
      } else if (cur < endStep) {
        this.setData({ currentStep: cur + 1, progress: 0, globalProgress: (cur + 1) / (endStep + 1) });
        this.drawOutlineLayer();
      } else {
        if (this.userActions.length > 0) {
          clearInterval(this.playTimer);
          this.playTimer = null;
          this.setData({ playing: true });
          this.startUserPlayback(true);
        } else {
          this.setData({ playing: false });
          clearInterval(this.playTimer);
          this.playTimer = null;
        }
      }
    }, interval);
  },

  startUserPlayback(restart) {
    if (restart) { this.userIndex = 0; this.userProgress = 0; }
    this._phase = 'user';
    this.setData({ phaseText: '你的作品' });

    const actions = this.userActions;
    const lens = actions.map(function (a) {
      return a.kind === 'stroke' ? getStrokeLength(a.stroke.points || []) : 0;
    });
    const base = this._baseSpeedFor(this.data.drawing) * this.data.speed * (50 / 1000);

    if (this.playTimer) clearInterval(this.playTimer);
    this.playTimer = setInterval(() => {
      while (this.userIndex < actions.length && actions[this.userIndex].kind === 'fill') {
        this.userIndex += 1;
      }
      if (this.userIndex >= actions.length) {
        this._phase = 'done';
        this.setData({ playing: false, phaseText: '' });
        clearInterval(this.playTimer);
        this.playTimer = null;
        this.drawOutlineLayer();
        return;
      }
      const len = lens[this.userIndex] || 1;
      this.userProgress += base / len;
      if (this.userProgress >= 1) {
        this.userIndex += 1;
        this.userProgress = 0;
      }
      this.drawOutlineLayer();
    }, 50);
  },

  togglePlay() {
    const playing = this.data.playing;
    const endStep = this._patternEndStep != null
      ? Math.min(this._patternEndStep, this.data.totalSteps - 1)
      : this.data.totalSteps - 1;

    if (this._phase === 'user') {
      if (playing) {
        if (this.playTimer) clearInterval(this.playTimer);
        this.playTimer = null;
        this.setData({ playing: false });
      } else {
        this.startUserPlayback(false);
        this.setData({ playing: true });
      }
      return;
    }

    if (playing) {
      if (this.playTimer) clearInterval(this.playTimer);
      this.playTimer = null;
      this.setData({ playing: false });
    } else if (this.data.currentStep >= endStep && this.data.progress >= 1) {
      if (this.data.hasUserStrokes) {
        this.userIndex = 0;
        this.userProgress = 0;
        this._fillTintCache = {};
        this.startUserPlayback(true);
        this.setData({ playing: true });
      } else {
        this.replayFromStart();
      }
    } else {
      this.startPlay();
      this.setData({ playing: true });
    }
  },

  replayFromStart() {
    if (this.playTimer) { clearInterval(this.playTimer); this.playTimer = null; }
    this._fillTintCache = {};
    this.userIndex = 0;
    this.userProgress = 0;
    this._phase = 'pattern';
    this._doneKey = null;
    this.setData({
      currentStep: 0, progress: 0, globalProgress: 0,
      phaseText: '', showOutline: false, playing: true
    });
    this.drawOutlineLayer();
    this.startPlay();
  },

  onCanvasTap() {
    if (this._recording || this._recordStarting) return;
    if (this._swipeHandled) { this._swipeHandled = false; return; } // 刚是滑动调倍速，忽略这次 tap
    if (this._tapTimer) {
      clearTimeout(this._tapTimer);
      this._tapTimer = null;
      this.setData({ showOutline: !this.data.showOutline }, () => this.drawOutlineLayer());
      return;
    }
    this._tapTimer = setTimeout(() => {
      this._tapTimer = null;
      this.togglePlay();
    }, 300);
  },

  // 倍速：读 config.PLAY_SPEED_STEPS，config 没配时兜底含 5 倍
  onSpeedTap() {
    const speeds = (config.PLAY_SPEED_STEPS && config.PLAY_SPEED_STEPS.length)
      ? config.PLAY_SPEED_STEPS
      : [0.5, 1, 1.5, 2, 3, 5];
    const idx = speeds.indexOf(this.data.speed);
    const next = speeds[(idx + 1) % speeds.length];
    this.setData({ speed: next });
    wx.showToast({ title: next + 'x', icon: 'none', duration: 800 });
    if (this.data.playing) {
      if (this.playTimer) { clearInterval(this.playTimer); this.playTimer = null; }
      if (this._phase === 'user') this.startUserPlayback(false);
      else this.startPlay();
    }
  },

  // 倍速按档位循环增减：dir=1 上调、dir=-1 下调；到边界回绕
  changeSpeedByStep(dir) {
    const speeds = (config.PLAY_SPEED_STEPS && config.PLAY_SPEED_STEPS.length)
      ? config.PLAY_SPEED_STEPS
      : [0.5, 1, 1.5, 2, 3, 5];
    const idx = speeds.indexOf(this.data.speed);
    const len = speeds.length;
    const nextIdx = ((idx === -1 ? 0 : idx) + dir + len) % len;
    const next = speeds[nextIdx];
    this.setData({ speed: next });
    wx.showToast({ title: next + 'x', icon: 'none', duration: 800 });
    if (this.data.playing) {
      if (this.playTimer) { clearInterval(this.playTimer); this.playTimer = null; }
      if (this._phase === 'user') this.startUserPlayback(false);
      else this.startPlay();
    }
  },

  // 页面垂直滑动调倍速：下拉(手指下移)减倍速、上拉(手指上移)加倍速。
  // 用 touch 判定（原生 enablePullDownRefresh 做不了上拉，故改自定义手势）。
  onTouchStart(e) {
    const t = e.touches[0];
    if (!t) return;
    this._touchStartX = t.clientX;
    this._touchStartY = t.clientY;
    this._swipeHandled = false;
  },

  onTouchEnd(e) {
    if (this._recording || this._recordStarting) return;
    const sX = this._touchStartX;
    const sY = this._touchStartY;
    const t = (e.changedTouches && e.changedTouches[0]) || null;
    if (sX == null || sY == null || !t) return;
    const dy = t.clientY - sY;
    const dx = t.clientX - sX;
    const THRESHOLD = 60; // 触发阈值(px)，小于此距离视为点按，不误调倍速
    if (Math.abs(dy) < THRESHOLD || Math.abs(dy) <= Math.abs(dx) * 1.2) return;
    this._swipeHandled = true; // 抑制随后的 tap，避免误触播放/停止
    if (dy > 0) this.changeSpeedByStep(-1); // 下拉 → 减
    else this.changeSpeedByStep(1);         // 上拉 → 加
  },

  onTogglePlayFills() {
    if (this._recording || this._recordStarting) return;
    this.setData({ playFills: !this.data.playFills });
    this._doneKey = null;
    this.drawOutlineLayer();
    if (this.data.playing) {
      if (this.playTimer) { clearInterval(this.playTimer); this.playTimer = null; }
      if (this._phase === 'user') this.startUserPlayback(false);
      else this.startPlay();
    }
  },

  // 字幕开关：录制时是否在画布底部中间显示步骤文字（左下角，填色开关右侧）
  onToggleRecShowTip() {
    this.setData({ recShowTip: !this.data.recShowTip });
  },

  // 填充渐变开关（左下角"G"按钮）：只改渲染路径（sweep vs 整块），
  // 播放时长口径不变，录制中每帧读，实时生效。
  onToggleFillSweep() {
    this.setData({ fillSweep: !this.data.fillSweep });
  },

  onCanvasLongPress() {
    if (this._recording || this._recordStarting) { this._stopRecording(true); return; }
    this.setData({ showRecordBtn: true, showSortBtn: true });
  },

  /* ==================== 步骤/笔画排序编辑（移植自 web StepArranger，无框选） ====================
     交互：长按画布后在录制按钮上方浮现"序"按钮，点开弹窗编辑。
     实现：直接 mutate this.data.drawing.steps（播放/录制都从它现算），每步操作后重建
     列表镜像 editor，关闭时按新顺序重播。数据仅当前页生效，不做本地持久化。 */

  // 排序弹窗内容卡上的空处理：仅用 catchtap 阻止冒泡到遮罩，避免点面板内部误关弹窗
  noop() {},

  onSortBtnTap() {
    if (this._recording || this._recordStarting || this.data.showSortPanel) return;
    if (!this.data.drawing) return;
    if (this.playTimer) { clearInterval(this.playTimer); this.playTimer = null; }
    this.setData({ showSortPanel: true });
    this._rebuildEditor();
  },

  // 把若干笔画（viewBox 坐标）渲染成 THUMB×THUMB 的缩略图 dataURL：白底深灰线，
  // 按整体包围盒居中适配，线宽固定（不随缩放），让用户能认出这一画长什么样。
  _renderStrokeThumb(strokes) {
    if (!wx.createOffscreenCanvas) return '';
    const size = 64;
    let canvas = this._thumbCanvas;
    if (!canvas) {
      try { canvas = wx.createOffscreenCanvas({ type: '2d', width: size, height: size }); }
      catch (e) { return ''; }
      if (!canvas) return '';
      this._thumbCanvas = canvas;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    // 包围盒
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, has = false;
    for (let i = 0; i < strokes.length; i++) {
      const pts = (strokes[i] && strokes[i].points) || [];
      for (let j = 0; j < pts.length; j++) {
        const x = pts[j][0], y = pts[j][1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        has = true;
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size, size);
    if (!has) return canvas.toDataURL();

    const w = maxX - minX, h = maxY - minY;
    if (w <= 0 && h <= 0) { // 单点
      ctx.fillStyle = '#333';
      ctx.beginPath(); ctx.arc(size / 2, size / 2, 2, 0, Math.PI * 2); ctx.fill();
      return canvas.toDataURL();
    }
    const pad = size * 0.16;
    const scale = Math.min((size - pad * 2) / Math.max(w, 1), (size - pad * 2) / Math.max(h, 1));
    const offX = pad + (size - pad * 2 - w * scale) / 2 - minX * scale;
    const offY = pad + (size - pad * 2 - h * scale) / 2 - minY * scale;
    const lw = Math.max(1.2, Math.min(3, size * 0.03));
    ctx.strokeStyle = '#222';
    ctx.lineWidth = lw;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < strokes.length; i++) {
      const st = strokes[i];
      const pts = (st && st.points) || [];
      if (pts.length < 2) continue;
      const ownColor = st && typeof st.color === 'string' ? st.color.trim() : '';
      ctx.strokeStyle = ownColor && ownColor.toLowerCase() !== 'none' ? ownColor : '#222';
      ctx.beginPath();
      ctx.moveTo(pts[0][0] * scale + offX, pts[0][1] * scale + offY);
      for (let j = 1; j < pts.length; j++) ctx.lineTo(pts[j][0] * scale + offX, pts[j][1] * scale + offY);
      ctx.stroke();
    }
    try { return canvas.toDataURL(); } catch (e) { return ''; }
  },

  // 重建排序列表镜像（步骤 + 笔画），保留已展开的步骤，重置合并勾选，重绘缩略图
  _rebuildEditor() {
    const prev = this.data.editor || {};
    const expanded = prev.expanded || {};
    const steps = (this.data.drawing.steps || []).map(function (s, idx) {
      const strokes = (s.strokes || []).map(function (st, si) {
        const item = {
          idx: si,
          label: (st.tip ? String(st.tip) : '') || ('第 ' + (si + 1) + ' 笔'),
          mergeSel: false,
          hidden: !!st.hidden
        };
        if (expanded[idx]) item.thumb = this._renderStrokeThumb([st]);
        return item;
      }.bind(this));
      return {
        idx: idx,
        tip: s.tip ? String(s.tip) : ('第 ' + (idx + 1) + ' 步'),
        thumb: this._renderStrokeThumb((s.strokes || []).filter(function (st) { return !st.hidden; })),
        strokes: strokes
      };
    }.bind(this));
    this.setData({ editor: { steps: steps, expanded: expanded } });
  },

  // 大步骤上移/下移
  onEditorStepMove(e) {
    const step = Number(e.currentTarget.dataset.step), dir = Number(e.currentTarget.dataset.dir);
    const steps = this.data.drawing.steps;
    const target = step + dir;
    if (target < 0 || target >= steps.length) return;
    const tmp = steps[step];
    steps[step] = steps[target];
    steps[target] = tmp;
    this.setData({ drawing: { ...this.data.drawing } });
    this._rebuildEditor();
  },

  // 展开/收起某步骤的笔画列表（展开时渲染该步每笔的缩略图）
  onEditorStepToggle(e) {
    const idx = Number(e.currentTarget.dataset.step);
    const editor = this.data.editor;
    const expanded = editor.expanded;
    expanded[idx] = !expanded[idx];
    const steps = editor.steps.slice();
    if (expanded[idx]) {
      const src = this.data.drawing.steps[idx].strokes;
      const stItems = (steps[idx].strokes || []).map(function (item, si) {
        return Object.assign({}, item, { thumb: this._renderStrokeThumb([src[si]]) });
      }.bind(this));
      steps[idx] = Object.assign({}, steps[idx], { strokes: stItems });
    }
    this.setData({ editor: { steps: steps, expanded: expanded } });
  },

  // 步骤内笔画上移/下移
  onEditorStrokeMove(e) {
    const step = Number(e.currentTarget.dataset.step), pos = Number(e.currentTarget.dataset.pos), dir = Number(e.currentTarget.dataset.dir);
    const strokes = this.data.drawing.steps[step].strokes;
    const target = pos + dir;
    if (target < 0 || target >= strokes.length) return;
    const tmp = strokes[pos];
    strokes[pos] = strokes[target];
    strokes[target] = tmp;
    this.setData({ drawing: { ...this.data.drawing } });
    this._rebuildEditor();
  },

  // 反向：把某笔画的点序倒过来（播放时从另一端开始画；对称图形无视觉差异）。填色块禁用
  onEditorStrokeReverse(e) {
    const step = Number(e.currentTarget.dataset.step), pos = Number(e.currentTarget.dataset.pos);
    const st = this.data.drawing.steps[step].strokes[pos];
    if (!st || isPatternFillStroke(st) || isEraseStroke(st)) return;
    const pts = st.points;
    if (!pts || pts.length < 2) return;
    const reversed = pts.map(function (p) { return p; }).reverse();
    st.points = reversed;
    this.setData({ drawing: { ...this.data.drawing } });
    this._rebuildEditor();
    wx.showToast({ title: '已反向', icon: 'none' });
  },

  // 拆线：把某笔画在最大转折处（无转折则中点）切成两笔
  onEditorStrokeSplit(e) {
    const step = Number(e.currentTarget.dataset.step), pos = Number(e.currentTarget.dataset.pos);
    const st = this.data.drawing.steps[step].strokes[pos];
    if (!st || isPatternFillStroke(st) || isEraseStroke(st)) return;
    const pts = st.points;
    if (!pts || pts.length < 3) { wx.showToast({ title: '笔画太短，无法拆分', icon: 'none' }); return; }
    const mp = maxTurnPoint(pts);
    const ratio = mp ? mp.ratio : 0.5;
    const r = pointAtRatio(pts, ratio);
    const p1 = pts.slice(0, r.si).concat([r.cut]);
    const p2 = [r.cut].concat(pts.slice(r.si));
    if (p1.length < 2 || p2.length < 2) { wx.showToast({ title: '无法拆分该笔画', icon: 'none' }); return; }
    const mk = function (points) {
      const o = { width: st.width, color: st.color, opacity: st.opacity, points: points };
      if (st.hidden) o.hidden = true; // 拆分隐藏笔时，两段保持隐藏
      return o;
    };
    const strokes = this.data.drawing.steps[step].strokes;
    strokes.splice(pos, 1, mk(p1), mk(p2));
    this.setData({ drawing: { ...this.data.drawing } });
    this._rebuildEditor();
    wx.showToast({ title: '已拆为 2 笔', icon: 'none' });
  },

  // 勾选/取消勾选某笔画（合并用）
  onEditorStrokeToggleMerge(e) {
    const step = Number(e.currentTarget.dataset.step), pos = Number(e.currentTarget.dataset.pos);
    const cur = this.data.editor.steps[step].strokes[pos].mergeSel;
    this.setData({ ['editor.steps[' + step + '].strokes[' + pos + '].mergeSel']: !cur });
  },

  // 隐藏/显示某笔画：直接给 stroke 打标记（移动/拆/并时标记随对象走）。
  // 隐藏后 getStrokePlayLength 返回 0、drawStroke 跳过 → 播放/缓存/录制都自动不画不播。
  onEditorStrokeToggleHidden(e) {
    const step = Number(e.currentTarget.dataset.step), pos = Number(e.currentTarget.dataset.pos);
    const st = this.data.drawing.steps[step].strokes[pos];
    if (!st) return;
    if (st.hidden) delete st.hidden; else st.hidden = true;
    this.setData({ drawing: { ...this.data.drawing } });
    this._rebuildEditor();
    wx.showToast({ title: st.hidden ? '已隐藏' : '已显示', icon: 'none' });
  },

  // 合并：把当前步骤内勾选的笔画（按顺序）拼成一条
  onEditorMerge(e) {
    const step = Number(e.currentTarget.dataset.step);
    const items = this.data.editor.steps[step].strokes;
    const picked = [];
    items.forEach(function (s, pos) { if (s.mergeSel) picked.push(pos); });
    if (picked.length < 2) { wx.showToast({ title: '至少勾选 2 笔再合并', icon: 'none' }); return; }
    const strokes = this.data.drawing.steps[step].strokes;
    if (picked.some(function (pos) {
      const s = strokes[pos];
      return !s || isPatternFillStroke(s) || isEraseStroke(s);
    })) {
      wx.showToast({ title: '含填色块或擦除笔画，无法合并', icon: 'none' }); return;
    }
    const mergedPts = [];
    picked.forEach(function (pos) {
      const pts = strokes[pos].points;
      if (!pts || !pts.length) return;
      if (mergedPts.length > 0) {
        const last = mergedPts[mergedPts.length - 1];
        if (last[0] === pts[0][0] && last[1] === pts[0][1]) mergedPts.push(...pts.slice(1));
        else mergedPts.push(...pts);
      } else mergedPts.push(...pts);
    });
    if (mergedPts.length < 2) { wx.showToast({ title: '无法合并', icon: 'none' }); return; }
    const first = strokes[picked[0]];
    const merged = { width: first.width, color: first.color, opacity: first.opacity, points: mergedPts };
    const pickedSet = {};
    picked.forEach(function (pos) { pickedSet[pos] = true; });
    const newStrokes = [];
    let placed = false;
    for (let i = 0; i < strokes.length; i++) {
      if (pickedSet[i]) { if (!placed) { newStrokes.push(merged); placed = true; } }
      else newStrokes.push(strokes[i]);
    }
    this.data.drawing.steps[step].strokes = newStrokes;
    this.setData({ drawing: { ...this.data.drawing } });
    this._rebuildEditor();
    wx.showToast({ title: '已合并', icon: 'none' });
  },

  // 关闭排序弹窗：按新顺序重播（编辑已写回 drawing.steps，播放/录制自动生效）
  onSortPanelClose() {
    this.setData({ showSortPanel: false });
    if (!this.data.drawing || !this.canvasesReady) return;
    this._fillTintCache = {};
    this.userIndex = 0;
    this.userProgress = 0;
    this._phase = 'pattern';
    this._doneKey = null;
    this._outlineKey = null; // 拆线/合并会改变笔画几何，强制重建完整轮廓底图
    this.setData({ currentStep: 0, progress: 0, globalProgress: 0, phaseText: '' });
    this.drawOutlineLayer();
    this.startPlay();
    this.setData({ playing: true });
  },

  /* ==================== 录制：2D 场景 → WebGL 镜像 ==================== */

  buildRecordMirror() {
    const w = this.canvasWidth;
    const h = this.canvasHeight;
    if (!w || !h) return { ok: false, reason: '画布尺寸未就绪' };
    const recSize = Math.floor(Math.min(w, h));

    // 1) 2D 场景画布（绘制逻辑完全不变）
    let sceneCanvas = null;
    try {
      sceneCanvas = wx.createOffscreenCanvas({ type: '2d', width: recSize, height: recSize });
      sceneCanvas.width = recSize;
      sceneCanvas.height = recSize;
    } catch (e) {
      return { ok: false, reason: '创建2D画布异常：' + ((e && e.message) || e) };
    }
    if (!sceneCanvas) return { ok: false, reason: '创建2D画布返回空' };

    let sceneCtx = null;
    try { sceneCtx = sceneCanvas.getContext('2d'); } catch (e) { sceneCtx = null; }
    if (!sceneCtx) return { ok: false, reason: '2D上下文创建失败' };

    // 2) WebGL 录制画布：必须走旧版签名，绝不能传 {type:'2d'}
    let glCanvas = null;
    try {
      glCanvas = wx.createOffscreenCanvas(recSize, recSize);
      glCanvas.width = recSize;
      glCanvas.height = recSize;
    } catch (e) {
      return { ok: false, reason: '创建WebGL画布异常：' + ((e && e.message) || e) };
    }
    if (!glCanvas) return { ok: false, reason: 'createOffscreenCanvas 返回空（真机/基础库不支持）' };

    let gl = null;
    try {
      gl = glCanvas.getContext('webgl', { preserveDrawingBuffer: true, alpha: false, antialias: false })
        || glCanvas.getContext('experimental-webgl', { preserveDrawingBuffer: true, alpha: false });
    } catch (e) { gl = null; }
    if (!gl) return { ok: false, reason: 'WebGL上下文创建失败（请用真机+最新微信）' };

    const VS = 'attribute vec2 aPos; varying vec2 vUV;'
      + 'void main(){ vUV = aPos*0.5+0.5; vUV.y = 1.0-vUV.y; gl_Position=vec4(aPos,0.0,1.0); }';
    const FS = 'precision mediump float; varying vec2 vUV; uniform sampler2D uTex;'
      + 'void main(){ gl_FragColor = texture2D(uTex, vUV); }';

    function compile(glCtx, type, src) {
      const s = glCtx.createShader(type);
      glCtx.shaderSource(s, src);
      glCtx.compileShader(s);
      if (!glCtx.getShaderParameter(s, glCtx.COMPILE_STATUS)) {
        throw new Error('shader编译失败：' + glCtx.getShaderInfoLog(s));
      }
      return s;
    }

    let program = null, tex = null, posBuf = null;
    try {
      program = gl.createProgram();
      gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VS));
      gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error('program链接失败：' + gl.getProgramInfoLog(program));
      }
      tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      posBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
        -1, -1, 1, -1, -1, 1,
        -1, 1, 1, -1, 1, 1
      ]), gl.STATIC_DRAW);
      gl.clearColor(1, 1, 1, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } catch (e) {
      return { ok: false, reason: 'WebGL资源初始化失败：' + ((e && e.message) || e) };
    }

    this._recShiftX = (w - recSize) / 2;
    this._recShiftY = (h - recSize) / 2;

    return {
      ok: true,
      mirror: {
        canvas: glCanvas,
        gl: gl,
        program: program,
        tex: tex,
        posBuf: posBuf,
        sceneCanvas: sceneCanvas,
        sceneCtx: sceneCtx,
        width: recSize,
        height: recSize
      }
    };
  },

  _blitSceneToGL() {
    const m = this._recordMirror;
    if (!m || !m.gl) return;
    const gl = m.gl;
    gl.bindTexture(gl.TEXTURE_2D, m.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, m.sceneCanvas);
    gl.useProgram(m.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.posBuf);
    const loc = gl.getAttribLocation(m.program, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.uniform1i(gl.getUniformLocation(m.program, 'uTex'), 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, m.tex);
    gl.disable(gl.BLEND);
    gl.viewport(0, 0, m.width, m.height);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.finish();
  },

  // 当前录制帧对应的字幕文字（步骤文字，用户回放阶段显示"你的作品"）
  _recTipText(sim) {
    const drawing = this.data.drawing;
    if (!drawing || !drawing.steps || !drawing.steps.length) return '';
    if (sim.phase === 'user' || sim.phase === 'done') return '你的作品';
    if (sim.phase === 'pattern') {
      if (sim.step > sim.endStep) return '';
      const st = drawing.steps[sim.step];
      return (st && st.tip) ? String(st.tip) : '';
    }
    return '';
  },

  // 预计算所有步骤字幕的最大行数（含"你的作品"），保证录制全程图案区域大小不变。
  _calcRecTipMaxLines(ctx, w) {
    const drawing = this.data.drawing;
    const texts = ['你的作品'];
    if (drawing && drawing.steps) {
      for (let i = 0; i < drawing.steps.length; i++) {
        const st = drawing.steps[i];
        if (st && st.tip) texts.push(String(st.tip));
      }
    }
    let maxLines = 1;
    ctx.save();
    for (let i = 0; i < texts.length; i++) {
      const info = measureRecTip(ctx, texts[i], w);
      if (info.lines.length > maxLines) maxLines = info.lines.length;
    }
    ctx.restore();
    return maxLines;
  },

  // 字幕：底部独立留白区居中显示（白底不再压图案，无需胶囊底），长文本自动缩小字号换行（最多两行）
  _drawRecordTip(ctx, text, w, h) {
    if (!text) return;
    ctx.save();
    const info = measureRecTip(ctx, text, w);
    ctx.font = '500 ' + info.size + 'px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#333';
    const midY = h - info.height / 2;
    for (let i = 0; i < info.lines.length; i++) {
      ctx.fillText(info.lines[i], w / 2, midY + (i - (info.lines.length - 1) / 2) * info.lineH);
    }
    ctx.restore();
  },

  _renderRecordFrame(sim) {
    const m = this._recordMirror;
    if (!m || !m.sceneCtx || !this.data.drawing) return;
    const ctx = m.sceneCtx;
    const w = m.width;
    const h = m.height;
    const drawing = this.data.drawing;

    // 字幕开启时底部留出字幕区：图案内容（缓存层 + 当前动画 + 用户笔迹）统一等比缩小并上移。
    if (sim._tipMaxLines == null) sim._tipMaxLines = this._calcRecTipMaxLines(ctx, w);
    let contentScale = 1;
    let contentX = 0;
    let contentY = 0;
    if (this.data.recShowTip) {
      const footerH = recTipFooterHeight(w, sim._tipMaxLines);
      const usable = Math.max(1, h - footerH);
      contentScale = usable / h;
      contentX = (w - w * contentScale) / 2;
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);

    ctx.setTransform(
      contentScale, 0, 0, contentScale,
      contentX - contentScale * this._recShiftX,
      contentY - contentScale * this._recShiftY
    );
    ctx.drawImage(sim.fillLayer, 0, 0);
    ctx.drawImage(sim.lineLayer, 0, 0);

    const t = this.getTransform();
    if (sim.phase === 'pattern' && sim.step <= sim.endStep) {
      const st = drawing.steps[sim.step];
      if (st && st.strokes && st.strokes.length > 0) {
        const erased = collectErasedIds(drawing, sim.step);
        const strokes = st.strokes.filter(
          s => !isEraseStroke(s) && !(s.id && erased.has(s.id))
        );
        if (strokes.length > 0) {
          const stepLen = sim.stepLengths[sim.step] || 0;
          const sp = stepLen > 0 ? Math.min(sim.stepPx / stepLen, 1) : 1;
          const progresses = this._stepStrokeProgresses(strokes, sp, sim.baseSpeed);
          ctx.save();
          ctx.translate(t.offsetX, t.offsetY);
          ctx.scale(t.scale, t.scale);
          for (let i = 0; i < strokes.length; i++) {
            const s = strokes[i];
            const p = progresses[i];
            if (isPatternFillStroke(s)) {
              // 与播放画面同口径：渐变开=扫光揭示；关=到达即整块直接填充
              if (this.data.playFills) {
                if (this.data.fillSweep) this._fillPatternSweep(ctx, s, p);
                else if (p > 0) this._fillPattern(ctx, s, 1);
              }
              continue;
            }
            if (p <= 0) continue;
            this.drawStroke(ctx, s, p, p < 1 ? config.PLAY_STROKE_COLOR : '#000', p < 1, t.scale);
          }
          ctx.restore();
        }
      }
    }
    if (sim.phase === 'user') {
      ctx.drawImage(sim.userLayer, 0, 0);
      const cur = this.userActions[sim.uIndex];
      if (cur && cur.kind === 'stroke' && sim.uProgress > 0) {
        this.drawUserStroke(ctx, cur.stroke, sim.uProgress);
      }
    }
    // 步骤字幕：底部中间（左下角"文"开关控制，录制中切换实时生效）。
    // 复位为单位变换：上面的图案绘制套了 -recShift 偏移裁剪中央区域，字幕必须按录制
    // 正方形自身的坐标系画，否则会被 recShiftY 顶到画面中间。
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (this.data.recShowTip) this._drawRecordTip(ctx, this._recTipText(sim), w, h);
    this._blitSceneToGL();
  },

  _captureRecordFrame() {
    const m = this._recordMirror;
    if (!m || !m.sceneCtx) return 0;
    try {
      const img = m.sceneCtx.getImageData(0, 0, m.width, m.height);
      const px = img.data;
      let fp = 0;
      for (let i = 0; i < px.length; i += 64) fp = (Math.imul(fp, 31) + px[i]) | 0;
      return fp;
    } catch (e) {
      return 0;
    }
  },

  _requestFrame() {
    const r = this._recorder;
    if (!r || typeof r.requestFrame !== 'function') return Promise.resolve(false);
    try { r.requestFrame(); return Promise.resolve(true); }
    catch (e) { console.warn('[rec] requestFrame异常', e); return Promise.resolve(false); }
  },

  _mediaRecorderStart(recorder) {
    // 关键防御：recorder 为空时绝不调 .start()
    if (!recorder || typeof recorder.start !== 'function') {
      return Promise.reject(new Error('MediaRecorder 创建为空（画布必须是 WebGL，且需真机运行）'));
    }
    let p = null;
    try { p = recorder.start(); } catch (e) { return Promise.reject(e); }
    if (p && typeof p.then === 'function') {
      return new Promise(function (resolve, reject) {
        const timer = setTimeout(function () { reject(new Error('start timeout')); }, 3000);
        p.then(function (r) { clearTimeout(timer); resolve(r); },
              function (e) { clearTimeout(timer); reject(e); });
      });
    }
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () { reject(new Error('start timeout')); }, 3000);
      if (recorder.on) {
        recorder.on('start', function () { clearTimeout(timer); resolve(); });
        recorder.on('error', function (e) { clearTimeout(timer); reject(e || new Error('start error')); });
      } else {
        clearTimeout(timer);
        resolve();
      }
    });
  },

  _renderTick() {
    const sim = this._rec;
    if (!sim || this._recDone) return;
    const now = Date.now();
    const dt = Math.min((now - (this._recLastTick || now)) / 1000, 1);
    this._recLastTick = now;
    const px = this._recBase * this._recSpeed * dt;

    if (sim.phase === 'pattern') {
      sim.stepPx += px;
      while (sim.step <= sim.endStep) {
        const len = sim.stepLengths[sim.step] || 0;
        const done = len > 0 ? sim.stepPx >= len : true;
        if (!done) break;
        this._commitPatternStep(sim, sim.step);
        sim.stepPx = len > 0 ? sim.stepPx - len : 0;
        sim.step += 1;
        if (sim.hasErase) this._rebuildRecordLineLayer(sim, sim.step);
      }
      if (sim.step > sim.endStep) {
        if (this.userActions.length > 0) sim.phase = 'user';
        else this._finishRecordRender();
      }
    } else if (sim.phase === 'user') {
      const actions = this.userActions;
      let remaining = px;
      while (sim.uIndex < actions.length) {
        const a = actions[sim.uIndex];
        if (a.kind === 'fill') {
          if (a.fill && a.fill.mask) this._commitUserFill(sim, a.fill);
          sim.uIndex += 1;
          continue;
        }
        const len = sim.uLens[sim.uIndex] || 0;
        if (len <= 0) {
          this._commitUserStroke(sim, a.stroke);
          sim.uIndex += 1;
          continue;
        }
        const need = len * (1 - sim.uProgress);
        if (remaining < need) {
          sim.uProgress += remaining / len;
          remaining = 0;
          break;
        }
        this._commitUserStroke(sim, a.stroke);
        remaining -= need;
        sim.uIndex += 1;
        sim.uProgress = 0;
      }
      if (sim.uIndex >= actions.length) this._finishRecordRender();
    }
    this._renderRecordFrame(sim);
  },

  _commitPatternStep(sim, stepIndex) {
    if (sim.hasErase) return;
    const st = this.data.drawing.steps[stepIndex];
    if (!st || !st.strokes.length) return;
    const t = this.getTransform();
    const ctx = sim.lineLayerCtx;
    ctx.save();
    ctx.translate(t.offsetX, t.offsetY);
    ctx.scale(t.scale, t.scale);
    for (let i = 0; i < st.strokes.length; i++) {
      const s = st.strokes[i];
      if (isEraseStroke(s)) continue;
      this.drawStroke(ctx, s, 1, '#000', false, t.scale);
    }
    ctx.restore();
  },

  // 含擦除笔画的图案：已提交步骤的线条层需要按当前已触发的擦除重算，
  // 否则之前提交进 lineLayer 的被擦线无法消失（仅含 erase 的图案走此路径）。
  _rebuildRecordLineLayer(sim, currentStep) {
    const ctx = sim.lineLayerCtx;
    if (!ctx) return;
    const drawing = this.data.drawing;
    const w = this.canvasWidth;
    const h = this.canvasHeight;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const erased = collectErasedIds(drawing, currentStep);
    const t = this.getTransform();
    ctx.save();
    ctx.translate(t.offsetX, t.offsetY);
    ctx.scale(t.scale, t.scale);
    const last = Math.min(currentStep - 1, drawing.steps.length - 1);
    for (let i = 0; i <= last; i++) {
      const step = drawing.steps[i];
      if (!step || !step.strokes) continue;
      for (let j = 0; j < step.strokes.length; j++) {
        const s = step.strokes[j];
        if (isEraseStroke(s)) continue;
        if (s.id && erased.has(s.id)) continue;
        this.drawStroke(ctx, s, 1, '#000', false, t.scale);
      }
    }
    ctx.restore();
  },

  _commitUserFill(sim, fill) {
    let tinted = sim.ui[fill.key];
    if (!tinted) {
      tinted = tintMask(fill.mask, fill.color, () => this.createLayer());
      sim.ui[fill.key] = tinted;
    }
    sim.fillLayerCtx.drawImage(tinted, 0, 0);
  },

  _commitUserStroke(sim, stroke) {
    this.drawUserStroke(sim.userLayerCtx, stroke, 1);
  },

  _finishRecordRender() { this._recDone = true; },

  // 计算录制进度百分比（0~100）：按已绘制弧长 / 总弧长。pattern 阶段按步骤像素推进，
  // user 阶段累加全部图案步骤 + 用户笔迹。总弧长为 0 时返回 0。
  _calcRecordProgress() {
    const sim = this._rec;
    if (!sim) return 0;
    const stepLens = sim.stepLengths;
    let patternTotal = 0;
    for (let i = 0; i <= sim.endStep; i++) patternTotal += stepLens[i] || 0;
    let userTotal = 0;
    for (let i = 0; i < sim.uLens.length; i++) userTotal += sim.uLens[i] || 0;
    const total = patternTotal + userTotal;
    if (total <= 0) return 0;

    let drawn = 0;
    if (sim.phase === 'pattern') {
      for (let i = 0; i < sim.step && i <= sim.endStep; i++) drawn += stepLens[i] || 0;
      drawn += Math.max(0, Math.min(sim.stepPx, stepLens[sim.step] || 0));
    } else {
      drawn = patternTotal;
      for (let i = 0; i < sim.uIndex; i++) drawn += sim.uLens[i] || 0;
      if (sim.uIndex < sim.uLens.length) {
        const len = sim.uLens[sim.uIndex] || 0;
        drawn += Math.max(0, Math.min(1, sim.uProgress)) * len;
      }
    }
    const pct = Math.round(Math.max(0, Math.min(100, drawn / total * 100)));
    return pct;
  },

  // 节流更新录制进度到界面（约 100ms 一次），避免 20fps 下每帧 setData
  _updateRecordProgress() {
    const now = Date.now();
    if (this._recProgLast && now - this._recProgLast < 100) return;
    this._recProgLast = now;
    const pct = this._calcRecordProgress();
    if (pct !== this.data.recordProgress) this.setData({ recordProgress: pct });
  },

  renderRecordLoop() {
    const REC_FPS = 20;
    const frameMs = 1000 / REC_FPS;
    const self = this;
    this._recErr = null;
    this._recDone = false;
    this._recLastTick = Date.now();
    const loopStart = Date.now();

    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function cancelled() { return !self._recording; }

    return (async function () {
      try {
        self._renderRecordFrame(self._rec);
        let last = Date.now();
        while (true) {
          if (cancelled()) return;
          if (Date.now() - loopStart > (self._recMaxDurSec || 600) * 1000) break;

          const ok = await self._requestFrame();
          if (cancelled()) return;
          if (ok === false) { self._recErr = 'requestFrame 失败'; break; }

          if (self._recDone) {
            for (let hold = 0; hold < 6; hold++) {
              if (cancelled()) return;
              await self._requestFrame();
              const el = Date.now() - last;
              if (el < frameMs) await sleep(frameMs - el);
              last = Date.now();
            }
            break;
          }

          try {
            self._renderTick();
            self._captureRecordFrame();
            self._updateRecordProgress();
          } catch (e) {
            self._recErr = '渲染失败：' + ((e && e.message) || e);
            break;
          }

          const elapsed = Date.now() - last;
          if (elapsed < frameMs) await sleep(frameMs - elapsed);
          last = Date.now();
        }
        if (!self._recording) return;
        if (self._recErr) self._stopRecording(true);
        else self._stopRecording(false);
      } catch (e) {
        if (!self._recording) return;
        self._recErr = String((e && e.message) || e);
        self._stopRecording(true);
      }
    })();
  },

  releaseRecordMirror() {
    const m = this._recordMirror;
    if (m && m.gl) {
      try {
        if (m.tex) m.gl.deleteTexture(m.tex);
        if (m.posBuf) m.gl.deleteBuffer(m.posBuf);
        if (m.program) m.gl.deleteProgram(m.program);
      } catch (e) { /* ignore */ }
    }
    this._recordMirror = null;
  },

  estimatePlaybackDuration() {
    const drawing = this.data.drawing;
    const totalSteps = this.data.totalSteps;
    const endStep = this._patternEndStep != null
      ? Math.min(this._patternEndStep, totalSteps - 1)
      : totalSteps - 1;
    const bs = this._baseSpeedFor(drawing);
    let px = 0;
    for (let i = 0; i <= endStep; i++) px += getStepLength(drawing.steps[i].strokes, bs);
    for (let i = 0; i < this.userActions.length; i++) {
      const a = this.userActions[i];
      if (a.kind === 'stroke') px += this.getStrokeLength(a.stroke.points || []);
    }
    const spd = bs * this.data.speed;
    return Math.max(1, Math.round(px / spd));
  },

  async onRecordTap() {
    if (this._recording || this._recordStarting) { this._stopRecording(true); return; }
    if (!this.data.drawing || !this.canvasesReady) return;

    if (typeof wx.createMediaRecorder !== 'function') {
      wx.showModal({ title: '提示', content: '当前微信版本不支持视频录制，请升级微信后重试', showCancel: false });
      return;
    }
    if (!wx.createOffscreenCanvas) {
      wx.showModal({ title: '提示', content: '当前环境不支持离屏画布，无法录制', showCancel: false });
      return;
    }

    let result = null;
    try { result = this.buildRecordMirror(); }
    catch (e) { result = { ok: false, reason: '创建录制画布异常：' + ((e && e.message) || e) }; }

    if (!result.ok) {
      console.warn('[rec] ' + result.reason);
      wx.showModal({ title: '提示', content: '无法初始化录制：' + result.reason, showCancel: false });
      return;
    }

    const mirror = result.mirror;
    const self = this;
    wx.showModal({
      title: '保存视频',
      content: '是否把这段播放保存为视频到相册？（约 ' + this.estimatePlaybackDuration() + ' 秒）',
      confirmText: '保存',
      cancelText: '取消',
      success: function (m) {
        if (m.confirm) self.startRecording(mirror);
        else self.releaseRecordMirror();
      }
    });
  },

  async startRecording(mirror) {
    if (this._recording || this._recordStarting || !mirror) return;
    this._recordStarting = true;
    this._recordMirror = mirror;

    const drawing = this.data.drawing;
    const totalSteps = this.data.totalSteps;
    const endStep = this._patternEndStep != null
      ? Math.min(this._patternEndStep, totalSteps - 1)
      : totalSteps - 1;
    // baseSpeed 只按线条弧长算；步长含填色过渡时长（按高度折算），二者同口径
    const bs = this._baseSpeedFor(drawing);
    const stepLengths = drawing.steps.map(st => getStepLength(st.strokes, bs));

    const fillLayer = this.createLayer();
    const fillCtx = fillLayer.getContext('2d');
    fillCtx.fillStyle = '#FFFFFF';
    fillCtx.fillRect(0, 0, this.canvasWidth, this.canvasHeight);

    const lineLayer = this.createLayer();
    const userLayer = this.createLayer();
    const hasErase = drawing.steps.some(function (st) {
      return !!(st && st.strokes && st.strokes.some(isEraseStroke));
    });

    this._rec = {
      phase: 'pattern',
      step: 0,
      stepPx: 0,
      stepLengths: stepLengths,
      baseSpeed: bs,
      endStep: endStep,
      hasErase: hasErase,
      ui: {},
      uIndex: 0,
      uProgress: 0,
      uLens: this.userActions.map(function (a) {
        return a.kind === 'stroke' ? getStrokeLength(a.stroke.points || []) : 0;
      }),
      fillLayer: fillLayer,
      fillLayerCtx: fillCtx,
      lineLayer: lineLayer,
      lineLayerCtx: lineLayer.getContext('2d'),
      userLayer: userLayer,
      userLayerCtx: userLayer.getContext('2d')
    };

    this._recSpeed = this.data.speed;
    // 录制期间基础速度固定：只按线条弧长自适应，只算一次（_renderTick 每帧复用，避免每帧 reduce）
    this._recBase = bs;
    this._recMaxDurSec = Math.max(60, Math.min(7200, Math.ceil(this.estimatePlaybackDuration() * 4) + 10));
    this._recDone = false;
    this._recErr = null;
    this._recLastTick = Date.now();

    this._renderRecordFrame(this._rec);

    let probeOk = false;
    let probeSum = 0;
    try {
      const img = mirror.sceneCtx.getImageData(0, 0, mirror.width, mirror.height);
      for (let i = 0; i < img.data.length; i += 256) probeSum += img.data[i];
      probeOk = probeSum > 0;
    } catch (e) {
      console.warn('[rec] 首帧校验失败', e);
    }
    console.log('[rec] 首帧校验 probeOk=' + probeOk + ' sum=' + probeSum);
    if (!probeOk) {
      this.releaseRecordMirror();
      wx.showModal({ title: '提示', content: '录制画布无法读取像素，暂不能保存视频', showCancel: false });
      this._recordStarting = false;
      return;
    }

    if (this.data.playing) {
      this._pausedForRecord = true;
      if (this.playTimer) { clearInterval(this.playTimer); this.playTimer = null; }
    } else {
      this._pausedForRecord = false;
    }

    let recorder = null;
    try {
      recorder = wx.createMediaRecorder(mirror.canvas, {
        width: mirror.width,
        height: mirror.height,
        fps: 0
      });
      console.log('[rec] glCanvas=', mirror.canvas, ' recorder=', recorder);
      if (!recorder) {
        throw new Error('createMediaRecorder 返回空：请确认传入的是 WebGL 画布，并在真机上运行');
      }
      await this._mediaRecorderStart(recorder);
    } catch (e) {
      console.warn('[rec] 录制启动失败', e);
      this._restoreVisiblePlay();
      this.releaseRecordMirror();
      wx.showModal({ title: '提示', content: '录制启动失败：' + ((e && e.message) || e), showCancel: false });
      this._recordStarting = false;
      return;
    }

    this._recorder = recorder;
    this._recording = true;
    this._recordStarting = false;
    this._recProgLast = 0;
    this.setData({ recording: true, recordProgress: 0 });
    this.renderRecordLoop();
  },

  async _stopRecording(discard) {
    if (!this._recording && !this._recorder) return;
    const err = this._recErr;
    const shouldDiscard = discard || !!err;
    this._recording = false;

    const recorder = this._recorder;
    this._recorder = null;
    this._rec = null;
    this._recErr = null;
    this.setData({ recording: false });

    let resultPath = null;

    // 关键：tempFilePath 从 stop() 的返回 / 回调里拿，不是从实例属性上翻
    if (recorder) {
      try {
        const stopResult = await new Promise((resolve) => {
          let settled = false;
          const done = (r) => { if (!settled) { settled = true; resolve(r); } };

          // 部分基础库走事件回调
          if (recorder.on) {
            recorder.on('stop', (e) => done(e || {}));
          }

          const p = recorder.stop();
          if (p && typeof p.then === 'function') {
            p.then(done, () => done({}));
          }
          // 兜底：3s 内没回就放行，别把页面卡死
          setTimeout(() => done({}), 3000);
        });

        console.log('[rec] stop result =', stopResult);
        if (stopResult && stopResult.tempFilePath) {
          resultPath = stopResult.tempFilePath;
        }
      } catch (e) {
        console.warn('[rec] stop 异常', e);
      }
    }

    this.releaseRecordMirror();
    if (recorder && typeof recorder.destroy === 'function') {
      try { recorder.destroy(); } catch (e) { /* ignore */ }
    }
    this._restoreVisiblePlay();

    if (shouldDiscard) {
      wx.showToast({ title: err ? '录制出错，已取消' : '已取消保存', icon: 'none' });
      return;
    }
    this._onRecordStopped(resultPath);
  },

  _restoreVisiblePlay() {
    const wasPaused = !!this._pausedForRecord;
    this._pausedForRecord = false;
    if (!wasPaused || !this.outlineCtx || !this.data.drawing) return;
    this.setData({ playing: true });
    this.drawOutlineLayer();
    if (this._phase === 'user') this.startUserPlayback(false);
    else this.startPlay();
  },

  _onRecordStopped(tempVideoPath) {
    if (!tempVideoPath) {
      wx.showModal({ title: '提示', content: '视频生成失败（未拿到文件路径），请重试', showCancel: false });
      return;
    }
    wx.saveVideoToPhotosAlbum({
      filePath: tempVideoPath,
      success: function () { wx.showToast({ title: '已保存到相册', icon: 'success' }); },
      fail: function (err) {
        if (err && err.errMsg && /auth|deny|cancel/.test(err.errMsg)) {
          wx.showModal({
            title: '保存失败',
            content: '需要你的授权才能保存到相册',
            confirmText: '去设置',
            success: function (m) { if (m.confirm) wx.openSetting(); }
          });
        } else {
          wx.showModal({ title: '提示', content: '保存失败，请重试', showCancel: false });
        }
      }
    });
  }
});
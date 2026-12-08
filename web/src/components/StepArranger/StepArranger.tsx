// 一笔一笔 StepDraw - 步骤排序页
//
// 进入方式：图案列表卡片长按 500ms（CategoryList 负责），路由 /arrange/:categoryId/:drawingId。
//
// 布局：左侧画布 + 右侧步骤穿梭列表。
//   - 画布为单层 canvas：默认 15% 轮廓底图（全步骤），已排序步骤画实（黑色/填充色），
//     列表点击/悬停的步骤红色高亮，圈选套索红色虚线半透明。
//   - 右侧穿梭框：未排序 -> 已排序（点 ＋ 移入 / 拖拽放入 / 圈选批量移入），
//     已排序可移除（点 × / 拖回未排序区），可拖拽排序、▲▼ 微调。
//   - 点击列表项（未排序/已排序）只在画布红色高亮预览，不移入；移入必须点 ＋。
//   - 播放工具栏（移植自 DrawingStudio 底部栏）：轮廓底图 / 填色步骤 / 上一步 /
//     播放·暂停 / 下一步 / 重播 / 倍速（PLAY_SPEED_STEPS）/ 单步循环 / 进度条，
//     按导出顺序（已排序在前 + 未排序按原顺序）播放整幅图案。
//   - 圈选（画布上按住拖一圈，≥3 点生效）：与套索区域相交的【未排序】步骤，
//     按原步骤顺序追加进已排序尾部（已排序的不动）。
//   - 导出：完整图案 JSON（steps 按 已排序+剩余未排序 重排、id 重新编号 1..n），
//     与现有"导入"功能兼容。
//
// 视图操作与 DrawingStudio 同口径：单指=圈选，双指=捏合缩放，右键无（整页禁用右键菜单），
// 滚轮缩放，"复位视图"按钮归位。坐标换算走 toImagePoint/applyViewTransform。

import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { Drawing, Step } from '../../types';
import { loadDrawing } from '../../data/drawings';
import {
  applyViewTransform, toImagePoint, zoomAnchored, getTransform,
  isPatternFillStroke, renderPatternFillStroke, renderStroke,
  getStrokePlayLength, downloadBlob, IDENTITY_VIEW, PLAY_STROKE_COLOR,
  BASE_PLAY_PIXELS_PER_SECOND, PLAY_SPEED_STEPS
} from '../../utils/canvas';
import type { ViewTransform } from '../../utils/canvas';
// 播放工具栏图标（与 DrawingStudio 同一套资源）
import preIcon from '../../assets/pre.png';
import playIcon from '../../assets/play.png';
import stopIcon from '../../assets/stop.png';
import nextIcon from '../../assets/next.png';
import refreshIcon from '../../assets/refresh.png';
import outlineIcon from '../../assets/cat-solid.png';
import outlineIconActive from '../../assets/cat-solid-active.png';
import fillIcon from '../../assets/bucket.png';
import fillIconActive from '../../assets/bucket_active.png';
import stepLoopIcon from '../../assets/stepLoop.png';
import stepLoopIconActive from '../../assets/stepLoopActive.png';
import './StepArranger.css';

const MIN_SCALE = 0.3;
const MAX_SCALE = 5;
const clampScale = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

interface ActivePointer { id: number; x: number; y: number; }
const getPointerDistance = (a: ActivePointer, b: ActivePointer) => Math.hypot(b.x - a.x, b.y - a.y);

// 步骤所有笔画的 viewBox 包围盒（无点返回 null）
function stepBBoxViewBox(step: Step): { minX: number; minY: number; maxX: number; maxY: number } | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let has = false;
  for (const st of step.strokes) {
    for (const [x, y] of st.points) {
      if (!isFinite(x) || !isFinite(y)) continue;
      has = true;
      if (x < minX) minX = x; if (y < minY) minY = y;
      if (x > maxX) maxX = x; if (y > maxY) maxY = y;
    }
  }
  if (!has) return null;
  return { minX, minY, maxX, maxY };
}

// 步骤是否落入图像坐标包围盒（圈选判定）：viewBox 包围盒按图案适配变换
// （getTransform，scale=1 即"未缩放画布"口径）换算到图像坐标后做矩形求交。
function stepIntersectsBBox(
  drawing: Drawing,
  step: Step,
  size: { cssW: number; cssH: number },
  box: { minX: number; minY: number; maxX: number; maxY: number }
): boolean {
  const bb = stepBBoxViewBox(step);
  if (!bb) return false;
  const { scale, offsetX, offsetY } = getTransform(size, drawing);
  // 外扩少量余量：半笔宽级别的误差 + 固定 4 图像像素，避免"贴着圈边"漏选
  const pad = 4;
  const x0 = bb.minX * scale + offsetX - pad;
  const x1 = bb.maxX * scale + offsetX + pad;
  const y0 = bb.minY * scale + offsetY - pad;
  const y1 = bb.maxY * scale + offsetY + pad;
  return x0 <= box.maxX && x1 >= box.minX && y0 <= box.maxY && y1 >= box.minY;
}

// 折线轨迹（不 beginPath 不 stroke，调用方控制）
function tracePoints(ctx: CanvasRenderingContext2D, points: [number, number][]): void {
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
}

// 封闭多边形轨迹
function polyPoints(ctx: CanvasRenderingContext2D, points: [number, number][]): void {
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
  ctx.closePath();
}

// 按新顺序播放的某一帧（ctx 需已在 viewBox 坐标系下）。
// order = 播放序列（导出顺序：已排序 + 未排序按原顺序）。
// 已播完的步画实（黑/填色），当前步按弧长进度生长（PLAY_STROKE_COLOR 深灰），
// 未播到的步不画。playFills 控制填色步骤是否显示（默认开）。
function renderPlayFrame(
  ctx: CanvasRenderingContext2D,
  drawing: Drawing,
  order: number[],
  play: { step: number; progress: number },
  playFills: boolean
): void {
  if (play.step < 0) return;
  // 已播完的步
  for (let i = 0; i < play.step && i < order.length; i++) {
    const step = drawing.steps[order[i]];
    if (!step) continue;
    for (const st of step.strokes) {
      if (isPatternFillStroke(st)) { if (playFills) renderPatternFillStroke(ctx, st); continue; }
      renderStroke(ctx, st, 1, '#000', false);
    }
  }
  // 当前步：按进度生长
  const cur = drawing.steps[order[play.step]];
  if (!cur) return;
  const strokes = cur.strokes;
  const lens = strokes.map(s => getStrokePlayLength(s));
  const total = lens.reduce((a, b) => a + b, 0);
  if (play.progress >= 1) {
    for (const st of strokes) {
      if (isPatternFillStroke(st)) { if (playFills) renderPatternFillStroke(ctx, st); continue; }
      renderStroke(ctx, st, 1, '#000', false);
    }
    return;
  }
  if (total === 0) {
    // 零长度步（纯填色/点）：按笔数均分进度
    const sp = play.progress * strokes.length;
    const done = Math.floor(sp);
    const curP = sp - done;
    for (let i = 0; i < done; i++) {
      const s = strokes[i];
      if (isPatternFillStroke(s)) { if (playFills) renderPatternFillStroke(ctx, s); continue; }
      renderStroke(ctx, s, 1, '#000', false);
    }
    if (done < strokes.length) {
      const s = strokes[done];
      if (isPatternFillStroke(s)) { if (playFills) renderPatternFillStroke(ctx, s); }
      else if (curP > 0) renderStroke(ctx, s, curP, PLAY_STROKE_COLOR, true);
    }
    return;
  }
  const target = play.progress * total;
  let acc = 0;
  for (let i = 0; i < strokes.length; i++) {
    if (acc + lens[i] >= target) {
      const p = lens[i] > 0 ? (target - acc) / lens[i] : 1;
      const s = strokes[i];
      if (isPatternFillStroke(s)) {
        // 填色块：弧长位置到达才整块出现（与详情页同口径）
        if (target >= acc && playFills) renderPatternFillStroke(ctx, s);
      } else if (p > 0) {
        renderStroke(ctx, s, p, p < 1 ? PLAY_STROKE_COLOR : '#000', p < 1);
      }
      break;
    }
    const s = strokes[i];
    if (isPatternFillStroke(s)) { if (playFills) renderPatternFillStroke(ctx, s); continue; }
    renderStroke(ctx, s, 1, '#000', false);
    acc += lens[i];
  }
}

// 步骤缩略图：把该步骤的笔画按自身包围盒适配进小画布（viewBox 坐标直接缩放绘制）
function StepThumb({ step }: { step: Step }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const W = 44, H = 32;
    cv.width = W * dpr; cv.height = H * dpr;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const bb = stepBBoxViewBox(step);
    if (!bb) return;
    const pad = 2;
    const bw = Math.max(1e-6, bb.maxX - bb.minX);
    const bh = Math.max(1e-6, bb.maxY - bb.minY);
    const sc = Math.min((W - 2 * pad) / bw, (H - 2 * pad) / bh);
    const ox = (W - bw * sc) / 2 - bb.minX * sc;
    const oy = (H - bh * sc) / 2 - bb.minY * sc;

    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(sc, sc);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const st of step.strokes) {
      if (isPatternFillStroke(st)) {
        renderPatternFillStroke(ctx, st);
      } else {
        ctx.strokeStyle = '#333';
        ctx.lineWidth = Math.max(0.5, st.width || 1);
        ctx.beginPath();
        tracePoints(ctx, st.points);
        ctx.stroke();
      }
    }
    ctx.restore();
  }, [step]);
  return <canvas ref={ref} className="step-thumb" style={{ width: 44, height: 32 }} />;
}

export function StepArranger() {
  const { '*': rest } = useParams<{ '*': string }>();
  const navigate = useNavigate();
  // /arrange/:categoryId/:drawingId（categoryId 可能含多级路径，取最后一段为 drawingId）
  const [categoryId, drawingId] = useMemo(() => {
    const r = rest ? decodeURIComponent(rest) : '';
    const lastSlash = r.lastIndexOf('/');
    return lastSlash > 0 ? [r.slice(0, lastSlash), r.slice(lastSlash + 1)] : ['', ''];
  }, [rest]);

  const [drawing, setDrawing] = useState<Drawing | null>(null);
  const [loadError, setLoadError] = useState(false);
  useEffect(() => {
    let active = true;
    setDrawing(null);
    setLoadError(false);
    if (!categoryId || !drawingId) { setLoadError(true); return; }
    loadDrawing(categoryId, drawingId).then(d => {
      if (!active) return;
      if (d) setDrawing(d);
      else setLoadError(true);
    });
    return () => { active = false; };
  }, [categoryId, drawingId]);

  // 已排序步骤的"原下标"序列；未排序 = 剩余（保持原顺序）
  const [sorted, setSorted] = useState<number[]>([]);
  const sortedRef = useRef<number[]>([]);
  useEffect(() => { sortedRef.current = sorted; }, [sorted]);

  // 高亮：点击选中（保持）优先，悬停（临时）次之
  const [selected, setSelected] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  // 圈选结果提示
  const [hint, setHint] = useState<string | null>(null);
  const hintTimerRef = useRef<number | null>(null);
  const showHint = (msg: string) => {
    setHint(msg);
    if (hintTimerRef.current) window.clearTimeout(hintTimerRef.current);
    hintTimerRef.current = window.setTimeout(() => setHint(null), 2400);
  };
  useEffect(() => () => { if (hintTimerRef.current) window.clearTimeout(hintTimerRef.current); }, []);

  // 画布重绘脏标记（播放/指针/视图变化时置位，rAF 循环按需重画）
  const dirtyRef = useRef(true);
  const markDirty = () => { dirtyRef.current = true; };

  // 隐藏步骤（原下标集合）：播放时过滤掉不绘制、导出时不带；列表里保留（半透明显示），可随时取消隐藏。
  // 用 ref 供画布循环读（不把 hidden 加进画布 effect 依赖之外的地方，画布依赖里加 hidden 只为 playOrder 闭包刷新）
  const [hidden, setHidden] = useState<Set<number>>(new Set());
  const hiddenRef = useRef<Set<number>>(new Set());
  useEffect(() => { hiddenRef.current = hidden; }, [hidden]);
  const toggleHidden = (idx: number) => {
    setHidden(prev => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx); else next.add(idx);
      return next;
    });
    markDirty();
  };

  // ---- 播放（工具栏移植自 DrawingStudio：轮廓/填色/上一步/播放/下一步/重播/倍速/单步循环/进度条） ----
  // 播放顺序 = 导出顺序：已排序在前，未排序按原顺序追加在后（playOrder）。
  // 与详情页同速（BASE_PLAY_PIXELS_PER_SECOND × 倍速 单位/秒，30Hz 限帧、真实 deltaTime 折算）。
  // 播放位置以 ref 为"时钟真源"（播放循环同步读写，不受 React 渲染时序影响），
  // 同步写 state 供列表/进度条渲染；每次变化 markDirty 让画布循环重画。
  const [play, setPlay] = useState<{ step: number; progress: number }>({ step: -1, progress: 0 });
  const playPosRef = useRef<{ step: number; progress: number }>({ step: -1, progress: 0 });
  const syncPlay = (v: { step: number; progress: number }) => { playPosRef.current = v; setPlay(v); markDirty(); };
  const [playing, setPlaying] = useState(false);
  const [playSpeed, setPlaySpeed] = useState(1);
  const playSpeedRef = useRef(1);
  useEffect(() => { playSpeedRef.current = playSpeed; }, [playSpeed]);
  // 单步循环：卡在当前步循环重播（同 useDrawingPlayer 语义）
  const [loopCurrentStep, setLoopCurrentStep] = useState(false);
  const loopRef = useRef(false);
  useEffect(() => { loopRef.current = loopCurrentStep; }, [loopCurrentStep]);
  // 轮廓底图显隐（播放/未播放都生效；默认开）
  const [showOutline, setShowOutline] = useState(true);
  const showOutlineRef = useRef(true);
  useEffect(() => { showOutlineRef.current = showOutline; }, [showOutline]);
  // 填色步骤开关（播到填色块时是否整块出现；默认开，同详情页）
  const [playFills, setPlayFills] = useState(true);
  const playFillsRef = useRef(true);
  useEffect(() => { playFillsRef.current = playFills; }, [playFills]);

  // 播放顺序 = 导出顺序：已排序在前，未排序按原顺序追加在后（与 exportJson 一致）；隐藏步骤被过滤
  const playOrder = useMemo(() => {
    if (!drawing) return [];
    const inSorted = new Set(sorted);
    const out = [...sorted];
    for (let i = 0; i < drawing.steps.length; i++) if (!inSorted.has(i)) out.push(i);
    return out.filter(i => !hidden.has(i));
  }, [sorted, drawing, hidden]);

  // 播放序列各步的播放长度（笔画弧长之和，填色记 0）
  const playOrderLens = useMemo(
    () => playOrder.map(i => {
      const st = drawing?.steps[i];
      return st ? st.strokes.reduce((a, s) => a + getStrokePlayLength(s), 0) : 0;
    }),
    [playOrder, drawing]
  );
  // 前 n 步的总长度（进度条换算用；0 长度步退化为按 1 计，保证单调）
  const cumLen = useMemo(() => {
    const arr = [0];
    for (const l of playOrderLens) arr.push(arr[arr.length - 1] + (l > 0 ? l : 1));
    return arr;
  }, [playOrderLens]);

  // 重排/移入/移除/隐藏会改变播放序列 -> 播放进度作废（重置，避免越界）
  useEffect(() => {
    setPlaying(false);
    syncPlay({ step: -1, progress: 0 });
  }, [sorted, hidden]);

  const playDone = playOrder.length > 0 && play.step === playOrder.length - 1 && play.progress >= 1;

  // 全局进度（0..1，按弧长加权）：进度条显示 + 拖动 seek 共用
  const globalProgress = play.step < 0 ? 0
    : Math.min(1, (cumLen[play.step] + (playOrderLens[play.step] > 0 ? playOrderLens[play.step] * play.progress : 0)) / (cumLen[cumLen.length - 1] || 1));

  const togglePlay = () => {
    if (playOrder.length === 0) return;
    if (playing) { setPlaying(false); return; }
    if (play.step < 0) syncPlay({ step: 0, progress: 0 });
    // 单步循环且当前步已画完：重播当前步（否则循环里会立刻又停）
    else if (loopRef.current && play.progress >= 1) syncPlay({ step: play.step, progress: 0 });
    setPlaying(true);
  };
  const resetPlay = () => { setPlaying(false); syncPlay({ step: -1, progress: 0 }); };
  const prevStep = () => {
    setPlaying(false);
    const p = playPosRef.current;
    if (p.step < 0) return;
    if (p.progress > 0) syncPlay({ step: p.step, progress: 0 }); // 先回到本步开头
    else syncPlay({ step: Math.max(0, p.step - 1), progress: 1 }); // 上一步画完态
  };
  const nextStep = () => {
    setPlaying(false);
    const n = playOrder.length;
    const p = playPosRef.current;
    if (p.step < 0) syncPlay({ step: 0, progress: 0 });
    else if (p.progress < 1) syncPlay({ step: p.step, progress: 1 }); // 先画完当前步
    else if (p.step < n - 1) syncPlay({ step: p.step + 1, progress: 0 });
  };
  const setGlobalProgress = (g: number) => {
    setPlaying(false);
    const n = playOrder.length;
    if (n === 0) return;
    const total = cumLen[cumLen.length - 1] || 1;
    const target = Math.max(0, Math.min(1, g)) * total;
    if (target <= 0) { syncPlay({ step: 0, progress: 0 }); return; }
    for (let i = 0; i < n; i++) {
      if (cumLen[i + 1] >= target) {
        const l = playOrderLens[i] || 1;
        syncPlay({ step: i, progress: Math.max(0, Math.min(1, (target - cumLen[i]) / l)) });
        return;
      }
    }
    syncPlay({ step: n - 1, progress: 1 });
  };
  const toggleSpeed = () => {
    setPlaySpeed(s => {
      const i = PLAY_SPEED_STEPS.indexOf(s);
      return PLAY_SPEED_STEPS[(i + 1 + PLAY_SPEED_STEPS.length) % PLAY_SPEED_STEPS.length];
    });
  };
  const toggleLoop = () => setLoopCurrentStep(v => !v);
  const toggleOutline = () => { setShowOutline(v => !v); markDirty(); };
  const togglePlayFills = () => { setPlayFills(v => !v); markDirty(); };

  // 播放循环（rAF，30Hz 限帧；进度按真实 deltaTime × 倍速推进）。
  // 每帧：读 ref -> 推进 -> 写 ref+state；最后一步完成则停循环（单步循环时原地重来）。
  // ⚠️ 时钟只在"实际推进"时重置（时间累积）——每帧都重置的话 deltaTime 永远只有一帧
  // 时长（60Hz≈16.7ms），永远达不到 33ms 阈值，播放只在掉帧时才跳一下
  // （与 useDrawingPlayer 同款问题：之前"一笔之后很久才下一笔"的根因）。
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const n = playOrder.length;
    const tick = (now: number) => {
      const dt = now - last;
      if (dt >= 1000 / 30) {
        last = now;
        const p = playPosRef.current;
        if (p.step < 0 || p.step >= n) { setPlaying(false); return; }
        const len = playOrderLens[p.step] || 1;
        const np = p.progress + (dt / 1000) * BASE_PLAY_PIXELS_PER_SECOND * playSpeedRef.current / len;
        if (np < 1) {
          syncPlay({ step: p.step, progress: np });
        } else if (loopRef.current) {
          syncPlay({ step: p.step, progress: 0 }); // 单步循环：原地重播
        } else if (p.step < n - 1) {
          syncPlay({ step: p.step + 1, progress: 0 });
        } else {
          syncPlay({ step: n - 1, progress: 1 });
          setPlaying(false);
          return; // 本轮播完，停循环（画面保留"全部画完"）
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, playOrder.length, playOrderLens]);

  // ---- 画布：单层 canvas + 视图变换（缩放/平移） ----
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewRef = useRef<ViewTransform>({ ...IDENTITY_VIEW });
  const activePointersRef = useRef<Map<number, ActivePointer>>(new Map());
  const pinchStartRef = useRef<{ dist: number; view: ViewTransform; cx: number; cy: number } | null>(null);
  const gestureRef = useRef<'none' | 'pinch' | 'lasso'>('none');
  // 圈选点列（图像 CSS 像素，同 DrawingStudio 的 lassoPointsRef 口径）
  const lassoRef = useRef<[number, number][]>([]);

  // 画布尺寸（clientWidth/Height，与渲染同口径）+ ResizeObserver
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const update = () => markDirty();
    update();
    window.addEventListener('resize', update);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(update);
      ro.observe(cv);
    }
    return () => {
      window.removeEventListener('resize', update);
      if (ro) ro.disconnect();
    };
  }, []);

  // 重绘（脏标记 + rAF，画面不变时跳过整帧）。
  // 状态变化（图案/已排序/高亮）重建 effect 置脏；ref 变化（视图/套索）由事件里 markDirty。
  useEffect(() => {
    dirtyRef.current = true;
    const doDraw = () => {
      const cv = canvasRef.current;
      const d = drawing;
      if (!cv || !d) return;
      const ctx = cv.getContext('2d');
      if (!ctx) return;
      const dpr = window.devicePixelRatio || 1;
      const cssW = cv.clientWidth, cssH = cv.clientHeight;
      if (cssW === 0 || cssH === 0) return;
      const bw = Math.round(cssW * dpr), bh = Math.round(cssH * dpr);
      if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, bw, bh);
      applyViewTransform(ctx, dpr, cssW, cssH, viewRef.current);

      const t = getTransform({ cssW, cssH }, d);
      ctx.save();
      ctx.translate(t.offsetX, t.offsetY);
      ctx.scale(t.scale, t.scale);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      // 1) 轮廓底图：全部步骤 15% 淡色（可关：showOutline；填色块按 playFills 显示；隐藏步骤不画）
      if (showOutlineRef.current) {
        ctx.globalAlpha = 0.15;
        const hid = hiddenRef.current;
        for (let i = 0; i < d.steps.length; i++) {
          if (hid.has(i)) continue;
          const step = d.steps[i];
          for (const st of step.strokes) {
            if (isPatternFillStroke(st)) { if (playFillsRef.current) renderPatternFillStroke(ctx, st); }
            else renderStroke(ctx, st, 1, '#333', false);
          }
        }
        ctx.globalAlpha = 1;
      }

      // 2) 已排序步骤：画实（线条黑色、填色步骤保留填充色）——一眼看出"先画哪些"。
      //    播放模式下跳过：播放 = 从干净的轮廓底图开始，按新顺序重新"生长"，
      //    否则底下的实线会盖住生长动画（播放帧 2.5 会重画已播部分）。隐藏步骤不画。
      const p0 = playPosRef.current;
      if (p0.step < 0) {
        const hid = hiddenRef.current;
        for (const idx of sorted) {
          if (hid.has(idx)) continue;
          const step = d.steps[idx];
          if (!step) continue;
          for (const st of step.strokes) {
            if (isPatternFillStroke(st)) { if (playFillsRef.current) renderPatternFillStroke(ctx, st); }
            else renderStroke(ctx, st, 1, '#000', false);
          }
        }
      }

      // 2.5) 播放模式（播放/暂停中或已播放过）：按导出顺序（已排序+未排序按原顺序）
      //      只画已播到 + 当前步生长。读 ref（播放循环是 30Hz 时钟源），
      //      不依赖闭包里的 play state，避免把 play 加进 effect 依赖导致每帧重建 rAF 循环。
      if (p0.step >= 0) {
        renderPlayFrame(ctx, d, playOrder, p0, playFillsRef.current);
      }

      // 3) 高亮：选中（点击保持）> 悬停（临时），红色 + 外发光
      const hl = selected ?? hovered;
      const hlStep = hl != null ? d.steps[hl] : null;
      if (hlStep) {
        for (const st of hlStep.strokes) {
          if (isPatternFillStroke(st)) {
            ctx.beginPath();
            polyPoints(ctx, st.points);
            ctx.globalAlpha = 0.4;
            ctx.fillStyle = '#E53935';
            ctx.fill();
            ctx.globalAlpha = 1;
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#E53935';
            ctx.stroke();
          } else {
            ctx.beginPath();
            tracePoints(ctx, st.points);
            // 先宽后窄描同一轨迹 = 外发光，高亮在实线之上也看得清
            ctx.globalAlpha = 0.3;
            ctx.lineWidth = st.width + 4;
            ctx.strokeStyle = '#E53935';
            ctx.stroke();
            ctx.globalAlpha = 1;
            ctx.lineWidth = st.width;
            ctx.stroke();
          }
        }
      }
      ctx.restore();

      // 4) 圈选套索（图像坐标，仍在视图变换之下，跟随缩放/平移）
      const pts = lassoRef.current;
      if (pts.length >= 2) {
        const s = viewRef.current.scale;
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        ctx.closePath();
        ctx.fillStyle = 'rgba(229, 57, 53, 0.10)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(229, 57, 53, 0.9)';
        ctx.lineWidth = 1.5 / s;
        ctx.setLineDash([6 / s, 4 / s]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    };

    let animationId: number;
    const draw = () => {
      if (dirtyRef.current) {
        dirtyRef.current = false;
        doDraw();
      }
      animationId = requestAnimationFrame(draw);
    };
    animationId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(animationId);
  }, [drawing, sorted, selected, hovered, hidden]);

  // 实时画布尺寸：直接读 DOM（窗口/布局变化时 clientWidth/Height 实时变，
  // 不用缓存；坐标换算走 getBoundingClientRect + clientWidth/Height，与绘制端同口径）
  const liveSize = {
    get: () => {
      const cv = canvasRef.current;
      if (!cv) return null;
      return { cssW: cv.clientWidth, cssH: cv.clientHeight };
    }
  };
  const toImage = (clientX: number, clientY: number): [number, number] | null => {
    const cv = canvasRef.current;
    const s = liveSize.get();
    if (!cv || !s) return null;
    const r = cv.getBoundingClientRect();
    return toImagePoint(clientX, clientY, r.left, r.top, s.cssW, s.cssH, viewRef.current);
  };

  // ---- 指针：单指=圈选，双指=捏合（同 DrawingStudio 的手势口径） ----
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    activePointersRef.current.set(e.pointerId, { id: e.pointerId, x: e.clientX, y: e.clientY });
    const pointers = Array.from(activePointersRef.current.values());

    if (pointers.length === 2) {
      // 圈选中落下第二指：放弃圈选，交给捏合
      if (gestureRef.current === 'lasso') {
        lassoRef.current = [];
        markDirty();
      }
      const [a, b] = pointers;
      const cv = canvasRef.current;
      const rect = cv ? cv.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      const midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
      pinchStartRef.current = {
        dist: getPointerDistance(a, b),
        view: { ...viewRef.current },
        cx: midX - rect.left - rect.width / 2,
        cy: midY - rect.top - rect.height / 2
      };
      gestureRef.current = 'pinch';
      return;
    }
    if (pointers.length > 2) return;

    // 单指：开始圈选
    const p = toImage(e.clientX, e.clientY);
    if (!p) return;
    lassoRef.current = [p];
    gestureRef.current = 'lasso';
    markDirty();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const mode = gestureRef.current;
    const s = liveSize.get();
    if (!s) return;

    if (mode === 'pinch') {
      const stored = activePointersRef.current.get(e.pointerId);
      if (stored) { stored.x = e.clientX; stored.y = e.clientY; }
      const pointers = Array.from(activePointersRef.current.values());
      const ps = pinchStartRef.current;
      if (pointers.length >= 2 && ps) {
        const dist = getPointerDistance(pointers[0], pointers[1]);
        if (ps.dist > 0 && dist > 0) {
          const newScale = clampScale((ps.view.scale * dist) / ps.dist);
          viewRef.current = zoomAnchored(ps.view, newScale, ps.cx, ps.cy);
          markDirty();
        }
      }
      return;
    }

    if (mode === 'lasso') {
      const p = toImage(e.clientX, e.clientY);
      if (!p) return;
      const pts = lassoRef.current;
      const last = pts[pts.length - 1];
      if (last) {
        // 防呆：相邻点距离超过画布对角线一半 = 坏坐标事件，丢弃
        const diag = Math.hypot(s.cssW, s.cssH) / 2;
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) > diag) return;
      }
      // 抽稀：≥1.5 屏幕像素才追加（与 DrawingStudio 套索一致）
      const minDist = 1.5 / viewRef.current.scale;
      if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= minDist) {
        pts.push(p);
        markDirty();
      }
    }
  };

  // 圈选收尾：命中的【未排序】步骤按原顺序追加进已排序
  const commitLasso = () => {
    const pts = lassoRef.current;
    lassoRef.current = [];
    const d = drawing;
    const s = liveSize.get();
    if (!d || !s || pts.length < 3) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x; if (y < minY) minY = y;
      if (x > maxX) maxX = x; if (y > maxY) maxY = y;
    }
    const sortedNow = sortedRef.current;
    const inSorted = new Set(sortedNow);
    const added: number[] = [];
    for (let i = 0; i < d.steps.length; i++) {
      if (inSorted.has(i)) continue;
      if (stepIntersectsBBox(d, d.steps[i], s, { minX, minY, maxX, maxY })) added.push(i);
    }
    if (added.length === 0) {
      showHint('圈住的区域没有未排序步骤');
    } else {
      setSorted([...sortedNow, ...added]);
      showHint(`已按原顺序移入 ${added.length} 步`);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    activePointersRef.current.delete(e.pointerId);
    const remaining = activePointersRef.current.size;

    if (gestureRef.current === 'pinch') {
      if (remaining < 2) {
        pinchStartRef.current = null;
        // 捏合结束后剩余的手指不自动变圈选（避免半截套索），重新按下再圈
        gestureRef.current = 'none';
      }
    } else if (gestureRef.current === 'lasso') {
      if (lassoRef.current.length >= 3) commitLasso();
      else lassoRef.current = []; // 圈得太小（一次点击）：丢弃
      if (remaining === 0) gestureRef.current = 'none';
      markDirty(); // 清掉套索预览
    }
  };

  // 滚轮缩放（同 DrawingStudio）
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      const view = viewRef.current;
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      const newScale = clampScale(view.scale * factor);
      viewRef.current = zoomAnchored(view, newScale, e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
      markDirty();
    };
    cv.addEventListener('wheel', onWheel, { passive: false });
    return () => cv.removeEventListener('wheel', onWheel);
  }, []);

  // 禁用右键菜单（本页面不需要）
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => e.preventDefault();
    document.addEventListener('contextmenu', onContextMenu, true);
    return () => document.removeEventListener('contextmenu', onContextMenu, true);
  }, []);

  const handleViewReset = () => {
    viewRef.current = { ...IDENTITY_VIEW };
    pinchStartRef.current = null;
    markDirty();
  };

  // ---- 穿梭列表操作 ----
  const unsorted = useMemo(() => {
    if (!drawing) return [];
    const inSorted = new Set(sorted);
    const out: number[] = [];
    for (let i = 0; i < drawing.steps.length; i++) if (!inSorted.has(i)) out.push(i);
    return out;
  }, [sorted, drawing]);

  const addStep = (idx: number) => {
    if (sorted.includes(idx)) return;
    setSorted([...sorted, idx]);
    setSelected(idx);
  };
  const removeStep = (idx: number) => setSorted(sorted.filter(i => i !== idx));
  const moveStep = (idx: number, dir: -1 | 1) => {
    const pos = sorted.indexOf(idx);
    const to = pos + dir;
    if (pos < 0 || to < 0 || to >= sorted.length) return;
    const next = [...sorted];
    next.splice(pos, 1);
    next.splice(to, 0, idx);
    setSorted(next);
  };
  const moveAllIn = () => drawing && setSorted(Array.from({ length: drawing.steps.length }, (_, i) => i));
  const clearSorted = () => setSorted([]);
  const selectStep = (idx: number) => setSelected(prev => (prev === idx ? null : idx));

  // 拖拽（HTML5 DnD，桌面端；触屏走"点击移入/×移除"）
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragFrom, setDragFrom] = useState<'sorted' | 'unsorted' | null>(null);
  const [dropPos, setDropPos] = useState<number | null>(null); // 已排序列表中的插入位置 0..n
  const [unsortedOver, setUnsortedOver] = useState(false); // 拖回未排序区 = 移除

  const resetDrag = () => { setDragIdx(null); setDragFrom(null); setDropPos(null); setUnsortedOver(false); };

  const onDragStart = (e: React.DragEvent, idx: number, from: 'sorted' | 'unsorted') => {
    setDragIdx(idx);
    setDragFrom(from);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(idx));
  };
  const onSortedItemDragOver = (e: React.DragEvent, pos: number) => {
    if (dragIdx == null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    setDropPos(before ? pos : pos + 1);
  };
  const onSortedBoxDragOver = (e: React.DragEvent) => {
    if (dragIdx == null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    // 落在列表项上时由项自己的处理器设置 dropPos（冒泡到这里的不能覆盖，
    // 否则插入指示线永远停在列表尾部）；这里只处理"列表空白处"= 追加到尾部
    if ((e.target as HTMLElement).closest('.step-item')) return;
    setDropPos(sorted.length);
  };
  const applyDropToSorted = (e: React.DragEvent) => {
    e.preventDefault();
    const idx = dragIdx;
    const from = dragFrom;
    if (idx == null || from == null) { resetDrag(); return; }
    const pos = dropPos ?? sorted.length;
    let insertAt = pos;
    // 从已排序拖走：移除后目标位置要按是否越过原位置回退一格
    if (from === 'sorted') {
      const origPos = sorted.indexOf(idx);
      if (origPos >= 0 && origPos < insertAt) insertAt -= 1;
    }
    const next = sorted.filter(i => i !== idx);
    insertAt = Math.max(0, Math.min(insertAt, next.length));
    next.splice(insertAt, 0, idx);
    setSorted(next);
    resetDrag();
  };
  const onUnsortedBoxDragOver = (e: React.DragEvent) => {
    if (dragIdx == null || dragFrom !== 'sorted') return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setUnsortedOver(true);
  };
  const onUnsortedBoxDrop = (e: React.DragEvent) => {
    if (dragIdx != null && dragFrom === 'sorted') {
      e.preventDefault();
      removeStep(dragIdx);
    }
    resetDrag();
  };

  // ---- 导出完整图案 JSON（steps 重排 + id 重新编号；隐藏步骤不导出） ----
  const exportJson = () => {
    if (!drawing) return;
    try {
      const order = [...sorted, ...unsorted].filter(idx => !hiddenRef.current.has(idx));
      const steps = order.map((idx, i) => ({ ...drawing.steps[idx], id: i + 1 }));
      const payload: Drawing = {
        id: drawing.id,
        name: drawing.name,
        tags: drawing.tags,
        difficulty: drawing.difficulty,
        viewBox: drawing.viewBox,
        thumbnail: drawing.thumbnail,
        steps
      };
      downloadBlob(
        new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
        `${drawing.name || 'drawing'}-arranged.json`
      );
    } catch (err) {
      console.error('导出失败:', err);
      alert('导出失败，请重试');
    }
  };

  const goBack = () => {
    if (window.history.length > 1) navigate(-1);
    else navigate('/');
  };

  // ---- 渲染 ----
  if (loadError) {
    return (
      <div className="arrange-page">
        <div className="arrange-error">
          <p>图案加载失败</p>
          <button className="arrange-back-btn" onClick={goBack}>返回</button>
        </div>
      </div>
    );
  }

  return (
    <div className="arrange-page">
      <div className="arrange-left">
        {/* 画布（单层 canvas） */}
        <div className="arrange-canvas-wrap">
        <canvas
          ref={canvasRef}
          className="arrange-canvas"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          style={{ touchAction: 'none', cursor: 'crosshair' }}
        />
        <div className="arrange-canvas-tools">
          <button className="arrange-mini-btn" onClick={handleViewReset} title="复位视图">复位视图</button>
        </div>
        <div className="arrange-canvas-help">按住拖一圈：圈中的未排序步骤按原顺序移入已排序 · 底部播放工具栏按新顺序播放</div>
        {hint && (
          <div className="arrange-hint">
            <span>{hint}</span>
          </div>
        )}
        </div>

        {/* 播放工具栏（画布下方，移植自 DrawingStudio：轮廓/填色/上一步/播放/下一步/重播/倍速/单步循环/进度条） */}
        {drawing && (
          <div className="arrange-controls">
            <button className={`arrange-ctrl-btn outline-btn ${showOutline ? 'active' : ''}`} onClick={toggleOutline} title="轮廓底图">
              <img className="arrange-ctrl-icon" src={showOutline ? outlineIconActive : outlineIcon} alt="轮廓" />
            </button>
            <button className={`arrange-ctrl-btn outline-btn ${playFills ? 'active' : ''}`} onClick={togglePlayFills} title={playFills ? '填色步骤（开）' : '填色步骤（关）'}>
              <img className="arrange-ctrl-icon" src={playFills ? fillIconActive : fillIcon} alt="填色" />
            </button>
            <button className="arrange-ctrl-btn" onClick={prevStep} title="上一步">
              <img className="arrange-ctrl-icon" src={preIcon} alt="上一步" />
            </button>
            <button className={`arrange-ctrl-btn play-btn ${playing ? 'playing' : ''}`} onClick={togglePlay} title={playing ? '暂停' : (playDone ? '重播' : '播放')}>
              <img className="arrange-ctrl-icon" src={playing ? stopIcon : playIcon} alt={playing ? '暂停' : '播放'} />
            </button>
            <button className="arrange-ctrl-btn" onClick={nextStep} title="下一步">
              <img className="arrange-ctrl-icon" src={nextIcon} alt="下一步" />
            </button>
            <button className="arrange-ctrl-btn" onClick={resetPlay} title="重播（回到开头）">
              <img className="arrange-ctrl-icon" src={refreshIcon} alt="重播" />
            </button>
            <button className="arrange-ctrl-btn speed-btn" onClick={toggleSpeed} title="切换倍速">
              <span className="speed-text">{playSpeed}x</span>
            </button>
            <button className={`arrange-ctrl-btn loop-btn ${loopCurrentStep ? 'active' : ''}`} onClick={toggleLoop} title={loopCurrentStep ? '单步循环（开）' : '单步循环（关）'}>
              <img className="arrange-ctrl-icon" src={loopCurrentStep ? stepLoopIconActive : stepLoopIcon} alt="单步循环" />
            </button>
            <input
              type="range" min="0" max="1" step="0.001"
              value={globalProgress}
              onChange={(e) => setGlobalProgress(parseFloat(e.target.value))}
              className="arrange-progress-bar"
              title="进度"
            />
          </div>
        )}
      </div>

      {/* 右：步骤穿梭列表 */}
      <aside className="arrange-panel">
        <div className="arrange-head">
          <button className="arrange-back-btn" onClick={goBack}>← 返回</button>
          <div className="arrange-name" title={drawing?.name}>{drawing?.name || '加载中…'}</div>
        </div>

        {drawing && (
          <>
            <div className="arrange-body">
              {/* 已排序（上） */}
              <section
                className={`arrange-box ${dragIdx != null ? 'sortable' : ''}`}
                onDragOver={onSortedBoxDragOver}
                onDrop={applyDropToSorted}
                onDragLeave={(e) => {
                  // 真正离开列表（不是移到子项上）才清掉插入指示，避免残留误导插入位置
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropPos(null);
                }}
              >
                <h3>
                  <span>已排序（{sorted.length}）</span>
                  {sorted.length > 0 && (
                    <button className="arrange-link-btn" onClick={clearSorted}>清空</button>
                  )}
                </h3>
                <div className="arrange-items">
                  {sorted.map((idx, pos) => {
                    const step = drawing.steps[idx];
                    if (!step) return null;
                    const isDropBefore = dropPos === pos && dragIdx != null;
                    const isPlaying = play.step >= 0 && playOrder[play.step] === idx;
                    return (
                      <div
                        key={`s-${idx}`}
                        className={`step-item ${selected === idx ? 'sel' : ''} ${hovered === idx ? 'hover' : ''} ${isDropBefore ? 'drop-before' : ''} ${isPlaying ? 'playing' : ''} ${hidden.has(idx) ? 'hidden-step' : ''}`}
                        draggable
                        onDragStart={(e) => onDragStart(e, idx, 'sorted')}
                        onDragEnd={resetDrag}
                        onDragOver={(e) => onSortedItemDragOver(e, pos)}
                        onDrop={applyDropToSorted}
                        onClick={() => selectStep(idx)}
                        onPointerEnter={() => setHovered(idx)}
                        onPointerLeave={() => setHovered(h => (h === idx ? null : h))}
                      >
                        <span className="step-pos">{pos + 1}</span>
                        <StepThumb step={step} />
                        <span className="step-label" title={step.tip || `原第 ${idx + 1} 步`}>
                          原{idx + 1}步{step.tip ? ` · ${step.tip}` : ''}
                        </span>
                        <span className="step-ops" onPointerEnter={(e) => e.stopPropagation()}>
                          <button className={`step-op-btn hide ${hidden.has(idx) ? 'on' : ''}`} title={hidden.has(idx) ? '已隐藏（播放不播/导出不含，点此恢复）' : '隐藏（播放不播、导出不含）'} onClick={(e) => { e.stopPropagation(); toggleHidden(idx); }}>隐</button>
                          <button className="step-op-btn" title="上移" onClick={(e) => { e.stopPropagation(); moveStep(idx, -1); }}>↑</button>
                          <button className="step-op-btn" title="下移" onClick={(e) => { e.stopPropagation(); moveStep(idx, 1); }}>↓</button>
                          <button className="step-op-btn remove" title="移除（回到未排序）" onClick={(e) => { e.stopPropagation(); removeStep(idx); }}>×</button>
                        </span>
                      </div>
                    );
                  })}
                  {sorted.length === 0 && <div className="arrange-empty">在画布上圈选，或点击右侧"未排序"的步骤移入</div>}
                  {dropPos === sorted.length && sorted.length > 0 && <div className="drop-end-line" />}
                </div>
              </section>

              {/* 未排序（下，保持原顺序） */}
              <section
                className={`arrange-box unsorted ${unsortedOver ? 'drop-target' : ''}`}
                onDragOver={onUnsortedBoxDragOver}
                onDrop={onUnsortedBoxDrop}
                onDragLeave={() => setUnsortedOver(false)}
              >
                <h3>
                  <span>未排序（{unsorted.length}）</span>
                  {unsorted.length > 0 && (
                    <button className="arrange-link-btn" onClick={moveAllIn}>全部移入</button>
                  )}
                </h3>
                <div className="arrange-items">
                  {unsorted.map((idx) => {
                    const step = drawing.steps[idx];
                    if (!step) return null;
                    // 未排序步在播放序列里排在已排序之后（导出顺序），播到它时同样高亮
                    const isPlaying = play.step >= 0 && playOrder[play.step] === idx;
                    return (
                      <div
                        key={`u-${idx}`}
                        className={`step-item unsorted-item ${selected === idx ? 'sel' : ''} ${hovered === idx ? 'hover' : ''} ${isPlaying ? 'playing' : ''} ${hidden.has(idx) ? 'hidden-step' : ''}`}
                        draggable
                        onDragStart={(e) => onDragStart(e, idx, 'unsorted')}
                        onDragEnd={resetDrag}
                        onClick={() => selectStep(idx)}
                        onPointerEnter={() => setHovered(idx)}
                        onPointerLeave={() => setHovered(h => (h === idx ? null : h))}
                        title="点击预览（画布红色高亮），点右侧 ＋ 移入已排序，或拖拽到上方指定位置"
                      >
                        <span className="step-pos dim">{idx + 1}</span>
                        <StepThumb step={step} />
                        <span className="step-label" title={step.tip || `原第 ${idx + 1} 步`}>
                          原{idx + 1}步{step.tip ? ` · ${step.tip}` : ''}
                        </span>
                        <span className="step-ops" onPointerEnter={(e) => e.stopPropagation()}>
                          <button className={`step-op-btn hide ${hidden.has(idx) ? 'on' : ''}`} title={hidden.has(idx) ? '已隐藏（播放不播/导出不含，点此恢复）' : '隐藏（播放不播、导出不含）'} onClick={(e) => { e.stopPropagation(); toggleHidden(idx); }}>隐</button>
                          <button className="step-op-btn add" title="移入已排序" onClick={(e) => { e.stopPropagation(); addStep(idx); }}>＋</button>
                        </span>
                      </div>
                    );
                  })}
                  {unsorted.length === 0 && <div className="arrange-empty">全部步骤已排序{unsortedOver ? '，松开放回可移除' : ''}</div>}
                </div>
              </section>
            </div>

            <div className="arrange-foot">
              <button className="arrange-export-btn" onClick={exportJson}>导出排序 JSON</button>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

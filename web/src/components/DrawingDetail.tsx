// 一笔一笔 StepDraw - 绘画详情页组件

import { useEffect, useState, useRef, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import type { Drawing, UserAction, UserStroke, StrokeType, UserFill } from '../types';
import { STROKE_TYPES } from '../types';
import { loadDrawing } from '../data/drawings';
import { useDrawingPlayer } from '../hooks/useDrawingPlayer';
import { useDrawingCanvas } from '../hooks/useDrawingCanvas';
import { toImagePoint, zoomAnchored, IDENTITY_VIEW, buildUnderlay, isPointInMask, pickLineForRecolor, pickUserActionIndex, thinStrokePoints, snapStrokeToLine, getFillDpr, requestFloodFill, requestLassoFill, applyViewTransform, calculateStrokeLengths, getLineLength, getStepLength, adaptiveBaseSpeed } from '../utils/canvas';
import type { ViewTransform } from '../utils/canvas';
import { Navbar } from './Navbar';
import { Popover, type PopoverItem } from './Popover';
import { ColorPopover } from './ColorPopover';
import { imageToDrawing } from '../utils/imageProcessor';
import preIcon from '../assets/pre.png';
import playIcon from '../assets/play.png';
import stopIcon from '../assets/stop.png';
import nextIcon from '../assets/next.png';
import refreshIcon from '../assets/refresh.png';
import resetIcon from '../assets/reset.png';
import drawIcon from '../assets/draw.png';
import scaleMoveIcon from '../assets/scale_move.png';
import outlineIcon from '../assets/cat-solid.png';
import outlineIconActive from '../assets/cat-solid-active.png';
import fillIcon from '../assets/bucket.png';
import fillIconActive from '../assets/bucket_active.png';
import undoIcon from '../assets/undo.png';
import clearIcon from '../assets/clear.png';
import saveIcon from '../assets/save.png';
import shareIcon from '../assets/share.png';
import showroomIcon from '../assets/showroom.png';
import convertIcon from '../assets/icon-image-convert.png';
import stepLoopIcon from '../assets/stepLoop.png';
import stepLoopIconActive from '../assets/stepLoopActive.png';
import './DrawingDetail.css';

// 颜色选项（同小程序：7 色含白）
const COLOR_OPTIONS = ['#E53935', '#1E88E5', '#43A047', '#FB8C00', '#8E24AA', '#000000', '#FFFFFF'];
// 笔画粗细预设档（同小程序精简为 4 档，精确值用 popover 里的滑动条调）
const PRESET_WIDTHS = [2, 6, 12, 24];
const MIN_WIDTH = 1;
const MAX_WIDTH = 40;

// 视图缩放范围
const MIN_SCALE = 0.3;
const MAX_SCALE = 5;
const clampScale = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

// 活动指针（pan / pinch 用）
interface ActivePointer { id: number; x: number; y: number; }
const getPointerDistance = (a: ActivePointer, b: ActivePointer) => Math.hypot(b.x - a.x, b.y - a.y);

// 触发按钮位置（视口坐标），popover/color-popover 据此锚定
interface AnchorRect { left: number; top: number; width: number; height: number; }

// 回放（放映）模拟状态：先逐笔播图案（到已播到的步骤为止），再按时间序回放用户内容。
// 同 DrawingStudio / 小程序 show 页的速度逻辑。
interface ReplaySim {
  phase: 'pattern' | 'user';
  step: number;
  stepPx: number;
  stepLengths: number[];
  endStep: number;
  uIndex: number;
  uProgress: number;
  uLens: number[];
  last: number;
  done: boolean;
}

// 粗细 -> 类别行圆点直径（px）：越粗点越大，单调
function widthDotPx(w: number): number {
  return Math.round(Math.min(24, 6 + w * 0.5));
}

// dataURL（PNG）-> Blob，供分享附带图片使用
function dataUrlToBlob(dataUrl: string): Blob {
  const [head, body] = dataUrl.split(',');
  const mime = /data:(.*?)(;|$)/.exec(head)?.[1] || 'image/png';
  const bin = atob(body || '');
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

interface DrawingCanvasProps {
  drawing: Drawing;
  onBack: () => void;
  // 图转线稿成功后的回调：把内存态转换结果设为当前图案（父组件换 key 重建本组件，
  // 自动重置用户绘制栈/撤销栈/播放进度，同小程序 applyConvertedDrawing 的复位清单）
  onConverted?: (drawing: Drawing) => void;
}

function DrawingCanvas({ drawing, onBack, onConverted }: DrawingCanvasProps) {
  const { state, actions, getGlobalProgress, baseSpeed } = useDrawingPlayer({
    drawing,
    mode: 'continuous'
  });

  const { outlineRef, historyRef, brushRef, render, exportToDataURL } = useDrawingCanvas();
  const renderRef = useRef(render);
  renderRef.current = render;

  // 绘图模式相关状态
  // 用户操作栈：笔画与填充按时间序混排
  const [userActions, setUserActions] = useState<UserAction[]>([]);
  // 撤销增量栈：记录每次修改（add 追加 / erase 按位删除），撤销即逆操作。
  // 橡皮擦会删掉中间某一条，"撤销=删最后一条"会删错对象；按增量逆操作才能
  // 把"刚擦掉的那块"原样放回原位。用 ref 存放，不参与渲染依赖。
  type UndoDelta =
    | { type: 'add' }
    | { type: 'erase'; index: number; action: UserAction }
    | { type: 'clear'; actions: UserAction[] };
  const undoStackRef = useRef<UndoDelta[]>([]);

  // 用户操作栈的同步镜像：快速连续操作（如橡皮擦一帧内划过多笔）时，
  // setState 尚未提交、闭包里的 userActions 已过期，读这个 ref 才能拿到最新栈。
  // 所有增删都经 pushAction / eraseAt / handleClear 同步更新它。
  const userActionsRef = useRef<UserAction[]>([]);
  useEffect(() => { userActionsRef.current = userActions; }, [userActions]);

  // 追加一个用户操作（笔画/填充），并记录撤销增量
  const pushAction = useCallback((action: UserAction) => {
    const next = [...userActionsRef.current, action];
    userActionsRef.current = next;
    undoStackRef.current.push({ type: 'add' });
    setUserActions(next);
  }, []);
  const [strokeColor, setStrokeColor] = useState('#000000');
  const [strokeWidth, setStrokeWidth] = useState(4);
  const [strokeType, setStrokeType] = useState<StrokeType>('pen');
  // 绘制模式：进入页面即处于绘制模式（点右上角切换按钮可退到缩放/移动）
  const [drawingMode, setDrawingMode] = useState(true);
  // 当前颜色是否为自定义（不在预设色板中）/ 当前粗细是否为自定义（不在预设档位中）
  const [isCustomColor, setIsCustomColor] = useState(false);
  const [isCustomWidth, setIsCustomWidth] = useState(false);
  // ==== 明牌类别行 + popover 直达 ====
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuRing, setMenuRing] = useState<'' | 'brush' | 'width' | 'more'>('');
  const [menuAnchorRect, setMenuAnchorRect] = useState<AnchorRect | null>(null);
  const [showColorPicker, setShowColorPicker] = useState(false);
  const [converting, setConverting] = useState(false); // 图转线稿：转换中（期间入口不可再点）
  // 图转线稿的隐藏文件选择器
  const imageInputRef = useRef<HTMLInputElement>(null);
  // 回放（放映）：独立 rAF 循环驱动，先播图案再回放用户内容，结束回到正常状态
  const [replaying, setReplaying] = useState(false);
  const replayRef = useRef<(ReplaySim & { active: boolean }) | null>(null);
  // 填充失败提示（不封闭等），画布上轻量显示，几秒后自动消失
  const [fillHint, setFillHint] = useState<string | null>(null);
  const fillHintTimerRef = useRef<number | null>(null);
  const showFillHint = useCallback((msg: string) => {
    setFillHint(msg);
    if (fillHintTimerRef.current) window.clearTimeout(fillHintTimerRef.current);
    fillHintTimerRef.current = window.setTimeout(() => setFillHint(null), 2600);
  }, []);
  useEffect(() => () => {
    if (fillHintTimerRef.current) window.clearTimeout(fillHintTimerRef.current);
  }, []);

  // 存储 Canvas 位置/尺寸信息（事件挂在顶层 brushCanvas，测量它即可代表三层公共位置）
  const canvasRectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);

  // 视图变换（缩放/平移）：实例级，避免每帧 setState
  const viewRef = useRef<ViewTransform>({ ...IDENTITY_VIEW });
  // 手势状态：pan（单指/鼠标拖动）/ pinch（双指捏合）
  const activePointersRef = useRef<Map<number, ActivePointer>>(new Map());
  const gestureModeRef = useRef<'none' | 'pan' | 'pinch' | 'pinchpan' | 'draw' | 'erase' | 'lasso'>('none');
  const pinchStartRef = useRef<{ dist: number; view: ViewTransform; cx: number; cy: number } | null>(null);
  // 绘制模式下的双指缩放/平移：手势起始状态（距离/中点/视图），见 handlePointerDown
  const drawPointerIdRef = useRef<number | null>(null);
  // 套索填充：圈选中的套索点列（图像 CSS 像素），抬起时与线条取交集形成封闭区域再填充
  const lassoPointsRef = useRef<[number, number][]>([]);
  // 右键平移状态：canvas 的 pointermove 会被右键的 contextmenu/pointercancel 打断，
  // 所以右键平移单独用 document 级 mousemove/mouseup 驱动，状态也独立于此 ref（不受 handlePointerUp 影响）。
  const rightPanRef = useRef<{ active: boolean; x: number; y: number }>({ active: false, x: 0, y: 0 });

  // 获取 Canvas 位置与尺寸（在组件挂载后获取，并在窗口大小变化时更新）
  useEffect(() => {
    const updateCanvasRect = () => {
      const canvas = brushRef.current;
      if (canvas) {
        const rect = canvas.getBoundingClientRect();
        canvasRectRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      }
    };

    updateCanvasRect();

    // 监听窗口大小变化
    window.addEventListener('resize', updateCanvasRect);
    return () => window.removeEventListener('resize', updateCanvasRect);
  }, [brushRef]);

  // 持续重绘循环（视图变换通过 viewRef 实时读取，无需进依赖）。
  // 脏标记：画面不变时跳过整帧（3 次全屏 clearRect + 4 次全屏 drawImage 是白干）。
  // 依赖变化（播放进度/用户操作/轮廓开关）→ effect 重建 → 置脏；
  // ref 变化（视图变换/当前笔画）由事件处理器显式 markDirty。
  // 回放期间交给回放循环渲染，这里空转（同 DrawingStudio）。
  const dirtyRef = useRef(true);
  const markDirty = useCallback(() => { dirtyRef.current = true; }, []);

  // 套索圈选中的实时预览：顶层画虚线多边形 + 淡填充（图像坐标，跟随视图缩放/平移）。
  // 线宽/虚线段长按当前视图缩放反缩（除以 scale），保持屏幕像素恒定、不随放大变粗。
  // 同 DrawingStudio：render 每帧清空 brush 层后，把圈选中的套索补画上去。
  const drawLassoPreview = useCallback(() => {
    markDirty(); // 圈选中/圈选结束（含 commitLasso 后 mode 已复位）都刷一帧
    if (gestureModeRef.current !== 'lasso') return;
    const canvas = brushRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    // 尺寸取实时值（clientWidth/Height 与 renderLayers 同口径），不用可能过期的缓存
    const cssW = canvas.clientWidth, cssH = canvas.clientHeight;
    if (cssW === 0 || cssH === 0) return;
    const pts = lassoPointsRef.current;
    if (pts.length < 2) return;
    const dpr = window.devicePixelRatio || 1;
    const s = viewRef.current.scale;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    applyViewTransform(ctx, dpr, cssW, cssH, viewRef.current);
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.fillStyle = 'rgba(229, 57, 53, 0.12)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(229, 57, 53, 0.9)';
    ctx.lineWidth = 1.5 / s; // 屏幕像素恒定，不随视图缩放变粗
    ctx.setLineDash([6 / s, 4 / s]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }, [brushRef, markDirty]);

  useEffect(() => {
    dirtyRef.current = true;
    let animationId: number;

    const draw = () => {
      // 回放期间由回放循环驱动渲染，这里空转，避免两个控制源抢画
      if (!replayRef.current?.active) {
        if (dirtyRef.current) {
          dirtyRef.current = false;
          renderRef.current({
            drawing,
            currentStep: state.currentStep,
            stepProgress: state.progress,
            showOutline: state.showOutline,
            playFills: state.playFills,
            baseSpeed,
            userActions,
            currentStroke: currentStrokeRef.current,
            view: viewRef.current
          });
          drawLassoPreview();
        }
      }
      animationId = requestAnimationFrame(draw);
    };

    animationId = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(animationId);
    };
  }, [drawing, state.currentStep, state.progress, state.showOutline, state.playFills, baseSpeed, userActions, drawLassoPreview]);

  // 回放循环：与正常播放同速度（自适应基础速度 × speed 单位/s）逐帧推进，独立驱动画布。
  // 与小程序 show 页 / DrawingStudio 同逻辑：图案阶段逐笔生长（只到已播到的步骤，
  // 不提前露出未播步骤），再按时间序回放用户内容（填充瞬间出现、笔画按弧长生长）。
  useEffect(() => {
    if (!replaying) return;
    const sim = replayRef.current;
    if (!sim) { setReplaying(false); return; }
    sim.active = true;
    const actionsArr = userActionsRef.current;
    const total = drawing.steps.length;
    // 基础速度只按线条总弧长自适应（同 useDrawingPlayer）：简笔画→下限100，密排线→上限300
    const baseSpeed = adaptiveBaseSpeed(
      drawing.steps.reduce((sum, st) => sum + st.strokes.reduce((a, s) => a + getLineLength(s), 0), 0)
    );
    let animationId: number;

    const finish = () => {
      replayRef.current = null;
      setReplaying(false);
    };

    const tick = (now: number) => {
      const s = replayRef.current;
      if (!s) return;
      const dt = Math.min((now - s.last) / 1000, 0.1);
      s.last = now;
      // 与 useDrawingPlayer 同口径：自适应基础速度 baseSpeed * speed 单位/s（掉帧时 dt 变大补时间，总时长不变）
      const px = baseSpeed * state.speed * dt;

      // ---- 推进模拟（同小程序 show 页 _renderTick）----
      if (s.phase === 'pattern') {
        s.stepPx += px;
        while (s.step <= s.endStep) {
          const len = s.stepLengths[s.step] || 0;
          const done = len > 0 ? s.stepPx >= len : true;
          if (!done) break;
          s.stepPx = len > 0 ? s.stepPx - len : 0;
          s.step += 1;
        }
        if (s.step > s.endStep) {
          if (actionsArr.length > 0) s.phase = 'user';
          else s.done = true;
        }
      } else {
        let remaining = px;
        while (s.uIndex < actionsArr.length) {
          const a = actionsArr[s.uIndex];
          if (a.kind === 'fill') { s.uIndex += 1; continue; }
          const len = s.uLens[s.uIndex] || 0;
          if (len <= 0) { s.uIndex += 1; s.uProgress = 0; continue; }
          const need = len * (1 - s.uProgress);
          if (remaining < need) { s.uProgress += remaining / len; remaining = 0; break; }
          remaining -= need;
          s.uIndex += 1;
          s.uProgress = 0;
        }
        if (s.uIndex >= actionsArr.length) s.done = true;
      }

      // ---- 由模拟推导当前帧的渲染参数 ----
      let currentStep: number;
      let stepProgress: number;
      let currentStroke: UserStroke | null = null;
      let currentStrokeProgress = 1;
      let revealed: UserAction[];

      if (s.phase === 'pattern') {
        currentStep = Math.min(s.step, total - 1);
        const len = s.stepLengths[s.step] || 1;
        stepProgress = s.step > s.endStep ? 1 : Math.min(s.stepPx / len, 1);
        revealed = []; // 图案阶段不显示用户内容（与 show 页一致）
      } else {
        currentStep = s.endStep;
        stepProgress = 1; // 图案已全部画完
        revealed = actionsArr.slice(0, s.uIndex);
        const cur = actionsArr[s.uIndex];
        if (cur && cur.kind === 'stroke') {
          currentStroke = cur.stroke;
          currentStrokeProgress = s.uProgress;
        }
      }

      renderRef.current({
        drawing,
        currentStep,
        stepProgress,
        showOutline: false,
        playFills: state.playFills,
        baseSpeed,
        userActions: revealed,
        currentStroke,
        currentStrokeProgress,
        view: viewRef.current
      });

      if (s.done) { finish(); return; }
      animationId = requestAnimationFrame(tick);
    };

    sim.last = performance.now();
    animationId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(animationId);
  }, [replaying, drawing, state.speed, state.playFills]);

  // 开始回放：从头构建模拟状态（图案从第 0 步播到"已播到的步骤"，用户内容从第 0 条）
  const startReplay = useCallback(() => {
    if (replayRef.current?.active) return;
    if (drawing.steps.length === 0) return;
    const steps = drawing.steps;
    // 每步播放长度 = 线条弧长 + 填色过渡时长（fillFadeSeconds*baseSpeed，按高度折算），
    // 与 useDrawingPlayer 的 getStepLength 同口径，保证回放节奏与正常播放一致。
    const stepLengths = steps.map(st => getStepLength(st.strokes, baseSpeed));
    const actionsArr = userActionsRef.current;
    const uLens = actionsArr.map(a => a.kind === 'stroke' ? calculateStrokeLengths(a.stroke.points).totalLength : 0);
    // 放映上限：只回放已播到的步骤（含该步），不提前露出未播步骤（同小程序 show 页 playedStep 上限）
    replayRef.current = {
      active: true,
      phase: 'pattern',
      step: 0, stepPx: 0,
      stepLengths, endStep: state.currentStep,
      uIndex: 0, uProgress: 0, uLens,
      last: performance.now(),
      done: false
    };
    setReplaying(true);
  }, [drawing.steps, state.currentStep, baseSpeed]);

  // 停止回放
  const stopReplay = useCallback(() => {
    if (replayRef.current) replayRef.current.active = false;
    replayRef.current = null;
    setReplaying(false);
  }, []);

  const handleToggleReplay = useCallback(() => {
    if (replaying) stopReplay();
    else startReplay();
  }, [replaying, startReplay, stopReplay]);

  // 卸载：停止回放（组件按 drawing.id 重建，切换即触发清理）
  useEffect(() => () => {
    replayRef.current = null;
    lassoPointsRef.current = [];
    gestureModeRef.current = 'none';
  }, [drawing.id]);

  // 使用 ref 存储当前笔画（完全参考小程序逻辑）
  const currentStrokeRef = useRef<UserStroke | null>(null);

  // 指针 -> 图像坐标（含视图逆变换），绘制时把落点还原到未缩放/未平移的图
  const toImage = useCallback((clientX: number, clientY: number): [number, number] | null => {
    const rect = canvasRectRef.current;
    if (!rect) return null;
    return toImagePoint(clientX, clientY, rect.left, rect.top, rect.width, rect.height, viewRef.current);
  }, []);

  // 收尾当前笔画：按时间序入操作栈（即使只有一个点也保存）。
  // 提交前做两步后处理（与小程序端 commit 一致，显示/导出/放映回放全链路生效）：
  //  抽稀 —— 去掉离上个点 <2px 的采样点（触摸抖动噪声），数据量减小、线更干净；
  //  直线化 —— 整体几乎沿一条线（偏差 <6%）就替换成首尾直线段。
  const commitStroke = useCallback(() => {
    const currentStroke = currentStrokeRef.current;
    if (!currentStroke) return;
    let points = currentStroke.points;
    if (points.length > 2) {
      points = thinStrokePoints(points);
      const snapped = snapStrokeToLine(points);
      if (snapped) points = snapped;
    }
    const newStroke: UserStroke = {
      points,
      width: currentStroke.width,
      color: currentStroke.color,
      type: currentStroke.type
    };
    pushAction({ kind: 'stroke', stroke: newStroke });
    currentStrokeRef.current = null;
    drawPointerIdRef.current = null;
  }, [pushAction]);

  // 当前手绘笔画数（墙版本标记）：线条增删后已喷涂区域的形状可能变化，旧掩码作废
  const strokeCount = userActions.filter(a => a.kind === 'stroke').length;

  // 异步填充任务 id：输入变了（画了新笔画、换步/进度、撤销）就作废在途任务
  // ——旧 underlay 是旧线条画的墙，结果对新画面是错的。
  const fillTaskIdRef = useRef(-1);
  useEffect(() => {
    fillTaskIdRef.current = -1;
  }, [userActions, drawing, state.currentStep, state.progress]);

  // 油漆桶（异步）：
  //  0) 点中线条 -> 复制换色（同步探针，快）
  //  1) 点在已涂区域（且墙没变过）-> 复用旧掩码直接叠色（同步，快）
  //  2) 否则漫水（重 CPU 活）：先提示"填充中…"，下一任务再算，画面/指针不冻；
  //     输入变化作废在途任务。
  const applyFill = useCallback((clientX: number, clientY: number) => {
    const rect = canvasRectRef.current;
    if (!rect) return;
    const dpr = window.devicePixelRatio || 1;
    const p = toImagePoint(clientX, clientY, rect.left, rect.top, rect.width, rect.height, viewRef.current);
    if (!p) return;

    // 0) 点中线条：复制一份线盖在原线上、换成喷涂色（撤销时副本消失、原线还原）
    //    只拾取已播放的线条：未播放步骤不参与，避免把看不见的淡色引导线变出来
    const recolor = pickLineForRecolor(
      drawing,
      userActions,
      { cssW: rect.width, cssH: rect.height, dpr },
      p[0],
      p[1],
      strokeColor,
      state.currentStep,
      state.progress
    );
    if (recolor) {
      pushAction({ kind: 'stroke', stroke: recolor });
      return;
    }

    // 1) 命中已有填充区域：复用其掩码（墙没变过时），直接叠一层新颜色
    for (let i = userActions.length - 1; i >= 0; i--) {
      const a = userActions[i];
      if (a.kind !== 'fill') continue;
      if (a.fill.strokeCount !== strokeCount) continue; // 线条变过，旧区域形状不可信
      if (isPointInMask(a.fill.mask, p[0] * a.fill.dprEff, p[1] * a.fill.dprEff)) {
        const fill: UserFill = {
          key: `fill-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          seed: p,
          color: strokeColor,
          mask: a.fill.mask, // 共享同一份掩码位图
          dprEff: a.fill.dprEff,
          maskBBox: a.fill.maskBBox,
          strokeCount
        };
        pushAction({ kind: 'fill', fill });
        return;
      }
    }

    // 2) 未命中：对"已播放的线条墙"做漫水填充（下一任务计算，不冻画面）。
    //    只把已播放的步骤（+ 当前步骤已生长部分）当作墙，和屏幕所见一致。
    showFillHint('填充中…');
    const dprEff = getFillDpr(rect.width, rect.height, dpr);
    const under = buildUnderlay(
      { cssW: rect.width, cssH: rect.height, dpr },
      drawing,
      userActions,
      state.currentStep,
      state.progress
    );
    if (!under) return;
    const id = requestFloodFill(under.canvas, p[0] * dprEff, p[1] * dprEff, (resId, res) => {
      if (resId !== fillTaskIdRef.current) return; // 输入变过，结果作废
      if (!res.ok) {
        if (res.reason === 'border') showFillHint('这个区域不封闭（线条有缺口），颜色会流出去');
        else if (res.reason === 'online') showFillHint('点这里的是线条，请点在线条围出的空白处');
        return;
      }
      const d = under.dprEff;
      const fill: UserFill = {
        key: `fill-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        seed: p,
        color: strokeColor,
        mask: res.canvas,
        dprEff: d,
        maskBBox: { minX: res.bbox.minX / d, minY: res.bbox.minY / d, maxX: res.bbox.maxX / d, maxY: res.bbox.maxY / d },
        strokeCount
      };
      setFillHint(null); // 成功：撤掉"填充中…"
      pushAction({ kind: 'fill', fill });
    });
    fillTaskIdRef.current = id;
  }, [drawing, userActions, strokeColor, showFillHint, strokeCount, pushAction, state.currentStep, state.progress]);

  // 套索填充收尾（异步，同 DrawingStudio）：套索点列（图像 CSS 像素）与可见线条取交集，
  // 封闭在区域内的块填入当前色（区域外/不封闭部分不填，与油漆桶共用"墙"）。
  // 不做"复用旧掩码"捷径：套索没有单一落点可判定"点在哪个已涂区域"，
  // 直接重算掩码；重计算走下一任务（不冻画面），输入变化作废在途任务。
  const commitLasso = useCallback(() => {
    const pts = lassoPointsRef.current;
    lassoPointsRef.current = [];
    const rect = canvasRectRef.current;
    if (!rect || pts.length < 3) return;
    const dpr = window.devicePixelRatio || 1;
    const dprEff = getFillDpr(rect.width, rect.height, dpr);

    showFillHint('填充中…');
    const under = buildUnderlay(
      { cssW: rect.width, cssH: rect.height, dpr },
      drawing,
      userActions,
      state.currentStep,
      state.progress
    );
    if (!under) return;
    // 契约（单一坐标系）：pts 是图像 CSS 像素，*dprEff 与 underlay（cssW*dprEff 画布）同空间
    const physPts = pts.map(p => [p[0] * dprEff, p[1] * dprEff] as [number, number]);
    const id = requestLassoFill(under.canvas, physPts, (resId, res) => {
      if (resId !== fillTaskIdRef.current) return; // 输入变过，结果作废
      if (!res.ok) {
        if (res.reason === 'empty') showFillHint('套索区域太小');
        else if (res.reason === 'nothing') showFillHint('圈住的区域没有被线条封闭（线条有缺口）');
        return;
      }
      // 落点取套索内首个掩码像素（回放/拾取参考点），否则取套索首点
      const mctx = res.canvas.getContext('2d');
      let seed: [number, number] = pts[0];
      if (mctx) {
        const md = mctx.getImageData(0, 0, res.canvas.width, res.canvas.height).data;
        const mw = res.canvas.width;
        for (let i = 0; i < md.length; i += 4) {
          if (md[i + 3] >= 128) { seed = [(i / 4 % mw) / dprEff, Math.floor(i / 4 / mw) / dprEff]; break; }
        }
      }
      // 区域包围盒：取套索点列的 bbox（图像坐标）。掩码 ⊆ 套索多边形 ⊆ 其 bbox，
      // 预筛只要求"可能命中"，超集无害
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [x, y] of pts) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      const fill: UserFill = { key: `fill-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, seed, color: strokeColor, mask: res.canvas, dprEff: under.dprEff, maskBBox: { minX, minY, maxX, maxY }, strokeCount };
      setFillHint(null); // 成功：撤掉"填充中…"
      pushAction({ kind: 'fill', fill });
    });
    fillTaskIdRef.current = id;
  }, [drawing, userActions, strokeColor, showFillHint, strokeCount, pushAction, state.currentStep, state.progress]);
  // 橡皮擦：整笔擦除。点击/拖动落点处命中的最上层用户操作（笔画或填充）整块移除。
  // 命中用 pickUserActionIndex（探针法，含填充掩码）；记录 {index, action} 增量，
  // 撤销时把这块按原下标放回（橡皮擦可能删的是中间某条，不能简单删最后一条）。
  const eraseAt = useCallback((clientX: number, clientY: number) => {
    const rect = canvasRectRef.current;
    if (!rect) return;
    const p = toImagePoint(clientX, clientY, rect.left, rect.top, rect.width, rect.height, viewRef.current);
    if (!p) return;
    const dpr = window.devicePixelRatio || 1;
    const actions = userActionsRef.current;
    const idx = pickUserActionIndex(
      actions,
      { cssW: rect.width, cssH: rect.height, dpr },
      p[0],
      p[1]
    );
    if (idx >= 0) {
      const action = actions[idx];
      if (action) {
        const next = actions.filter((_, i) => i !== idx);
        userActionsRef.current = next;
        undoStackRef.current.push({ type: 'erase', index: idx, action });
        setUserActions(next);
      }
    }
  }, []);

  // 取色器：在落点处采样当前画面颜色，设为当前画笔颜色（与小程序端一致）。
  // 采样源 = 三层可见画布（已含当前动画笔画与视图变换，所见即所采）。
  // 命中纯白（图案外背景/纯白区域）时无义，提示后不改变颜色。
  const applyColorPick = useCallback((clientX: number, clientY: number) => {
    const rect = canvasRectRef.current;
    if (!rect) return;
    const dpr = window.devicePixelRatio || 1;
    const dx = Math.floor((clientX - rect.left) * dpr);
    const dy = Math.floor((clientY - rect.top) * dpr);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (dx < 0 || dy < 0 || dx >= w || dy >= h) return;

    const probe = document.createElement('canvas');
    probe.width = w;
    probe.height = h;
    const ctx = probe.getContext('2d');
    if (!ctx) return;

    // 与屏幕同层次合成：底层 -> 中层 -> 顶层。
    // 这三层可见画布已含全部内容（图案 + 当前动画笔画 + 用户内容，且已应用视图变换），
    // 所见即所采，无需再补画任何一层。
    for (const layer of [outlineRef.current, historyRef.current, brushRef.current]) {
      if (layer) ctx.drawImage(layer, 0, 0);
    }

    const d = ctx.getImageData(dx, dy, 1, 1).data;
    // 画布空白区是透明的（alpha=0，RGB 无意义，背景由容器白色 CSS 提供）。
    // 采到透明 = 点在空白上，无颜色可取，提示而非取黑。
    if (d[3] < 16) {
      showFillHint('这里没有颜色（是空白）');
      return;
    }
    const [r, g, b] = [d[0], d[1], d[2]];
    const hex = '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
    setStrokeColor(hex);
  }, [outlineRef, historyRef, brushRef, showFillHint]);

  // 开始（指针按下）
  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const rect = canvasRectRef.current;
    if (!rect) return;

    // 右键拖动 = 平移画面（任何模式下都可用）。这里【不捕获指针】——capture 会把指针事件
    // 重定向到 canvas 并可能触发 pointercancel 打断手势（之前"右键拖动无效"的根因）。
    // 平移改由 document 级 pointermove 驱动（见下方 effect），状态记在 rightPanRef
    // （handlePointerUp 不碰它，所以 pointercancel/onPointerCancel 也断不掉）。
    if (e.button === 2) {
      gestureModeRef.current = 'pan';
      rightPanRef.current = { active: true, x: e.clientX, y: e.clientY };
      return;
    }

    (e.target as Element).setPointerCapture?.(e.pointerId);
    activePointersRef.current.set(e.pointerId, { id: e.pointerId, x: e.clientX, y: e.clientY });
    const pointers = Array.from(activePointersRef.current.values());

    // 双指落下
    if (pointers.length === 2) {
      if (drawingMode) {
        // 绘制模式双指：收尾可能残留的一笔，转入双指缩放/平移（画着画着想挪画面/放大细节）
        if (currentStrokeRef.current) {
          if (currentStrokeRef.current.points.length > 1) {
            commitStroke();
          } else {
            // 只有一个点 = 手指刚落下还没移动：直接丢弃，避免在落点留下杂点
            // （第二指落下说明是捏合手势，第一笔多半是误触）
            currentStrokeRef.current = null;
            drawPointerIdRef.current = null;
            markDirty();
          }
        }
        // 套索中落下第二指：放弃圈选，交给缩放/平移
        if (gestureModeRef.current === 'lasso') {
          lassoPointsRef.current = [];
          drawPointerIdRef.current = null;
          markDirty();
        }
        const [a, b] = pointers;
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        // 记录手势起始状态：缩放按起始距离比（锚定起始中点），
        // 平移按中点位移，二者都基于起始视图合成，避免逐帧累加漂移（与小程序端同逻辑）
        pinchStartRef.current = {
          dist: getPointerDistance(a, b),
          view: { ...viewRef.current },
          cx: midX - rect.left - rect.width / 2,
          cy: midY - rect.top - rect.height / 2
        };
        gestureModeRef.current = 'pinchpan';
        return;
      }
      // 非绘制模式：进入捏合缩放（以起始中点为锚点）
      const [a, b] = pointers;
      const midX = (a.x + b.x) / 2 - rect.left - rect.width / 2;
      const midY = (a.y + b.y) / 2 - rect.top - rect.height / 2;
      pinchStartRef.current = {
        dist: getPointerDistance(a, b),
        view: { ...viewRef.current },
        cx: midX,
        cy: midY
      };
      gestureModeRef.current = 'pinch';
      return;
    }

    if (pointers.length > 2) return;

    // 单指
    if (drawingMode) {
      if (strokeType === 'fill') {
        // 填充：单击落点即填充当前颜色，不拖拽
        applyFill(e.clientX, e.clientY);
        gestureModeRef.current = 'none';
      } else if (strokeType === 'lassofill') {
        // 套索填充：按下开始圈选，拖动连续记录点列，抬起与线条取交集填充
        const p = toImage(e.clientX, e.clientY);
        if (!p) return;
        lassoPointsRef.current = [p];
        drawPointerIdRef.current = e.pointerId; // move/up 靠它识别"是哪根手指在圈"
        gestureModeRef.current = 'lasso';
        markDirty(); // 首个圈选点立即预览
      } else if (strokeType === 'eraser') {
        // 橡皮擦：按下即擦一次，之后拖动持续擦（见 move 分支）
        eraseAt(e.clientX, e.clientY);
        gestureModeRef.current = 'erase';
      } else if (strokeType === 'colorpick') {
        // 取色器：单击落点采样颜色设为当前色，不拖拽
        applyColorPick(e.clientX, e.clientY);
        gestureModeRef.current = 'none';
      } else {
        // 绘制模式：开始一笔
        const p = toImage(e.clientX, e.clientY);
        if (!p) return;
        currentStrokeRef.current = {
          points: [p],
          width: strokeWidth,
          color: strokeColor,
          type: strokeType
        };
        drawPointerIdRef.current = e.pointerId;
        gestureModeRef.current = 'draw';
        markDirty(); // 起点圆点立即显示
      }
    } else {
      // 非绘制模式：单指/鼠标拖动平移
      gestureModeRef.current = 'pan';
    }
  }, [drawingMode, strokeWidth, strokeColor, strokeType, toImage, applyFill, eraseAt, applyColorPick, commitStroke, markDirty]);

  // 指针移动：按手势模式分派（绘制 / 平移 / 捏合缩放）
  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    // 右键平移由 document 级 mousemove 驱动（pointercancel 会打断 canvas pointer 序列），
    // 这里跳过，避免同一帧里 canvas pointermove 也平移导致双倍位移。
    if (rightPanRef.current.active) return;
    const rect = canvasRectRef.current;
    if (!rect) return;
    const mode = gestureModeRef.current;

    // 双指捏合缩放（触控板/触屏）
    if (mode === 'pinch') {
      const stored = activePointersRef.current.get(e.pointerId);
      if (stored) {
        stored.x = e.clientX;
        stored.y = e.clientY;
      }
      const pointers = Array.from(activePointersRef.current.values());
      if (pointers.length >= 2 && pinchStartRef.current) {
        const ps = pinchStartRef.current;
        const dist = getPointerDistance(pointers[0], pointers[1]);
        if (ps.dist > 0 && dist > 0) {
          const newScale = clampScale((ps.view.scale * dist) / ps.dist);
          // 以捏合起始中点为锚点缩放，保持该点位置不动
          viewRef.current = zoomAnchored(ps.view, newScale, ps.cx, ps.cy);
          markDirty();
        }
      }
      return;
    }

    // 单指/鼠标平移（非绘制模式）
    if (mode === 'pan') {
      const stored = activePointersRef.current.get(e.pointerId);
      if (!stored) return;
      viewRef.current = {
        ...viewRef.current,
        tx: viewRef.current.tx + (e.clientX - stored.x),
        ty: viewRef.current.ty + (e.clientY - stored.y)
      };
      stored.x = e.clientX;
      stored.y = e.clientY;
      markDirty();
      return;
    }

    // 绘制模式双指缩放/平移：缩放倍率来自两指间距变化（锚定起始中点），
    // 平移来自两指中点位移；都基于"起始视图"合成，不逐帧累加（与小程序端同逻辑）
    if (mode === 'pinchpan') {
      const stored = activePointersRef.current.get(e.pointerId);
      if (!stored) return;
      stored.x = e.clientX;
      stored.y = e.clientY;
      const pointers = Array.from(activePointersRef.current.values());
      const ps = pinchStartRef.current;
      if (pointers.length >= 2 && ps && ps.dist > 0) {
        const dist = getPointerDistance(pointers[0], pointers[1]);
        if (dist > 0) {
          const newScale = clampScale((ps.view.scale * dist) / ps.dist);
          const anchored = zoomAnchored(ps.view, newScale, ps.cx, ps.cy);
          const midX = (pointers[0].x + pointers[1].x) / 2 - rect.left - rect.width / 2;
          const midY = (pointers[0].y + pointers[1].y) / 2 - rect.top - rect.height / 2;
          viewRef.current = {
            scale: newScale,
            tx: anchored.tx + (midX - ps.cx),
            ty: anchored.ty + (midY - ps.cy)
          };
          markDirty();
        }
      }
      return;
    }

    // 套索圈选：找当前圈选手指，追加坐标点（图像坐标），只重画顶层预览。
    // 第二指落下的情况已在 handlePointerDown 处理（清预览并转 pinchpan），这里只兜底。
    if (mode === 'lasso') {
      if (e.pointerId !== drawPointerIdRef.current) return;
      const p = toImage(e.clientX, e.clientY);
      if (p) {
        const pts = lassoPointsRef.current;
        const last = pts[pts.length - 1];
        if (last) {
          const jump = Math.hypot(p[0] - last[0], p[1] - last[1]);
          // 防呆：相邻点距离超过画布对角线一半 = 坏坐标事件（鼠标物理上不可能），
          // 丢弃，否则单个野点会把套索多边形撑成跨画布的大块
          const rect = canvasRectRef.current;
          const diag = rect ? Math.hypot(rect.width, rect.height) / 2 : Infinity;
          if (jump > diag) return;
        }
        // 抽稀：≥1.5 屏幕像素才追加（图像坐标按当前 scale 折算），
        // 避免点过密拖慢填充，放大视图下圈选形状不失真（同 DrawingStudio）
        const minDist = 1.5 / viewRef.current.scale;
        if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= minDist) {
          pts.push(p);
          markDirty();
        }
      }
      return;
    }

    // 绘制（绘制模式）
    if (mode === 'draw' && currentStrokeRef.current && e.pointerId === drawPointerIdRef.current) {
      const p = toImage(e.clientX, e.clientY);
      if (p) {
        currentStrokeRef.current.points.push(p);
        markDirty();
      }
    }

    // 橡皮擦拖动：持续擦除经过之处命中的用户内容
    if (mode === 'erase') {
      eraseAt(e.clientX, e.clientY);
    }
  }, [toImage, eraseAt, markDirty]);

  // 指针抬起 / 离开 / 取消
  const handlePointerUp = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    const mode = gestureModeRef.current;
    activePointersRef.current.delete(e.pointerId);
    const remaining = activePointersRef.current.size;

    if (mode === 'draw' && e.pointerId === drawPointerIdRef.current) {
      commitStroke();
      markDirty(); // currentStroke 已置空：清掉 brush 层的最后一帧
    }

    if (mode === 'pinch') {
      if (remaining === 1) {
        // 双指变单指：转为平移（从剩余指开始）
        const [last] = Array.from(activePointersRef.current.values());
        if (last) {
          gestureModeRef.current = 'pan';
        } else {
          gestureModeRef.current = 'none';
        }
      } else {
        gestureModeRef.current = remaining === 0 ? 'none' : 'pinch';
      }
      if (remaining < 2) pinchStartRef.current = null;
    } else if (mode === 'pinchpan') {
      // 绘制模式双指缩放/移动结束：不在剩余手指处自动起新笔（会落下杂点），
      // 新的一笔从下次按下开始
      if (remaining < 2) pinchStartRef.current = null;
      if (remaining < 2) gestureModeRef.current = 'none';
    } else if (mode === 'lasso') {
      if (e.pointerId !== drawPointerIdRef.current) {
        // 第二根手指落进套索手势：撤销圈选（多指时交给 pinch，套索预览已无意义）
        lassoPointsRef.current = [];
        drawPointerIdRef.current = null;
        gestureModeRef.current = 'none';
      } else if (lassoPointsRef.current.length >= 3) {
        drawPointerIdRef.current = null;
        commitLasso(); // 圈内与线条取交集，封闭块填充
      } else {
        // 圈得太小（拖成了一次点击）：不产生填充，直接丢弃
        lassoPointsRef.current = [];
        drawPointerIdRef.current = null;
        gestureModeRef.current = 'none';
      }
      markDirty(); // 圈选结束：清掉 brush 层上的套索预览
    } else if ((mode === 'pan' || mode === 'erase') && remaining === 0) {
      gestureModeRef.current = 'none';
    }
  }, [commitStroke, commitLasso, markDirty]);

  // 撤销上一操作（笔画/填充/擦除共用增量栈）。
  // add 的逆操作=删最后一条；erase 的逆操作=把擦掉的按原下标放回；
  // clear 的逆操作=整体恢复。与橡皮擦"删中间某条"配合，撤销才不会删错对象。
  const handleUndo = useCallback(() => {
    const delta = undoStackRef.current.pop();
    if (!delta) return;
    let next: UserAction[];
    if (delta.type === 'add') {
      next = userActionsRef.current.slice(0, -1);
    } else if (delta.type === 'erase') {
      next = [...userActionsRef.current];
      next.splice(delta.index, 0, delta.action);
    } else {
      next = delta.actions;
    }
    userActionsRef.current = next;
    setUserActions(next);
  }, []);

  // 清除所有用户绘制（笔画 + 填充），记录整体快照供撤销恢复
  const handleClear = useCallback(() => {
    if (window.confirm('确定要清除所有绘制内容吗？')) {
      if (userActionsRef.current.length > 0) {
        undoStackRef.current.push({ type: 'clear', actions: [...userActionsRef.current] });
      }
      userActionsRef.current = [];
      setUserActions([]);
      currentStrokeRef.current = null;
    }
  }, []);

  // 导出为图片（按原始视图合并三层，不受当前缩放/平移影响）
  const handleExport = useCallback(() => {
    try {
      const dataUrl = exportToDataURL(drawing, state.currentStep, state.progress, state.playFills, baseSpeed);
      if (!dataUrl) return;
      const link = document.createElement('a');
      link.download = `${drawing.name || 'drawing'}-${Date.now()}.png`;
      link.href = dataUrl;
      link.click();
    } catch (err) {
      console.error('导出失败:', err);
      alert('导出失败，请重试');
    }
  }, [exportToDataURL, drawing, state.currentStep, state.progress, state.playFills, baseSpeed]);

  // 导出用户绘制路径为 JSON（输出本项目标准案例格式：steps[].strokes，
  // 与数据目录里的图案 JSON 一致，可直接被 gen_thumbnails.py 渲染）。
  // 填充是位图结果，不进入这套路径格式，只导出笔画部分。
  const handleExportJson = useCallback(() => {
    const strokesInStack = userActions.filter((a): a is Extract<UserAction, { kind: 'stroke' }> => a.kind === 'stroke');
    if (strokesInStack.length === 0) {
      alert('还没有可导出的笔画（填充不导出 JSON），先画几笔再导出吧～');
      return;
    }
    try {
      // 用户笔画存的是画布 CSS 像素坐标（绘制时的屏幕尺寸），
      // 这里用 getTransform 的逆变换换算回 viewBox 坐标
      // 画布尺寸直接读 clientWidth/Height（与 renderLayers 的 displayWidth/Height 同源）
      const cv = brushRef.current || outlineRef.current;
      const w = cv ? cv.clientWidth : 600;
      const h = cv ? cv.clientHeight : 600;
      const [vx0, vy0, vx1, vy1] = drawing.viewBox;
      const vw = vx1 - vx0;
      const vh = vy1 - vy0;
      // 与 getTransform 一致：图案限制在"以宽度为边长的正方形"内（×0.8 留 10% 边距）
      const square = Math.min(w, h) * 0.8;
      const scale = Math.min(square / vw, square / vh);
      const squareLeft = (w - square) / 2;
      const squareTop = (h - square) / 2;
      const offsetX = squareLeft + (square - vw * scale) / 2 - vx0 * scale;
      const offsetY = squareTop + (square - vh * scale) / 2 - vy0 * scale;

      // 只导出笔画（填充是位图，不进入路径格式）
      const userStrokes = strokesInStack.map(a => a.stroke);
      // 换算后的 strokes（viewBox 坐标），保留用户选择的颜色与画笔类型
      // （gen_thumbnails.py 只读 points/width，多余字段会被忽略）
      const strokes = userStrokes.map(s => ({
        width: Math.round((s.width / scale) * 100) / 100,
        color: s.color,
        type: s.type,
        points: s.points.map(p => [
          Math.round((p[0] - offsetX) / scale * 100) / 100,
          Math.round((p[1] - offsetY) / scale * 100) / 100
        ])
      }));

      // 扩大 viewBox 以包含全部笔画（只扩不缩，保持原坐标系；
      // 用户在图案外围边距里画的内容不会超出 viewBox 被裁掉）
      const pad = 8; // 与 gen_thumbnails.py 的 PADDING 对应
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      let maxHalfWidth = 0;
      for (const s of strokes) {
        const half = s.width / 2;
        if (half > maxHalfWidth) maxHalfWidth = half;
        for (const [x, y] of s.points) {
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
      const margin = pad + maxHalfWidth;
      const viewBox: [number, number, number, number] = [
        Math.min(vx0, Math.round(minX - margin)),
        Math.min(vy0, Math.round(minY - margin)),
        Math.max(vx1, Math.round(maxX + margin)),
        Math.max(vy1, Math.round(maxY + margin))
      ];
      // 单点笔画（minX==maxX）时保证 viewBox 有最小尺寸
      if (viewBox[2] - viewBox[0] < 2 * margin) viewBox[2] = viewBox[0] + 2 * margin;
      if (viewBox[3] - viewBox[1] < 2 * margin) viewBox[3] = viewBox[1] + 2 * margin;

      const payload = {
        id: `user-${Date.now()}`,
        name: drawing.name ? `${drawing.name}-用户绘制` : '用户绘制',
        viewBox,
        steps: [{ id: 1, tip: '', strokes }]
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.download = `${payload.name}-${Date.now()}.json`;
      link.href = url;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('导出 JSON 失败:', err);
      alert('导出失败，请重试');
    }
  }, [userActions, drawing.name, drawing.viewBox]);

  // 分享：优先调用系统分享面板（支持时带上当前画面合成图），不支持时复制链接。
  // 合成图 = 参考图案（当前进度）+ 用户绘制（笔画/填充），与"保存图片"同源，
  // 让分享卡片直接展示用户临摹成果，而不是空白参考图。
  const handleShare = useCallback(() => {
    const url = window.location.href;
    if (navigator.share && window.isSecureContext) {
      // Web Share Level 2：可附带文件（图片）。不支持 files 的平台回退为纯链接分享。
      try {
        const dataUrl = exportToDataURL(drawing, state.currentStep, state.progress, state.playFills, baseSpeed);
        if (dataUrl) {
          const blob = dataUrlToBlob(dataUrl);
          const file = new File([blob], `${drawing.name || 'drawing'}.png`, { type: 'image/png' });
          const shareData: ShareData & { files?: File[] } = { title: document.title, url, files: [file] };
          const canShareFiles = typeof (navigator as Navigator & { canShare?: (d: ShareData) => boolean }).canShare === 'function'
            ? (navigator as Navigator & { canShare: (d: ShareData) => boolean }).canShare(shareData)
            : true;
          if (canShareFiles) {
            navigator.share(shareData).catch(() => {});
            return;
          }
        }
      } catch (err) {
        // 合成失败（如导出报错）则退化为纯链接分享
        console.warn('分享附图失败，退化为链接分享:', err);
      }
      navigator.share({ title: document.title, url }).catch(() => {});
      return;
    }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(url).then(() => {
        alert('链接已复制，快去分享给朋友吧～');
      }).catch(() => alert(url));
    } else {
      alert(url);
    }
  }, [exportToDataURL, drawing, state.currentStep, state.progress, state.playFills, baseSpeed]);

  // 丢弃进行中的套索圈选（换工具/退出绘制模式时）：清点列 + 复位手势 + 清顶层预览
  const discardLasso = useCallback(() => {
    if (lassoPointsRef.current.length) {
      lassoPointsRef.current = [];
      if (gestureModeRef.current === 'lasso') gestureModeRef.current = 'none';
      drawPointerIdRef.current = null;
      markDirty();
    }
  }, [markDirty]);

  // 图转涂色本：选一张图 -> Worker 里做颜色量化 + 轮廓提取 -> 设为当前图案（内存态）。
  // 转换成功后交给父组件换 drawing（key 变化重建本组件），自动清空用户内容/撤销栈/
  // 播放状态/视图 —— 与小程序 applyConvertedDrawing 的复位清单等效。不改动 URL（分享仍指原图案）。
  const handleImageFile = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // 允许重复选同一文件
    if (!file) return;
    setConverting(true);
    // 让出一帧：converting 状态先渲染上屏，再进入 Worker 计算（避免"点了没反应直接卡住"）
    await new Promise<void>(r => requestAnimationFrame(() => r()));
    try {
      const d = await imageToDrawing(file);
      onConverted?.(d);
    } catch (err) {
      console.error('图片转换失败:', err);
      if ((err as Error)?.message === 'no-lines' || (err as Error)?.message === 'no-regions') {
        alert('没能从图片里提取到有效区域，换一张主体清晰、对比明显的图片试试');
      } else {
        alert('图片转换失败，请换一张图试试');
      }
    } finally {
      setConverting(false);
    }
  }, [onConverted]);

  // 取消颜色选择 = 收起面板。收起即生效：当前选中什么颜色就是什么颜色（无确认按钮、不回退）
  const handleColorChange = useCallback((hex: string) => {
    setStrokeColor(hex);
    setIsCustomColor(!COLOR_OPTIONS.includes(hex));
  }, []);

  const handleCancelColorPicker = useCallback(() => {
    setShowColorPicker(false);
  }, []);

  // 收起工具环：关环后动画结束再清 ring 数据（同小程序 _closeMenu：
  // 不能同时清 —— 正在退场的环项会被替换，退场动画直接消失）
  const closeMenu = useCallback(() => {
    setMenuOpen(false);
  }, []);
  useEffect(() => {
    if (menuOpen) return;
    const t = setTimeout(() => {
      setMenuRing('');
    }, 320);
    return () => clearTimeout(t);
  }, [menuOpen]);

  // 类别行点击：轮廓 => 直接开关；填色 => 直接开关；图转线稿 => 弹图选择；颜色 => 弹颜色 popover；
  // 笔/粗细/更多 => 弹 popover 环（锚在按钮上方）。颜色环与网格环互斥。
  const handleCategoryTap = useCallback((key: string, el?: HTMLButtonElement | null) => {
    if (key === 'outline') {
      actions.toggleOutline();
      return;
    }
    if (key === 'fill') {
      actions.togglePlayFills();
      return;
    }
    if (key === 'convert') {
      if (converting) return;
      imageInputRef.current?.click();
      return;
    }
    if (key === 'color') {
      if (showColorPicker) { handleCancelColorPicker(); return; }
      const r = el?.getBoundingClientRect();
      if (r) setMenuAnchorRect({ left: r.left, top: r.top, width: r.width, height: r.height });
      setShowColorPicker(true);
      setMenuOpen(false); // 与网格 popover 互斥
      return;
    }
    // 笔 / 粗细 / 更多
    if (menuOpen && menuRing === key) { closeMenu(); return; }
    const r = el?.getBoundingClientRect();
    if (r) setMenuAnchorRect({ left: r.left, top: r.top, width: r.width, height: r.height });
    setMenuRing(key as 'brush' | 'width' | 'more');
    setMenuOpen(true);
    setShowColorPicker(false); // 与颜色 popover 互斥
  }, [actions, converting, showColorPicker, handleCancelColorPicker, menuOpen, menuRing, closeMenu]);

  // 切换画笔类型：点击某支画笔进入绘制模式，再点同一支则退出绘制模式
  const handleStrokeTypeSelect = useCallback((key: StrokeType) => {
    if (drawingMode && strokeType === key) {
      setDrawingMode(false);
      // 退出时收尾可能残留的笔画
      commitStroke();
    } else {
      // 圈选中的套索在换工具时丢弃（半截圈选无意义）
      discardLasso();
      setStrokeType(key);
      setDrawingMode(true);
    }
  }, [drawingMode, strokeType, commitStroke, discardLasso]);

  // 环上选项点击（笔 / 粗细 / 更多）
  const handleMenuSelect = useCallback((key: string) => {
    if (menuRing === 'brush') {
      // 选中画笔 = 进入绘制模式（同原页语义，点同一支退出）
      handleStrokeTypeSelect(key as StrokeType);
      closeMenu();
      return;
    }
    if (menuRing === 'width') {
      const w = Number(key.slice('width-'.length));
      setStrokeWidth(w);
      setIsCustomWidth(!PRESET_WIDTHS.includes(w));
      // 点预设档不收起（滑动条同步到该值，保持 popover 打开便于微调）
      return;
    }
    if (menuRing === 'more') {
      if (key === 'undo') handleUndo();
      else if (key === 'clear') handleClear();
      else if (key === 'save') handleExport();
      else if (key === 'exportjson') handleExportJson();
      else if (key === 'show') { handleToggleReplay(); closeMenu(); }
      else if (key === 'share') { handleShare(); closeMenu(); }
      // 撤销/清除/保存/导出JSON不收起（可连续用）；放映/分享收起
      return;
    }
  }, [menuRing, handleStrokeTypeSelect, closeMenu, handleUndo, handleClear, handleExport, handleExportJson, handleToggleReplay, handleShare]);

  // 粗细 popover 里的滑动条：拖动实时改粗细（不收起，松手后仍可点预设档）
  const handleMenuSlider = useCallback((w: number) => {
    setStrokeWidth(w);
    setIsCustomWidth(!PRESET_WIDTHS.includes(w));
  }, []);

  // 环上选项数据（笔 / 粗细 / 更多；颜色走独立 color-popover）
  const buildRingItems = useCallback((): PopoverItem[] => {
    if (menuRing === 'brush') {
      return STROKE_TYPES.map(t => ({
        key: t.key,
        name: t.name,
        icon: t.icon,
        iconActive: t.iconActive,
        active: drawingMode && strokeType === t.key
      }));
    }
    if (menuRing === 'width') {
      // 粗细档：圆点大小映射线宽。当前粗细不在预设档位时，把中间一项换成当前值
      const dots = PRESET_WIDTHS.map(w => ({
        key: 'width-' + w,
        dotPx: widthDotPx(w),
        name: w + 'px',
        active: !isCustomWidth && w === strokeWidth
      }));
      if (isCustomWidth) {
        const idx = Math.min(dots.length - 1, 2);
        dots.splice(idx, 1, {
          key: 'width-' + strokeWidth,
          dotPx: widthDotPx(strokeWidth),
          name: strokeWidth + 'px',
          active: true
        });
      }
      return dots;
    }
    if (menuRing === 'more') {
      return [
        { key: 'undo', name: '撤销', icon: undoIcon },
        { key: 'clear', name: '清除', icon: clearIcon },
        { key: 'save', name: '保存', icon: saveIcon },
        { key: 'exportjson', name: 'JSON', node: (
          <svg className="item-icon" viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="#333" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-label="导出 JSON">
            <path d="M12 3v12" />
            <path d="M7 11l5 5 5-5" />
            <path d="M4 20h16" />
          </svg>
        ) },
        { key: 'show', name: '放映', icon: showroomIcon, active: replaying },
        { key: 'share', name: '分享', icon: shareIcon }
      ];
    }
    return [];
  }, [menuRing, drawingMode, strokeType, strokeWidth, isCustomWidth, replaying]);

  // 复位视图：缩放/平移恢复原始大小与位置。
  // 用户笔画以图像坐标存储，视图复位后自动按比例缩回、位置复原。
  const handleViewReset = useCallback(() => {
    viewRef.current = { ...IDENTITY_VIEW };
    pinchStartRef.current = null;
    markDirty();
  }, [markDirty]);

  // 快捷切换模式：绘制模式 <-> 缩放/移动模式。
  // 进入绘制模式时沿用当前选中的画笔。
  const handleToggleDrawMode = useCallback(() => {
    // 退出绘制模式时丢弃进行中的套索圈选
    if (drawingMode) discardLasso();
    setDrawingMode(prev => !prev);
  }, [drawingMode, discardLasso]);

  // 滚轮缩放（鼠标 / 触控板）：以指针位置为锚点，绘制/缩放移动模式下均生效
  // （PC 上绘制时滚轮即放大缩小）。用原生非 passive 监听，才能 preventDefault 阻止页面滚动。
  useEffect(() => {
    const canvas = brushRef.current;
    if (!canvas) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvasRectRef.current;
      if (!rect) return;
      const view = viewRef.current;
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      const newScale = clampScale(view.scale * factor);
      // 以指针位置（相对画布中心）为锚点缩放
      const anchorX = e.clientX - rect.left - rect.width / 2;
      const anchorY = e.clientY - rect.top - rect.height / 2;
      viewRef.current = zoomAnchored(view, newScale, anchorX, anchorY);
      markDirty();
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [brushRef, markDirty]);

  // 禁止画布弹出浏览器右键菜单（绘制模式下右键=平移）。
  // document 级【捕获阶段】监听：事件从 document 向下派发时先经过这里，早于任何子元素
  // 处理器，能可靠 preventDefault 掉右键菜单（比只在 canvas 上挂 React onContextMenu 稳）。
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (target && target.closest('.canvas-stack')) e.preventDefault();
    };
    document.addEventListener('contextmenu', onContextMenu, true);
    return () => document.removeEventListener('contextmenu', onContextMenu, true);
  }, []);

  // 右键平移：canvas 的 pointermove 会被右键触发的 contextmenu/pointercancel 打断
  // （见 handlePointerDown 里 button===2 分支把状态记到 rightPanRef）。所以右键拖动改用
  // document 级 mousemove/mouseup 驱动平移——物理鼠标一定派发 mousemove/mouseup，
  // 不依赖 canvas 的 pointer 事件序列，pointercancel 也不影响。
  const handleRightPanUp = useCallback(() => {
    rightPanRef.current.active = false;
    gestureModeRef.current = 'none';
    markDirty();
  }, [markDirty]);
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const rp = rightPanRef.current;
      if (!rp.active) return;
      viewRef.current = { ...viewRef.current, tx: viewRef.current.tx + (e.clientX - rp.x), ty: viewRef.current.ty + (e.clientY - rp.y) };
      rp.x = e.clientX; rp.y = e.clientY;
      markDirty();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', handleRightPanUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', handleRightPanUp);
    };
  }, [handleRightPanUp, markDirty]);

  const currentStepData = drawing.steps[state.currentStep];
  const globalProgress = getGlobalProgress();

  return (
    <div className="drawing-detail">
      {/* 导航栏 */}
      <Navbar showBack onBack={onBack} />

      {/* 主内容区域：画布占满剩余高度 */}
      <div className="main-content">
        {/* 画布区：三层 Canvas 叠加
            底层 outlineCanvas —— JSON 图案数据（轮廓/已完成步骤/动画笔画）
            中层 historyCanvas —— 用户已完成的笔画（增量绘制）
            顶层 brushCanvas   —— 当前正在绘制的笔画（指针事件挂在这层）
            三层只在导出时合并 */}
        <div className="canvas-wrapper">
          <div className="canvas-stack">
            <canvas
              ref={outlineRef}
              className="drawing-canvas"
            />
            <canvas
              ref={historyRef}
              className="drawing-canvas"
            />
            <canvas
              ref={brushRef}
              className="drawing-canvas"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onContextMenu={(e) => e.preventDefault()}
              style={{ touchAction: 'none', cursor: drawingMode ? 'crosshair' : 'grab' }}
            />
          </div>
          {/* 步骤提示：左上角（右上角放模式/复位按钮，左上角空） */}
          <div className="step-tip-overlay">
            <span className="tip-text">{currentStepData?.tip || ''}</span>
          </div>
          {/* 填充失败提示：画布顶部居中，轻量、自动消失 */}
          {fillHint && (
            <div className="fill-hint-overlay">
              <span className="fill-hint-text">{fillHint}</span>
            </div>
          )}
          {/* 选色时画布变暗：仅覆盖画布区，点它关闭颜色 popover（同小程序 canvas-dim） */}
          {showColorPicker && (
            <div className="canvas-dim" onClick={handleCancelColorPicker} />
          )}
          {/* 状态徽标：图片转换中 / 回放中 */}
          {(converting || replaying) && (
            <div className="detail-status-badge">
              {converting ? '⏳ 图片转换中…' : '▶ 回放中'}
            </div>
          )}
          {/* 右上角最边缘：视图复位按钮，点击恢复原始大小与位置 */}
          <button className="view-reset-btn" onClick={handleViewReset} title="复位视图">
            <img className="view-reset-icon" src={resetIcon} alt="复位视图" />
          </button>
          {/* 复位按钮左侧：模式快捷切换（绘制 <-> 缩放/移动） */}
          <button
            className="mode-toggle-btn"
            onClick={handleToggleDrawMode}
            title={drawingMode ? '切换到缩放/移动模式' : '切换到绘制模式'}
          >
            <img
              className="mode-toggle-icon"
              src={drawingMode ? scaleMoveIcon : drawIcon}
              alt={drawingMode ? '缩放/移动' : '绘制'}
            />
          </button>
        </div>
      </div>

      {/* 明牌类别行（播放栏上方）：轮廓 / 填色 / 笔 / 颜色 / 粗细 / 图转线稿 / 更多，图标实时反映当前状态 */}
      <div className="category-bar">
        <button
          className={`cat-item ${state.showOutline ? 'active' : ''}`}
          onClick={() => handleCategoryTap('outline')}
          title="轮廓"
        >
          <span className="cat-icon-wrap">
            <img className="cat-icon" src={state.showOutline ? outlineIconActive : outlineIcon} alt="轮廓" />
          </span>
        </button>
        <button
          className={`cat-item ${state.playFills ? 'active' : ''}`}
          onClick={() => handleCategoryTap('fill')}
          title={state.playFills ? '填色步骤（开）' : '填色步骤（关）'}
        >
          <span className="cat-icon-wrap">
            <img className="cat-icon" src={state.playFills ? fillIconActive : fillIcon} alt="填色" />
          </span>
        </button>
        <button
          className={`cat-item ${drawingMode ? 'active' : ''}`}
          onClick={(e) => handleCategoryTap('brush', e.currentTarget)}
          title="画笔"
        >
          <span className="cat-icon-wrap">
            {(() => {
              const brush = STROKE_TYPES.find(t => t.key === strokeType) || STROKE_TYPES[0];
              return <img className="cat-icon" src={drawingMode ? brush.iconActive : brush.icon} alt={brush.name} />;
            })()}
          </span>
        </button>
        <button
          className={`cat-item ${isCustomColor ? 'active' : ''}`}
          onClick={(e) => handleCategoryTap('color', e.currentTarget)}
          title="颜色"
        >
          <span className="cat-icon-wrap">
            <span className="cat-swatch" style={{ background: strokeColor }} />
          </span>
        </button>
        <button
          className={`cat-item ${isCustomWidth ? 'active' : ''}`}
          onClick={(e) => handleCategoryTap('width', e.currentTarget)}
          title="粗细"
        >
          <span className="cat-icon-wrap">
            <span className="cat-dot" style={{ width: widthDotPx(strokeWidth), height: widthDotPx(strokeWidth) }} />
          </span>
        </button>
        <button
          className={`cat-item ${converting ? 'active' : ''}`}
          onClick={(e) => handleCategoryTap('convert', e.currentTarget)}
          title="图转线稿"
          disabled={converting}
        >
          <span className="cat-icon-wrap">
            <img className="cat-icon" src={convertIcon} alt="图转线稿" />
          </span>
        </button>
        <button
          className={`cat-item ${menuOpen && menuRing === 'more' ? 'active' : ''}`}
          onClick={(e) => handleCategoryTap('more', e.currentTarget)}
          title="更多"
        >
          <span className="cat-icon-wrap">
            <span className="cat-text">⋯</span>
          </span>
        </button>
      </div>

      {/* 底部紧凑播放控制条 */}
      <div className="play-bar">
        <div className="control-btn-row">
          <button className="mini-btn" onClick={actions.prevStep} title="上一步">
            <img className="mini-icon" src={preIcon} alt="上一步" />
          </button>
          <button
            className={`mini-btn play-btn ${state.playing ? 'playing' : ''}`}
            onClick={actions.togglePlay}
            title={state.playing ? '暂停' : '播放'}
          >
            <img className="mini-icon" src={state.playing ? stopIcon : playIcon} alt={state.playing ? '暂停' : '播放'} />
          </button>
          <button className="mini-btn" onClick={actions.nextStep} title="下一步">
            <img className="mini-icon" src={nextIcon} alt="下一步" />
          </button>
          <button className="mini-btn" onClick={actions.reset} title="重播">
            <img className="mini-icon" src={refreshIcon} alt="重播" />
          </button>
          <button
            className={`mini-btn toggle ${state.loopCurrentStep ? 'active' : ''}`}
            onClick={actions.toggleLoop}
            title={state.loopCurrentStep ? '单步循环（开）' : '单步循环（关）'}
          >
            <img className="mini-icon" src={state.loopCurrentStep ? stepLoopIconActive : stepLoopIcon} alt="单步循环" />
          </button>
          <button
            className={`speed-chip ${state.speed === 0.5 ? 'active' : ''}`}
            onClick={actions.toggleSpeed}
            title="切换倍速"
          >
            <span className="speed-text">{state.speed}x</span>
          </button>
        </div>
        <input
          type="range"
          min="0"
          max="1"
          step="0.01"
          value={globalProgress}
          onChange={(e) => actions.setGlobalProgress(parseFloat(e.target.value))}
          className="play-slider"
          title="进度"
        />
      </div>

      {/* 工具 popover（笔 / 粗细 / 更多）：环项点击 + 粗细滑动条 */}
      <Popover
        visible={menuOpen && menuRing !== ''}
        items={buildRingItems()}
        anchorRect={menuAnchorRect}
        slider={menuRing === 'width'
          ? { min: MIN_WIDTH, max: MAX_WIDTH, step: 1, value: strokeWidth, unit: 'px' }
          : null}
        onSelect={handleMenuSelect}
        onSliderChange={handleMenuSlider}
        onClose={closeMenu}
      />

      {/* 颜色 popover：锚"颜色"按钮上方，收起即生效，无确认按钮、不回退 */}
      <ColorPopover
        visible={showColorPicker}
        value={strokeColor}
        anchorRect={menuAnchorRect}
        onChange={handleColorChange}
        onClose={handleCancelColorPicker}
      />

      {/* 图转线稿的隐藏文件选择器 */}
      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
        style={{ display: 'none' }}
        onChange={handleImageFile}
      />
    </div>
  );
}

export function DrawingDetail() {
  const params = useParams<{ '*': string }>();
  // 路径可能含多级分类，如 "detail/quickdraw/cat/xxx"
  const segments = (params['*'] || '').split('/').filter(Boolean);
  const drawingId = segments.pop() || '';
  const categoryId = segments.join('/');
  const navigate = useNavigate();
  const [drawing, setDrawing] = useState<Drawing | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  // 图转线稿的内存态覆盖：不为 null 时当前图案换成它（URL 不变，分享仍指原图案）
  const [convertedDrawing, setConvertedDrawing] = useState<Drawing | null>(null);

  useEffect(() => {
    if (categoryId && drawingId) {
      // 切换 URL 图案时清掉上一次会话里的转换结果
      setConvertedDrawing(null);
      loadDrawing(categoryId, drawingId).then(data => {
        setDrawing(data);
        setLoading(false);
      }).catch(err => {
        console.error('加载图案失败:', err);
        setError(true);
        setLoading(false);
      });
    } else {
      navigate('/');
    }
  }, [categoryId, drawingId, navigate]);

  const handleBack = () => {
    navigate(-1);
  };

  // 图转线稿成功：设为当前图案。换 key 重建 DrawingCanvas，自动清空用户内容/
  // 撤销栈/播放状态/视图（同小程序 applyConvertedDrawing 的复位清单）；标题替换为图片文件名。
  const handleConverted = useCallback((d: Drawing) => {
    setConvertedDrawing(d);
    document.title = d.name || '图片转换';
  }, []);

  // 如果加载中或错误，显示加载状态
  if (loading || error) {
    return (
      <div className="drawing-detail">
        <Navbar showBack onBack={handleBack} />
        <div className="loading-state">
          <div className="loading-spinner"></div>
          <p>{error ? '加载失败，请刷新页面重试' : '加载中...'}</p>
        </div>
      </div>
    );
  }

  const effectiveDrawing = convertedDrawing || drawing;
  if (!effectiveDrawing) {
    return null;
  }

  // key=drawing.id：切换图案（或图转线稿）时强制重建画布组件，重置用户绘制栈、
  // 撤销增量栈、视图变换等实例状态，避免上一幅图的残留（撤销栈/画布内容）串到下一幅。
  return (
    <DrawingCanvas
      key={effectiveDrawing.id}
      drawing={effectiveDrawing}
      onBack={handleBack}
      onConverted={handleConverted}
    />
  );
}

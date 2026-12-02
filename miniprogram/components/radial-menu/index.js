// 圆弧菜单组件（环带 + 固定张角块模型，对齐参考图）
//
// 模型：
//   - 环带 = annulus：内半径 Ri（留洞套住入口按钮）、外半径 R = Ri + 固定厚度；
//     厚度 = 图标 + 上下留白 → 每块"只包裹住图标"，不是从圆心辐射的披萨条。
//   - 每块张角固定 FIXED_WEDGE_DEG（不随项数均分）→ N 块 = N×36° 的等宽弧形方块；
//   - 整段弧自动旋转朝向：从候选中线方向里选第一个能整段塞进屏幕的；
//     都塞不下（贴边按钮 + 项数多）才等比缩半径/厚度，保底厚度下限。
//   - 楔形间 2.4° 缝透出灰底 = 分隔线；整个楔形是触摸目标。
// 坐标系：页面逻辑像素，0°=右、y 向下，90°=下、180°=左、270°=上。
// 动画：楔形以圆心为 transform-origin 缩放+淡入，delay 逐项错开。
// 事件：select { key } / close（遮罩点击）。
const ITEM_DELAY = 40;
// ---- 可调常量（rpx）----
const BUTTON_RPX = 72;    // 入口按钮视觉半径（恢复紧凑，匹配 64rpx 的按钮）
const HUG_RPX = 12;       // 内洞离按钮的缝（紧贴按钮）
const ICON_RPX = 56;      // 环上图标尺寸（52rpx 约 26px，清晰且不庞大）
const ICON_PAD_RPX = 10;  // 图标离楔形上下缘留白
const DEPTH_RPX = ICON_RPX + ICON_PAD_RPX * 2; // 环带厚度 = 72rpx（非常紧凑）
const MIN_DEPTH_RPX = 44; // 贴边塞不下时的厚度下限
const FIXED_WEDGE_DEG = 36; // 每块固定张角（稍微收窄，视觉上更精致）
const GAP_DEG = 2.0;      // 楔形之间缝隙（分隔线）
const MARGIN_RPX = 8;     // 环带离屏幕边缘最小距离

function rpxToPx(rpx, windowWidth) {
  return (rpx * windowWidth) / 750;
}

// annulus-sector 多边形（box 为 2R×2R，圆心在 (R,R)）：外弧 a1→a2 + 内弧 a2→a1
function annulusPoly(R, Ri, a1, a2) {
  const c = R;
  const steps = Math.max(3, Math.round((a2 - a1) / 7));
  const pts = [];
  for (let k = 0; k <= steps; k++) {
    const a = ((a1 + ((a2 - a1) * k) / steps) * Math.PI) / 180;
    pts.push((c + R * Math.cos(a)).toFixed(1) + 'px ' + (c + R * Math.sin(a)).toFixed(1) + 'px');
  }
  for (let k = steps; k >= 0; k--) {
    const a = ((a1 + ((a2 - a1) * k) / steps) * Math.PI) / 180;
    pts.push((c + Ri * Math.cos(a)).toFixed(1) + 'px ' + (c + Ri * Math.sin(a)).toFixed(1) + 'px');
  }
  return 'polygon(' + pts.join(',') + ')';
}

// 整段弧 [a1,a2] 的外缘是否全在屏内
function spanFits(cx, cy, W, H, m, R, a1, a2) {
  const steps = 24;
  for (let k = 0; k <= steps; k++) {
    const a = ((a1 + ((a2 - a1) * k) / steps) * Math.PI) / 180;
    const x = cx + R * Math.cos(a);
    const y = cy + R * Math.sin(a);
    if (x < m || x > W - m || y < m || y > H - m) return false;
  }
  return true;
}

// 环带几何：固定每块张角 → 总跨度 = N×36°；自动选朝向塞进屏幕；塞不下等比缩
function compute(cx, cy, W, H, rpx, n) {
  const m = rpx(MARGIN_RPX);
  const Ri = rpx(BUTTON_RPX) + rpx(HUG_RPX);
  const R0 = Ri + rpx(DEPTH_RPX);
  const Rmin = Ri + rpx(MIN_DEPTH_RPX);
  const span = n * FIXED_WEDGE_DEG;
  // 候选弧中线方向（优先正上，其次偏向屏幕内侧）
  const mids = [270, 315, 225, 0, 350, 190, 180, 90];
  for (let R = R0; R >= Rmin; R -= 6) {
    for (let i = 0; i < mids.length; i++) {
      const a1 = mids[i] - span / 2;
      const a2 = mids[i] + span / 2;
      if (spanFits(cx, cy, W, H, m, R, a1, a2)) {
        return { R: R, Ri: Ri, startA: a1, endA: a2 };
      }
    }
  }
  return { R: Rmin, Ri: Ri, startA: 270 - span / 2, endA: 270 + span / 2 };
}

function buildFan(items, open, cx, cy, W, H, rpx) {
  const n = items.length;
  if (!n) return { R: 0, fanClip: '', flat: [] };
  const geo = compute(cx, cy, W, H, rpx, n);
  const R = geo.R, Ri = geo.Ri, startA = geo.startA;
  const c = R;
  const midR = (Ri + R) / 2;
  const depth = R - Ri;
  // 图标受三重约束：尺寸上界 / 环带厚度留白 / 同块周向弦长留白
  const chord = 2 * midR * Math.sin(((FIXED_WEDGE_DEG - GAP_DEG) * Math.PI) / 360);
  const glyphPx = Math.max(
    16,
    Math.min(rpx(ICON_RPX), depth - rpx(ICON_PAD_RPX) * 2, chord - rpx(ICON_PAD_RPX))
  );
  const flat = items.map((it, i) => {
    const a1 = startA + i * FIXED_WEDGE_DEG;
    const a2 = a1 + FIXED_WEDGE_DEG;
    const pad = GAP_DEG / 2;
    const mid = (a1 + a2) / 2;
    const clip = annulusPoly(R, Ri, a1 + pad, a2 - pad);
    const mrad = (mid * Math.PI) / 180;
    const ix = c + midR * Math.cos(mrad);
    const iy = c + midR * Math.sin(mrad);
    const delay = open ? i * ITEM_DELAY : 0;
    return {
      key: it.key,
      name: it.name || '',
      icon: it.icon || '',
      iconActive: it.iconActive || '',
      color: it.color || '',
      size: it.sizeRpx || 0,
      plus: !!it.plus,
      text: it.text || '',
      tag: it.tag || '',
      active: !!it.active,
      glyph: Math.round(glyphPx),
      style:
        'left:' + (-R).toFixed(1) + 'px;top:' + (-R).toFixed(1) + 'px;' +
        'width:' + (2 * R).toFixed(1) + 'px;height:' + (2 * R).toFixed(1) + 'px;' +
        'clip-path:' + clip + ';transition-delay:' + delay + 'ms;',
      iconStyle:
        'left:' + ix.toFixed(1) + 'px;top:' + iy.toFixed(1) + 'px;' +
        'width:' + Math.round(glyphPx) + 'px;height:' + Math.round(glyphPx) + 'px;' +
        'transition-delay:' + delay + 'ms;'
    };
  });
  return { R: R, fanClip: annulusPoly(R, Ri, startA, startA + n * FIXED_WEDGE_DEG), flat: flat };
}

Component({
  properties: {
    anchorX: { type: Number, value: 0 },
    anchorY: { type: Number, value: 0 },
    ring: { type: Array, value: [] },
    open: { type: Boolean, value: false }
  },
  data: {
    flat: [],
    R: 0,
    fanStyle: ''
  },
  lifetimes: {
    attached() {
      this._windowWidth = 375;
      this._windowHeight = 640;
      try {
        const info = wx.getSystemInfoSync();
        if (info && info.windowWidth) {
          this._windowWidth = info.windowWidth;
          this._windowHeight = info.windowHeight || 640;
        }
      } catch (e) {}
      this._relayout();
    }
  },
  observers: {
    'ring, open, anchorX, anchorY': function () {
      this._relayout();
    }
  },
  methods: {
    _relayout() {
      const W = this._windowWidth || 375;
      const H = this._windowHeight || 640;
      const rpx = (v) => rpxToPx(v, W);
      const cx = this.data.anchorX || W / 2;
      const cy = this.data.anchorY || H - 80;
      const res = buildFan(this.data.ring || [], this.data.open, cx, cy, W, H, rpx);
      const R = res.R;
      this.setData({
        R: R,
        flat: res.flat,
        fanStyle:
          'left:' + (-R).toFixed(1) + 'px;top:' + (-R).toFixed(1) + 'px;' +
          'width:' + (2 * R).toFixed(1) + 'px;height:' + (2 * R).toFixed(1) + 'px;' +
          'clip-path:' + res.fanClip + ';'
      });
    },
    onTapItem(e) {
      this.triggerEvent('select', { key: e.currentTarget.dataset.key });
    },
    onMaskTap() {
      this.triggerEvent('close');
    }
  }
});
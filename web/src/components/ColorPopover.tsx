// 一笔一步 StepDraw - 颜色 popover（移植自 miniprogram/components/color-popover + color-picker）
//
// 点"颜色"类别直接弹出的颜色面板：
//   - 锚在"颜色"按钮上方（底部三角落在按钮顶，bottom 锚定与面板高度无关）；
//     上方放不下（实测高度）才翻到按钮下方、顶部三角朝上；
//   - 无全屏遮罩、无确认按钮：拖动/点预设/输 HEX 实时生效，收起即当前色（不回退）；
//   - 遮罩由页面在画布区放 canvas-dim 变暗层承接点击关闭（同小程序）。
//
// 内嵌选择器 = miniprogram/components/color-picker 的 React 移植：
// SV 面板 + 色相条 + HEX 输入 + 21 色预设板。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import './ColorPopover.css';

const PRESETS = [
  '#F44336', '#E91E63', '#9C27B0', '#673AB7', '#3F51B5', '#2196F3',
  '#03A9F4', '#00BCD4', '#009688', '#4CAF50', '#8BC34A', '#CDDC39',
  '#FFEB3B', '#FFC107', '#FF9800', '#FF5722', '#795548', '#9E9E9E',
  '#607D8B', '#000000', '#FFFFFF'
];

/* ---------------- 颜色转换工具（同 miniprogram/components/color-picker） ---------------- */

function clamp(n: number, min: number, max: number) {
  return Math.min(Math.max(n, min), max);
}

// HSV -> RGB，h: 0~360, s/v: 0~100
function hsvToRgb(h: number, s: number, v: number) {
  h = ((h % 360) + 360) % 360;
  s = clamp(s, 0, 100) / 100;
  v = clamp(v, 0, 100) / 100;

  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;

  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; b = 0; }
  else if (h < 120) { r = x; g = c; b = 0; }
  else if (h < 180) { r = 0; g = c; b = x; }
  else if (h < 240) { r = 0; g = x; b = c; }
  else if (h < 300) { r = x; g = 0; b = c; }
  else { r = c; g = 0; b = x; }

  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255)
  };
}

// RGB -> HSV
function rgbToHsv(r: number, g: number, b: number) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;

  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }

  return { h, s: max === 0 ? 0 : (d / max) * 100, v: max * 100 };
}

function rgbToHex(r: number, g: number, b: number) {
  const to = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0').toUpperCase();
  return '#' + to(r) + to(g) + to(b);
}

// 支持 #RGB / #RRGGBB
function hexToRgb(hex: string) {
  if (!hex) return null;
  let h = String(hex).replace('#', '').trim();
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return null;
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16)
  };
}

/* ---------------- 内嵌颜色选择器 ---------------- */

function ColorPicker({ value, onChange }: { value: string; onChange: (hex: string) => void }) {
  const init = ((): { hue: number; saturation: number; brightness: number; hex: string } => {
    const rgb = hexToRgb(value) || { r: 255, g: 0, b: 0 };
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    return { hue: hsv.h, saturation: hsv.s, brightness: hsv.v, hex: rgbToHex(rgb.r, rgb.g, rgb.b) };
  })();

  const [hue, setHue] = useState(init.hue);
  const [saturation, setSaturation] = useState(init.saturation);
  const [brightness, setBrightness] = useState(init.brightness);
  const [hex, setHex] = useState(init.hex);
  const [hexInput, setHexInput] = useState(init.hex.slice(1));

  const hueColor = (() => { const c = hsvToRgb(hue, 100, 100); return rgbToHex(c.r, c.g, c.b); })();

  const svRef = useRef<HTMLDivElement>(null);
  const hueRef = useRef<HTMLDivElement>(null);
  // 外部（如取色器）改 value 时同步内部状态
  const lastEmittedRef = useRef(init.hex);

  useEffect(() => {
    if (value === lastEmittedRef.current) return;
    const rgb = hexToRgb(value);
    if (!rgb) return;
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    lastEmittedRef.current = value;
    setHue(hsv.h);
    setSaturation(hsv.s);
    setBrightness(hsv.v);
    setHex(value.toUpperCase());
    setHexInput(value.slice(1).toUpperCase());
  }, [value]);

  // 应用 RGB（emit = 向外抛 change）
  const applyRgb = useCallback((r: number, g: number, b: number, emit: boolean) => {
    const hsv = rgbToHsv(r, g, b);
    const nextHex = rgbToHex(r, g, b);
    setHue(hsv.h); setSaturation(hsv.s); setBrightness(hsv.v);
    setHex(nextHex); setHexInput(nextHex.slice(1));
    if (emit) {
      lastEmittedRef.current = nextHex;
      onChange(nextHex);
    }
  }, [onChange]);

  const applyHsv = useCallback((h: number, s: number, v: number) => {
    const rgb = hsvToRgb(h, s, v);
    applyRgb(rgb.r, rgb.g, rgb.b, true);
  }, [applyRgb]);

  // SV 面板拖动
  const onSvPointer = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const el = svRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = clamp(e.clientX - rect.left, 0, rect.width);
    const y = clamp(e.clientY - rect.top, 0, rect.height);
    const s = (x / rect.width) * 100;
    const v = (1 - y / rect.height) * 100;
    applyHsv(hue, s, v);
  }, [applyHsv, hue]);

  // 色相条拖动
  const onHuePointer = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const el = hueRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = clamp(e.clientX - rect.left, 0, rect.width);
    const h = (x / rect.width) * 360;
    applyHsv(h, saturation, brightness);
  }, [applyHsv, saturation, brightness]);

  const onHexChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value.replace(/[^0-9a-fA-F]/g, '').toUpperCase().slice(0, 6);
    setHexInput(val);
    if (val.length === 6 || val.length === 3) {
      const rgb = hexToRgb(val);
      if (rgb) applyRgb(rgb.r, rgb.g, rgb.b, true);
    }
  };

  const onHexBlur = () => {
    const rgb = hexToRgb(hexInput);
    if (!rgb) setHexInput(hex.slice(1));
  };

  return (
    <div className="cpp-color-picker">
      {/* 饱和度 / 明度面板 */}
      <div
        ref={svRef}
        className="cp-sv"
        style={{
          backgroundImage: `linear-gradient(to top, #000, rgba(0,0,0,0)), linear-gradient(to right, #fff, ${hueColor})`
        }}
        onPointerDown={(e) => { (e.target as Element).setPointerCapture?.(e.pointerId); onSvPointer(e); }}
        onPointerMove={(e) => { if (e.buttons === 1) onSvPointer(e); }}
      >
        <div className="cp-sv-dot" style={{ left: `${saturation}%`, top: `${100 - brightness}%` }} />
      </div>

      {/* 色相条 */}
      <div
        ref={hueRef}
        className="cp-hue"
        onPointerDown={(e) => { (e.target as Element).setPointerCapture?.(e.pointerId); onHuePointer(e); }}
        onPointerMove={(e) => { if (e.buttons === 1) onHuePointer(e); }}
      >
        <div className="cp-hue-dot" style={{ left: `${hue / 3.6}%`, background: hueColor }} />
      </div>

      {/* HEX 输入 + 当前色块 */}
      <div className="cp-row">
        <div className="cp-hex">
          <span className="cp-hex-label">#</span>
          <input
            className="cp-hex-input"
            value={hexInput}
            maxLength={6}
            onChange={onHexChange}
            onBlur={onHexBlur}
          />
        </div>
        <div className="cp-swatch" style={{ background: hex }} />
      </div>

      {/* 预设色板 */}
      <div className="cp-presets">
        {PRESETS.map(c => (
          <span
            key={c}
            className="cp-preset"
            style={{ background: c }}
            onClick={() => {
              const rgb = hexToRgb(c);
              if (rgb) applyRgb(rgb.r, rgb.g, rgb.b, true);
            }}
          />
        ))}
      </div>
    </div>
  );
}

/* ---------------- 颜色 Popover 面板 ---------------- */

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface ColorPopoverProps {
  visible: boolean;
  value: string;
  // "颜色"按钮的 { left, top, width, height }（视口坐标）
  anchorRect: Rect | null;
  onChange: (hex: string) => void;
  onClose: () => void;
}

export function ColorPopover({ visible, value, anchorRect, onChange, onClose }: ColorPopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  // 是否翻到按钮下方（上方放不下时）。打开时先按"上方 + bottom 锚定"渲染，
  // 再用 useLayoutEffect 实测高度决定是否翻转（同小程序 nextTick 量高逻辑）。
  const [flipped, setFlipped] = useState(false);

  useLayoutEffect(() => {
    if (!visible || !anchorRect) return;
    const el = panelRef.current;
    if (!el) return;
    const h = el.offsetHeight;
    if (h + 8 > anchorRect.top) setFlipped(true);
  }, [visible, anchorRect]);

  // 关闭后复位翻转标记（下次打开重新判断）
  useEffect(() => {
    if (!visible) setFlipped(false);
  }, [visible]);

  if (!visible || !anchorRect) return null;

  const W = window.innerWidth;
  const H = window.innerHeight;
  const panelW = Math.min(W - 24, 320);
  const anchorCX = anchorRect.left + anchorRect.width / 2;
  const panelX = Math.max(12, Math.min(anchorCX - panelW / 2, W - panelW - 12));
  const arrowLeft = Math.max(20, Math.min(anchorCX - panelX, panelW - 20));

  // 未翻转：bottom 锚定，面板底边正好落在按钮顶（与面板高度无关，三角必落按钮顶）
  // 翻转：top 锚定到按钮下方
  const panelStyle: React.CSSProperties = flipped
    ? { left: panelX, width: panelW, top: anchorRect.top + anchorRect.height + 8 }
    : { left: panelX, width: panelW, bottom: H - anchorRect.top };

  return (
    <div ref={panelRef} className="cpp-panel" style={panelStyle}>
      <div className={`cpp-arrow ${flipped ? 'top' : 'bottom'}`} style={{ left: arrowLeft }} />
      <ColorPicker value={value} onChange={onChange} />
      <button className="cpp-close" onClick={onClose} aria-label="收起">×</button>
    </div>
  );
}

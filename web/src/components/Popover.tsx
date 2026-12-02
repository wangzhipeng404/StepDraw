// 一笔一笔 StepDraw - 工具 popover（移植自 miniprogram/components/popover）
//
// 明牌类别行（笔/粗细/更多）点击后弹出的直达面板：
//   - 网格项（≤5 项单行、>5 项 4 列），每项 = 图标/色块/粗细圆点 + 名称；
//   - 可选滑动条（粗细精确微调），拖动实时回调 sliderchange；
//   - 定位：锚在触发按钮上方（底部箭头指按钮），上方放不下翻到下方；
//     水平居中于按钮并限制在屏幕内（同小程序 popover/index.js calcPosition）。
//   - 透明遮罩拦截点击（点击 = 关闭），面板弹性缩放进出场。
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import './Popover.css';

export interface PopoverItem {
  key: string;
  name?: string;
  icon?: string;
  iconActive?: string;
  active?: boolean;
  color?: string; // 色块（有则渲染圆角色块）
  dotPx?: number; // 粗细圆点直径（px，有则渲染圆点）
  text?: string; // 纯文字项（如 "⋯"）
  node?: ReactNode; // 自定义图标节点（优先级最高，如内联 SVG）
}

export interface PopoverSlider {
  min: number;
  max: number;
  step: number;
  value: number;
  unit?: string;
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PopoverProps {
  visible: boolean;
  items: PopoverItem[];
  // 触发按钮的位置（视口坐标），点按钮时实测
  anchorRect: Rect | null;
  // 可选滑动条：传入则网格下方渲染一行
  slider?: PopoverSlider | null;
  onSelect: (key: string) => void;
  onSliderChange: (value: number) => void;
  onClose: () => void;
}

// 与小程序同口径的布局常量（CSS px）
const ITEM = 56; // 单项宽
const GAP = 12;
const PAD = 16;

export function Popover({ visible, items, anchorRect, slider, onSelect, onSliderChange, onClose }: PopoverProps) {
  // 位置只在打开瞬间计算一次（打开时遮罩/布局稳定，锚点不会漂移）
  const [pos, setPos] = useState<{ x: number; y: number; w: number; h: number; arrowLeft: number; dir: 'bottom' | 'top' } | null>(null);

  useEffect(() => {
    if (!visible || !anchorRect || items.length === 0) { setPos(null); return; }
    const W = window.innerWidth;
    // 动态列数：5 个及以下排 1 行，超过 5 个排 4 列（同小程序）
    const cols = items.length <= 5 ? items.length : 4;
    const rows = Math.ceil(items.length / cols);
    const w = cols * ITEM + (cols - 1) * GAP + PAD * 2;
    const h = rows * (ITEM + 12) + PAD * 2 + 12 + (slider ? 64 : 0); // 12 = 箭头行

    const anchorCX = anchorRect.left + anchorRect.width / 2;
    const x = Math.max(16, Math.min(anchorCX - w / 2, W - w - 16));

    let y: number, dir: 'bottom' | 'top';
    if (anchorRect.top >= h + 16) {
      y = anchorRect.top - h; dir = 'bottom';
    } else {
      y = anchorRect.top + anchorRect.height + 12; dir = 'top';
    }

    const arrowLeft = Math.max(24, Math.min(anchorCX - x, w - 24));
    setPos({ x, y, w, h, arrowLeft, dir });
  }, [visible, anchorRect, items, slider]);

  if (!visible || !pos) return null;

  return (
    <>
      <div className="popover-mask" onClick={onClose} />
      <div
        className={`popover-panel ${visible ? 'show' : ''}`}
        style={{
          left: pos.x, top: pos.y, width: pos.w,
          transformOrigin: `${pos.arrowLeft}px ${pos.dir === 'bottom' ? '100%' : '0%'}`
        }}
      >
        <div className={`popover-arrow ${pos.dir}`} style={{ left: pos.arrowLeft }} />
        <div className="popover-grid">
          {items.map(it => (
            <div
              key={it.key}
              className={`popover-item ${it.active ? 'active' : ''}`}
              onClick={() => onSelect(it.key)}
            >
              {it.node
                ? it.node
                : it.color
                  ? <span className="item-swatch" style={{ background: it.color }} />
                  : it.dotPx
                    ? <span className="item-dot" style={{ width: it.dotPx, height: it.dotPx }} />
                    : it.text
                      ? <span className="item-text">{it.text}</span>
                      : <img className="item-icon" src={it.active && it.iconActive ? it.iconActive : it.icon} alt={it.name || ''} />}
              {it.name && <span className="item-name">{it.name}</span>}
            </div>
          ))}
        </div>
        {slider && (
          <div className="popover-slider">
            <input
              type="range"
              min={slider.min}
              max={slider.max}
              step={slider.step}
              value={slider.value}
              onChange={e => onSliderChange(Number(e.target.value))}
              className="popover-slider-track"
            />
            <div className="popover-slider-label">
              <span>{slider.value}{slider.unit || 'px'}</span>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

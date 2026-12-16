// 一笔一笔 StepDraw - 类型定义

// 画笔图标
import penIcon from '../assets/fountain_pen.png';
import penIconActive from '../assets/fountain_active.png';
import pencilIcon from '../assets/pencil.png';
import pencilIconActive from '../assets/pencil_active.png';
import markerIcon from '../assets/markpen.png';
import markerIconActive from '../assets/mark_pen_active.png';
import brushIcon from '../assets/ink_brush.png';
import brushIconActive from '../assets/ink_brush_active.png';
import bucketIcon from '../assets/bucket.png';
import bucketIconActive from '../assets/bucket_active.png';
import eraserIcon from '../assets/erayz.png';
import eraserIconActive from '../assets/erayz_active.png';
import colorPickIcon from '../assets/color-picker.png';
import colorPickIconActive from '../assets/color-picker_active.png';
import lassoIcon from '../assets/scope.png';
import lassoIconActive from '../assets/scope_active.png';

// 笔画：一组点构成的线条
export interface Stroke {
  width: number;
  points: [number, number][];
  // 可选（涂色本数据，如 img2json.py 生成）：
  // color = 线条颜色，fill = 填充颜色（"none" = 不填充）；
  // type === 'fill' 为填色步骤：points 是封闭多边形，播放时按 fill/color 整块填色、不描边。
  color?: string;
  fill?: string;
  type?: string;
  // 可选（分步教程"画了又擦"的辅助线擦除操作）：
  // id = 本笔画唯一标识（线稿笔画）；
  // type === 'erase' 为擦除笔画，本身无几何，targetId 指向被擦线的 id，
  // targetStep 为被擦线首现步号（1-based）。回放时按 targetId 移除对应线。
  id?: string;
  targetId?: string;
  targetStep?: number;
  // 可选（新格式，convert_cocomaterial.py 生成）：
  // d = 原生 SVG path 指令串（真实曲线，渲染/填充优先用它）；
  // length = 该路径的总长度（转换器预计算，d 笔画的生长速度/步长基准；缺省回退 points 弧长）；
  // opacity = 原图不透明度（半透明图层叠加还原）；
  // fillRule = 填充规则（nonzero/evenodd，挖洞正确性）。
  d?: string;
  length?: number;
  opacity?: number;
  fillRule?: 'nonzero' | 'evenodd';
}

// 步骤：包含多个笔画和文字提示
export interface Step {
  id: number;
  tip: string;
  strokes: Stroke[];
}

// 图案数据
export interface Drawing {
  id: string;
  name: string;
  tags: string[];
  difficulty: number; // 1=入门，2=简单，3=进阶
  viewBox: [number, number, number, number];
  thumbnail?: string;
  steps: Step[];
}

// 分类标签
export type Category = '动物' | '植物' | '食物' | '人物' | '交通工具' | '日常物品' | '节日';

// 难度等级
export type DifficultyLevel = '入门' | '简单' | '进阶';

// 播放状态
export interface PlayState {
  currentStep: number;
  progress: number; // 当前步骤内的进度 0-1
  playing: boolean;
  speed: number; // 倍速，档位见 PLAY_SPEED_STEPS（0.5 ~ 20）
  loopCurrentStep: boolean; // 单步循环
  showOutline: boolean; // 显示轮廓底图
  playFills: boolean; // 播放填色步骤（涂色本数据里的封闭多边形）
}

// 演示模式
export type DemoMode = 'discrete' | 'continuous'; // 离散步骤切换 | 连续笔画生长

// 用户笔画（支持手绘功能）
export interface UserStroke {
  points: [number, number][];
  width: number;
  color: string;
  type: StrokeType;
}

// 画笔类型（eraser 是整笔擦除：点/拖命中哪个用户笔画或填充就删哪个，不产生笔画；
// colorpick 是取色器：点击采样画面颜色设为当前色，不产生笔画；
// lassofill 是套索填充：圈一圈区域，与区域内线条取交集形成封闭区域后填充，不产生笔画）
export type StrokeType = 'pen' | 'pencil' | 'marker' | 'brush' | 'fill' | 'lassofill' | 'eraser' | 'colorpick';

// 画笔类型定义
export const STROKE_TYPES: { key: StrokeType; name: string; icon: string; iconActive: string }[] = [
  { key: 'pen', name: '钢笔', icon: penIcon, iconActive: penIconActive },
  { key: 'pencil', name: '铅笔', icon: pencilIcon, iconActive: pencilIconActive },
  { key: 'marker', name: '马克笔', icon: markerIcon, iconActive: markerIconActive },
  { key: 'brush', name: '毛笔', icon: brushIcon, iconActive: brushIconActive },
  { key: 'fill', name: '填充', icon: bucketIcon, iconActive: bucketIconActive },
  { key: 'lassofill', name: '套索填充', icon: lassoIcon, iconActive: lassoIconActive },
  { key: 'eraser', name: '橡皮擦', icon: eraserIcon, iconActive: eraserIconActive },
  { key: 'colorpick', name: '取色器', icon: colorPickIcon, iconActive: colorPickIconActive }
];

// 绘图模式
export type DrawMode = 'demo' | 'draw'; // 演示模式 | 绘图模式

// 颜色填充（油漆桶）：点选封闭区域，区域按当前颜色填满。
// mask 是区域掩码位图（设备像素、区域白色 alpha=255、区域外透明），与颜色解耦：
// 在同一区域再次喷涂 = 叠一层新颜色、共享同一份 mask（不复制位图），
// 撤销时逐层退回上一个颜色。渲染时按 (mask, color) 上色。
// strokeCount 记录喷涂时刻的手绘笔画数：墙（线条）没变过时才能复用旧掩码，
// 用户画了新线/撤销了线（区域可能被分割）则必须重新 flood。
export interface UserFill {
  key: string;
  seed: [number, number]; // 点击落点（图像坐标，CSS 像素）
  color: string;
  mask: HTMLCanvasElement;
  // mask 的实际分辨率倍数 = mask.width / cssW（≤ 设备 dpr，见 getFillDpr）。
  // 掩码不是全屏位图，按这个倍数把图像坐标换算到掩码像素（isPointInMask 探针用）。
  dprEff: number;
  // 区域包围盒（图像坐标，CSS 像素），拾取预筛用
  maskBBox: BBox;
  strokeCount: number; // 喷涂时的手绘笔画数（墙版本标记）
}

// 用户操作栈：笔画与填充按时间序统一入栈，撤销/清除按序弹出
export type UserAction =
  | { kind: 'stroke'; stroke: UserStroke }
  | { kind: 'fill'; fill: UserFill };

// 包围盒（图像 CSS 像素）。拾取（油漆桶改色/橡皮擦）先用它预筛：
// 落点不在盒内就跳过昂贵的探针绘制（整幅 clearRect + 画线/贴图 + 像素读回）。
export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

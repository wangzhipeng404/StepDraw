// 一笔一笔 StepDraw - 全局配置

// 基础 URL 配置
// const BASE_URL = 'http://localhost:5173/data';

const BASE_URL = 'https://wangzhipeng404.github.io/StepDraw/data';

// 播放时"正在绘制"笔画的颜色
const PLAY_STROKE_COLOR = '#ff7875';

// 播放基础速度：按素材总弧长自适应（1x 档），口径同 web 端 utils/canvas.ts 的
// adaptiveBaseSpeed。固定速度对不同素材不公平（总弧长跨 60 多倍：简笔画 16×对角线
// ~ landspace 密排线 1000×对角线）：
//   · 总弧长短（简笔画）→ 落到下限 MIN（=原 100 单位/s 手感，慢下来）
//   · 总弧长长（landspace 等）→ 到顶 MAX（=已调校的 300 单位/s，保持不变）
//   · 中间平滑过渡；倍速 0.5×~20× 在此基础速度上相乘。
// ADAPTIVE_PLAY_SECONDS 含义：未触限幅时整幅画在 1× 下画完所用的秒数。
const ADAPTIVE_PLAY_SECONDS = 60;
const MIN_BASE_PLAY_SPEED = 100;
const MAX_BASE_PLAY_SPEED = 300;
function adaptiveBaseSpeed(totalLen) {
  if (!totalLen || totalLen <= 0) return MIN_BASE_PLAY_SPEED;
  const v = totalLen / ADAPTIVE_PLAY_SECONDS;
  if (v < MIN_BASE_PLAY_SPEED) return MIN_BASE_PLAY_SPEED;
  if (v > MAX_BASE_PLAY_SPEED) return MAX_BASE_PLAY_SPEED;
  return v;
}
// 播放倍速档位（循环切换），高速档给极密线条素材兜底。与 web 端 PLAY_SPEED_STEPS 同值。
const PLAY_SPEED_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 10, 20];

// ICP 备案号（各端不同：微信小程序与抖音小程序各自备案，故放在各自 config，不写死在页面里）
const ICP_NUMBER = '粤ICP备2026189971号-1X';
// ICP 备案查询官网：点击备案号引导用户去查询（小程序不能直接打开外部网址，走复制链接）
const ICP_VERIFY_URL = 'https://beian.miit.gov.cn/';

/**
 * 当前是否运行在开发版（微信开发者工具 / 开发版小程序）。
 * 体验版（trial）、正式版（release）以及审核环境均返回 false。
 * 用于仅在开发版保留「图转涂色本」上传入口，体验版/正式版隐藏。
 * @returns {boolean}
 */
function isDevelopVersion() {
  try {
    if (typeof wx === 'undefined' || !wx.getAccountInfoSync) return false;
    const info = wx.getAccountInfoSync();
    const envVersion = info && info.miniProgram && info.miniProgram.envVersion;
    return envVersion === 'develop';
  } catch (err) {
    return false;
  }
}

/**
 * 获取分类索引地址
 * @returns {string}
 */
function getCategoryIndexUrl() {
  return `${BASE_URL}/index.json?t=${Date.now()}`; // 添加时间戳以避免缓存
}

/**
 * 获取分类列表地址
 * @param {string} categoryId - 分类 ID
 * @returns {string}
 */
function getCategoryUrl(categoryId) {
  return `${BASE_URL}/${categoryId}/index.json?t=${Date.now()}`; // 添加时间戳以避免缓存
}

/**
 * 获取图案详情地址
 * @param {string} drawingId - 图案 ID（格式：categoryId/drawingId）
 * @returns {string}
 */
function getDrawingUrl(drawingId) {
  return `${BASE_URL}/${drawingId}.json?t=${Date.now()}`; // 添加时间戳以避免缓存
}

/**
 * 获取静态资源地址
 * @param {string} path - 资源路径
 * @returns {string}
 */
function getAssetUrl(path) {
  // 确保路径以 / 开头，然后拼接
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${BASE_URL}/${normalizedPath}`;
}

module.exports = {
  BASE_URL,
  PLAY_STROKE_COLOR,
  adaptiveBaseSpeed,
  MIN_BASE_PLAY_SPEED,
  PLAY_SPEED_STEPS,
  ICP_NUMBER,
  ICP_VERIFY_URL,
  isDevelopVersion,
  getCategoryIndexUrl,
  getCategoryUrl,
  getDrawingUrl,
  getAssetUrl
};

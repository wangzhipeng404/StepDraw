// 一笔一笔 StepDraw - 全局配置

// 基础 URL 配置
// const BASE_URL = 'http://localhost:5173/data';

const BASE_URL = 'https://wangzhipeng404.github.io/StepDraw/data';

// 播放时"正在绘制"笔画的颜色
const PLAY_STROKE_COLOR = '#ff7875';

// 播放基础速度：每秒绘制的 viewBox 单位数（1x 档）。与 web 端 BASE_PLAY_PIXELS_PER_SECOND
// 保持同值（300，原 100 的 3 倍），三端节奏一致；极密线条素材（如 landspace）配高速档。
const BASE_PLAY_PIXELS_PER_SECOND = 300;
// 播放倍速档位（循环切换），高速档给极密线条素材兜底。与 web 端 PLAY_SPEED_STEPS 同值。
const PLAY_SPEED_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 10, 20];

// ICP 备案号（各端不同：微信小程序与抖音小程序各自备案，故放在各自 config，不写死在页面里）
// TODO: 换成抖音小程序自己的备案号（当前为占位，与微信端不同）
const ICP_NUMBER = '粤ICP备2026189971号-1X';
// ICP 备案查询官网：点击备案号引导用户去查询（小程序不能直接打开外部网址，走复制链接）
const ICP_VERIFY_URL = 'https://beian.miit.gov.cn/';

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
  BASE_PLAY_PIXELS_PER_SECOND,
  PLAY_SPEED_STEPS,
  ICP_NUMBER,
  ICP_VERIFY_URL,
  getCategoryIndexUrl,
  getCategoryUrl,
  getDrawingUrl,
  getAssetUrl
};

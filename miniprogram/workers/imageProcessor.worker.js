// 一笔一笔 StepDraw - 图片转换 Worker（微信 / 抖音通用，无平台 API 依赖）
//
// 收到 RGBA 像素后先做模式检测：
//   - 线稿/铅笔草图（彩色像素极少）→ utils/imageProcessor.js（Canny 线条管线）
//   - 彩色插画 / 照片             → utils/imageProcessor.core.js（fill 色块管线）
// 计算全部在此 Worker 线程执行，页面主线程不被阻塞（页面先显示 loading）。
//
// 页面侧：const w = wx.createWorker('workers/imageProcessor.worker.js')
//         w.postMessage({ data, width, height })，data 为 RGBA 的 ArrayBuffer
//         w.onMessage(({ type, result, message }) => ...)

const { convertImageData, detectLineArt, downscaleRgba } = require('../utils/imageProcessor.core');
const { processLineArt } = require('../utils/imageProcessor');

// 线稿管线沿用旧实现的工作分辨率（最大边 600），过大会明显变慢
const LINEART_MAX_SIZE = 600;

function run(data, width, height) {
  const rgba = new Uint8ClampedArray(data);

  // 线稿分流：彩色像素占比极低时走 Canny 线条管线（效果与旧版一致）
  if (detectLineArt(rgba, width, height)) {
    const small = downscaleRgba(rgba, width, height, LINEART_MAX_SIZE);
    const art = processLineArt(small.data, small.width, small.height);
    // 线稿没抽出线条时（例如整张浅灰噪点），回退到 fill 管线
    if (art.steps.some(function (s) { return s.strokes.length > 0; })) {
      return { viewBox: art.viewBox, steps: art.steps, difficulty: 1 };
    }
  }

  return convertImageData(rgba, width, height);
}

onMessage(function (event) {
  const data = event && (event.data || event);
  try {
    const result = run(data.data, data.width, data.height);
    postMessage({ type: 'success', result: result });
  } catch (error) {
    postMessage({ type: 'error', message: (error && error.message) || '转换失败' });
  }
});

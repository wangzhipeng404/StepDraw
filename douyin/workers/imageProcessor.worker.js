// 一笔一笔 StepDraw - 图片转换 Worker（微信 / 抖音通用，无平台 API 依赖）
//
// 收到 RGBA 像素后先做模式检测：
//   - 线稿/铅笔草图（彩色像素极少）→ ./imageProcessor.lineart.js（Canny 线条管线）
//   - 彩色插画 / 照片             → ./imageProcessor.core.js（fill 色块管线）
// 计算全部在此 Worker 线程执行，页面主线程不被阻塞（页面先显示 loading）。
//
// 页面侧：const w = wx.createWorker('workers/imageProcessor.worker.js')
//         w.postMessage({ data, width, height })，data 为 RGBA 的 Uint8ClampedArray
//         （或 ArrayBuffer）；run() 里用 new Uint8ClampedArray(data) 统一拷贝构造。
//         w.onMessage(({ type, result, message }) => ...)
//
// ★ 目录规则（微信小程序 Worker 沙箱）★
//   Worker 是独立沙箱，require 只能引用 workers 目录内部（及子目录）的文件。
//   所以本文件用到的两个管线 core / lineart 都放在 workers 内、用 './' 相对路径引用，
//   不能 require 到 ../utils 之类的目录外文件（那样沙箱里加载不到）。
//   app.json 必须声明 "workers": "workers"；且项目配置必须关闭“过滤无依赖文件”
//   （ignoreDevUnusedFiles / ignoreUploadUnusedFiles），否则本文件会被裁掉，
//   运行时 createWorker 报 does not exists。
//
// 本文件只运行在 worker 线程：消息 API 用全局 worker 对象（主线程侧实例的对端，
// 即 worker.onMessage / worker.postMessage）。顶层带 typeof 判断，非 worker 环境
// （如被主线程意外加载）不会注册监听，也无副作用。

const { convertImageData, detectLineArt, downscaleRgba } = require('./imageProcessor.core');
const { processLineArt } = require('./imageProcessor.lineart');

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

if (typeof worker !== 'undefined' && worker && typeof worker.onMessage === 'function') {
  worker.onMessage(function (event) {
    const data = event && (event.data || event);
    try {
      const result = run(data.data, data.width, data.height);
      worker.postMessage({ type: 'success', result: result });
    } catch (error) {
      worker.postMessage({ type: 'error', message: (error && error.message) || '转换失败' });
    }
  });
}

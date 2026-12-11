// 一笔一笔 StepDraw - 图片转换主线程兜底（utils 侧）
//
// ★ 为什么要再复制一份（与 workers/imageProcessor.worker.js 的 run 保持一致）★
//   小程序里 workers 目录的代码被单独打包给 worker 线程，外部不能 require
//   workers 目录内的 js（沙箱隔离）。utils 只能 require 到 utils 目录内部，
//   所以这里把同样的分流逻辑复制一份供主线程兜底使用（createWorker 不可用或
//   报错时，utils/imageConvert.js 走这里同步计算）。修改管线分流时需同步两份。

const { convertImageData, detectLineArt, downscaleRgba } = require('./imageProcessor.core');
const { processLineArt } = require('./imageProcessor.lineart');

// 线稿管线的工作分辨率（最大边 600），过大会明显变慢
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

module.exports = { run: run };

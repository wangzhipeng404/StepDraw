// 一笔一笔 StepDraw - 图片转换入口（页面侧）
//
// 把 RGBA 像素交给 worker 做模式检测 + 转换（线稿走 Canny、彩色/照片走 fill 色块管线），
// 计算在 worker 线程执行，不阻塞页面。老基础库不支持 worker（wx.createWorker 缺失）时
// 自动回退主线程同步计算（逻辑与 worker 内完全一致，只是不占独立线程）。
//
// convertImage(data, width, height) -> Promise<{viewBox, steps, difficulty}>
//   data: ArrayBuffer（RGBA，长度 = width*height*4）
//   失败时 reject，message 可能是 'no-regions'。

const core = require('./imageProcessor.core');
const lineart = require('./imageProcessor');

const LINEART_MAX_SIZE = 600; // 线稿管线工作分辨率（过大会明显变慢）
const TIMEOUT_MS = 60000;

// 与 worker 内 run() 同构：先线稿检测分流，失败回退 fill
function runInline(data, width, height) {
  const rgba = new Uint8ClampedArray(data);
  if (core.detectLineArt(rgba, width, height)) {
    const small = core.downscaleRgba(rgba, width, height, LINEART_MAX_SIZE);
    const art = lineart.processLineArt(small.data, small.width, small.height);
    if (art.steps.some(function (s) { return s.strokes.length > 0; })) {
      return { viewBox: art.viewBox, steps: art.steps, difficulty: 1 };
    }
  }
  return core.convertImageData(rgba, width, height);
}

function createWorker() {
  // 微信端全局是 wx，抖音端全局是 tt；两者都提供 createWorker
  const api = (typeof wx !== 'undefined' && wx.createWorker) ? wx
    : (typeof tt !== 'undefined' && tt.createWorker) ? tt : null;
  if (!api) return null;
  try {
    return api.createWorker('workers/imageProcessor.worker.js');
  } catch (e) {
    return null;
  }
}

/**
 * 把 RGBA 像素转成 Drawing 的 viewBox + steps + difficulty。
 * @param {ArrayBuffer} data RGBA 像素
 * @param {number} width 像素宽
 * @param {number} height 像素高
 * @returns {Promise<{viewBox:[number,number,number,number], steps:Array, difficulty:number}>}
 */
function convertImage(data, width, height) {
  return new Promise(function (resolve, reject) {
    const worker = createWorker();

    // 老基础库不支持 worker：主线程兜底（下一宏任务执行，先让 loading 上屏）
    if (!worker) {
      setTimeout(function () {
        try { resolve(runInline(data, width, height)); }
        catch (e) { reject(e); }
      }, 0);
      return;
    }

    let done = false;
    const finish = function (fn) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { worker.terminate && worker.terminate(); } catch (e) { /* 忽略 */ }
      fn();
    };
    const timer = setTimeout(function () {
      // 超时：回退主线程（worker 可能卡住/未就绪）
      finish(function () {
        try { resolve(runInline(data, width, height)); }
        catch (e) { reject(e); }
      });
    }, TIMEOUT_MS);

    worker.onMessage(function (res) {
      if (res && res.type === 'success') finish(function () { resolve(res.result); });
      else if (res && res.type === 'error') finish(function () { reject(new Error(res.message || '转换失败')); });
    });

    // postMessage 走结构化克隆（拷贝），原 ArrayBuffer 仍可供超时回退使用
    worker.postMessage({ data: data, width: width, height: height });
  });
}

module.exports = { convertImage: convertImage };

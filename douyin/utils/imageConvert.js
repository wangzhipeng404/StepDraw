// 一笔一笔 StepDraw - 图片转换入口（页面侧）
//
// 把 RGBA 像素交给 worker 做模式检测 + 转换（线稿走 Canny、彩色/照片走 fill 色块管线），
// 计算在 worker 线程执行，不阻塞页面。老基础库不支持 worker（wx.createWorker 缺失）或
// createWorker 报错时，自动回退主线程同步计算（复用 worker 模块里的 run，逻辑完全一致）。
//
// convertImage(data, width, height) -> Promise<{viewBox, steps, difficulty}>
//   data: ArrayBuffer（RGBA，长度 = width*height*4）
//   失败时 reject，message 可能是 'no-regions'。

// 显式 require worker 文件：它平时只被 wx.createWorker 的字符串路径动态加载，不在
// require 依赖图里；开发者工具开"忽略开发时未使用文件"(ignoreDevUnusedFiles)时会被
// 误判为"未使用"裁掉，导致 createWorker 报 "Worker does not exists"。这里 require 一次
// 即把它（连同它依赖的 core / 线稿管线）纳入依赖图确保打包保留。主线程 require 无副作用
// （worker 文件内 onMessage 注册带 typeof 判断），且主线程兜底直接复用它的 run。
const { run } = require('../workers/imageProcessor.worker');

const TIMEOUT_MS = 60000;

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

    // 不支持 worker（或 createWorker 失败）：主线程兜底（下一宏任务执行，先让 loading 上屏）
    if (!worker) {
      setTimeout(function () {
        try { resolve(run(data, width, height)); }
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
        try { resolve(run(data, width, height)); }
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

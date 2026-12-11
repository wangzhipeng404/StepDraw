// 一笔一笔 StepDraw - 图片转换入口（页面侧）
//
// 把 RGBA 像素交给 worker 做模式检测 + 转换（线稿走 Canny、彩色/照片走 fill 色块管线），
// 计算在 worker 线程执行，不阻塞页面。
//
// convertImage(data, width, height) -> Promise<{viewBox, steps, difficulty}>
//   data: ArrayBuffer（RGBA，长度 = width*height*4）
//   失败时 reject（worker 创建失败 / 转换出错 / 超时）。
//
// ★ 打包注意 ★
//   worker 入口只被 createWorker 的字符串路径动态加载，不在 require 依赖图里。
//   开发者工具默认开启“过滤无依赖文件”（ignoreDevUnusedFiles / ignoreUploadUnusedFiles），
//   会把 workers/ 下的文件裁掉，导致 createWorker 报 "Worker ... does not exists"。
//   因此项目配置里必须关闭这两个开关（见 project.private.config.json / project.config.json）。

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
    if (!worker) {
      reject(new Error('Worker 不可用，请升级客户端'));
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
      finish(function () { reject(new Error('图片转换超时，请重试')); });
    }, TIMEOUT_MS);

    worker.onMessage(function (res) {
      if (res && res.type === 'success') finish(function () { resolve(res.result); });
      else if (res && res.type === 'error') finish(function () { reject(new Error(res.message || '图片转换失败')); });
    });

    worker.postMessage({ data: data, width: width, height: height });
  });
}

module.exports = { convertImage: convertImage };

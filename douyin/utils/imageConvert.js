// 一笔一笔 StepDraw - 图片转换入口（页面侧）
//
// 首选把 RGBA 像素交给 worker（workers/imageProcessor.worker.js）做模式检测 + 转换
// （线稿走 Canny、彩色/照片走 fill 色块管线），计算在 worker 线程执行，不阻塞页面。
//
// 回退策略：worker 创建失败、postMessage 抛错、超时或返回 error 时，回退主线程
// 同步计算（utils/imageProcessor.workerRun.js 与 worker 入口里的 run 是同一份分流
// 逻辑——小程序沙箱不允许 utils 直接 require workers 目录内的 js，故复制一份，改动
// 需同步）。且一旦 worker 失败过一次，本会话内后续转换直接走主线程：
// 某些基础库下 worker 的 postMessage 传不了像素（worker 收到空/白 buffer），
// 反复白跑浪费 CPU 还会刷报错，标记不可用后跳过最稳；基础库修复后重进页面即重置。
//
// convertImage(data, width, height) -> Promise<{viewBox, steps, difficulty}>
//   data: RGBA 的 Uint8ClampedArray（或 ArrayBuffer），长度 = width*height*4
//   失败时 reject（worker 与主线程都失败时才到这里）。
//
// ★ 打包提示 ★ worker 入口只被 createWorker 的字符串路径动态加载，开发者工具开
//   “过滤无依赖文件”（ignoreDevUnusedFiles / ignoreUploadUnusedFiles）时可能把它
//   裁掉导致 createWorker 报 does not exists。项目配置已关闭这两个开关；即使个别
//   环境仍不打包 worker，上面的主线程兜底也能保证功能可用。

const { run } = require('./imageProcessor.workerRun');

const TIMEOUT_MS = 60000;

// 本会话内 worker 是否已被判定不可用（首次失败后置 true，后续直接主线程）
let workerBroken = false;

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
 * @param {Uint8ClampedArray|ArrayBuffer} data RGBA 像素
 * @param {number} width 像素宽
 * @param {number} height 像素高
 * @returns {Promise<{viewBox:[number,number,number,number], steps:Array, difficulty:number}>}
 */
function convertImage(data, width, height) {
  return new Promise(function (resolve, reject) {
    // 主线程兜底（下一宏任务执行，先让 loading 上屏，再同步算）
    const runMain = function () {
      setTimeout(function () {
        try { resolve(run(data, width, height)); }
        catch (e) { reject(e); }
      }, 0);
    };

    if (workerBroken) { runMain(); return; }
    const worker = createWorker();
    if (!worker) { runMain(); return; }

    let done = false;
    const finish = function (fn) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { worker.terminate && worker.terminate(); } catch (e) { /* 忽略 */ }
      fn();
    };
    const timer = setTimeout(function () {
      // 超时：worker 可能卡住/未就绪，标记不可用并回退主线程
      workerBroken = true;
      finish(runMain);
    }, TIMEOUT_MS);

    worker.onMessage(function (res) {
      if (res && res.type === 'success') {
        finish(function () { resolve(res.result); });
      } else if (res && res.type === 'error') {
        // worker 端失败（含像素传输异常，如 worker 收到空/白 buffer）：
        // 标记不可用，用主线程手里的原始数据重算兜底。
        workerBroken = true;
        finish(runMain);
      }
    });

    try {
      worker.postMessage({ data: data, width: width, height: height });
    } catch (e) {
      workerBroken = true;
      finish(runMain);
    }
  });
}

module.exports = { convertImage: convertImage };

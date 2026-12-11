// 一笔一笔 StepDraw - 图片转换入口（页面侧）
//
// 首选把 RGBA 像素交给 worker（workers/imageProcessor.worker.js）做模式检测 + 转换
// （线稿走 Canny、彩色/照片走 fill 色块管线），计算在 worker 线程执行，不阻塞页面。
//
// worker 创建失败（createWorker 报错，如开发者工具未把 worker 文件打进去）或
// 60s 未返回结果时，自动回退主线程同步计算：utils/imageProcessor.workerRun.js
// 与 worker 入口里的 run 是同一份分流逻辑（小程序沙箱不允许 utils 直接 require
// workers 目录内的 js，故复制一份，改动需同步）。
//
// convertImage(data, width, height) -> Promise<{viewBox, steps, difficulty}>
//   data: ArrayBuffer（RGBA，长度 = width*height*4）
//   失败时 reject（两种管线都失败时才到这里）。
//
// ★ 打包提示 ★ worker 入口只被 createWorker 的字符串路径动态加载，开发者工具开
//   “过滤无依赖文件”（ignoreDevUnusedFiles / ignoreUploadUnusedFiles）时可能把它
//   裁掉导致 createWorker 报 does not exists。项目配置已关闭这两个开关；即使个别
//   环境仍不打包 worker，下面的主线程兜底也能保证功能可用。

const { run } = require('./imageProcessor.workerRun');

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

    // worker 不可用：下一宏任务里主线程计算（先让 loading 上屏，再同步算）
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
      // 超时：worker 可能卡住/未就绪，回退主线程
      finish(function () {
        try { resolve(run(data, width, height)); }
        catch (e) { reject(e); }
      });
    }, TIMEOUT_MS);

    worker.onMessage(function (res) {
      if (res && res.type === 'success') {
        finish(function () { resolve(res.result); });
      } else if (res && res.type === 'error') {
        // worker 计算失败：worker 收到的像素可能与主线程不一致（如 postMessage
        // 传输后底层 buffer 被复用/清零），此时用主线程手里的原始数据重算兜底。
        // res.message 含 worker 端 recv 像素统计，便于对比诊断。
        console.error('[图转诊断] worker 失败回退主线程:', res.message);
        finish(function () {
          try { resolve(run(data, width, height)); }
          catch (e) { reject(e); }
        });
      }
    });

    // postMessage 走结构化克隆（拷贝），原 data 仍可供超时/失败回退使用
    worker.postMessage({ data: data, width: width, height: height });
  });
}

module.exports = { convertImage: convertImage };

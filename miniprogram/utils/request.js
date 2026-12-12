// 一笔一笔 StepDraw - 小程序统一请求封装
// 失败自动重试，最多 MAX_RETRY 次；重试间隔 500ms 起步，每次 +500ms。
// 非 2xx 状态码同样按失败处理（避免 404 被当成功渲染空列表）。
// 用法：const { request } = require('../utils/request'); const data = await request(url, { header })

const MAX_RETRY = 5;
const DEFAULT_TIMEOUT = 15000;
const BASE_DELAY = 500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isHttpSuccess(res) {
  const status = res.statusCode;
  return typeof status === 'number' && status >= 200 && status < 300;
}

// request(url, options) -> Promise<res.data>
// options 直接透传给 wx.request（method / header / data / timeout 等），无需手写 success/fail
function request(url, options = {}) {
  const { method = 'GET', header, data, timeout = DEFAULT_TIMEOUT } = options;
  let attempt = 0;

  return new Promise((resolve, reject) => {
    function doOnce() {
      attempt += 1;
      wx.request({
        url,
        method,
        header,
        data,
        timeout,
        success: (res) => {
          if (isHttpSuccess(res)) {
            resolve(res.data);
          } else if (attempt < MAX_RETRY) {
            console.warn(`request: 第 ${attempt}/${MAX_RETRY} 次失败 (HTTP ${res.statusCode})，${BASE_DELAY * attempt}ms 后重试`);
            sleep(BASE_DELAY * attempt).then(doOnce);
          } else {
            reject({ errMsg: `request:fail status ${res.statusCode}`, statusCode: res.statusCode, data: res.data });
          }
        },
        fail: (err) => {
          if (attempt < MAX_RETRY) {
            console.warn(`request: 第 ${attempt}/${MAX_RETRY} 次失败 (${(err && err.errMsg) || 'unknown'})，${BASE_DELAY * attempt}ms 后重试`);
            sleep(BASE_DELAY * attempt).then(doOnce);
          } else {
            reject(err);
          }
        }
      });
    }
    doOnce();
  });
}

module.exports = { request, MAX_RETRY };

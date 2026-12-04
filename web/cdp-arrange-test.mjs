// StepDraw 步骤排序页 CDP 实测脚本（驱动系统 Chrome headless，无第三方依赖）
// 用法：npm run dev 起 5174 后，node web/cdp-arrange-test.mjs [port]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const DEBUG_PORT = 9335;
const APP_PORT = process.argv[2] ? Number(process.argv[2]) : 5174;
const ROOT = path.join(os.tmpdir(), 'stepdraw-cdp-test2');
const PROFILE = ROOT + '/chrome-profile';
const DOWNLOADS = ROOT + '/downloads';
const SHOTS = ROOT + '/shots';
for (const d of [PROFILE, DOWNLOADS, SHOTS]) fs.mkdirSync(d, { recursive: true });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function httpRequest(method, p, body) {
  return new Promise((res, rej) => {
    const req = http.request({ host: '127.0.0.1', port: DEBUG_PORT, path: p, method }, r => {
      let b = '';
      r.on('data', c => b += c);
      r.on('end', () => res({ status: r.statusCode, body: b }));
    });
    req.on('error', rej);
    if (body) req.write(body);
    req.end();
  });
}

class Tab {
  constructor(wsUrl) {
    this.seq = 0;
    this.pending = new Map();
    this.ws = new WebSocket(wsUrl);
    this.ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      }
    };
  }
  opened() { return new Promise(r => { this.ws.onopen = r; this.ws.onerror = () => r(); }); }
  send(method, params = {}) {
    return new Promise((res, rej) => {
      const id = ++this.seq;
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); rej(new Error('CDP timeout: ' + method)); }
      }, 30000);
    });
  }
  eval(expr) {
    return this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }).then(r => {
      if (r.exceptionDetails) {
        throw new Error('eval exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      }
      return r.result.value;
    });
  }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(`${SHOTS}/${name}.png`, Buffer.from(r.data, 'base64'));
    console.log(`  [shot] ${name}.png`);
  }
  async centerOf(expr) {
    const r = await this.eval(`(() => {
      const el = ${expr};
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2),
               top: Math.round(b.top), left: Math.round(b.left), right: Math.round(b.right), bottom: Math.round(b.bottom) };
    })()`);
    if (!r) throw new Error('element not found: ' + expr);
    return r;
  }
  mouse(type, x, y, extra = {}) { return this.send('Input.dispatchMouseEvent', { type, x, y, ...extra }); }
  async clickAt(x, y) {
    await this.mouse('mouseMoved', x, y);
    await sleep(60);
    await this.mouse('mousePressed', x, y, { button: 'left', clickCount: 1 });
    await sleep(40);
    await this.mouse('mouseReleased', x, y, { button: 'left', clickCount: 1 });
  }
  async drag(x1, y1, x2, y2, steps = 8) {
    await this.mouse('mousePressed', x1, y1, { button: 'left', clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      await this.mouse('mouseMoved', Math.round(x1 + (x2 - x1) * i / steps), Math.round(y1 + (y2 - y1) * i / steps), { button: 'left' });
      await sleep(30);
    }
    await this.mouse('mouseReleased', x2, y2, { button: 'left', clickCount: 1 });
  }
  touch(type, points) { return this.send('Input.dispatchTouchEvent', { type, touchPoints: points }); }
  async navigate(url) {
    await this.send('Page.enable');
    await this.eval(`window.location.href = ${JSON.stringify(url)}`);
    await sleep(800);
  }
}

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else { console.log(`  FAIL  ${name}  ${detail}`); failures++; }
}

async function waitFor(fn, desc, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    let v = null;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    await sleep(200);
  }
  throw new Error('wait timeout: ' + desc);
}

fs.rmSync(PROFILE, { recursive: true, force: true });
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${PROFILE}`,
  '--window-size=1600,900', '--no-first-run', '--no-default-browser-check', 'about:blank'
], { stdio: 'ignore' });

try {
  await waitFor(() => httpRequest('GET', '/json/version').then(r => (r.status === 200 ? r : null)), 'chrome debug port');
  console.log('Chrome CDP ready');

  const ver = JSON.parse((await httpRequest('GET', '/json/version')).body);
  const brow = new Tab(ver.webSocketDebuggerUrl);
  await brow.opened();
  await brow.send('Browser.setDownloadBehavior', {
    behavior: 'allow', downloadPath: DOWNLOADS.replace(/\\/g, '/'), eventsEnabled: true
  });

  const newTab = await httpRequest('PUT', '/json/new?about:blank');
  const page = new Tab(JSON.parse(newTab.body).webSocketDebuggerUrl);
  await page.opened();
  await page.send('Page.enable');
  await page.send('Runtime.enable');

  // 注意：vite 默认绑定 ::1（IPv6 loopback），必须用 localhost（Chrome 会解析到 IPv6），
  // 用 127.0.0.1 会 ERR_CONNECTION_REFUSED
  const BASE = `http://localhost:${APP_PORT}/`;
  await page.navigate(BASE + '#/arrange/tuberlin/apple/apple_321');
  await waitFor(() => page.eval(`!!document.querySelector('.arrange-canvas')`), 'arrange page canvas');
  await waitFor(() => page.eval(`!!document.querySelector('.arrange-panel .arrange-items .step-item')`), 'step items');
  await sleep(600);
  await page.shot('01-initial');
  console.log('\n=== 初始状态（5 步全在未排序） ===');
  const sortedCount = () => page.eval(`document.querySelectorAll('.arrange-box')[0].querySelectorAll('.step-item').length`);
  const unsortedCount = () => page.eval(`document.querySelectorAll('.arrange-box')[1].querySelectorAll('.step-item').length`);
  check('未排序=5', await unsortedCount() === 5, `got ${await unsortedCount()}`);
  check('已排序=0', await sortedCount() === 0, `got ${await sortedCount()}`);

  const canvasHasInk = await page.eval(`(() => {
    const cv = document.querySelector('.arrange-canvas');
    const ctx = cv.getContext('2d');
    // 全画布扫描（图案可能居中、中心可能是封闭形状内部空白，小窗口采样会漏）
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) return true;
    return false;
  })()`);
  check('画布有轮廓内容', canvasHasInk === true);

  console.log('\n=== 点击未排序项 = 只预览（不移入） ===');
  const firstUnsorted = await page.centerOf(`document.querySelectorAll('.arrange-box')[1].querySelectorAll('.step-item')[0]`);
  await page.clickAt(firstUnsorted.x, firstUnsorted.y);
  await sleep(300);
  check('点击行不移入：已排序=0', await sortedCount() === 0, `got ${await sortedCount()}`);
  check('点击行不移入：未排序=5', await unsortedCount() === 5, `got ${await unsortedCount()}`);

  console.log('\n=== 点 ＋ 移入已排序 ===');
  const addBtn = await page.centerOf(`document.querySelectorAll('.arrange-box')[1].querySelectorAll('.step-item .step-op-btn.add')[0]`);
  await page.clickAt(addBtn.x, addBtn.y);
  await sleep(300);
  check('已排序=1', await sortedCount() === 1, `got ${await sortedCount()}`);
  check('未排序=4', await unsortedCount() === 4, `got ${await unsortedCount()}`);
  await page.shot('02-after-click-add');

  console.log('\n=== 点击项 = 画布红色高亮（再点取消），悬停 = 临时高亮 ===');
  const u1 = await page.centerOf(`document.querySelectorAll('.arrange-box')[1].querySelectorAll('.step-item')[0]`);
  const countRed = () => page.eval(`(() => {
    const cv = document.querySelector('.arrange-canvas');
    const ctx = cv.getContext('2d');
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let red = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] > 200 && d[i + 1] < 120 && d[i + 2] < 120 && d[i + 3] > 120) red++;
    }
    return red;
  })()`);
  await page.clickAt(u1.x, u1.y);
  await sleep(300);
  const redClick = await countRed();
  check('点击项画布出现红色高亮', redClick > 50, `red px=${redClick}`);
  // 再点一次取消选中。注意：鼠标仍停在项上，hover 会保持红色（hl = selected ?? hovered），
  // 所以先移开鼠标，单独验证"取消选中后无高亮"
  await page.clickAt(u1.x, u1.y); // 再点一次 = 取消选中
  await page.mouse('mouseMoved', 10, 10); // 移开到非步骤项区域
  await sleep(300);
  const redToggleOff = await countRed();
  check('取消选中且鼠标移开后红色消失', redToggleOff <= 50, `red px=${redToggleOff}`);
  // 悬停 = 临时高亮（鼠标停在项上、未选中）
  await page.mouse('mouseMoved', u1.x, u1.y);
  await sleep(400);
  const redHover = await countRed();
  check('悬停画布出现红色高亮', redHover > 50, `red px=${redHover}`);
  await page.shot('03-hover-highlight');

  console.log('\n=== 圈选整个图案 -> 剩余 4 步按原顺序移入 ===');
  const cvBox = await page.centerOf(`document.querySelector('.arrange-canvas')`);
  await page.drag(cvBox.left + 60, cvBox.top + 60, cvBox.right - 60, cvBox.bottom - 60, 10);
  await sleep(400);
  check('已排序=5', await sortedCount() === 5, `got ${await sortedCount()}`);
  check('未排序=0', await unsortedCount() === 0, `got ${await unsortedCount()}`);
  const order = await page.eval(`Array.from(document.querySelectorAll('.arrange-box')[0].querySelectorAll('.step-item .step-label')).map(e => e.textContent)`);
  console.log('  已排序顺序:', JSON.stringify(order));
  check('顺序为 原1..原5（圈选按原顺序追加）',
    JSON.stringify(order) === JSON.stringify(['原1步', '原2步', '原3步', '原4步', '原5步']),
    JSON.stringify(order));
  await page.shot('04-after-lasso');

  console.log('\n=== 移除已排序首项 -> 回到未排序 ===');
  const firstRemove = await page.centerOf(`document.querySelectorAll('.arrange-box')[0].querySelectorAll('.step-item .step-op-btn.remove')[0]`);
  await page.clickAt(firstRemove.x, firstRemove.y);
  await sleep(300);
  check('已排序=4', await sortedCount() === 4, `got ${await sortedCount()}`);
  check('未排序=1', await unsortedCount() === 1, `got ${await unsortedCount()}`);
  await page.shot('05-after-remove');

  console.log('\n=== 微调：把位置0 下移一位 ===');
  const downBtn = await page.centerOf(`document.querySelectorAll('.arrange-box')[0].querySelectorAll('.step-item')[0].querySelector('.step-op-btn[title="下移"]')`);
  await page.clickAt(downBtn.x, downBtn.y);
  await sleep(300);
  const order2 = await page.eval(`Array.from(document.querySelectorAll('.arrange-box')[0].querySelectorAll('.step-item .step-label')).map(e => e.textContent)`);
  // 当前 sorted=[原2,原3,原4,原5]（原下标 [1,2,3,4]），把位置0 下移一位 -> [原3,原2,原4,原5]
  check('下移后顺序为 原3,原2,原4,原5', JSON.stringify(order2) === JSON.stringify(['原3步', '原2步', '原4步', '原5步']), JSON.stringify(order2));
  await page.shot('06-after-movedown');

  console.log('\n=== 按新顺序播放（▶ 按导出顺序：已排序+未排序 逐步在画布上生长） ===');
  const playBtnSel = `document.querySelector('.arrange-play-btn')`;
  check('播放按钮存在', await page.eval(`!!${playBtnSel}`));
  const statusText = () => page.eval(`(() => { const e = document.querySelector('.arrange-play-status'); return e ? e.textContent : ''; })()`);
  const clickCenterOf = async (sel) => { const b = await page.centerOf(sel); await page.clickAt(b.x, b.y); };
  // 当前播放序列 = 已排序[原3,原2,原4,原5] + 未排序[原1] = 5 步，总长≈795px，2x≈4s 播完
  await clickCenterOf(`document.querySelector('.arrange-play-ctrls .arrange-mini-btn[title="切换倍速"]')`);
  await sleep(200);
  await clickCenterOf(playBtnSel); // 开始播放
  await sleep(1500); // 2x 下应已到第 2 步左右
  const midStatus = await statusText();
  check('播放中状态形如 第 N/5 步', /第 \d\/5 步/.test(midStatus), midStatus);
  const playingItems = await page.eval(`document.querySelectorAll('.step-item.playing').length`);
  check('列表恰有 1 项标为"正在播放"', playingItems === 1, `playing=${playingItems}`);
  await page.shot('07-playing-mid');
  // 等播完
  const doneOk = await waitFor(async () => (await statusText()).includes('已播完'), 'playback done', 15000).catch(() => null);
  check('播放完成：状态 已播完 5/5', !!doneOk, 'status=' + (await statusText()));
  check('播完后按钮显示"重播"', (await page.eval(`document.querySelector('.arrange-play-btn').textContent`)).includes('重播'));
  await page.shot('08-playing-done');
  // 重置
  await clickCenterOf(`document.querySelector('.arrange-play-ctrls .arrange-mini-btn[title="回到开头"]')`);
  await sleep(200);
  check('重置后状态回到"未播放"', (await statusText()) === '未播放', await statusText());

  console.log('\n=== 导出排序 JSON（完整图案，步骤重排+重新编号） ===');
  // headless 的 OS 下载会在传输完成后被 canceled（无头环境不写磁盘的已知怪癖，
  // 真实浏览器不受影响）。所以不走 OS 下载，直接在页面 hook URL.createObjectURL
  // 捕获 exportJson() 构造出的 Blob 并读回内容校验（仍走真实的 exportJson 代码路径）。
  await page.eval(`(() => {
    const orig = URL.createObjectURL;
    window.__capturedBlob = null;
    URL.createObjectURL = (blob) => { window.__capturedBlob = blob; return orig.call(URL, blob); };
    return 'hooked';
  })()`);
  const exportBtn = await page.centerOf(`document.querySelector('.arrange-export-btn')`);
  await page.clickAt(exportBtn.x, exportBtn.y);
  await sleep(500);
  const exportedText = await waitFor(async () => {
    const b = await page.eval('window.__capturedBlob');
    if (!b) return null;
    return page.eval(`new Promise((res) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result));
      fr.onerror = () => res(null);
      fr.readAsText(window.__capturedBlob);
    })`);
  }, 'exported blob text', 8000);
  if (!exportedText) { check('导出捕获到 Blob', false, 'no blob captured'); }
  else {
    const exported = JSON.parse(exportedText);
    const original = JSON.parse(fs.readFileSync(path.resolve('public/data/tuberlin/apple/apple_321.json'), 'utf-8'));
    check('导出捕获到 Blob', true);
    check('导出文件 steps 数量一致', exported.steps.length === original.steps.length, `${exported.steps.length} vs ${original.steps.length}`);
    check('viewBox 保留', JSON.stringify(exported.viewBox) === JSON.stringify(original.viewBox));
    check('id 重新编号 1..n', JSON.stringify(exported.steps.map(s => s.id)) === JSON.stringify(exported.steps.map((_, i) => i + 1)));
    // 期望顺序：已排序 [2,1,3,4]（原下标，移除0并把位置0下移后）+ 未排序 [0]
    let orderOk = true;
    const expectOrder = [2, 1, 3, 4, 0];
    for (let i = 0; i < expectOrder.length; i++) {
      const a = exported.steps[i], b = original.steps[expectOrder[i]];
      if (JSON.stringify(a.strokes) !== JSON.stringify(b.strokes)) { orderOk = false; break; }
    }
    check('步骤顺序 = 已排序+剩余（[原3,原2,原4,原5,原1]）', orderOk, JSON.stringify(exported.steps.map(s => s.id)));
    check('可被现有导入格式识别（viewBox+steps 齐全）', Array.isArray(exported.steps) && Array.isArray(exported.viewBox) && exported.steps.every(s => Array.isArray(s.strokes) && typeof s.tip === 'string'));
  }
  await page.shot('07-final');

  // ---------- 长按入口（模拟移动端竖屏） ----------
  console.log('\n=== 长按入口（竖屏 420x860，图案列表长按 600ms） ===');
  const newTab2 = await httpRequest('PUT', '/json/new?about:blank');
  const m = new Tab(JSON.parse(newTab2.body).webSocketDebuggerUrl);
  await m.opened();
  await m.send('Page.enable');
  await m.send('Runtime.enable');
  await m.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 860, deviceScaleFactor: 1, mobile: true });
  await m.navigate(BASE + '#/category/tuberlin/apple');
  await waitFor(() => m.eval(`!!document.querySelector('.drawing-card')`), 'category cards');
  await sleep(400);
  const card = await m.centerOf(`document.querySelector('.drawing-card')`);
  await m.touch('touchStart', [{ x: card.x, y: card.y, id: 1 }]);
  await sleep(700);
  await m.touch('touchEnd', []);
  const landed = await waitFor(() => m.eval(`location.hash.includes('/arrange/') ? location.hash : null`), 'long-press navigate', 4000).catch(() => null);
  check('长按 600ms 进入排序页', !!landed, 'hash=' + (await m.eval('location.hash')));
  if (landed) {
    await waitFor(() => m.eval(`!!document.querySelector('.arrange-canvas')`), 'mobile arrange canvas');
    await m.shot('08-mobile-longpress-arrange');
  }
  await m.navigate(BASE + '#/category/tuberlin/apple');
  await waitFor(() => m.eval(`!!document.querySelector('.drawing-card')`), 'category cards again');
  await sleep(300);
  const card2 = await m.centerOf(`document.querySelector('.drawing-card')`);
  await m.touch('touchStart', [{ x: card2.x, y: card2.y, id: 1 }]);
  await sleep(200);
  await m.touch('touchEnd', []);
  await sleep(700);
  const shortHash = await m.eval('location.hash');
  check('短按 200ms 不进入排序页（走详情）', !shortHash.includes('/arrange/'), `hash=${shortHash}`);
} catch (err) {
  console.error('\n脚本异常:', err);
  failures++;
} finally {
  chrome.kill('SIGKILL');
}

console.log(failures === 0 ? '\n全部通过 ✓' : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);

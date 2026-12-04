// 诊断：步骤排序页导出 JSON 下载（headless Chrome CDP）
// 用法：node cdp-export-diag.mjs [appPort]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const DEBUG_PORT = 9334;
const APP_PORT = process.argv[2] ? Number(process.argv[2]) : 5174;
const DL = 'C:/Users/epro/AppData/Local/Temp/dl-test';
const PROFILE = 'C:/Users/epro/AppData/Local/Temp/sdt3-profile';
fs.rmSync(DL, { recursive: true, force: true });
fs.mkdirSync(DL, { recursive: true });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function req(method, p) {
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: DEBUG_PORT, path: p, method }, x => {
      let b = '';
      x.on('data', c => b += c);
      x.on('end', () => res({ status: x.statusCode, body: b }));
    });
    r.on('error', rej);
    r.end();
  });
}

fs.rmSync(PROFILE, { recursive: true, force: true });
const ch = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${PROFILE}`,
  '--window-size=1600,900', '--no-first-run', 'about:blank'
], { stdio: 'ignore' });

try {
  for (let i = 0; i < 30; i++) { try { await req('GET', '/json/version'); break; } catch { await sleep(300); } }
  const ver = JSON.parse((await req('GET', '/json/version')).body);

  // browser 级：设置下载行为 + 事件
  const brow = new WebSocket(ver.webSocketDebuggerUrl);
  let bseq = 0; const bpend = new Map(); const bevents = [];
  brow.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && bpend.has(m.id)) { bpend.get(m.id)(m); bpend.delete(m.id); }
    else bevents.push(m);
  };
  const bsend = (method, params = {}) => new Promise(res => {
    const id = ++bseq; bpend.set(id, res);
    brow.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (bpend.has(id)) { bpend.delete(id); res({ error: { message: 'timeout ' + method } }); } }, 15000);
  });
  await new Promise(r => { brow.onopen = r; brow.onerror = () => r(); });
  const bd = await bsend('Browser.setDownloadBehavior', {
    behavior: 'allow', downloadPath: DL.replace(/\\/g, '/'), eventsEnabled: true
  });
  console.log('setDownloadBehavior:', JSON.stringify(bd).slice(0, 300));

  // 页面级
  const tabInfo = JSON.parse((await req('PUT', '/json/new?about:blank')).body);
  const ws = new WebSocket(tabInfo.webSocketDebuggerUrl);
  let seq = 0; const pend = new Map(); const events = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    else events.push(m);
  };
  const send = (method, params = {}) => new Promise(res => {
    const id = ++seq; pend.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pend.has(id)) { pend.delete(id); res({ error: { message: 'timeout ' + method } }); } }, 15000);
  });
  await new Promise(r => { ws.onopen = r; ws.onerror = () => r(); });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: `http://localhost:${APP_PORT}/#/arrange/tuberlin/apple/apple_321` });
  await sleep(2500);

  const info = await send('Runtime.evaluate', {
    expression: `(() => {
      const btn = document.querySelector('.arrange-export-btn');
      const b = btn ? btn.getBoundingClientRect() : null;
      return JSON.stringify({ found: !!btn, rect: b && [b.x, b.y, b.width, b.height], vh: innerHeight, vw: innerWidth });
    })()`,
    returnByValue: true
  });
  console.log('export btn info:', info.result && info.result.value);

  const clickRes = await send('Runtime.evaluate', {
    expression: `document.querySelector('.arrange-export-btn').click(); 'clicked'`,
    returnByValue: true
  });
  console.log('programmatic click:', clickRes.result && clickRes.result.value);
  await sleep(4000);

  console.log('download dir:', JSON.stringify(fs.readdirSync(DL)));
  for (const e of bevents) {
    if (e.method === 'Browser.downloadWillBegin') console.log('downloadWillBegin:', e.params.suggestedFilename, 'uuid=' + e.params.guid);
    else if (e.method === 'Browser.downloadProgress') console.log('downloadProgress:', e.params.state, JSON.stringify(e.params).slice(0, 200));
  }
  for (const e of events) {
    if (e.method === 'Runtime.consoleAPICalled') console.log('console[' + e.params.type + ']:', e.params.args.map(a => a.value || a.description || '').join(' ').slice(0, 400));
    else if (e.method === 'Runtime.exceptionThrown') console.log('EXC:', (e.params.exceptionDetails.exception && e.params.exceptionDetails.exception.description || e.params.exceptionDetails.text).slice(0, 500));
  }
} catch (e) {
  console.error('ERR', e.message);
} finally {
  ch.kill('SIGKILL');
}

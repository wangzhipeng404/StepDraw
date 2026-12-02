// 生成 detail 页 "图转线稿" 入口图标：128x128 PNG，深灰(#424242) 图片框
// （圆角矩形描边 + 左上小圆 + 右下"山峰"折线），几何取自 web 端 DrawingStudio 的
// 图片按钮 SVG（viewBox 24）。3x 超采样抗锯齿，自包含 PNG 编码（zlib + CRC32）。
const fs = require('fs');
const zlib = require('zlib');

const SIZE = 128;
const S = SIZE / 24;          // 24 网格 -> 128
const COL = { r: 66, g: 66, b: 66 }; // 与其他工具图标一致的深灰
const STROKE = 2 * S;         // SVG strokeWidth=2
const SS = 3;                 // 超采样倍数

// 圆角矩形的有向距离（负=内部，0=边界中心线，正=外部）
function sdRoundedRect(px, py, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const qx = (x1 - x0) / 2 - r, qy = (y1 - y0) / 2 - r;
  const dx = Math.abs(px - cx) - qx;
  const dy = Math.abs(py - cy) - qy;
  const ax = Math.max(dx, 0), ay = Math.max(dy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(dx, dy), 0) - r;
}

// 图片框：圆角矩形（内缩 3..21，r=2）描边，宽 STROKE，中心在矩形边界上
function inFrame(x, y) {
  return Math.abs(sdRoundedRect(x, y, 3 * S, 3 * S, 21 * S, 21 * S, 2 * S)) < STROKE / 2;
}

// 左上小圆（太阳）：圆心 (8.5,8.5) 半径 1.5
function inCircle(x, y) {
  return Math.hypot(x - 8.5 * S, y - 8.5 * S) <= 1.5 * S;
}

// "山峰"折线：M21,15 L16,10 L5,21（两段），到折线距离 < STROKE/2
function inMountain(x, y) {
  const a = [21 * S, 15 * S], b = [16 * S, 10 * S], c = [5 * S, 21 * S];
  return distToSeg(x, y, a[0], a[1], b[0], b[1]) < STROKE / 2 ||
         distToSeg(x, y, b[0], b[1], c[0], c[1]) < STROKE / 2;
}
function distToSeg(px, py, x0, y0, x1, y1) {
  const dx = x1 - x0, dy = y1 - y0;
  const len2 = dx * dx + dy * dy || 1e-6;
  let t = ((px - x0) * dx + (py - y0) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
}

// 超采样：每个输出像素采 SS*SS 个子点，命中比例 = alpha
const buf = Buffer.alloc(SIZE * SIZE * 4);
let ascii = '';
for (let y = 0; y < SIZE; y++) {
  let row = '';
  for (let x = 0; x < SIZE; x++) {
    let hits = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const px = x + (sx + 0.5) / SS;
        const py = y + (sy + 0.5) / SS;
        if (inFrame(px, py) || inCircle(px, py) || inMountain(px, py)) hits++;
      }
    }
    const a = Math.round(255 * hits / (SS * SS));
    const o = (y * SIZE + x) * 4;
    buf[o] = COL.r; buf[o + 1] = COL.g; buf[o + 2] = COL.b; buf[o + 3] = a;
    if (x % 4 === 0) {
      const ch = a === 0 ? ' ' : (a > 160 ? '#' : (a > 60 ? '+' : '.'));
      row += ch;
    }
  }
  ascii += row + '\n';
}

// ---- PNG 编码（8-bit RGBA，无过滤器） ----
function crc32(b) {
  let t = crc32.table;
  if (!t) {
    t = crc32.table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < b.length; i++) c = t[(c ^ b[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0); ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; ihdr[9] = 6; // 8-bit, color type 6 (RGBA)
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0;
  buf.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw)),
  chunk('IEND', Buffer.alloc(0))
]);

const out = process.argv[2] || 'icon-image-convert.png';
fs.writeFileSync(out, png);
console.log('written', out, png.length, 'bytes');
console.log('--- preview (32x32, 1 char = 4px) ---');
console.log(ascii);

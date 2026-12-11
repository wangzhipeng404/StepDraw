// 临时自测：合成一张"白底黑线"图，验证 imageProcessor 能提取出分步线条。
const { processLineArt } = require('../workers/imageProcessor.lineart.js');

const W = 300, H = 300;
const data = new Uint8ClampedArray(W * H * 4);
// 全白底
for (let i = 0; i < W * H; i++) { data[i*4]=255; data[i*4+1]=255; data[i*4+2]=255; data[i*4+3]=255; }
const setPix = (x,y) => { if (x<0||y<0||x>=W||y>=H) return; const i=(y*W+x)*4; data[i]=0; data[i+1]=0; data[i+2]=0; data[i+3]=255; };

// 画一个圆环（轮廓）
for (let a=0; a<360; a+=0.5) {
  const r = 90 + Math.sin(a*0.1)*4; // 微扰动
  const x = Math.round(150 + r*Math.cos(a*Math.PI/180));
  const y = Math.round(150 + r*Math.sin(a*Math.PI/180));
  setPix(x,y); setPix(x+1,y); // 加粗一点
}
// 画一个"十"字（细节线条）
for (let k=0;k<120;k++){ setPix(150, 60+k); setPix(60+k, 150); setPix(150+1,60+k); setPix(60+k,150+1); }
// 画一个折线（开放路径）
for (let k=0;k<80;k++){ setPix(40+k, 240+ (k%2)); }

const t0 = Date.now();
const { viewBox, steps } = processLineArt(data, W, H);
const ms = Date.now() - t0;

let totalStrokes = 0, totalPts = 0;
steps.forEach(s => { totalStrokes += s.strokes.length; s.strokes.forEach(st => totalPts += st.points.length); });

console.log('viewBox:', JSON.stringify(viewBox));
console.log('steps:', steps.length, '(expect <=8, >0 for a shape)');
console.log('tips:', steps.map(s=>s.tip).join(' / '));
console.log('total strokes:', totalStrokes, ' total points:', totalPts);
console.log('sample stroke[0][0]:', JSON.stringify(steps[0].strokes[0].points.slice(0,3)), 'width', steps[0].strokes[0].width);
console.log('time:', ms + 'ms');

// 断言
const ok = steps.length > 0 && totalStrokes > 0 && totalPts > 10 && viewBox[2]===W && viewBox[3]===H;
// 所有点应在画布内
let inBounds = true;
steps.forEach(s=>s.strokes.forEach(st=>st.points.forEach(p=>{ if(p[0]<0||p[1]<0||p[0]>W||p[1]>H) inBounds=false; })));
console.log('ALL-POINTS-IN-BOUNDS:', inBounds);
console.log('RESULT:', ok && inBounds ? 'PASS' : 'FAIL');

// 空图（全白）应产出 0 步
const white = new Uint8ClampedArray(100*100*4);
for (let i=0;i<100*100;i++){ white[i*4]=255;white[i*4+1]=255;white[i*4+2]=255;white[i*4+3]=255; }
const empty = processLineArt(white, 100, 100);
console.log('EMPTY-IMAGE steps:', empty.steps.length, '(expect 0)');
console.log('EMPTY-RESULT:', empty.steps.length===0 ? 'PASS' : 'FAIL');

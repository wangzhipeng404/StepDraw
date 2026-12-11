'use strict';
// Worker: builds the busy 600x600 image and times processLineArt, prints one JSON line.
// Run by stress-imageProcessor.js inside a child process so a hang can be killed.
const { processLineArt } = require('../workers/imageProcessor.lineart.js');

const W = 600, H = 600;
const data = new Uint8ClampedArray(W * H * 4);
for (let i = 0; i < W * H; i++) { data[i*4]=255; data[i*4+1]=255; data[i*4+2]=255; data[i*4+3]=255; }
function setPix(x, y) { x=Math.round(x); y=Math.round(y); if (x<0||y<0||x>=W||y>=H) return; const i=(y*W+x)*4; data[i]=0; data[i+1]=0; data[i+2]=0; data[i+3]=255; }

// (1) filled black disc, center, radius 120  ->  the main thinning cost
{
  const cx=300, cy=300, r=120, r2=r*r;
  for (let y=cy-r; y<=cy+r; y++) for (let x=cx-r; x<=cx+r; x++){ const dx=x-cx, dy=y-cy; if (dx*dx+dy*dy<=r2) setPix(x,y); }
}

// thick line helper (interpolate + disk stamp)
function line(x0,y0,x1,y1,t){
  const dx=x1-x0, dy=y1-y0, len=Math.sqrt(dx*dx+dy*dy)||1, steps=Math.ceil(len*2), r=Math.max(1,t/2);
  for (let s=0;s<=steps;s++){
    const x=x0+dx*s/steps, y=y0+dy*s/steps;
    for (let yy=Math.floor(y-r);yy<=Math.ceil(y+r);yy++)
      for (let xx=Math.floor(x-r);xx<=Math.ceil(x+r);xx++){ const ex=xx-x,ey=yy-y; if(ex*ex+ey*ey<=r*r) setPix(xx,yy); }
  }
}

// (2) black square outline (centered, thickness 3)
line(110,110,490,110,3); line(490,110,490,490,3); line(490,490,110,490,3); line(110,490,110,110,3);

// (3) grid lines every 60px (thin) across the whole image
for (let g=60; g<W; g+=60){ line(g,4,g,H-4,1); line(4,g,W-4,g,1); }

try {
  const t0 = Date.now();
  const { steps } = processLineArt(data, W, H);
  const ms = Date.now() - t0;
  let strokes=0, points=0, badNum=0;
  steps.forEach(s=>s.strokes.forEach(st=>{ strokes++; st.points.forEach(p=>{ points++; if(!isFinite(p[0])||!isFinite(p[1])) badNum++; }); }));
  process.stdout.write(JSON.stringify({ ok:true, ms, steps:steps.length, strokes, points, badNum })+'\n');
} catch (e) {
  process.stdout.write(JSON.stringify({ ok:false, error:String(e && e.stack || e) })+'\n');
}

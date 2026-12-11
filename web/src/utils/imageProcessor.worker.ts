// 一笔一笔 StepDraw - 图片转换 Worker
//
// 收到 RGBA 像素后先做模式检测：
//   - 线稿/铅笔草图（彩色像素极少）→ imageProcessor.lineart.ts（Canny 线条管线）
//   - 彩色插画 / 照片             → imageProcessor.core.ts（fill 色块管线）
// 计算逻辑全部是纯函数，可离线用 Node 测试。

import { convertImageData, detectLineArt, downscaleRgba } from './imageProcessor.core';
import { processLineArt } from './imageProcessor.lineart';

const scope = self as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage: (message: unknown) => void;
};

interface WorkerRequest {
  data: ArrayBuffer;
  width: number;
  height: number;
}

// 线稿管线沿用旧实现的工作分辨率（最大边 600），过大会明显变慢
const LINEART_MAX_SIZE = 600;

scope.onmessage = (event: MessageEvent) => {
  const { data, width, height } = event.data as WorkerRequest;
  try {
    const rgba = new Uint8ClampedArray(data);

    if (detectLineArt(rgba, width, height)) {
      const small = downscaleRgba(rgba, width, height, LINEART_MAX_SIZE);
      const art = processLineArt(small, small.width, small.height);

      // 线稿管线没抽出线条时（例如整张图都是浅灰噪点），回退到 fill 管线
      if (art.steps.some((s) => s.strokes.length > 0)) {
        scope.postMessage({
          type: 'success',
          result: { viewBox: art.viewBox, steps: art.steps, difficulty: 1 },
        });
        return;
      }
    }

    const result = convertImageData(rgba, width, height);
    scope.postMessage({ type: 'success', result });
  } catch (error) {
    scope.postMessage({ type: 'error', message: (error as Error)?.message || '转换失败' });
  }
};

// 一笔一笔 StepDraw - 图片转涂色本（主线程入口）
//
// 主线程只负责：加载图片 → 缩放到工作分辨率 → 交给 Worker 计算 → 组装 Drawing。
// 颜色量化 + 轮廓提取在 Worker 中运行，避免阻塞界面。

import type { ConvertedDrawing } from './imageProcessor.core';
import type { Drawing, Step } from '../types';

/** 工作分辨率上限：约 2x 输出画布（512），轮廓精度与耗时的折中。 */
export const IMAGE_WORK_MAX = 1024;
/** 单张图转换超时（毫秒）。大图 + 慢设备留足余量。 */
const CONVERT_TIMEOUT_MS = 60000;

// ==================== 图片加载 ====================

/**
 * 把图片缩放（或上采样小图）到工作画布，返回画布与尺寸。
 * 画布先铺白底再绘制，避免透明 PNG 的透明像素被当成黑色线条。
 */
export function loadImageToCanvas(
  img: HTMLImageElement,
  maxWidth: number = IMAGE_WORK_MAX,
  maxHeight: number = IMAGE_WORK_MAX
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; width: number; height: number } {
  const canvas = document.createElement('canvas');

  const scale = Math.min(maxWidth / img.width, maxHeight / img.height);
  const width = Math.max(1, Math.round(img.width * scale));
  const height = Math.max(1, Math.round(img.height * scale));

  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // 透明区域铺白：与 scripts/convert_image.py 的 alpha_composite 白底一致
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  return { canvas, ctx, width, height };
}

/** 加载一个 URL 为 HTMLImageElement（失败 reject）。 */
export function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片加载失败'));
    img.src = url;
  });
}

// ==================== Worker 调用 ====================

interface WorkerSuccess {
  type: 'success';
  result: ConvertedDrawing;
}

interface WorkerFailure {
  type: 'error';
  message: string;
}

/**
 * 上传图片文件 -> 本项目 Drawing（Worker 异步计算）。
 * 无有效区域时抛错，message 为 'no-regions'，调用方据此提示用户。
 */
export async function imageToDrawing(file: File): Promise<Drawing> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const { ctx, width, height } = loadImageToCanvas(img);
    const imageData = ctx.getImageData(0, 0, width, height);

    const worker = new Worker(
      new URL('./imageProcessor.worker.ts', import.meta.url),
      { type: 'module' }
    );

    const result = await new Promise<ConvertedDrawing>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (fn: () => void) => {
        if (timer !== null) clearTimeout(timer);
        worker.terminate();
        fn();
      };
      timer = setTimeout(() => finish(() => reject(new Error('转换超时'))), CONVERT_TIMEOUT_MS);

      worker.onmessage = (event: MessageEvent<WorkerSuccess | WorkerFailure>) => {
        const data = event.data;
        if (data.type === 'success') {
          finish(() => resolve(data.result));
        } else if (data.type === 'error') {
          finish(() => reject(new Error(data.message)));
        }
      };
      worker.onerror = (event) => {
        finish(() => reject(new Error(event.message || 'Worker 错误')));
      };

      // 像素缓冲转移给 Worker（零拷贝），主线程不再使用
      worker.postMessage({ data: imageData.data.buffer, width, height }, [imageData.data.buffer]);
    });

    if (result.steps.length === 0) throw new Error('no-regions');

    return {
      id: `image-${Date.now()}`,
      name: (file.name || '图片转换').replace(/\.[^.]+$/, '') || '图片转换',
      tags: [],
      difficulty: result.difficulty,
      viewBox: result.viewBox,
      steps: result.steps as Step[],
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

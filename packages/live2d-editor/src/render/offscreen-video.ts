/**
 * 离屏视频逐帧渲染与不透明 2D 合成器。
 *
 * 始终以透明缓冲 [0,0,0,0] 执行 WebGL2 合成（与主视口 DOM 合成公式一致，
 * 避免 LIGHTEN/MULTIPLY 等非 NORMAL 混合模式在空白像素上错误混入背景色），
 * 再按预乘 sRGB source-over 合成至不透明 2D 画布编码 JPEG，避免 Alpha 丢失引发死黑与白边过曝。
 */

import { rotateEvaluatedSceneAround } from '../core/camera';
import { evaluateProject } from '../core/eval';
import type { EvaluateOptions } from '../core/eval';
import type { Live2dProject } from '../core/model';
import { GLRenderer } from './gl';
import type { CameraView, RGBA, TextureSource } from './gl';

/** 计算默认居中的等比画布相机。 */
export function defaultCaptureCamera(project: Live2dProject, width: number, height: number): CameraView {
  const fit = Math.min(width / project.canvas.width, height / project.canvas.height) * 0.95;
  return {
    x: project.canvas.width * 0.5,
    y: project.canvas.height * 0.5,
    scale: fit,
    width,
    height,
  };
}

/** 创建不透明 2D 合成目标画布，供 WebGL2 透明帧落底使用。 */
export function createOpaqueCompCanvas(width: number, height: number): {
  compCanvas: HTMLCanvasElement;
  compCtx: CanvasRenderingContext2D | null;
} {
  const compCanvas = document.createElement('canvas');
  compCanvas.width = width;
  compCanvas.height = height;
  const compCtx = compCanvas.getContext('2d', { alpha: false });
  return { compCanvas, compCtx };
}

/** 将透明清空的 WebGL2 画布按 sRGB source-over 合成至已填好底色的不透明 2D 画布。 */
export function compositeGlToOpaque2d(
  glCanvas: HTMLCanvasElement,
  dstCanvas: HTMLCanvasElement,
  ctx2d: CanvasRenderingContext2D,
  clear: RGBA,
): void {
  const r = Math.max(0, Math.min(255, Math.round(clear[0] * 255)));
  const g = Math.max(0, Math.min(255, Math.round(clear[1] * 255)));
  const b = Math.max(0, Math.min(255, Math.round(clear[2] * 255)));
  ctx2d.globalCompositeOperation = 'source-over';
  ctx2d.fillStyle = `rgb(${r}, ${g}, ${b})`;
  ctx2d.fillRect(0, 0, dstCanvas.width, dstCanvas.height);
  ctx2d.drawImage(glCanvas, 0, 0);
}

/** 创建透明 2D 合成目标画布，供 MOV 导出保留 WebGL2 Alpha 通道。 */
export function createTransparentCompCanvas(width: number, height: number): {
  alphaCanvas: HTMLCanvasElement;
  alphaCtx: CanvasRenderingContext2D | null;
} {
  const alphaCanvas = document.createElement('canvas');
  alphaCanvas.width = width;
  alphaCanvas.height = height;
  const alphaCtx = alphaCanvas.getContext('2d', { alpha: true });
  return { alphaCanvas, alphaCtx };
}

/**
 * 将透明清空的 WebGL2 画布合成至透明 2D 画布（经 2D drawImage 可靠完成 MSAA resolve 与直通 Alpha 输出）：
 * clear 缺失或 alpha <= 0 时保持完全透明底，否则先填充背景色再叠加前景。
 */
export function compositeGlToTransparent2d(
  glCanvas: HTMLCanvasElement,
  dstCanvas: HTMLCanvasElement,
  ctx2d: CanvasRenderingContext2D,
  clear?: RGBA,
): void {
  ctx2d.globalCompositeOperation = 'source-over';
  ctx2d.clearRect(0, 0, dstCanvas.width, dstCanvas.height);
  if (clear && clear[3] > 0) {
    const r = Math.max(0, Math.min(255, Math.round(clear[0] * 255)));
    const g = Math.max(0, Math.min(255, Math.round(clear[1] * 255)));
    const b = Math.max(0, Math.min(255, Math.round(clear[2] * 255)));
    ctx2d.fillStyle = `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, clear[3]))})`;
    ctx2d.fillRect(0, 0, dstCanvas.width, dstCanvas.height);
  }
  ctx2d.drawImage(glCanvas, 0, 0);
}

/** 将 2D 合成画布序列化为 JPEG Blob。 */
export function serializeCanvasJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob && blob.size > 0) resolve(blob);
        else reject(new Error('离屏 WebGL2 JPEG 帧序列化失败'));
      },
      'image/jpeg',
      quality,
    );
  });
}

/** 将透明 2D 合成画布序列化为无损 PNG Blob。 */
export function serializeCanvasPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob && blob.size > 0) resolve(blob);
        else reject(new Error('离屏 WebGL2 PNG 帧序列化失败'));
      },
      'image/png',
    );
  });
}

export interface OffscreenVideoRenderer {
  renderFrameJpegBlob(
    project: Live2dProject,
    params: Record<string, number>,
    opts?: {
      clear?: RGBA;
      quality?: number;
      camera?: CameraView;
      rotationDeg?: number;
      evalOpts?: EvaluateOptions;
    },
  ): Promise<Blob>;
  renderFramePngBlob(
    project: Live2dProject,
    params: Record<string, number>,
    opts?: {
      clear?: RGBA;
      camera?: CameraView;
      rotationDeg?: number;
      evalOpts?: EvaluateOptions;
    },
  ): Promise<Blob>;
  dispose(): void;
}

/** 创建独立离屏视频 WebGL2 上下文与 2D 合成器，避免长视频导出与抓帧争用显存。 */
export function createOffscreenVideoRenderer(
  width: number,
  height: number,
  textureSource: TextureSource,
): OffscreenVideoRenderer {
  const glCanvas = document.createElement('canvas');
  glCanvas.width = width;
  glCanvas.height = height;
  const renderer = new GLRenderer(glCanvas, { alpha: true, preserveDrawingBuffer: true });
  renderer.source = textureSource;
  const { compCanvas, compCtx } = createOpaqueCompCanvas(width, height);
  if (!compCtx) {
    renderer.dispose();
    throw new Error('无法创建离屏视频 2D 合成上下文');
  }
  // 仅在导出 MOV 时惰性创建透明 2D 合成画布，保持 MP4 路径零额外开销。
  let alphaCanvas: HTMLCanvasElement | null = null;
  let alphaCtx: CanvasRenderingContext2D | null = null;
  const ensureAlphaTarget = (): { alphaCanvas: HTMLCanvasElement; alphaCtx: CanvasRenderingContext2D } => {
    if (!alphaCanvas || !alphaCtx) {
      const created = createTransparentCompCanvas(width, height);
      if (!created.alphaCtx) throw new Error('无法创建离屏透明视频 2D 合成上下文');
      alphaCanvas = created.alphaCanvas;
      alphaCtx = created.alphaCtx;
    }
    return { alphaCanvas, alphaCtx };
  };
  let disposed = false;
  return {
    async renderFrameJpegBlob(project, params, opts) {
      if (disposed) throw new Error('离屏视频渲染器已释放');
      const rawScene = evaluateProject(project, params, opts?.evalOpts);
      const cam = opts?.camera ?? defaultCaptureCamera(project, width, height);
      const rot = opts?.rotationDeg ?? 0;
      const scene = Math.abs(rot) > 1e-3 ? rotateEvaluatedSceneAround(rawScene, cam.x, cam.y, rot) : rawScene;
      renderer.renderScene(scene, cam, { clear: [0, 0, 0, 0] });
      compositeGlToOpaque2d(glCanvas, compCanvas, compCtx, opts?.clear ?? [0.106, 0.106, 0.106, 1]);
      return serializeCanvasJpeg(compCanvas, opts?.quality ?? 0.88);
    },
    async renderFramePngBlob(project, params, opts) {
      if (disposed) throw new Error('离屏视频渲染器已释放');
      const target = ensureAlphaTarget();
      const rawScene = evaluateProject(project, params, opts?.evalOpts);
      const cam = opts?.camera ?? defaultCaptureCamera(project, width, height);
      const rot = opts?.rotationDeg ?? 0;
      const scene = Math.abs(rot) > 1e-3 ? rotateEvaluatedSceneAround(rawScene, cam.x, cam.y, rot) : rawScene;
      renderer.renderScene(scene, cam, { clear: [0, 0, 0, 0] });
      compositeGlToTransparent2d(glCanvas, target.alphaCanvas, target.alphaCtx, opts?.clear);
      return serializeCanvasPng(target.alphaCanvas);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      alphaCanvas = null;
      alphaCtx = null;
      renderer.dispose();
    },
  };
}

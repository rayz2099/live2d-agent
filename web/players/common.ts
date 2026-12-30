import type { Asset } from "../../src/library/inspect";

import type { KeyframeCapture, PlaybackState } from "../../src/inspection/types";

/** 允许独立 PSD 预览附加内存图层树、动作元信息、视频导出与关键帧截取回调。 */
export type PlayerAsset = Asset & {
  layers?: unknown;
  layersUrl?: string;
  coreUrl?: string;
  motionMeta?: Array<{ id: string; name: string; duration: number; loop: boolean }>;
  onExportMotionVideo?: (payload: { blob: Blob; mimeType: string; motion: string; duration: number }) => void | Promise<void>;
  onPlaybackChange?: (state: PlaybackState) => void;
  onCaptureKeyframe?: (capture: KeyframeCapture) => void | Promise<void>;
};

/** 宿主生命周期与错误呈现统一交由外壳管理，避免引擎异常残留悬空控件。 */
export interface PlayerUI {
  stage: HTMLDivElement;
  controls: HTMLDivElement;
  details: HTMLDivElement;
  signal: AbortSignal;
  status(text: string): void;
  error(err: unknown): void;
  cleanup(fn: () => void): void;
}

export interface ChoiceOption {
  label: string;
  value: string;
}

/** 资源只从同源目录读取，避免导入文件把预览器变成外部数据上传通道。 */
export function assetUrl(asset: Pick<Asset, "baseUrl">, path: string): string {
  const base = new URL(asset.baseUrl, location.origin);
  if (base.origin !== location.origin || !base.pathname.endsWith("/")) {
    throw new Error("资源目录必须是同源目录");
  }
  if (!path || /^[\/]|^[a-z][a-z\d+.-]*:/i.test(path) || /[?#\\]/.test(path)) {
    throw new Error(`不安全的资源路径：${path}`);
  }
  const encoded = path.split("/").map(part => encodeURIComponent(part)).join("/");
  const url = new URL(encoded, base);
  if (!url.pathname.startsWith(base.pathname)) throw new Error("资源路径超出当前目录");
  return url.href;
}

/** 预览端点可不位于文件目录，但不得借远端图片泄漏用户资源信息。 */
export function localUrl(path: string): string {
  const url = new URL(path, location.origin);
  const allowed = url.protocol === "http:" || url.protocol === "https:";
  if (url.origin !== location.origin || !allowed) throw new Error("只允许同源本地资源");
  return url.href;
}

async function fetchOk(url: string, signal: AbortSignal): Promise<Response> {
  const res = await fetch(url, { signal, credentials: "same-origin" });
  if (!res.ok) {
    const pathname = new URL(url).pathname;
    throw new Error(`读取失败 HTTP ${res.status}：${pathname}`);
  }
  return res;
}

/** 按目标载荷类型分别读取，避免动态索引 Response 方法丢失返回类型。 */
export async function readJson<T = unknown>(url: string, signal: AbortSignal): Promise<T> {
  const res = await fetchOk(url, signal);
  return res.json() as Promise<T>;
}

export async function readText(url: string, signal: AbortSignal): Promise<string> {
  const res = await fetchOk(url, signal);
  return res.text();
}

export async function readBytes(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const res = await fetchOk(url, signal);
  return res.arrayBuffer();
}

export async function readBlob(url: string, signal: AbortSignal): Promise<Blob> {
  const res = await fetchOk(url, signal);
  return res.blob();
}

export function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** 控件事件随播放器一起取消，切换资源时不会留住旧 WebGL 实例。 */
export function choice(
  ui: PlayerUI,
  title: string,
  values: ChoiceOption[],
  select: (val: string) => void | Promise<void>,
): HTMLSelectElement {
  const label = node("label", "asset-player-control", title);
  const input = node("select");
  input.setAttribute("aria-label", title);
  for (const item of values) {
    const option = node("option", "", item.label);
    option.value = item.value;
    input.append(option);
  }
  input.disabled = !values.length;
  if (!values.length) input.append(node("option", "", `无${title}`));
  input.addEventListener("change", () => {
    Promise.resolve().then(() => select(input.value)).catch(ui.error);
  }, { signal: ui.signal });
  label.append(input);
  ui.controls.append(label);
  return input;
}

export function button(
  ui: PlayerUI,
  text: string,
  action: (btn: HTMLButtonElement) => void | Promise<void>,
): HTMLButtonElement {
  const item = node("button", "", text);
  item.type = "button";
  item.addEventListener("click", () => {
    Promise.resolve().then(() => action(item)).catch(ui.error);
  }, { signal: ui.signal });
  ui.controls.append(item);
  return item;
}

/** 重载同一运行时只注入一次样式，资源面板可以反复开关。 */
export function stylesheet(path: string): void {
  if (document.querySelector(`link[data-player-style="${path}"]`)) return;
  const link = node("link");
  link.rel = "stylesheet";
  link.href = path;
  link.dataset.playerStyle = path;
  document.head.append(link);
}

/** 从实时渲染中的 Canvas 录制指定时长的视频流；仅使用浏览器原生 MediaRecorder，不伪造静态帧。 */
export function recordCanvasVideo(
  canvas: HTMLCanvasElement,
  durationSec: number,
  fps = 30,
  signal?: AbortSignal,
): Promise<{ blob: Blob; mimeType: string }> {
  if (typeof MediaRecorder === "undefined" || typeof canvas.captureStream !== "function") {
    return Promise.reject(new Error("当前浏览器不支持 WebGL 画布录制（MediaRecorder / captureStream 不可用）"));
  }
  const candidates = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4;codecs=avc1", "video/mp4"];
  const chosen =
    typeof MediaRecorder.isTypeSupported === "function"
      ? candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? ""
      : "";
  const stream = canvas.captureStream(fps);
  const recorder = chosen ? new MediaRecorder(stream, { mimeType: chosen }) : new MediaRecorder(stream);
  const chunks: BlobPart[] = [];
  const ms = Math.max(500, Math.round(durationSec * 1000));

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      for (const track of stream.getTracks()) track.stop();
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (recorder.state !== "inactive") recorder.stop();
      cleanup();
      reject(new Error("动作视频录制已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };
    recorder.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("WebGL 画布录制失败"));
    };
    recorder.onstop = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const mimeType = recorder.mimeType || chosen || "video/webm";
      const blob = new Blob(chunks, { type: mimeType });
      if (blob.size === 0) reject(new Error("录制视频为空，请确认动画正在播放"));
      else resolve({ blob, mimeType });
    };

    recorder.start(200);
    timer = setTimeout(() => {
      if (recorder.state === "recording") recorder.stop();
    }, ms);
  });
}

export type StageCaptureBg = "checker" | "black" | "white" | "transparent";

/** 按舞台 DOM 节点显式背景色解析截图底图类型；仅在无舞台节点时保留透明底避免臆测默认底色。 */
export function resolveStageBackground(stage: HTMLElement | null): StageCaptureBg {
  if (stage === null) return "transparent";
  const raw = stage.style.backgroundColor.trim().toLowerCase().replace(/\s+/g, "");
  if (raw === "#000000" || raw === "#000" || raw === "rgb(0,0,0)") return "black";
  if (raw === "#ffffff" || raw === "#fff" || raw === "rgb(255,255,255)") return "white";
  return "checker";
}

/** 按视口背景模式绘制离屏底图，保证透明 WebGL 画布之外延伸出的骨骼辅助线仍具可读对比度。 */
function drawStageBg(ctx: CanvasRenderingContext2D, w: number, h: number, bg: StageCaptureBg): void {
  if (bg === "transparent") return;
  if (bg === "black") {
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, w, h);
    return;
  }
  if (bg === "white") {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    return;
  }
  ctx.fillStyle = "#eef2f6";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#dfe5ec";
  const cell = 16;
  for (let y = 0, row = 0; y < h; y += cell, row += 1) {
    for (let x = 0, col = 0; x < w; x += cell, col += 1) {
      if ((row + col) % 2 === 1) {
        ctx.fillRect(x, y, cell, cell);
      }
    }
  }
}

/** 将 WebGL 主画布、可选视口背景与 2D 调试覆盖层合成为单张 PNG，解决截图漏截骨骼/网格线问题。 */
export async function captureStagePngBlob(opts: {
  canvas: HTMLCanvasElement;
  overlayCanvas?: HTMLCanvasElement | null;
  background?: StageCaptureBg;
}): Promise<Blob> {
  const noOverlay = !opts.overlayCanvas;
  const isTransparent = !opts.background || opts.background === "transparent";
  if (noOverlay && isTransparent) {
    return captureCanvasPngBlob(opts.canvas);
  }
  const ov = opts.overlayCanvas ? opts.overlayCanvas : null;
  const ovW = ov ? ov.width : 0;
  const ovH = ov ? ov.height : 0;
  const w = opts.canvas.width > 0 ? opts.canvas.width : ovW;
  const h = opts.canvas.height > 0 ? opts.canvas.height : ovH;
  if (w <= 0 || h <= 0) {
    throw new Error("无法确定截图画布尺寸");
  }
  const merged = document.createElement("canvas");
  merged.width = w;
  merged.height = h;
  const ctx = merged.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 合成画布上下文");
  if (opts.background) drawStageBg(ctx, w, h, opts.background);
  if (opts.canvas.width > 0 && opts.canvas.height > 0) {
    ctx.drawImage(opts.canvas, 0, 0, w, h);
  }
  if (ov && ov.width > 0 && ov.height > 0) {
    ctx.drawImage(ov, 0, 0, w, h);
  }
  return captureCanvasPngBlob(merged);
}

/** 从 WebGL/2D 画布截取当前帧 PNG，失败时显式报错而不静默降级。 */
export async function captureCanvasPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  if (typeof canvas.toBlob === "function") {
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((next) => resolve(next), "image/png");
    });
    if (!blob || blob.size === 0) throw new Error("画布导出关键帧 PNG 失败");
    return blob;
  }
  if (typeof canvas.toDataURL === "function") {
    const url = canvas.toDataURL("image/png");
    const m = url.match(/^data:([^;]+);base64,(.+)$/);
    if (!m) throw new Error("画布 DataURL 格式无效，无法截取关键帧");
    const raw = atob(m[2]!);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    return new Blob([bytes], { type: m[1] || "image/png" });
  }
  throw new Error("当前画布不支持关键帧 PNG 导出");
}

/** 触发浏览器将内存 Blob 下载到本地保存位置。 */
export function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

import {
  evaluateCameraAtTime,
  findCameraTrack,
  findCameraTrackForClip,
  roiToCameraView,
  validateWorldRoi,
  type WorldRoi,
} from "../../../packages/live2d-editor/src/core/camera";
import { evaluateProject } from "../../../packages/live2d-editor/src/core/eval";
import { evaluateClip } from "../../../packages/live2d-editor/src/core/motion";
import type { CameraTrack, Clip, Live2dProject } from "../../../packages/live2d-editor/src/core/model";
import { PhysicsEngine } from "../../../packages/live2d-editor/src/core/physics";
import { applyPhysicsOverridesStep } from "../../../packages/live2d-editor/src/core/physicsDebug";
import {
  captureLive2dFrame,
  capturePoseGridSheet,
  captureRegionContactSheet,
  computeSceneMetrics,
  createOffscreenVideoRenderer,
  renderOffscreenFrameJpegBlob,
  renderOffscreenFramePngBlob,
  type CaptureRegionOptions,
  type PoseSpec,
  type SceneMetrics,
} from "../../../packages/live2d-editor/src/render/capture";
import { viewportApi } from "../../../packages/live2d-editor/src/editor/viewport/Viewport";
import { assets } from "../../../packages/live2d-editor/src/store/assets";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { uiStore } from "../../../packages/live2d-editor/src/store/ui";
import type { ExportVideoResponse, Live2dVideoFormat } from "./types";

export interface CaptureFrameRequest {
  parameterValues?: Record<string, number>;
  clip?: string;
  time?: number;
  width?: number;
  height?: number;
  showMesh?: boolean;
  showDeformers?: boolean;
  transparent?: boolean;
  includeAnnotations?: boolean;
  camera?: string;
}

export interface CaptureFrameResult {
  imageBase64: string;
  mimeType: string;
  width: number;
  height: number;
  metrics: SceneMetrics;
  changedParams: Record<string, number>;
}

export interface CapturePoseGridRequest {
  xParam?: string;
  yParam?: string;
  poses?: Record<string, number>[];
  tileSize?: number;
  showMesh?: boolean;
  showDeformers?: boolean;
}

export interface CapturePoseGridResult {
  imageBase64: string;
  mimeType: string;
  cols: number;
  width: number;
  height: number;
  cells: { label: string; metrics: SceneMetrics }[];
  summary: { totalDegenerate: number; totalFlipped: number; maxEdgeStretch: number };
}

export interface CaptureRegionResult {
  imageBase64: string;
  mimeType: string;
  cols: number;
  rows: number;
  width: number;
  height: number;
  roi: { x: number; y: number; width: number; height: number };
  cells: Array<{ time: number | null; target?: string; nonRigidPct: number; flippedTriangles: number; maxEdgeStretch: number }>;
}

/**
 * 编码 Canvas 图片：非透明图默认 WebP（不支持则 JPEG，q=0.85）大幅压缩 LLM 上下文；
 * 仅在 transparent=true 时保留 PNG 无损 Alpha。
 */
export function encodeCanvasImage(
  canvas: HTMLCanvasElement,
  opts: { transparent?: boolean; quality?: number } = {},
): { base64: string; mimeType: string } {
  const quality = opts.quality ?? 0.85;
  const parse = (url: string, fallbackMime: string): { base64: string; mimeType: string } => {
    const comma = url.indexOf(",");
    if (comma < 0) throw new Error("Canvas 图像序列化失败");
    const m = /^data:([^;]+);base64$/i.exec(url.slice(0, comma));
    return { mimeType: m?.[1]?.trim() || fallbackMime, base64: url.slice(comma + 1) };
  };
  if (opts.transparent) {
    return parse(canvas.toDataURL("image/png"), "image/png");
  }
  const webp = canvas.toDataURL("image/webp", quality);
  if (webp.startsWith("data:image/webp;base64,")) {
    return parse(webp, "image/webp");
  }
  const jpeg = canvas.toDataURL("image/jpeg", quality);
  if (jpeg.startsWith("data:image/jpeg;base64,")) {
    return parse(jpeg, "image/jpeg");
  }
  return parse(canvas.toDataURL("image/png"), "image/png");
}

/** 仅提取相对默认姿态发生变化或调用显式覆盖的参数，消除 40+ 默认值回显噪声。 */
export function extractChangedParams(
  project: ReturnType<typeof docStore.get>,
  effectiveParams: Record<string, number>,
  explicitOverrides?: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of project.parameters) {
    const val = effectiveParams[p.id];
    if (val === undefined) continue;
    const isExplicit = Boolean(explicitOverrides && p.id in explicitOverrides);
    if (isExplicit || Math.abs(val - p.default) > 1e-4) {
      out[p.id] = Math.round(val * 1000) / 1000;
    }
  }
  return out;
}

/** 解析当前请求对应的生效参数表（叠加指定 clip/time 或显式参数覆盖）。 */
export function resolveCaptureParams(opts: Pick<CaptureFrameRequest, "parameterValues" | "clip" | "time">): Record<string, number> {
  const project = docStore.get();
  const ui = uiStore.get();
  const params: Record<string, number> = {};
  for (const p of project.parameters) {
    params[p.id] = ui.paramValues[p.id] ?? p.default;
  }
  if (opts.clip) {
    const clip = project.clips.find((c) => c.id === opts.clip || c.name === opts.clip);
    if (!clip) throw new Error(`未找到动作片段：${opts.clip}`);
    const t = typeof opts.time === "number" && Number.isFinite(opts.time) ? opts.time : ui.time;
    const evaluated = evaluateClip(clip, t, params, 1, { roles: project.parameterRoles });
    Object.assign(params, evaluated.parameters);
  }
  if (opts.parameterValues) {
    for (const [k, v] of Object.entries(opts.parameterValues)) {
      if (typeof v === "number" && Number.isFinite(v)) params[k] = v;
    }
  }
  return params;
}

/**
 * 截取 Live2D 实时帧 PNG Base64 与几何指标。
 * 优先离屏调用 captureLive2dFrame 保证稳定分辨率与无 UI 污染；
 * 画师手动 Alt+/ 截屏且开启标注时叠加 Canvas2D 红线标注。
 */
export function captureCurrentFrameBase64(opts: CaptureFrameRequest = {}): CaptureFrameResult {
  const project = docStore.get();
  const params = resolveCaptureParams(opts);
  const w = Math.max(128, Math.min(2048, Math.round(opts.width ?? 768)));
  const h = Math.max(128, Math.min(2048, Math.round(opts.height ?? 768)));
  const clear: [number, number, number, number] = opts.transparent ? [0, 0, 0, 0] : [0.106, 0.106, 0.106, 1];
  let camView: ReturnType<typeof evaluateCameraAtTime>["camera"] | undefined;
  let rotDeg = 0;
  if (opts.camera) {
    const track = findCameraTrack(project, opts.camera);
    if (!track) throw new Error(`未找到摄影机：${opts.camera}`);
    const t = typeof opts.time === "number" && Number.isFinite(opts.time) ? opts.time : uiStore.get().time;
    const evalCam = evaluateCameraAtTime(track, project, t, w, h);
    camView = evalCam.camera;
    rotDeg = evalCam.rotationDeg;
  }

  const { canvas, metrics } = captureLive2dFrame(project, assets.asTextureSource(), {
    width: w,
    height: h,
    params,
    clear,
    showMeshOverlay: Boolean(opts.showMesh),
    showDeformerOverlay: Boolean(opts.showDeformers),
    ...(camView ? { camera: camView, rotationDeg: rotDeg } : {}),
  });

  if (opts.includeAnnotations && uiStore.get().annotations.length > 0) {
    const ctx = canvas.getContext("2d");
    if (ctx) drawAnnotationsOnCapture(ctx, project.canvas.width, project.canvas.height, w, h);
  }

  const encoded = encodeCanvasImage(canvas, { transparent: Boolean(opts.transparent) });
  return {
    imageBase64: encoded.base64,
    mimeType: encoded.mimeType,
    width: w,
    height: h,
    metrics,
    changedParams: extractChangedParams(project, params, opts.parameterValues),
  };
}

function drawAnnotationsOnCapture(
  ctx: CanvasRenderingContext2D,
  canvasW: number,
  canvasH: number,
  outW: number,
  outH: number,
): void {
  const fit = Math.min(outW / Math.max(1, canvasW), outH / Math.max(1, canvasH)) * 0.95;
  const cx = canvasW * 0.5;
  const cy = canvasH * 0.5;
  const toPt = (wx: number, wy: number): [number, number] => [(wx - cx) * fit + outW * 0.5, (wy - cy) * fit + outH * 0.5];
  const annotations = uiStore.get().annotations;

  ctx.save();
  ctx.strokeStyle = "#ef4444";
  ctx.fillStyle = "#ef4444";
  ctx.lineWidth = 2;
  ctx.font = "12px sans-serif";
  for (const ann of annotations) {
    const [sx, sy] = toPt(ann.x, ann.y);
    if (ann.kind === "pin") {
      ctx.beginPath();
      ctx.arc(sx, sy, 6, 0, Math.PI * 2);
      ctx.fill();
    } else if (ann.kind === "rect" && ann.width !== undefined && ann.height !== undefined) {
      ctx.strokeRect(sx, sy, ann.width * fit, ann.height * fit);
    } else if (ann.kind === "stroke" && ann.points && ann.points.length >= 4) {
      ctx.beginPath();
      const [p0x, p0y] = toPt(ann.points[0]!, ann.points[1]!);
      ctx.moveTo(p0x, p0y);
      for (let i = 2; i + 1 < ann.points.length; i += 2) {
        const [px, py] = toPt(ann.points[i]!, ann.points[i + 1]!);
        ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    if (ann.text) {
      ctx.fillStyle = "rgba(0,0,0,0.75)";
      ctx.fillRect(sx + 8, sy - 10, Math.min(220, ann.text.length * 12 + 10), 18);
      ctx.fillStyle = "#fca5a5";
      ctx.fillText(ann.text, sx + 12, sy + 3);
      ctx.fillStyle = "#ef4444";
    }
  }
  ctx.restore();
}

/** 构造用于 3×3 九宫格的姿态序列（支持显式 xParam/yParam 或自定义 poses）。 */
function buildPoseSpecs(opts: CapturePoseGridRequest): PoseSpec[] | undefined {
  const project = docStore.get();
  if (opts.poses && opts.poses.length > 0) {
    return opts.poses.slice(0, 9).map((params, idx) => {
      const pairs = Object.entries(params)
        .slice(0, 2)
        .map(([k, v]) => `${k}=${v.toFixed(0)}`);
      return { label: pairs.length ? pairs.join(" ") : `Pose ${idx + 1}`, params };
    });
  }
  if (!opts.xParam && !opts.yParam) return undefined;

  const px = project.parameters.find((p) => p.id === (opts.xParam ?? "ParamAngleX"));
  const py = project.parameters.find((p) => p.id === (opts.yParam ?? "ParamAngleY"));
  if (!px && !py) return undefined;

  const xs = px ? [px.min, px.default, px.max] : [0, 0, 0];
  const ys = py ? [py.max, py.default, py.min] : [0, 0, 0];
  const poses: PoseSpec[] = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const params: Record<string, number> = {};
      if (px) params[px.id] = xs[c]!;
      if (py) params[py.id] = ys[r]!;
      const label = [px ? `${px.id}=${xs[c]!.toFixed(0)}` : "", py ? `${py.id}=${ys[r]!.toFixed(0)}` : ""]
        .filter(Boolean)
        .join(" ");
      poses.push({ label: label || `Pose ${r * 3 + c + 1}`, params });
    }
  }
  return poses;
}

/** 渲染 3×3 多姿态 RSI 审阅图并返回 PNG Base64 及每格定量指标。 */
export function capturePoseGridBase64(opts: CapturePoseGridRequest = {}): CapturePoseGridResult {
  const project = docStore.get();
  const tile = Math.max(160, Math.min(640, Math.round(opts.tileSize ?? 320)));
  const poses = buildPoseSpecs(opts);
  const cols = 3;
  const out = capturePoseGridSheet(project, assets.asTextureSource(), {
    cellWidth: tile,
    cellHeight: tile,
    cols,
    poses,
    showMeshOverlay: Boolean(opts.showMesh),
    showDeformerOverlay: Boolean(opts.showDeformers),
  });
  const encoded = encodeCanvasImage(out.canvas, { transparent: false });
  return {
    imageBase64: encoded.base64,
    mimeType: encoded.mimeType,
    cols,
    width: out.canvas.width,
    height: out.canvas.height,
    cells: out.cells,
    summary: out.summary,
  };
}

/** 渲染局部 ROI 高清特写或最多 9 帧多时间点接触表。 */
export function captureRegionBase64(opts: CaptureRegionOptions = {}): CaptureRegionResult {
  const project = docStore.get();
  const out = captureRegionContactSheet(project, assets.asTextureSource(), opts);
  const encoded = encodeCanvasImage(out.canvas, { transparent: opts.background === "transparent" });
  return {
    imageBase64: encoded.base64,
    mimeType: encoded.mimeType,
    cols: out.cols,
    rows: out.rows,
    width: out.canvas.width,
    height: out.canvas.height,
    roi: out.roi,
    cells: out.cells,
  };
}

/** 直接计算当前参数场景指标（无 WebGL 环境测试或快速检查可用）。 */
export function computeCurrentSceneMetrics(params: Record<string, number> = {}): SceneMetrics {
  const project = docStore.get();
  const rest = evaluateProject(project, {});
  const cur = evaluateProject(project, params);
  return computeSceneMetrics(cur, rest);
}

async function uploadVideoForExport(
  projectId: string,
  file: File,
  format: Live2dVideoFormat,
  motionName: string,
  fps?: number,
  signal?: AbortSignal,
): Promise<ExportVideoResponse> {
  const form = new FormData();
  form.append("video", file);
  form.append("format", format);
  form.append("motion", motionName);
  if (fps !== undefined) form.append("fps", String(fps));
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/exports/video`, {
    method: "POST",
    body: form,
    signal,
  });
  return parseExportVideoResponse(res);
}

function parseExportVideoResponse(res: Response): Promise<ExportVideoResponse> {
  return res.json().then((raw) => {
    const data = raw as Partial<ExportVideoResponse> & { error?: string };
    if (!res.ok) throw new Error(data.error ?? `视频导出失败 (HTTP ${res.status})`);
    if (typeof data.downloadUrl !== "string" || !data.downloadUrl.trim()) {
      throw new Error("视频导出响应缺少下载地址 downloadUrl");
    }
    if (typeof data.fileName !== "string" || !data.fileName.trim()) {
      throw new Error("视频导出响应缺少文件名 fileName");
    }
    return data as ExportVideoResponse;
  });
}

async function startVideoUploadSession(
  projectId: string,
  format: Live2dVideoFormat,
  motionName: string,
  fps: number,
  signal?: AbortSignal,
): Promise<{ uploadId: string; fileName: string }> {
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/exports/video/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format, motion: motionName, fps }),
    signal,
  });
  const data = (await res.json()) as { uploadId?: string; fileName?: string; error?: string };
  if (!res.ok || !data.uploadId) {
    throw new Error(data.error ?? `创建分块视频上传会话失败 (HTTP ${res.status})`);
  }
  return { uploadId: data.uploadId, fileName: data.fileName ?? `video.${format}` };
}

async function appendVideoUploadChunk(
  projectId: string,
  uploadId: string,
  chunkBlob: Blob,
  chunkIndex: number,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(
    `/api/live2d-editor/projects/${encodeURIComponent(projectId)}/exports/video/sessions/${encodeURIComponent(uploadId)}/chunk`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Chunk-Index": String(chunkIndex),
      },
      body: chunkBlob,
      signal,
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `上传视频分块失败 (HTTP ${res.status})`);
  }
}

/**
 * 创建不被浏览器后台标签页 1000ms 定时器节流阻塞的宏任务让步器：
 * 优先使用 MessageChannel（保障 WS 心跳与 status/cancel RPC 毫秒级响应）。
 */
function createEventLoopYielder(): { yieldNow: () => Promise<void>; close: () => void } {
  if (typeof MessageChannel === "function") {
    const channel = new MessageChannel();
    const waiters: Array<() => void> = [];
    channel.port1.onmessage = () => {
      const next = waiters.shift();
      next?.();
    };
    return {
      yieldNow: () =>
        new Promise<void>((resolve) => {
          waiters.push(resolve);
          channel.port2.postMessage(null);
        }),
      close: () => {
        channel.port1.onmessage = null;
        channel.port1.close();
        channel.port2.close();
      },
    };
  }
  return {
    yieldNow: () =>
      typeof document !== "undefined" && document.hidden
        ? Promise.resolve()
        : new Promise<void>((r) => setTimeout(r, 0)),
    close: () => {},
  };
}

async function finishVideoUploadSession(
  projectId: string,
  uploadId: string,
  signal?: AbortSignal,
): Promise<ExportVideoResponse> {
  const res = await fetch(
    `/api/live2d-editor/projects/${encodeURIComponent(projectId)}/exports/video/sessions/${encodeURIComponent(uploadId)}/finish`,
    {
      method: "POST",
      signal,
    },
  );
  return parseExportVideoResponse(res);
}

async function cancelVideoUploadSession(projectId: string, uploadId: string): Promise<void> {
  try {
    await fetch(
      `/api/live2d-editor/projects/${encodeURIComponent(projectId)}/exports/video/sessions/${encodeURIComponent(uploadId)}`,
      {
        method: "DELETE",
        keepalive: true,
      },
    );
  } catch {
    /* 取消清理失败不覆盖原始错误 */
  }
}

const MAX_OFFSCREEN_VIDEO_FRAMES = 1800;
const MAX_OFFSCREEN_MJPEG_BYTES = 128 * 1024 * 1024;
const MAX_OFFSCREEN_MPNG_BYTES = 256 * 1024 * 1024;
const CHUNK_FRAME_BATCH = 15;
// 无损 1080p PNG 单帧可达数 MB，需按字节数提前 flush 并低于服务端 32MB 单块上限以避免 HTTP 413。
const CHUNK_MAX_FLUSH_BYTES = 10 * 1024 * 1024;
const CHUNK_HARD_CAP_BYTES = 24 * 1024 * 1024;

export type VideoBackdropMode = "checker" | "dark" | "light";

/** 将视口背景模式映射为离屏不透明 2D 合成底色（checker 取浅色棋盘近似亮度避免白纱过曝或死黑）。 */
export function backdropToClearRgba(backdrop: VideoBackdropMode): [number, number, number, number] {
  if (backdrop === "dark") return [0.106, 0.106, 0.106, 1];
  if (backdrop === "light") return [0.957, 0.965, 0.976, 1];
  return [0.933, 0.949, 0.965, 1];
}

export interface VideoRenderOptions {
  format?: Live2dVideoFormat;
  clipId?: string;
  startTime?: number;
  endTime?: number;
  durationSec?: number;
  fps?: number;
  width?: number;
  height?: number;
  includePhysics?: boolean;
  background?: "dark" | "light" | "transparent";
  backdrop?: VideoBackdropMode;
  roi?: WorldRoi;
  fitMode?: "cover" | "contain";
  cameraId?: string;
}

export interface VideoRenderPlan {
  format: Live2dVideoFormat;
  clip?: Clip;
  motionName: string;
  start: number;
  end: number;
  durationSec: number;
  fps: number;
  totalFrames: number;
  width: number;
  height: number;
  clear: [number, number, number, number];
  includePhysics: boolean;
  roi?: WorldRoi;
  fitMode: "cover" | "contain";
  cameraTrack?: CameraTrack;
}

export interface VideoRenderProgress {
  phase: "warming_physics" | "rendering" | "uploading" | "transcoding";
  renderedFrames: number;
  totalFrames: number;
  uploadedBytes: number;
}

function makeAbortError(): Error {
  const err = new Error("视频渲染已取消");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw makeAbortError();
}

/** 统一校验离屏视频导出参数，杜绝静默截断或非循环尾帧冻结。 */
export function validateVideoRenderPlan(
  project: Live2dProject,
  activeClipId: string | null,
  opts: VideoRenderOptions = {},
): VideoRenderPlan {
  if (opts.format !== undefined && opts.format !== "webm" && opts.format !== "mov" && opts.format !== "mp4") {
    throw new Error(`视频格式仅支持 webm、mov 或 mp4，收到：${String(opts.format)}`);
  }
  const format: Live2dVideoFormat = opts.format ?? "webm";
  if (format === "mp4" && opts.background === "transparent") {
    throw new Error('MP4 格式不支持透明通道，请改用 format="webm"（浏览器透明预览）或 format="mov"（AE 透明母版）');
  }
  const clip =
    (opts.clipId ? project.clips.find((c) => c.id === opts.clipId || c.name === opts.clipId) : undefined) ??
    project.clips.find((c) => c.id === activeClipId) ??
    project.clips[0];
  if (!clip && opts.clipId) throw new Error(`未找到动作片段：${opts.clipId}`);

  const motionName = clip?.name?.trim() || clip?.id?.trim() || "preview";
  const maxDur = clip?.duration ?? 3;
  if (opts.startTime !== undefined && (!Number.isFinite(opts.startTime) || opts.startTime < 0)) {
    throw new Error(`startTime 必须是非负有限数字，收到：${String(opts.startTime)}`);
  }
  const start = opts.startTime ?? 0;
  if (clip && !clip.loop && start >= clip.duration) {
    throw new Error(`非循环片段 startTime (${start}s) 必须小于片段时长 (${clip.duration}s)`);
  }
  if (opts.endTime !== undefined && (!Number.isFinite(opts.endTime) || opts.endTime <= start)) {
    throw new Error(`endTime (${String(opts.endTime)}s) 必须大于 startTime (${start}s)`);
  }
  if (opts.durationSec !== undefined && (!Number.isFinite(opts.durationSec) || opts.durationSec < 0.2 || opts.durationSec > 30)) {
    throw new Error(`durationSec 必须在 0.2..30 秒之间，收到：${String(opts.durationSec)}`);
  }
  const rawEnd = opts.endTime ?? (opts.durationSec !== undefined ? start + opts.durationSec : maxDur);
  if (clip && !clip.loop && rawEnd > clip.duration + 1e-6) {
    throw new Error(`非循环片段导出结束时间 (${rawEnd}s) 超出片段时长 (${clip.duration}s)，禁止尾帧冻结`);
  }
  const durationSec = rawEnd - start;
  if (!Number.isFinite(durationSec) || durationSec < 0.2 || durationSec > 30) {
    throw new Error(`导出时长必须在 0.2..30 秒之间，当前为 ${Math.round(durationSec * 1000) / 1000}s`);
  }
  const fps = Math.max(10, Math.min(60, Math.round(opts.fps ?? clip?.fps ?? 30)));
  const totalFrames = Math.max(2, Math.round(durationSec * fps));
  if (totalFrames > MAX_OFFSCREEN_VIDEO_FRAMES) {
    throw new Error(`总帧数 ${totalFrames} 超出上限 ${MAX_OFFSCREEN_VIDEO_FRAMES}，请缩短时长或降低 fps`);
  }
  if (opts.roi !== undefined && opts.cameraId !== undefined) {
    throw new Error("roi 与 cameraId 互斥，请仅指定其中一项");
  }
  const validatedRoi = opts.roi !== undefined ? validateWorldRoi(opts.roi) : undefined;
  let cameraTrack: CameraTrack | undefined;
  if (opts.cameraId !== undefined) {
    const hit = findCameraTrack(project, opts.cameraId);
    if (!hit) throw new Error(`未找到摄影机：${opts.cameraId}`);
    if (hit.keyframes.length === 0) throw new Error(`摄影机 "${hit.id}" 缺少关键帧`);
    cameraTrack = hit;
  }
  const fitMode = opts.fitMode === "contain" ? "contain" : "cover";
  const even = (v: number) => Math.max(256, Math.min(1920, Math.round(v / 2) * 2));
  const width = even(opts.width ?? cameraTrack?.width ?? 720);
  const height = even(opts.height ?? cameraTrack?.height ?? 720);
  const isAlphaFmt = format === "webm" || format === "mov";
  const clear: [number, number, number, number] =
    opts.background === "transparent" || (isAlphaFmt && opts.background === undefined)
      ? [0, 0, 0, 0]
      : opts.background === "light"
        ? [0.957, 0.965, 0.976, 1]
        : opts.background === "dark"
          ? [0.106, 0.106, 0.106, 1]
          : backdropToClearRgba(opts.backdrop ?? uiStore.get().view.backdrop);
  const includePhysics = Boolean(clip && opts.includePhysics !== false && project.physics.groups.length > 0);
  return {
    format,
    clip,
    motionName,
    start,
    end: rawEnd,
    durationSec,
    fps,
    totalFrames,
    width,
    height,
    clear,
    includePhysics,
    ...(validatedRoi ? { roi: validatedRoi } : {}),
    fitMode,
    ...(cameraTrack ? { cameraTrack } : {}),
  };
}

/**
 * 确定性离屏逐帧渲染 MPNG/MJPEG 并经服务端 FFmpeg 转码为 WebM Alpha、ProRes 4444 透明 MOV 或 H.264 MP4：
 * 支持不可变项目快照、独立 WebGL2 上下文、按字节限流的分块流式上传、进度回调与端到端取消。
 */
export async function renderLive2dClipToVideo(
  projectId: string,
  opts: VideoRenderOptions & {
    signal?: AbortSignal;
    onProgress?: (progress: VideoRenderProgress) => void;
    projectSnapshot?: Live2dProject;
    isolatedRenderer?: boolean;
    useChunkedUpload?: boolean;
    plan?: VideoRenderPlan;
  } = {},
): Promise<ExportVideoResponse> {
  const project = opts.projectSnapshot ?? docStore.get();
  const plan = opts.plan ?? validateVideoRenderPlan(project, uiStore.get().activeClipId, opts);
  const { format, clip, motionName, start, end, fps, totalFrames, width, height, clear, includePhysics } = plan;
  // webm 与 mov 均保留 Alpha 透明通道，必须使用无损 PNG 帧流；仅 mp4 使用轻量 MJPEG 帧流。
  const usesAlphaStream = format === "webm" || format === "mov";
  const streamMime = usesAlphaStream ? "video/x-mpng" : "video/x-mjpeg";
  const streamFileName = usesAlphaStream ? "capture.mpng" : "capture.mjpeg";
  const maxRawBytes = usesAlphaStream ? MAX_OFFSCREEN_MPNG_BYTES : MAX_OFFSCREEN_MJPEG_BYTES;

  const baseParams: Record<string, number> = {};
  for (const p of project.parameters) baseParams[p.id] = project.restPose[p.id] ?? p.default;

  const physEngines = includePhysics ? new Map<string, PhysicsEngine>() : null;
  const dt = 1 / fps;
  let warmedStartEval: ReturnType<typeof evaluateClip> | null = null;
  let warmedStartParams: Record<string, number> | null = null;
  if (clip && physEngines) {
    opts.onProgress?.({ phase: "warming_physics", renderedFrames: 0, totalFrames, uploadedBytes: 0 });
    throwIfAborted(opts.signal);
    const e0 = evaluateClip(clip, 0, { ...baseParams }, 1, { roles: project.parameterRoles });
    for (const g of project.physics.groups) {
      const eng = new PhysicsEngine({ fps: project.physics.fps, groups: [g] }, project.parameters);
      eng.stabilization({ ...e0.parameters });
      physEngines.set(g.id, eng);
    }
    const p0: Record<string, number> = {};
    applyPhysicsOverridesStep(project, physEngines, e0.parameters, p0, 0, clip.id);
    warmedStartEval = e0;
    warmedStartParams = p0;
    // 预热至 startTime（含非整数帧边界残余步长），保证首帧物理与 physicsBlendOverrides 严格对齐时间轴。
    const warmSteps = Math.floor(start * fps);
    for (let w = 1; w <= warmSteps; w++) {
      if (w % 60 === 0) throwIfAborted(opts.signal);
      const ew = evaluateClip(clip, w * dt, { ...baseParams }, 1, { roles: project.parameterRoles });
      const fp: Record<string, number> = {};
      applyPhysicsOverridesStep(project, physEngines, ew.parameters, fp, dt, clip.id);
      warmedStartEval = ew;
      warmedStartParams = fp;
    }
    const remain = start - warmSteps * dt;
    if (remain > 1e-6) {
      const es = evaluateClip(clip, start, { ...baseParams }, 1, { roles: project.parameterRoles });
      const sp: Record<string, number> = {};
      applyPhysicsOverridesStep(project, physEngines, es.parameters, sp, remain, clip.id);
      warmedStartEval = es;
      warmedStartParams = sp;
    }
  }

  const texSource = assets.asTextureSource();
  const videoRenderer = opts.isolatedRenderer ? createOffscreenVideoRenderer(width, height, texSource) : null;
  const useChunked = opts.useChunkedUpload === true;
  let uploadId: string | null = null;
  let uploadedBytes = 0;
  let finished = false;
  const quality = useChunked ? 0.88 : 0.9;

  try {
    throwIfAborted(opts.signal);
    if (useChunked) {
      const created = await startVideoUploadSession(projectId, format, motionName, fps, opts.signal);
      uploadId = created.uploadId;
    }

    const batchBlobs: Blob[] = [];
    let batchBytes = 0;
    const allBlobs: Blob[] = [];
    const yielder = createEventLoopYielder();
    let totalBytes = 0;
    let nextChunkIndex = 0;
    let prevTime = start;

    const flushBatch = async (renderedFrames: number) => {
      if (!uploadId || batchBlobs.length === 0) return;
      const chunkBlob = new Blob(batchBlobs, { type: streamMime });
      batchBlobs.length = 0;
      batchBytes = 0;
      opts.onProgress?.({ phase: "uploading", renderedFrames, totalFrames, uploadedBytes });
      await appendVideoUploadChunk(projectId, uploadId, chunkBlob, nextChunkIndex, opts.signal);
      nextChunkIndex += 1;
      uploadedBytes += chunkBlob.size;
    };

    try {
      for (let i = 0; i < totalFrames; i++) {
        throwIfAborted(opts.signal);
        const frameStartMs = performance.now();
        const t = Math.min(end, start + i * dt);
        const evaluated =
          i === 0 && warmedStartEval
            ? warmedStartEval
            : clip
              ? evaluateClip(clip, t, { ...baseParams }, 1, { roles: project.parameterRoles })
              : null;
        let frameParams: Record<string, number>;
        if (i === 0 && warmedStartParams) {
          frameParams = warmedStartParams;
        } else if (clip && evaluated && physEngines) {
          const stepDt = Math.max(0, t - prevTime);
          frameParams = {};
          applyPhysicsOverridesStep(project, physEngines, evaluated.parameters, frameParams, stepDt, clip.id);
        } else if (evaluated) {
          frameParams = evaluated.parameters;
        } else {
          frameParams = { ...baseParams };
        }
        prevTime = t;

        const evalOpts = evaluated
          ? {
              ...(evaluated.modelOpacity !== null ? { modelOpacity: evaluated.modelOpacity } : {}),
              partOpacities: evaluated.partOpacity,
            }
          : undefined;
        const staticRoiCam = plan.roi ? roiToCameraView(plan.roi, width, height, plan.fitMode) : undefined;
        const evalCam = plan.cameraTrack ? evaluateCameraAtTime(plan.cameraTrack, project, t, width, height) : null;
        const activeCam = evalCam ? evalCam.camera : staticRoiCam;
        const rotDeg = evalCam ? evalCam.rotationDeg : 0;

        let frameBlob: Blob;
        if (usesAlphaStream) {
          frameBlob = videoRenderer
            ? await videoRenderer.renderFramePngBlob(project, frameParams, {
                clear,
                ...(evalOpts ? { evalOpts } : {}),
                ...(activeCam ? { camera: activeCam, rotationDeg: rotDeg } : {}),
              })
            : await renderOffscreenFramePngBlob(project, texSource, frameParams, {
                width,
                height,
                clear,
                ...(evalOpts ? { evalOpts } : {}),
                ...(activeCam ? { camera: activeCam, rotationDeg: rotDeg } : {}),
              });
        } else {
          frameBlob = videoRenderer
            ? await videoRenderer.renderFrameJpegBlob(project, frameParams, {
                clear,
                quality,
                ...(evalOpts ? { evalOpts } : {}),
                ...(activeCam ? { camera: activeCam, rotationDeg: rotDeg } : {}),
              })
            : await renderOffscreenFrameJpegBlob(project, texSource, frameParams, {
                width,
                height,
                clear,
                quality,
                ...(evalOpts ? { evalOpts } : {}),
                ...(activeCam ? { camera: activeCam, rotationDeg: rotDeg } : {}),
              });
        }

        throwIfAborted(opts.signal);
        totalBytes += frameBlob.size;

        if (useChunked && uploadId) {
          if (batchBlobs.length > 0 && batchBytes + frameBlob.size > CHUNK_HARD_CAP_BYTES) {
            await flushBatch(i);
          }
          batchBlobs.push(frameBlob);
          batchBytes += frameBlob.size;
          if (batchBlobs.length >= CHUNK_FRAME_BATCH || batchBytes >= CHUNK_MAX_FLUSH_BYTES || i === totalFrames - 1) {
            await flushBatch(i + 1);
          }
        } else {
          if (totalBytes > maxRawBytes) {
            const label = usesAlphaStream ? "MPNG" : "MJPEG";
            throw new Error(
              `离屏 ${label} 帧流超过内存预算上限 ${Math.round(maxRawBytes / (1024 * 1024))}MB（已渲染 ${i + 1}/${totalFrames} 帧），请降低分辨率或缩短时长`,
            );
          }
          allBlobs.push(frameBlob);
          uploadedBytes = totalBytes;
        }

        opts.onProgress?.({ phase: "rendering", renderedFrames: i + 1, totalFrames, uploadedBytes });
        const frameCostMs = performance.now() - frameStartMs;
        if ((i + 1) % 2 === 0 || frameCostMs > 16) {
          await yielder.yieldNow();
        }
      }
    } finally {
      yielder.close();
    }

    throwIfAborted(opts.signal);
    opts.onProgress?.({ phase: "transcoding", renderedFrames: totalFrames, totalFrames, uploadedBytes });

    let uploaded: ExportVideoResponse;
    if (useChunked && uploadId) {
      uploaded = await finishVideoUploadSession(projectId, uploadId, opts.signal);
      finished = true;
    } else {
      const rawBlob = new Blob(allBlobs, { type: streamMime });
      if (allBlobs.length !== totalFrames || rawBlob.size < 64) {
        throw new Error(`离屏渲染帧流异常（frames=${allBlobs.length}/${totalFrames}, bytes=${rawBlob.size}）`);
      }
      uploaded = await uploadVideoForExport(
        projectId,
        new File([rawBlob], streamFileName, { type: streamMime }),
        format,
        motionName,
        fps,
        opts.signal,
      );
      finished = true;
    }

    return {
      ...uploaded,
      report: {
        ...(typeof uploaded.report === "object" && uploaded.report ? uploaded.report : {}),
        startTime: Math.round(start * 1000) / 1000,
        endTime: Math.round(end * 1000) / 1000,
        fps,
        ...(plan.roi ? { roi: plan.roi, fitMode: plan.fitMode } : {}),
        ...(plan.cameraTrack ? { cameraId: plan.cameraTrack.id } : {}),
      },
    };
  } finally {
    videoRenderer?.dispose();
    if (uploadId && !finished) {
      void cancelVideoUploadSession(projectId, uploadId);
    }
  }
}

export const renderLive2dClipToMp4 = renderLive2dClipToVideo;

/** 为顶栏「录屏」与导出弹窗生成确定性离屏导出参数（绑定摄影机、WebM/MOV 默认透明底、偶数对齐尺寸）。 */
export function buildDefaultClipVideoOptions(
  project: Live2dProject,
  activeClipId: string | null,
  opts: { clipId?: string; durationSec?: number; format?: Live2dVideoFormat } = {},
): VideoRenderOptions {
  const format: Live2dVideoFormat = opts.format ?? "webm";
  const isAlphaFmt = format === "webm" || format === "mov";
  const clip =
    (opts.clipId ? project.clips.find((c) => c.id === opts.clipId) : undefined) ??
    project.clips.find((c) => c.id === activeClipId) ??
    project.clips[0];
  const camTrack = clip ? findCameraTrackForClip(project, clip.id) : null;
  const evenCap = (v: number) => Math.max(256, Math.min(1920, Math.round(v / 2) * 2));
  let width: number;
  let height: number;
  if (camTrack && camTrack.width > 0 && camTrack.height > 0) {
    const scale = Math.min(1, 1920 / Math.max(camTrack.width, camTrack.height));
    width = evenCap(camTrack.width * scale);
    height = evenCap(camTrack.height * scale);
  } else {
    const cw = Math.max(1, project.canvas.width);
    const ch = Math.max(1, project.canvas.height);
    const scale = 1080 / Math.max(cw, ch);
    width = evenCap(cw * scale);
    height = evenCap(ch * scale);
  }
  const endTime = opts.durationSec ?? clip?.duration ?? 3;
  return {
    ...(isAlphaFmt
      ? { format, background: "transparent" as const }
      : { format: "mp4" as const, backdrop: uiStore.get().view.backdrop }),
    ...(clip ? { clipId: clip.id } : {}),
    startTime: 0,
    endTime,
    fps: clip?.fps ?? 30,
    width,
    height,
    includePhysics: true,
    ...(camTrack ? { cameraId: camTrack.id } : {}),
  };
}

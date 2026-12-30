import type { ImageConfig } from "../config";
import { fastPngEncode } from "../decompose/fast-image";
import type { Logger } from "../log";
import { RgbaImage } from "./image";
import type { ImageEditProvider, ImageEditReq, ImageEditRes } from "./provider";
import { decodeImageBytes, letterboxPad, letterboxUnpad, resizeImage } from "./raster-ops";

const MAX_OPENAI_IMAGES = 16;
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_RETRY_BASE_MS = 2_000;
const RETRYABLE_HTTP_STATUS = new Set([408, 429, 502, 503, 504]);
const PERMANENT_NET_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export interface OpenAiImagesOptions {
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
}

export interface ImageProviderHealthStatus {
  api: ImageConfig["api"];
  model: string;
  endpointOrigin: string;
  sameOriginAsProvider: boolean;
  reachable: boolean;
  status: "ok" | "auth_error" | "reachable_no_models" | "timeout" | "unreachable" | "http_error";
  latencyMs: number;
  httpStatus?: number;
  error?: string;
}

/** 仅保留 origin + pathname，剥离查询参数与内嵌凭据，防止日志与错误响应泄漏密钥。 */
export function sanitizeEndpointUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "invalid-url";
  }
}

/** 过滤继承的 Content-Type（如 application/json），避免破坏 multipart/form-data boundary。 */
export function stripContentTypeHeader(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (/^content-type$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

async function encodeFastRgbaPng(img: RgbaImage): Promise<Buffer> {
  return fastPngEncode({
    width: img.width,
    height: img.height,
    data: new Uint8ClampedArray(img.data),
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("请求已取消"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("请求已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function extractNetErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === "string" && direct) return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const cCode = (cause as { code?: unknown }).code;
    if (typeof cCode === "string" && cCode) return cCode;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const m = /\b(ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/.exec(msg);
  return m?.[1];
}

/** 轻量零计费探测生图网关连通性（严禁返回 apiKey 或请求头）。 */
export async function probeImageProviderHealth(
  cfg: ImageConfig,
  providerBaseUrl?: string,
  timeoutMs = 5_000,
): Promise<ImageProviderHealthStatus> {
  let endpointOrigin = "invalid-url";
  let sameOriginAsProvider = false;
  try {
    const imgOrigin = new URL(cfg.baseUrl).origin;
    endpointOrigin = imgOrigin;
    if (providerBaseUrl) {
      sameOriginAsProvider = imgOrigin === new URL(providerBaseUrl).origin;
    }
  } catch {
    return {
      api: cfg.api,
      model: cfg.model,
      endpointOrigin,
      sameOriginAsProvider: false,
      reachable: false,
      status: "unreachable",
      latencyMs: 0,
      error: "image.baseUrl 不是合法的 HTTP/HTTPS URL",
    };
  }

  const base = cfg.baseUrl.replace(/\/+$/, "");
  const probeUrl = `${base}/models`;
  const headers = stripContentTypeHeader(cfg.headers);
  if (cfg.api === "gemini-native" || cfg.api === "gemini-interactions") {
    // Google API key 仅接受 x-goog-api-key；附带 Authorization: Bearer 会触发 HTTP 401。
    headers["x-goog-api-key"] = cfg.apiKey;
  } else {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }

  const t0 = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - t0));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("timeout")), timeoutMs);
  try {
    const res = await fetch(probeUrl, { method: "GET", headers, signal: ctrl.signal });
    const ms = elapsed();
    if (res.ok) {
      return {
        api: cfg.api,
        model: cfg.model,
        endpointOrigin,
        sameOriginAsProvider,
        reachable: true,
        status: "ok",
        latencyMs: ms,
        httpStatus: res.status,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        api: cfg.api,
        model: cfg.model,
        endpointOrigin,
        sameOriginAsProvider,
        reachable: true,
        status: "auth_error",
        latencyMs: ms,
        httpStatus: res.status,
        error: `网关可达但鉴权被拒 (HTTP ${res.status})`,
      };
    }
    if (res.status === 404 || res.status === 405) {
      return {
        api: cfg.api,
        model: cfg.model,
        endpointOrigin,
        sameOriginAsProvider,
        reachable: true,
        status: "reachable_no_models",
        latencyMs: ms,
        httpStatus: res.status,
      };
    }
    return {
      api: cfg.api,
      model: cfg.model,
      endpointOrigin,
      sameOriginAsProvider,
      reachable: false,
      status: "http_error",
      latencyMs: ms,
      httpStatus: res.status,
      error: `生图网关健康探测返回 HTTP ${res.status}`,
    };
  } catch (err) {
    const ms = elapsed();
    const isTimeout = ctrl.signal.aborted;
    const code = extractNetErrorCode(err);
    const detail = code ? `${code}: ${err instanceof Error ? err.message : String(err)}` : err instanceof Error ? err.message : String(err);
    return {
      api: cfg.api,
      model: cfg.model,
      endpointOrigin,
      sameOriginAsProvider,
      reachable: false,
      status: isTimeout ? "timeout" : "unreachable",
      latencyMs: ms,
      error: isTimeout ? `生图网关探测超时 (>${timeoutMs}ms)` : `无法连接生图网关 (${endpointOrigin}): ${detail}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

interface OpenAiImageItem {
  b64_json?: string;
  url?: string;
}

interface OpenAiEditResp {
  data?: OpenAiImageItem[];
  error?: { message?: string };
}

function chooseCanvasSize(w: number, h: number): [number, number, string] {
  const ratio = w / h;
  if (ratio > 1.22) return [1536, 1024, "1536x1024"];
  if (ratio < 0.82) return [1024, 1536, "1024x1536"];
  return [1024, 1024, "1024x1024"];
}

/**
 * 将领域重绘遮罩（alpha > 0 为可编辑区）转换为 OpenAI /images/edits 要求的透明反转掩码（alpha = 0 为可编辑区）。
 */
function toOpenAiMask(paddedMask: RgbaImage): RgbaImage {
  const w = paddedMask.width;
  const h = paddedMask.height;
  const out = new RgbaImage(w, h);
  for (let i = 0; i < w * h; i++) {
    const idx = i * 4;
    const editable = paddedMask.data[idx + 3]! >= 16;
    out.data[idx + 3] = editable ? 0 : 255;
  }
  return out;
}

/**
 * 标准 OpenAI Images (/v1/images/edits) 适配器，使用配置的模型执行多图 Few-Shot 透明补全。
 */
export class OpenAiImagesProvider implements ImageEditProvider {
  readonly id = "openai-images";
  readonly defaultModel: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;

  constructor(
    private readonly cfg: ImageConfig,
    private readonly log: Logger,
    opts?: OpenAiImagesOptions,
  ) {
    this.defaultModel = cfg.model;
    this.timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxAttempts = Math.max(1, opts?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.retryBaseMs = opts?.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  }

  async edit(req: ImageEditReq, signal?: AbortSignal): Promise<ImageEditRes> {
    const model = req.modelOverride?.trim() || this.cfg.model;
    const [frameW, frameH, sizeStr] = chooseCanvasSize(req.target.width, req.target.height);
    const paddedTarget = letterboxPad(req.target, frameW, frameH);
    const paddedMask = letterboxPad(req.editMask, frameW, frameH);
    const openAiMask = toOpenAiMask(paddedMask.image);

    const blobs: { name: string; bytes: Buffer }[] = [];
    const notes: string[] = [];

    const targetPng = await encodeFastRgbaPng(paddedTarget.image);
    blobs.push({ name: "target.png", bytes: targetPng });
    notes.push("Image 1 is the target Live2D layer to complete in-place (keep unmasked pixels, line weight, and alpha silhouette style identical).");

    if (req.context && blobs.length < MAX_OPENAI_IMAGES) {
      const sameScale = req.context.width === req.target.width && req.context.height === req.target.height;
      const ctxPad = letterboxPad(req.context, frameW, frameH);
      const ctxPng = await encodeFastRgbaPng(ctxPad.image);
      blobs.push({ name: "context.png", bytes: ctxPng });
      notes.push(
        sameScale
          ? `Image ${blobs.length} is the pixel-aligned assembled character context cropped to the exact same region and scale as Image 1 (use it for skin/fur tone, line weight, shading direction, and exact anatomical alignment). Keep the unmasked subject strictly anchored at its exact pixel coordinates with zero shift or rescaling.`
          : `Image ${blobs.length} is the assembled character context with upper occluders visible for skin tone, shading direction, and anatomy alignment.`,
      );
    }

    for (let i = 0; i < req.exemplars.length && blobs.length + 2 <= MAX_OPENAI_IMAGES; i++) {
      const ex = req.exemplars[i]!;
      const [occPng, cleanPng] = await Promise.all([encodeFastRgbaPng(ex.occluded), encodeFastRgbaPng(ex.clean)]);
      const occIdx = blobs.length + 1;
      const cleanIdx = blobs.length + 2;
      blobs.push({ name: `exemplar_${i}_occluded.png`, bytes: occPng });
      blobs.push({ name: `exemplar_${i}_clean.png`, bytes: cleanPng });
      notes.push(`Few-shot example (${ex.label}): Image ${occIdx} shows occluded composite -> Image ${cleanIdx} shows the clean completed underlying Live2D layer.`);
    }

    for (let i = 0; i < req.references.length && blobs.length < MAX_OPENAI_IMAGES; i++) {
      const refPng = await encodeFastRgbaPng(req.references[i]!);
      blobs.push({ name: `reference_${i}.png`, bytes: refPng });
      notes.push(`Image ${blobs.length} is an additional artist style/structure reference.`);
    }

    const fullPrompt = `${notes.join("\n")}\n\nTask:\n${req.prompt}`;
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", fullPrompt);
    form.append("n", String(req.count));
    form.append("size", sizeStr);
    form.append("quality", req.quality);
    form.append("background", "transparent");
    form.append("output_format", "png");
    form.append("input_fidelity", "high");

    const imgField = blobs.length > 1 ? "image[]" : "image";
    for (const item of blobs) {
      const slice = new Uint8Array(item.bytes);
      const file = new File([slice], item.name, { type: "image/png" });
      form.append(imgField, file);
    }
    const maskBytes = await encodeFastRgbaPng(openAiMask);
    const maskSlice = new Uint8Array(maskBytes);
    const maskFile = new File([maskSlice], "mask.png", { type: "image/png" });
    form.append("mask", maskFile);

    const base = this.cfg.baseUrl.replace(/\/+$/, "");
    const url = `${base}/images/edits`;
    const safeUrl = sanitizeEndpointUrl(url);
    const headers: Record<string, string> = {
      ...stripContentTypeHeader(this.cfg.headers),
      Authorization: `Bearer ${this.cfg.apiKey}`,
    };

    const t0 = performance.now();
    let res: Response | null = null;
    let rawText = "";
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      const stepAbort = AbortSignal.timeout(this.timeoutMs);
      const combinedSignal = signal ? AbortSignal.any([signal, stepAbort]) : stepAbort;
      try {
        // 禁用 Bun 默认 300s socket 空闲超时，统一由 combinedSignal 控制。
        res = await fetch(url, { method: "POST", headers, body: form, timeout: false, signal: combinedSignal });
        rawText = await res.text();
        if (res.ok || !RETRYABLE_HTTP_STATUS.has(res.status) || attempt === this.maxAttempts - 1 || signal?.aborted) {
          break;
        }
      } catch (err) {
        const ms = Math.round(performance.now() - t0);
        const code = extractNetErrorCode(err);
        const detail = err instanceof Error ? err.message : String(err);
        // 永久建连/解析错误立即失败，避免连续空等两个 75s TCP 超时。
        if (signal?.aborted || (code && PERMANENT_NET_CODES.has(code)) || attempt === this.maxAttempts - 1) {
          this.log.warn("OpenAI 生图网络失败", { endpoint: safeUrl, model, ms, code: code ?? (stepAbort.aborted ? "TIMEOUT" : "NET") });
          throw new Error(
            `OpenAI 生图请求网络失败 (${safeUrl}, model=${model}, ${ms}ms): ${detail}；请检查 image.baseUrl 连通性或代理配置`,
          );
        }
      }
      await sleepAbortable((attempt + 1) * this.retryBaseMs, signal);
    }
    if (!res) {
      throw new Error(`OpenAI 生图请求未收到响应 (${safeUrl}, model=${model})`);
    }
    let payload: OpenAiEditResp = {};
    try {
      payload = rawText ? (JSON.parse(rawText) as OpenAiEditResp) : {};
    } catch {
      if (!res.ok) throw new Error(`OpenAI 生图网关 HTTP ${res.status} (${safeUrl}): ${rawText.slice(0, 240)}`);
      throw new Error(`OpenAI 生图网关返回了非 JSON 响应 (${safeUrl})`);
    }
    if (!res.ok) {
      const detail = payload.error?.message ?? rawText.slice(0, 240);
      throw new Error(`生图请求失败（HTTP ${res.status}, ${safeUrl}）：${detail}`);
    }
    const items = payload.data ?? [];
    if (items.length === 0) throw new Error("生图网关未返回任何候选图像");

    const candidates: RgbaImage[] = [];
    for (const item of items) {
      let bytes: Uint8Array;
      if (item.b64_json) {
        bytes = Buffer.from(item.b64_json, "base64");
      } else if (item.url) {
        // 禁用 Bun 默认 300s socket 空闲超时，统一由调用方 signal 控制。
        const dl = await fetch(item.url, { headers, timeout: false, signal });
        if (!dl.ok) throw new Error(`拉取候选图失败（HTTP ${dl.status}）`);
        const arr = await dl.arrayBuffer();
        bytes = new Uint8Array(arr);
      } else {
        throw new Error("生图响应条目缺少 b64_json 与 url");
      }
      const decoded = await decodeImageBytes(bytes);
      const alignedFrame =
        decoded.width === frameW && decoded.height === frameH
          ? decoded
          : resizeImage(decoded, frameW, frameH);
      const unpadded = letterboxUnpad(alignedFrame, paddedTarget.box, req.target.width, req.target.height);
      candidates.push(unpadded);
    }

    const ms = Math.round(performance.now() - t0);
    this.log.info("OpenAI 局部生图完成", { model, count: candidates.length, size: sizeStr, ms });
    return { provider: this.id, model, candidates };
  }
}

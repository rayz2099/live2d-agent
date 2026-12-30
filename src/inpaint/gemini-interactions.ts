/**
 * Gemini Interactions API（POST /v1beta/interactions）原生多图透明 RGBA 拆层适配器。
 *
 * 独立实现要点（Clean-Room）：
 * 1. 支持自定义 baseUrl、model 与 Api-Revision 头，直出多张原生透明 RGBA PNG；
 * 2. 严格门禁：拒收 JPEG 魔数伪装 PNG、拒收非 PNG、拒收全不透明前景层、拒收假棋盘格纹理；
 * 3. 全局并发信号量：重试退避 sleep 前先释放槽位，避免失败请求饿死并发通道。
 */
import type { ImageConfig } from "../config";
import { fastDecodeImage } from "../decompose/fast-image";
import { detectFakeCheckerboard } from "../decompose/l2d-audit";
import type { Logger } from "../log";
import { IMAGE_API_DEFAULTS } from "../settings/image-defaults";
import { RgbaImage } from "./image";
import type { ImageEditProvider, ImageEditReq, ImageEditRes } from "./provider";
import { encodePngBytes, resizeImage } from "./raster-ops";

const DEFAULT_API_REVISION = IMAGE_API_DEFAULTS["gemini-interactions"].apiRevision ?? "2026-05-20";
const DEFAULT_MAX_CONCURRENCY = 4;
const MAX_ATTEMPTS = 4;
const REQUEST_TIMEOUT_MS = 180_000;
const SYNC_TIMEOUT_MS = 900_000;
const POLL_DEADLINE_MS = 600_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;

export interface MultiLayerDecomposeReq {
  imagePng: Buffer;
  extraRefs?: Buffer[];
  prompt: string;
  expectedLayers: number;
  imageSize?: "1K" | "2K" | "4K";
  aspectRatio?: string;
  /** 默认关闭：避免 GET /interactions/{id} 回显超大输入图导致 Google 存储读限速。 */
  background?: boolean;
}

export interface MultiLayerDecomposeRes {
  provider: string;
  model: string;
  layersPng: Buffer[];
}

interface InteractionsOutputBlock {
  type?: string;
  mime_type?: string;
  mimeType?: string;
  data?: string;
  text?: string;
}

interface InteractionsResp {
  id?: string;
  status?: string;
  outputs?: InteractionsOutputBlock[];
  steps?: Array<{ type?: string; content?: InteractionsOutputBlock[] }>;
  output_image?: { mime_type?: string; data?: string };
  error?: { code?: number; message?: string };
}

class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(private readonly limit: number) {}
  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active++;
  }
  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}

/** 将外部取消信号与单次请求超时信号合并，防止调用方传入信号时绕过超时保护。 */
function combineTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function pickNearestAspectRatio(w: number, h: number): string {
  const ratio = w / Math.max(1, h);
  const candidates: Array<[string, number]> = [
    ["1:1", 1],
    ["3:4", 3 / 4],
    ["2:3", 2 / 3],
    ["9:16", 9 / 16],
    ["4:3", 4 / 3],
    ["3:2", 3 / 2],
    ["16:9", 16 / 9],
  ];
  let best = candidates[0]!;
  let bestErr = Infinity;
  for (const cand of candidates) {
    const err = Math.abs(Math.log(ratio / cand[1]));
    if (err < bestErr) {
      bestErr = err;
      best = cand;
    }
  }
  return best[0];
}

function extractImageBlocks(resp: InteractionsResp): Buffer[] {
  const raw: string[] = [];
  if (Array.isArray(resp.outputs)) {
    for (const block of resp.outputs) {
      if (block.data && (block.type === "image" || (block.mime_type ?? block.mimeType ?? "").startsWith("image/"))) {
        raw.push(block.data);
      }
    }
  }
  if (raw.length === 0 && Array.isArray(resp.steps)) {
    const modelOutputSteps = resp.steps.filter((s) => s.type === "model_output");
    const targetSteps = modelOutputSteps.length > 0 ? modelOutputSteps : resp.steps;
    for (const step of targetSteps) {
      for (const block of step.content ?? []) {
        if (block.data && (block.type === "image" || (block.mime_type ?? block.mimeType ?? "").startsWith("image/"))) {
          raw.push(block.data);
        }
      }
    }
  }
  if (raw.length === 0 && resp.output_image?.data) {
    raw.push(resp.output_image.data);
  }
  return raw.map((b64) => Buffer.from(b64.includes(",") ? b64.slice(b64.indexOf(",") + 1).trim() : b64.trim(), "base64"));
}

function hasAnyTransparency(rgba: { data: Uint8ClampedArray }): boolean {
  for (let i = 3; i < rgba.data.length; i += 4) {
    if (rgba.data[i]! < 255) return true;
  }
  return false;
}

/** 判定生图适配器是否具备原生多图透明 RGBA 拆层能力。 */
export function isMultiLayerImageProvider(provider: ImageEditProvider): provider is GeminiInteractionsProvider {
  return typeof (provider as Partial<GeminiInteractionsProvider>).decomposeLayers === "function";
}

/** Gemini Interactions API 原生多图层 RGBA 拆层与编辑适配器。 */
export class GeminiInteractionsProvider implements ImageEditProvider {
  readonly id = "gemini-interactions";
  readonly defaultModel: string;
  private readonly apiRevision: string;
  private readonly sem: Semaphore;

  constructor(
    private readonly cfg: ImageConfig,
    private readonly log: Logger,
    maxConcurrency = DEFAULT_MAX_CONCURRENCY,
    private readonly retryBaseMs = 1500,
    private readonly pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  ) {
    this.defaultModel = cfg.model;
    this.apiRevision = cfg.apiRevision?.trim() || DEFAULT_API_REVISION;
    this.sem = new Semaphore(Math.max(1, maxConcurrency));
  }

  /** 轮询幂等 GET /interactions/{id} 直至终态，瞬时网络或 429/5xx 错误仅重试 GET，杜绝重复 POST 扣费。 */
  private async pollInteraction(
    base: string,
    interactionId: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<InteractionsResp> {
    const pollHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() !== "content-type") pollHeaders[k] = v;
    }
    const pollUrl = `${base}/interactions/${encodeURIComponent(interactionId)}`;
    const deadline = Date.now() + POLL_DEADLINE_MS;
    let transientErrs = 0;

    while (Date.now() < deadline) {
      await sleepAbortable(this.pollIntervalMs, signal);
      try {
        const res = await fetch(pollUrl, {
          method: "GET",
          headers: pollHeaders,
          // 禁用 Bun 默认 300s socket 空闲超时，由 combineTimeoutSignal 统一控制总超时。
          timeout: false,
          signal: combineTimeoutSignal(signal, REQUEST_TIMEOUT_MS),
        });
        if (res.status === 429 || res.status >= 500) {
          transientErrs++;
          this.log.warn("Gemini Interactions 轮询遇瞬时状态码，准备重试 GET", {
            interactionId,
            status: res.status,
            transientErrs,
          });
          await sleepAbortable(Math.min(10_000, transientErrs * this.retryBaseMs), signal);
          continue;
        }
        const rawText = await res.text();
        let parsed: InteractionsResp = {};
        try {
          parsed = rawText ? (JSON.parse(rawText) as InteractionsResp) : {};
        } catch {
          if (res.ok) {
            throw Object.assign(
              new Error(`Gemini Interactions 轮询返回非 JSON (HTTP ${res.status}): ${rawText.slice(0, 200)}`),
              { noRetry: true },
            );
          }
        }
        if (!res.ok) {
          const msg = parsed.error?.message ?? rawText.slice(0, 240);
          throw Object.assign(
            new Error(`Gemini Interactions 轮询失败 (HTTP ${res.status}, id=${interactionId}): ${msg}`),
            { noRetry: true },
          );
        }
        transientErrs = 0;
        if (parsed.status === "completed") return parsed;
        if (parsed.status === "failed" || parsed.status === "cancelled" || parsed.status === "incomplete") {
          const detail = parsed.error?.message ?? "";
          throw Object.assign(
            new Error(`Gemini Interactions 异步任务终态异常 (${parsed.status}, id=${interactionId})${detail ? `: ${detail}` : ""}`),
            { noRetry: true },
          );
        }
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        if ((e as { noRetry?: boolean }).noRetry || signal?.aborted) throw e;
        transientErrs++;
        this.log.warn("Gemini Interactions 轮询网络/超时抖动，继续重试 GET", {
          interactionId,
          error: e.message,
          transientErrs,
        });
        if (Date.now() >= deadline) break;
        await sleepAbortable(Math.min(10_000, transientErrs * this.retryBaseMs), signal);
      }
    }
    throw Object.assign(
      new Error(`Gemini Interactions 异步任务轮询超时 (>${Math.round(POLL_DEADLINE_MS / 1000)}s, id=${interactionId})`),
      { noRetry: true },
    );
  }

  /** 增量 O(N) 解析 SSE 帧，实时提取 model_output 图层并跳过 thought/user_input，避免全量正则 split 退化。 */
  private async readSseImages(
    res: Response,
    attemptStartMs: number,
    stats: { sseFrames: number; thoughtDeltas: number; lastEventMs: number },
  ): Promise<Buffer[]> {
    const reader = res.body?.getReader();
    if (!reader) {
      throw Object.assign(new Error("Gemini Interactions SSE 响应体为空"), { noRetry: true });
    }
    const decoder = new TextDecoder();
    const stepTypes = new Map<number, string>();
    const imgs: Buffer[] = [];
    let buf = "";
    let pendingCr = false;

    const processFrame = (frame: string): void => {
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length === 0) return;
      const raw = dataLines.join("\n").trim();
      if (!raw || raw === "[DONE]") return;
      let obj: {
        event_type?: string;
        index?: number;
        step?: { type?: string };
        delta?: InteractionsOutputBlock;
        interaction?: InteractionsResp;
        error?: { code?: number; message?: string };
      };
      try {
        obj = JSON.parse(raw);
      } catch {
        this.log.warn("Gemini Interactions SSE 忽略无法解析的帧", { sample: raw.slice(0, 120) });
        return;
      }
      stats.sseFrames++;
      stats.lastEventMs = Math.round(performance.now() - attemptStartMs);
      if (obj.event_type === "interaction.failed" || obj.event_type === "error" || obj.error) {
        const msg = obj.error?.message ?? raw.slice(0, 240);
        throw Object.assign(new Error(`Gemini Interactions SSE 异常 (${obj.event_type ?? "error"}): ${msg}`), { noRetry: true });
      }
      if (obj.event_type === "step.start" && typeof obj.index === "number" && obj.step?.type) {
        stepTypes.set(obj.index, obj.step.type);
        return;
      }
      if ((obj.event_type === "step.delta" || obj.event_type === "content.delta") && obj.delta) {
        const stepType = typeof obj.index === "number" ? stepTypes.get(obj.index) : undefined;
        if (stepType === "thought") {
          stats.thoughtDeltas++;
          return;
        }
        if (stepType === "user_input") return;
        const mime = obj.delta.mime_type ?? obj.delta.mimeType ?? "";
        if (obj.delta.data && (obj.delta.type === "image" || mime.startsWith("image/"))) {
          const b64 = obj.delta.data;
          const imgBuf = Buffer.from(b64.includes(",") ? b64.slice(b64.indexOf(",") + 1).trim() : b64.trim(), "base64");
          imgs.push(imgBuf);
          this.log.info("Gemini Interactions SSE 收到图层", {
            model: this.cfg.model,
            layer: imgs.length,
            bytes: imgBuf.byteLength,
            ms: Math.round(performance.now() - attemptStartMs),
          });
        }
        return;
      }
      if (obj.event_type === "interaction.completed" && imgs.length === 0 && obj.interaction) {
        imgs.push(...extractImageBlocks(obj.interaction));
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const rawChunk = decoder.decode(value, { stream: true });
        const normalized: string = (pendingCr ? "\r" + rawChunk : rawChunk).replace(/\r\n/g, "\n");
        pendingCr = normalized.endsWith("\r");
        const chunk = pendingCr ? normalized.slice(0, -1) : normalized;
        if (!chunk) continue;
        const searchFrom = Math.max(0, buf.length - 1);
        buf += chunk;
        let sep: number;
        let start = searchFrom;
        while ((sep = buf.indexOf("\n\n", start)) !== -1) {
          const frame = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          start = 0;
          processFrame(frame);
        }
      }
      const tail = decoder.decode() + (pendingCr ? "\r" : "");
      buf += tail.replace(/\r\n/g, "\n");
      if (buf.trim().length > 0) {
        for (const frame of buf.split("\n\n")) {
          if (frame.trim().length > 0) processFrame(frame);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return imgs;
  }

  /** 执行单次多图透明 RGBA 拆层请求，内置魔数校验、假棋盘格拒收与退避释放信号量重试。 */
  async decomposeLayers(req: MultiLayerDecomposeReq, signal?: AbortSignal): Promise<MultiLayerDecomposeRes> {
    if (!req.imagePng || req.imagePng.byteLength === 0) {
      throw new Error("Gemini Interactions 输入 PNG 不能为空");
    }
    const decodedIn = await fastDecodeImage(req.imagePng);
    const aspectRatio = req.aspectRatio ?? pickNearestAspectRatio(decodedIn.width, decodedIn.height);
    const base = this.cfg.baseUrl.replace(/\/+$/, "");
    const useBackground = req.background === true;
    const url = useBackground ? `${base}/interactions` : `${base}/interactions?alt=sse`;
    const headers: Record<string, string> = {
      ...this.cfg.headers,
      "Content-Type": "application/json",
      "x-goog-api-key": this.cfg.apiKey,
      "Api-Revision": this.apiRevision,
      ...(useBackground ? {} : { Accept: "text/event-stream, application/json" }),
    };

    const inputParts: Array<Record<string, unknown>> = [
      { type: "text", text: req.prompt },
      { type: "image", mime_type: "image/png", data: req.imagePng.toString("base64") },
      ...(req.extraRefs ?? []).map((ref) => ({
        type: "image",
        mime_type: "image/png",
        data: ref.toString("base64"),
      })),
    ];
    const body = JSON.stringify({
      model: this.cfg.model,
      ...(useBackground ? { background: true } : { stream: true }),
      input: inputParts,
      generation_config: { thinking_level: "high" },
      response_format: {
        type: "image",
        mime_type: "image/png",
        image_size: req.imageSize ?? "2K",
        aspect_ratio: aspectRatio,
      },
    });

    this.log.info("Gemini Interactions 开始请求", {
      model: this.cfg.model,
      expectedLayers: req.expectedLayers,
      payloadBytes: body.length,
      background: useBackground,
      stream: !useBackground,
    });

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let retryWaitMs = 0;
      let attemptStartMs = 0;
      const sseStats = { sseFrames: 0, thoughtDeltas: 0, lastEventMs: 0 };
      await this.sem.acquire();
      try {
        attemptStartMs = performance.now();
        const res = await fetch(url, {
          method: "POST",
          headers,
          body,
          // 禁用 Bun 默认 300s 粗时间轮 socket 空闲超时，防止单图静默扩散期间被本地掐断。
          timeout: false,
          signal: combineTimeoutSignal(signal, useBackground ? REQUEST_TIMEOUT_MS : SYNC_TIMEOUT_MS),
        });
        const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
        if (!res.ok) {
          const rawText = await res.text();
          let parsed: InteractionsResp = {};
          try {
            parsed = rawText ? (JSON.parse(rawText) as InteractionsResp) : {};
          } catch {
            // 非 JSON 错误体直接回退到 rawText 摘要。
          }
          const msg = parsed.error?.message ?? rawText.slice(0, 240);
          if (res.status === 400 && /(?:prohibited|safety|blocked)/i.test(msg)) {
            throw Object.assign(new Error(`Gemini Interactions 安全拦截 (HTTP 400): ${msg}`), { noRetry: true });
          }
          if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404) {
            throw Object.assign(new Error(`Gemini Interactions 请求失败 (HTTP ${res.status}): ${msg}`), { noRetry: true });
          }
          lastErr = new Error(`Gemini Interactions HTTP ${res.status}: ${msg}`);
          retryWaitMs = (attempt + 1) * this.retryBaseMs;
        } else {
          // HTTP 200 响应已受理/计费：优先按 SSE 流式增量提取图层，非流式 JSON 仍保留兼容与 async 轮询。
          let imgs: Buffer[];
          if (contentType.includes("text/event-stream")) {
            imgs = await this.readSseImages(res, attemptStartMs, sseStats);
          } else {
            const rawText = await res.text();
            let parsed: InteractionsResp = {};
            try {
              parsed = rawText ? (JSON.parse(rawText) as InteractionsResp) : {};
            } catch {
              throw Object.assign(
                new Error(`Gemini Interactions 返回非 JSON (HTTP ${res.status}): ${rawText.slice(0, 200)}`),
                { noRetry: true },
              );
            }
            const shouldPoll =
              Boolean(parsed.id) &&
              (parsed.status === "in_progress" ||
                parsed.status === "queued" ||
                (parsed.status !== "completed" && extractImageBlocks(parsed).length === 0 && !parsed.error));
            const finalResp = shouldPoll
              ? await this.pollInteraction(base, parsed.id!, headers, signal)
              : parsed;
            imgs = extractImageBlocks(finalResp);
          }
          const minLayers = req.expectedLayers === 1 ? 1 : 2;
          if (imgs.length < minLayers) {
            throw Object.assign(
              new Error(`Gemini Interactions 返回层数不足：期望 ${req.expectedLayers} 层（至少 ${minLayers} 层），实际 ${imgs.length} 层`),
              { noRetry: true },
            );
          }
          if (imgs.length !== req.expectedLayers) {
            this.log.warn("Gemini Interactions 返回层数与期望不符，保留已计费结果", {
              expected: req.expectedLayers,
              actual: imgs.length,
            });
          }
          for (let i = 0; i < imgs.length; i++) {
            let rgba;
            try {
              rgba = await fastDecodeImage(imgs[i]!, { strictPng: true });
            } catch (err) {
              const e = err instanceof Error ? err : new Error(String(err));
              throw Object.assign(e, { noRetry: true });
            }
            const checker = detectFakeCheckerboard(rgba);
            if (checker.detected) {
              throw Object.assign(
                new Error(`layer[${i}] 检测到假透明棋盘格: ${checker.reason}`),
                { noRetry: true },
              );
            }
            if (i >= 1 && !hasAnyTransparency(rgba)) {
              throw Object.assign(
                new Error(`layer[${i}] 缺少透明通道（前景层必须为原生透明 RGBA）`),
                { noRetry: true },
              );
            }
          }
          this.log.info("Gemini Interactions 多层拆解完成", {
            model: this.cfg.model,
            layers: imgs.length,
            ms: Math.round(performance.now() - attemptStartMs),
          });
          return { provider: this.id, model: this.cfg.model, layersPng: imgs };
        }
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        const elapsedMs = attemptStartMs > 0 ? performance.now() - attemptStartMs : 0;
        this.log.warn("Gemini Interactions 请求异常", {
          model: this.cfg.model,
          attempt: attempt + 1,
          expectedLayers: req.expectedLayers,
          elapsedMs: Math.round(elapsedMs),
          errName: e.name,
          error: e.message,
          sseFrames: sseStats.sseFrames,
          thoughtDeltas: sseStats.thoughtDeltas,
          lastEventMs: sseStats.lastEventMs,
        });
        // 慢请求超时或已耗 >60s 不再重放 POST，杜绝 4x600s 卡死与重复扣费。
        if ((e as { noRetry?: boolean }).noRetry || signal?.aborted || e.name === "TimeoutError" || elapsedMs > 60_000) {
          throw e;
        }
        lastErr = e;
        retryWaitMs = (attempt + 1) * this.retryBaseMs;
      } finally {
        this.sem.release();
      }
      // 关键：信号量已释放后再退避休眠，避免阻塞并发通道。
      if (attempt < MAX_ATTEMPTS - 1 && retryWaitMs > 0) {
        await sleepAbortable(retryWaitMs, signal);
      }
    }
    throw lastErr ?? new Error("Gemini Interactions 多层拆解失败");
  }

  /** 兼容单层 ImageEditProvider 接口，供现有 peel / inpaint / variant 复用。 */
  async edit(req: ImageEditReq, signal?: AbortSignal): Promise<ImageEditRes> {
    const targetPng = encodePngBytes(req.target);
    const refs = req.context ? [encodePngBytes(req.context)] : [];
    const out: RgbaImage[] = [];
    for (let i = 0; i < req.count; i++) {
      const res = await this.decomposeLayers(
        {
          imagePng: targetPng,
          extraRefs: refs,
          prompt: `${req.prompt}\nReturn 1 completed transparent RGBA PNG aligned exactly to the target frame.`,
          expectedLayers: 1,
          imageSize: "2K",
        },
        signal,
      );
      const rgba = await fastDecodeImage(res.layersPng[0]!, { strictPng: true });
      const img = new RgbaImage(rgba.width, rgba.height, new Uint8Array(rgba.data));
      out.push(resizeImage(img, req.target.width, req.target.height));
    }
    return { provider: this.id, model: this.cfg.model, candidates: out };
  }
}

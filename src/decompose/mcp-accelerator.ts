import type {
  AcceleratorConfig,
  AcceleratorEngineInfo,
  AcceleratorInput,
  AcceleratorLayerOutput,
  AcceleratorOutput,
  DecomposeAcceleratorPort,
  DecomposeEngineCategory,
} from "./types";

export const DEFAULT_TOOL_NAME = "decompose_layers";
export const DEFAULT_ACCELERATOR_TIMEOUT_MS = 600_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
export const RPC_STEP_TIMEOUT_MS = 60_000;
export const ASYNC_POLL_INTERVAL_MS = 1_500;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const SENSITIVE_KEY_RE = /(?:key|token|secret|auth|pass|cookie|header|credential)/i;
const VALID_CATEGORIES = new Set<DecomposeEngineCategory>([
  "macro_layered",
  "anatomy_slots",
  "segment_cutout",
  "inpaint_peel",
]);

/** 外部拆图加速器探活结果（严格脱敏，不包含任何请求头或密钥字段）。 */
export interface AcceleratorHealthStatus {
  name: string;
  url: string;
  toolName: string;
  reachable: boolean;
  status: string;
  latencyMs: number;
  supportsAsync?: boolean;
  defaultEngine?: string;
  gpu?: Record<string, unknown>;
  engines?: AcceleratorEngineInfo[];
  tools?: string[];
  details?: Record<string, unknown>;
  error?: string;
}

/** 外部拆图加速器调用异常，携带 HTTP 与 JSON-RPC 状态码以便上层精确诊断与阻断。 */
export class DecomposeAcceleratorError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
    readonly rpcCode?: number,
  ) {
    super(message);
    this.name = "DecomposeAcceleratorError";
  }
}

interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: {
    uri?: string;
    mimeType?: string;
    blob?: string;
    text?: string;
  };
}

interface McpRpcReply {
  jsonrpc?: string;
  id?: number | string | null;
  result?: {
    content?: McpContentBlock[];
    structuredContent?: unknown;
    tools?: Array<{ name?: unknown }>;
    isError?: boolean;
  };
  error?: {
    code?: number;
    message?: string;
  };
}

/** 过滤健康检查返回中的潜在敏感字段，防止上游误回传凭据或请求头进入前端与日志。 */
function sanitizeHealthDetails(raw: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (SENSITIVE_KEY_RE.test(key)) continue;
    const val = raw[key];
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      safe[key] = val;
    } else if (Array.isArray(val)) {
      const prims = val.filter((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean");
      if (prims.length === val.length) safe[key] = prims;
    }
  }
  return safe;
}

/** 解析并清洗远端引擎能力数组，过滤异常字段防止非预期结构进入前端。 */
function parseEngineInfoList(raw: unknown): AcceleratorEngineInfo[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AcceleratorEngineInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!id) continue;
    const rawCat = typeof obj.category === "string" ? obj.category.trim() : "";
    const category: DecomposeEngineCategory = VALID_CATEGORIES.has(rawCat as DecomposeEngineCategory)
      ? (rawCat as DecomposeEngineCategory)
      : "macro_layered";
    const info: AcceleratorEngineInfo = {
      id,
      name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : id,
      category,
      description: typeof obj.description === "string" ? obj.description : "",
      available: obj.available === true,
      ...(typeof obj.error === "string" || obj.error === null ? { error: obj.error as string | null } : {}),
      ...(typeof obj.supportsAsync === "boolean" ? { supportsAsync: obj.supportsAsync } : {}),
      ...(typeof obj.supportsPrompt === "boolean" ? { supportsPrompt: obj.supportsPrompt } : {}),
      ...(typeof obj.supportsLayerPlan === "boolean" ? { supportsLayerPlan: obj.supportsLayerPlan } : {}),
      ...(typeof obj.supportsBbox === "boolean" ? { supportsBbox: obj.supportsBbox } : {}),
      ...(Array.isArray(obj.resolutions)
        ? { resolutions: obj.resolutions.filter((n): n is number => typeof n === "number" && Number.isInteger(n)) }
        : {}),
      ...(typeof obj.defaultResolution === "number" || obj.defaultResolution === null
        ? { defaultResolution: obj.defaultResolution as number | null }
        : {}),
      ...(typeof obj.maxLayers === "number" || obj.maxLayers === null
        ? { maxLayers: obj.maxLayers as number | null }
        : {}),
      ...(Array.isArray(obj.presets)
        ? { presets: obj.presets.filter((s): s is string => typeof s === "string" && s.trim().length > 0) }
        : {}),
      ...(obj.optionsSchema && typeof obj.optionsSchema === "object" && !Array.isArray(obj.optionsSchema)
        ? { optionsSchema: obj.optionsSchema as Record<string, unknown> }
        : {}),
    };
    out.push(info);
  }
  return out;
}

/** 严格解码非空 Base64 载荷，拒绝空串或畸形编码导致的静默空图。 */
function decodeStrictBase64(raw: unknown, fieldName: string): Buffer {
  if (typeof raw !== "string") {
    throw new DecomposeAcceleratorError(`加速器载荷字段 ${fieldName} 必须为 Base64 字符串`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new DecomposeAcceleratorError(`加速器载荷字段 ${fieldName} 不能为空`);
  }
  const cleanB64 = trimmed.includes(",") ? trimmed.slice(trimmed.indexOf(",") + 1).trim() : trimmed;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(cleanB64)) {
    throw new DecomposeAcceleratorError(`加速器载荷字段 ${fieldName} 包含非法 Base64 字符`);
  }
  const buf = Buffer.from(cleanB64, "base64");
  if (buf.byteLength === 0) {
    throw new DecomposeAcceleratorError(`加速器载荷字段 ${fieldName} 解码结果为空字节`);
  }
  return buf;
}

/** 校验并解析图层结构载荷，拒绝空图层列表与缺失几何定位的畸形返回。 */
function parseStructuredPayload(raw: unknown, accName: string): AcceleratorOutput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} 返回了非对象结构化载荷`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format === "psd") {
    const psdBuffer = decodeStrictBase64(obj.psdBase64, "psdBase64");
    return { kind: "psd", psdBuffer };
  }
  if (obj.format === "layers") {
    const canvasRaw = obj.canvas;
    if (typeof canvasRaw !== "object" || canvasRaw === null || Array.isArray(canvasRaw)) {
      throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} 缺少合法 canvas 尺寸字段`);
    }
    const cObj = canvasRaw as Record<string, unknown>;
    const cw = cObj.width;
    const ch = cObj.height;
    const validCanvas =
      typeof cw === "number" &&
      typeof ch === "number" &&
      Number.isInteger(cw) &&
      Number.isInteger(ch) &&
      cw > 0 &&
      ch > 0;
    if (!validCanvas) {
      throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} 返回了非法 canvas 尺寸: ${String(cw)}x${String(ch)}`);
    }

    const rawLayers = obj.layers;
    if (!Array.isArray(rawLayers) || rawLayers.length === 0) {
      throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} 返回了空的图层列表`);
    }

    const layers: AcceleratorLayerOutput[] = [];
    for (let i = 0; i < rawLayers.length; i++) {
      const item = rawLayers[i];
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} layers[${i}] 必须为对象`);
      }
      const lObj = item as Record<string, unknown>;
      const layerName = typeof lObj.name === "string" ? lObj.name.trim() : "";
      if (!layerName) {
        throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} layers[${i}] 缺少非空 name`);
      }
      const left = lObj.left;
      const top = lObj.top;
      if (typeof left !== "number" || !Number.isFinite(left) || typeof top !== "number" || !Number.isFinite(top)) {
        throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} layers[${i}] 缺少合法数值坐标 left/top`);
      }
      const png = decodeStrictBase64(lObj.pngBase64, `layers[${i}].pngBase64`);
      const outLayer: AcceleratorLayerOutput = {
        name: layerName,
        left: Math.round(left),
        top: Math.round(top),
        png,
      };
      if (typeof lObj.group === "string" && lObj.group.trim()) {
        outLayer.group = lObj.group.trim();
      }
      if (Array.isArray(lObj.tags)) {
        outLayer.tags = lObj.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
      }
      if (typeof lObj.hidden === "boolean") {
        outLayer.hidden = lObj.hidden;
      }
      layers.push(outLayer);
    }
    return { kind: "layers", canvas: { width: cw, height: ch }, layers };
  }
  throw new DecomposeAcceleratorError(
    `MCP 加速器 ${accName} 返回了未知 format: ${String(obj.format)}（仅接受 "psd" | "layers"）`,
  );
}

/** 从 MCP 工具返回中提取原始 JSON 对象（用于 submit/status/capabilities/cancel）。 */
function extractJsonObject(reply: McpRpcReply, accName: string, actionLabel: string): Record<string, unknown> {
  const result = reply.result;
  if (!result) {
    throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} ${actionLabel} 缺少 result 字段`);
  }
  const content = result.content ?? [];
  if (result.isError) {
    const errText = content.find((c) => c.type === "text")?.text ?? "远端工具标记 isError=true";
    throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} ${actionLabel} 失败: ${errText}`);
  }
  if (result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent)) {
    return result.structuredContent as Record<string, unknown>;
  }
  const textBlock = content.find((c) => c.type === "text" && typeof c.text === "string");
  if (!textBlock?.text) {
    throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} ${actionLabel} 未返回有效载荷`);
  }
  try {
    const parsed = JSON.parse(textBlock.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("非对象 JSON");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} ${actionLabel} JSON 解析失败: ${textBlock.text.slice(0, 160)}`);
  }
}

/** 解析 MCP resource/blob 内容块，支持服务端直接以二进制资源块回传 PSD。 */
function parseResourceContent(blocks: McpContentBlock[], accName: string): AcceleratorOutput | null {
  for (const block of blocks) {
    if (block.type !== "resource" || !block.resource?.blob) continue;
    const mime = (block.resource.mimeType ?? "").toLowerCase();
    const uri = (block.resource.uri ?? "").toLowerCase();
    const isPsd = mime.includes("photoshop") || uri.endsWith(".psd");
    if (isPsd) {
      const psdBuffer = decodeStrictBase64(block.resource.blob, "resource.blob");
      return { kind: "psd", psdBuffer };
    }
    if (mime.includes("json")) {
      const jsonBuf = decodeStrictBase64(block.resource.blob, "resource.blob");
      const jsonText = jsonBuf.toString("utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        throw new DecomposeAcceleratorError(`MCP 加速器 ${accName} resource JSON 解析失败`);
      }
      return parseStructuredPayload(parsed, accName);
    }
  }
  return null;
}

/** 校验并规范化外部 MCP HTTP 加速器配置，缺项或非法协议立即报错，不做隐式兜底。 */
function validateConfig(cfg: AcceleratorConfig): {
  name: string;
  url: string;
  toolName: string;
  defaultEngine?: string;
  headers: Record<string, string>;
  timeoutMs: number;
} {
  const name = cfg.name?.trim() ?? "";
  if (!name) {
    throw new DecomposeAcceleratorError("拆图加速器配置缺少非空 name");
  }
  if (cfg.transport !== "mcp-http") {
    throw new DecomposeAcceleratorError(`不支持的拆图加速器传输协议: ${String(cfg.transport)}`);
  }
  const rawUrl = cfg.url?.trim() ?? "";
  if (!rawUrl) {
    throw new DecomposeAcceleratorError(`拆图加速器 ${name} 缺少必填 url`);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new DecomposeAcceleratorError(`拆图加速器 ${name} url 非法: ${rawUrl}`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new DecomposeAcceleratorError(`拆图加速器 ${name} 仅支持 http/https 协议`);
  }
  const toolName = cfg.toolName?.trim() || DEFAULT_TOOL_NAME;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_ACCELERATOR_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new DecomposeAcceleratorError(`拆图加速器 ${name} timeoutMs 必须为正整数（当前 ${timeoutMs}）`);
  }
  const defaultEngine = cfg.engine?.trim() || undefined;
  const headers: Record<string, string> = { ...(cfg.headers ?? {}) };
  return { name, url: rawUrl, toolName, defaultEngine, headers, timeoutMs };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 标准 Streamable HTTP MCP 拆图加速器适配器：
 * 自动探测并优先使用异步任务契约（decompose_submit/status/result/cancel）规避长推理与代理超时，
 * 同时 100% 向后兼容旧版同步 decompose_layers 工具。
 */
export class McpHttpDecomposeAccelerator implements DecomposeAcceleratorPort {
  readonly name: string;
  readonly url: string;
  readonly toolName: string;
  readonly defaultEngine?: string;
  readonly timeoutMs: number;
  private readonly customHeaders: Record<string, string>;
  private sessionId: string | null = null;
  private initialized = false;
  private cachedTools: string[] | null = null;
  private seq = 0;

  constructor(config: AcceleratorConfig) {
    const valid = validateConfig(config);
    this.name = valid.name;
    this.url = valid.url;
    this.toolName = valid.toolName;
    this.defaultEngine = valid.defaultEngine;
    this.customHeaders = valid.headers;
    this.timeoutMs = valid.timeoutMs;
  }

  /** 执行外部加速拆图：若服务端支持异步协议则走 submit -> status 轮询 -> result，否则兼容同步 toolName。 */
  async decompose(input: AcceleratorInput): Promise<AcceleratorOutput> {
    if (!input.imagePng || input.imagePng.byteLength === 0) {
      throw new DecomposeAcceleratorError(`向加速器 ${this.name} 发送的 imagePng 不能为空`);
    }
    const validSize =
      Number.isInteger(input.width) &&
      Number.isInteger(input.height) &&
      input.width > 0 &&
      input.height > 0;
    if (!validSize) {
      throw new DecomposeAcceleratorError(`加速器输入尺寸非法: ${input.width}x${input.height}`);
    }

    const ctrl = new AbortController();
    let userAborted = false;
    const onExternalAbort = () => {
      userAborted = true;
      ctrl.abort(input.signal?.reason);
    };
    if (input.signal) {
      if (input.signal.aborted) {
        throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 任务已取消`, 499);
      }
      input.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => ctrl.abort(new Error("timeout")), this.timeoutMs);

    try {
      if (!this.initialized) {
        await this.initializeSession(ctrl.signal, Math.min(this.timeoutMs, RPC_STEP_TIMEOUT_MS));
      }

      const callArgs: Record<string, unknown> = {
        imageBase64: input.imagePng.toString("base64"),
        mimeType: "image/png",
        width: input.width,
        height: input.height,
      };
      const engine = input.engine?.trim() || this.defaultEngine;
      if (engine) callArgs.engine = engine;
      if (input.prompt !== undefined) callArgs.prompt = input.prompt;
      if (input.options !== undefined) callArgs.options = input.options;

      const tools = await this.listToolsCached(ctrl.signal);
      const supportsAsync =
        tools.includes("decompose_submit") &&
        tools.includes("decompose_status") &&
        tools.includes("decompose_result");

      if (!supportsAsync) {
        const callParams = { name: this.toolName, arguments: callArgs };
        const reply = await this.rpcCall("tools/call", callParams, ctrl.signal, this.timeoutMs);
        return this.extractOutput(reply);
      }

      return await this.decomposeAsync(callArgs, input, ctrl.signal, () => userAborted, tools.includes("decompose_cancel"));
    } finally {
      clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  /** 执行 submit -> status 轮询 -> result 异步拆图状态机，中断时尝试向远端发送 cancel 回收 GPU。 */
  private async decomposeAsync(
    callArgs: Record<string, unknown>,
    input: AcceleratorInput,
    signal: AbortSignal,
    isUserAborted: () => boolean,
    canCancel: boolean,
  ): Promise<AcceleratorOutput> {
    const stepMs = Math.min(this.timeoutMs, RPC_STEP_TIMEOUT_MS);
    const submitReply = await this.rpcCall(
      "tools/call",
      { name: "decompose_submit", arguments: callArgs },
      signal,
      this.timeoutMs,
    );
    const submitObj = extractJsonObject(submitReply, this.name, "decompose_submit");
    const remoteJobId = typeof submitObj.job_id === "string" ? submitObj.job_id.trim() : "";
    if (!remoteJobId) {
      throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} decompose_submit 未返回有效 job_id`);
    }

    input.onProgress?.({
      status: typeof submitObj.status === "string" ? submitObj.status : "queued",
      phase: typeof submitObj.phase === "string" ? submitObj.phase : "queued",
      queuePosition: typeof submitObj.queue_position === "number" ? submitObj.queue_position : undefined,
      remoteJobId,
    });

    while (true) {
      try {
        await sleepAbortable(ASYNC_POLL_INTERVAL_MS, signal);
      } catch {
        if (canCancel) {
          await this.trySendCancel(remoteJobId);
        }
        if (isUserAborted()) {
          throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 任务已取消`, 499);
        }
        throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 任务超时（>${this.timeoutMs}ms）`, 408);
      }

      const stReply = await this.rpcCall(
        "tools/call",
        { name: "decompose_status", arguments: { job_id: remoteJobId } },
        signal,
        stepMs,
      );
      const st = extractJsonObject(stReply, this.name, "decompose_status");
      const status = typeof st.status === "string" ? st.status : "running";
      const phase = typeof st.phase === "string" ? st.phase : status;
      input.onProgress?.({
        status,
        phase,
        elapsedSec: typeof st.elapsed_sec === "number" ? st.elapsed_sec : undefined,
        queuePosition: typeof st.queue_position === "number" ? st.queue_position : undefined,
        remoteJobId,
      });

      if (status === "done") break;
      if (status === "cancelled") {
        throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 远端任务已取消`, 499);
      }
      if (status === "error") {
        const msg = typeof st.error === "string" && st.error.trim() ? st.error.trim() : "未知远端任务错误";
        throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 执行失败: ${msg}`);
      }
    }

    const resReply = await this.rpcCall(
      "tools/call",
      { name: "decompose_result", arguments: { job_id: remoteJobId } },
      signal,
      this.timeoutMs,
    );
    return this.extractOutput(resReply);
  }

  private async trySendCancel(remoteJobId: string): Promise<void> {
    const cancelCtrl = new AbortController();
    const t = setTimeout(() => cancelCtrl.abort(), 3_000);
    try {
      await this.rpcCall(
        "tools/call",
        { name: "decompose_cancel", arguments: { job_id: remoteJobId } },
        cancelCtrl.signal,
        3_000,
      );
    } catch {
      // 取消通知属于尽力清理，不掩盖原始中断/超时原因。
    } finally {
      clearTimeout(t);
    }
  }

  /**
   * 轻量探活远端加速器（默认 5s 超时）：
   * 优先请求同源 GET /health（支持统一 decompose-mcp 返回的 engines / gpu / supportsAsync）；
   * 若未实现 /health 或未返回引擎列表，则进一步通过 MCP tools/list / decompose_capabilities 补齐。
   */
  async probeHealth(timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS): Promise<AcceleratorHealthStatus> {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new DecomposeAcceleratorError(`探活 timeoutMs 必须为正整数（当前 ${timeoutMs}）`);
    }
    const t0 = performance.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const elapsed = () => Math.max(0, Math.round(performance.now() - t0));
    const base = { name: this.name, url: this.url, toolName: this.toolName };

    try {
      const origin = new URL(this.url).origin;
      const healthUrl = new URL("/health", origin).toString();
      const headers: Record<string, string> = { ...this.customHeaders, Accept: "application/json" };

      let res: Response;
      try {
        res = await fetch(healthUrl, { method: "GET", headers, signal: ctrl.signal });
      } catch (err) {
        const status = ctrl.signal.aborted ? "timeout" : "unreachable";
        const detail = err instanceof Error ? err.message : String(err);
        const msg = ctrl.signal.aborted ? `健康探测超时（>${timeoutMs}ms）` : `无法连接加速器 (${origin}): ${detail}`;
        return { ...base, reachable: false, status, latencyMs: elapsed(), error: msg };
      }

      if (res.ok) {
        const rawText = (await res.text()).trim();
        let parsedObj: Record<string, unknown> | null = null;
        if (rawText) {
          try {
            const parsed = JSON.parse(rawText);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedObj = parsed as Record<string, unknown>;
            }
          } catch {
            // 非 JSON 健康文本仍视为 HTTP 可达
          }
        }
        const details = parsedObj ? sanitizeHealthDetails(parsedObj) : undefined;
        const engines = parsedObj ? parseEngineInfoList(parsedObj.engines) : undefined;
        const supportsAsync = parsedObj && typeof parsedObj.supportsAsync === "boolean" ? parsedObj.supportsAsync : undefined;
        const defaultEngine =
          parsedObj && typeof parsedObj.defaultEngine === "string" && parsedObj.defaultEngine.trim()
            ? parsedObj.defaultEngine.trim()
            : undefined;
        const gpu =
          parsedObj && parsedObj.gpu && typeof parsedObj.gpu === "object" && !Array.isArray(parsedObj.gpu)
            ? sanitizeHealthDetails(parsedObj.gpu as Record<string, unknown>)
            : undefined;
        const reportedStatus =
          parsedObj && typeof parsedObj.status === "string" && parsedObj.status.trim()
            ? parsedObj.status.trim()
            : undefined;
        if (parsedObj && parsedObj.ok === false) {
          const errText =
            typeof parsedObj.error === "string" && parsedObj.error.trim()
              ? parsedObj.error.trim()
              : "远端加速器健康检查返回 ok=false";
          return {
            ...base,
            reachable: false,
            status: reportedStatus ?? "unhealthy",
            latencyMs: elapsed(),
            ...(supportsAsync !== undefined ? { supportsAsync } : {}),
            ...(defaultEngine ? { defaultEngine } : {}),
            ...(gpu ? { gpu } : {}),
            ...(engines ? { engines } : {}),
            ...(details ? { details } : {}),
            error: errText,
          };
        }
        return {
          ...base,
          reachable: true,
          status: reportedStatus ?? "ready",
          latencyMs: elapsed(),
          ...(supportsAsync !== undefined ? { supportsAsync } : {}),
          ...(defaultEngine ? { defaultEngine } : {}),
          ...(gpu ? { gpu } : {}),
          ...(engines ? { engines } : {}),
          ...(details ? { details } : {}),
        };
      }

      if (res.status !== 404 && res.status !== 405) {
        const rawText = (await res.text()).trim();
        let reportedStatus: string | undefined;
        try {
          const parsed = JSON.parse(rawText) as Record<string, unknown>;
          if (parsed && typeof parsed.status === "string" && parsed.status.trim()) {
            reportedStatus = parsed.status.trim();
          }
        } catch {
          // 忽略非 JSON 错误体解析
        }
        const snippet = rawText.slice(0, 200);
        return {
          ...base,
          reachable: false,
          status: reportedStatus ?? `http_${res.status}`,
          latencyMs: elapsed(),
          error: `HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`,
        };
      }

      const probe = await this.probeMcpCapabilities(ctrl.signal, timeoutMs);
      const hasAsync =
        probe.tools.includes("decompose_submit") &&
        probe.tools.includes("decompose_status") &&
        probe.tools.includes("decompose_result");
      if (probe.tools.length > 0 && !probe.tools.includes(this.toolName) && !hasAsync) {
        return {
          ...base,
          reachable: true,
          status: "tool_missing",
          latencyMs: elapsed(),
          supportsAsync: false,
          tools: probe.tools,
          error: `远端 MCP 服务可达，但未声明目标工具 "${this.toolName}"`,
        };
      }
      return {
        ...base,
        reachable: true,
        status: "ready",
        latencyMs: elapsed(),
        supportsAsync: hasAsync,
        ...(probe.defaultEngine ? { defaultEngine: probe.defaultEngine } : {}),
        ...(probe.gpu ? { gpu: probe.gpu } : {}),
        ...(probe.engines ? { engines: probe.engines } : {}),
        tools: probe.tools,
      };
    } catch (err) {
      const status = ctrl.signal.aborted ? "timeout" : "error";
      const detail = err instanceof Error ? err.message : String(err);
      return { ...base, reachable: false, status, latencyMs: elapsed(), error: detail };
    } finally {
      clearTimeout(timer);
    }
  }

  private async listToolsCached(signal: AbortSignal): Promise<string[]> {
    if (this.cachedTools !== null) return this.cachedTools;
    const stepMs = Math.min(this.timeoutMs, RPC_STEP_TIMEOUT_MS);
    try {
      const reply = await this.rpcCall("tools/list", {}, signal, stepMs);
      const rawTools = reply.result?.tools;
      const names: string[] = [];
      if (Array.isArray(rawTools)) {
        for (const item of rawTools) {
          if (item && typeof item.name === "string" && item.name.trim()) {
            names.push(item.name.trim());
          }
        }
      }
      this.cachedTools = names;
      return names;
    } catch {
      // 极简旧服务若未实现 tools/list，退回同步调用配置中的 toolName。
      this.cachedTools = [];
      return [];
    }
  }

  /** 使用独立临时会话执行 MCP 握手、tools/list 与可选 decompose_capabilities 查询。 */
  private async probeMcpCapabilities(
    signal: AbortSignal,
    timeoutLimitMs: number,
  ): Promise<{ tools: string[]; engines?: AcceleratorEngineInfo[]; defaultEngine?: string; gpu?: Record<string, unknown> }> {
    const prevSid = this.sessionId;
    const prevInit = this.initialized;
    this.sessionId = null;
    this.initialized = false;
    try {
      await this.initializeSession(signal, timeoutLimitMs);
      const reply = await this.rpcCall("tools/list", {}, signal, timeoutLimitMs);
      const rawTools = reply.result?.tools;
      const tools: string[] = [];
      if (Array.isArray(rawTools)) {
        for (const item of rawTools) {
          if (item && typeof item.name === "string" && item.name.trim()) {
            tools.push(item.name.trim());
          }
        }
      }
      if (!tools.includes("decompose_capabilities")) {
        return { tools };
      }
      const capReply = await this.rpcCall(
        "tools/call",
        { name: "decompose_capabilities", arguments: {} },
        signal,
        timeoutLimitMs,
      );
      const capObj = extractJsonObject(capReply, this.name, "decompose_capabilities");
      const engines = parseEngineInfoList(capObj.engines);
      const defaultEngine =
        typeof capObj.defaultEngine === "string" && capObj.defaultEngine.trim()
          ? capObj.defaultEngine.trim()
          : undefined;
      const gpu =
        capObj.gpu && typeof capObj.gpu === "object" && !Array.isArray(capObj.gpu)
          ? sanitizeHealthDetails(capObj.gpu as Record<string, unknown>)
          : undefined;
      return { tools, engines, defaultEngine, gpu };
    } finally {
      this.sessionId = prevSid;
      this.initialized = prevInit;
    }
  }

  /** 建立 Streamable HTTP MCP 会话握手并记录服务端分配的 mcp-session-id。 */
  private async initializeSession(signal: AbortSignal, timeoutLimitMs: number): Promise<void> {
    this.sessionId = null;
    this.initialized = false;
    this.cachedTools = null;
    const initParams = {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "live2d-agent-decompose", version: "1" },
    };
    await this.rpcCall("initialize", initParams, signal, timeoutLimitMs);
    const notifBody = { jsonrpc: "2.0", method: "notifications/initialized" };
    await this.postRpc(notifBody, signal, true, timeoutLimitMs);
    this.initialized = true;
  }

  /** 发送标准 JSON-RPC 2.0 请求并校验协议级错误，确保任何服务端拒绝都立刻显式暴露。 */
  private async rpcCall(
    method: string,
    params: unknown,
    signal: AbortSignal,
    timeoutLimitMs: number,
  ): Promise<McpRpcReply> {
    const body = { jsonrpc: "2.0", id: ++this.seq, method, params };
    const reply = await this.postRpc(body, signal, false, timeoutLimitMs);
    if (!reply) {
      throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 对 ${method} 返回空响应`);
    }
    if (reply.error) {
      const code = reply.error.code;
      const msg = reply.error.message ?? "未知 JSON-RPC 错误";
      throw new DecomposeAcceleratorError(
        `MCP 加速器 ${this.name} ${method} 失败（code=${String(code)}）: ${msg}`,
        200,
        code,
      );
    }
    return reply;
  }

  /** 兼容 application/json 与 text/event-stream 两种 Streamable HTTP 响应封装，透传 mcp-session-id。 */
  private async postRpc(
    body: unknown,
    signal: AbortSignal,
    allowEmpty: boolean,
    timeoutLimitMs: number,
  ): Promise<McpRpcReply | null> {
    const headers: Record<string, string> = {
      ...this.customHeaders,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const payload = JSON.stringify(body);
    const maxAttempts = 3;
    const retryableStatuses = new Set([408, 429, 502, 503, 504]);
    let res: Response | null = null;
    let rawText = "";
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const stepAbort = AbortSignal.timeout(timeoutLimitMs);
      const combinedSignal = AbortSignal.any([signal, stepAbort]);
      try {
        res = await fetch(this.url, {
          method: "POST",
          headers,
          body: payload,
          // 禁用 Bun 默认 300s socket 空闲超时，由 combinedSignal 统一控制最长 600s RPC 超时。
          timeout: false,
          signal: combinedSignal,
        });
        rawText = await res.text();
        if (res.ok || !retryableStatuses.has(res.status) || attempt === maxAttempts - 1 || signal.aborted) {
          break;
        }
      } catch (err) {
        if (signal.aborted) {
          throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 请求已取消或总超时（>${this.timeoutMs}ms）`, 408);
        }
        const isStepTimeout = stepAbort.aborted;
        if (attempt === maxAttempts - 1) {
          if (isStepTimeout) {
            throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 单步请求超时（>${timeoutLimitMs}ms）`, 408);
          }
          const detail = err instanceof Error ? err.message : String(err);
          throw new DecomposeAcceleratorError(`无法连接 MCP 加速器 ${this.name} (${this.url}): ${detail}`);
        }
      }
      try {
        await sleepAbortable(3_000 * (attempt + 1), signal);
      } catch {
        throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 请求已取消或总超时（>${this.timeoutMs}ms）`, 408);
      }
    }
    if (!res) {
      throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 未收到 HTTP 响应`);
    }

    const sid = res.headers.get("mcp-session-id")?.trim();
    if (sid) this.sessionId = sid;
    if (!res.ok) {
      const snippet = rawText.slice(0, 240);
      throw new DecomposeAcceleratorError(
        `MCP 加速器 ${this.name} HTTP ${res.status}: ${snippet}`,
        res.status,
      );
    }

    const trimmed = rawText.trim();
    if (!trimmed) {
      if (allowEmpty) return null;
      throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 返回了空响应体`, res.status);
    }

    const ctype = (res.headers.get("Content-Type") ?? "").toLowerCase();
    if (ctype.includes("text/event-stream")) {
      return this.parseSseReply(trimmed, res.status);
    }

    try {
      return JSON.parse(trimmed) as McpRpcReply;
    } catch {
      throw new DecomposeAcceleratorError(
        `MCP 加速器 ${this.name} 返回了非 JSON 响应: ${trimmed.slice(0, 160)}`,
        res.status,
      );
    }
  }

  /** 从 SSE 流中提取包含最终 JSON-RPC 结果或错误的 data 帧。 */
  private parseSseReply(sseText: string, status: number): McpRpcReply {
    let last: McpRpcReply | null = null;
    const lines = sseText.split(/\r?\n/);
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const chunk = line.slice(5).trim();
      if (!chunk || chunk === "[DONE]") continue;
      let parsed: McpRpcReply;
      try {
        parsed = JSON.parse(chunk) as McpRpcReply;
      } catch {
        throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} SSE 帧 JSON 畸形`, status);
      }
      if ("id" in parsed || "result" in parsed || "error" in parsed) {
        last = parsed;
      }
    }
    if (!last) {
      throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} SSE 流未包含有效 JSON-RPC 帧`, status);
    }
    return last;
  }

  /** 按契约解析 tools/call 响应，严格拒绝 isError、空内容或畸形图层结构。 */
  private extractOutput(reply: McpRpcReply): AcceleratorOutput {
    const result = reply.result;
    if (!result) {
      throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 响应缺少 result 字段`);
    }
    const content = result.content ?? [];
    if (result.isError) {
      const errText = content.find((c) => c.type === "text")?.text ?? "远端工具标记 isError=true";
      throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 执行失败: ${errText}`);
    }

    if (result.structuredContent !== undefined && result.structuredContent !== null) {
      return parseStructuredPayload(result.structuredContent, this.name);
    }

    const resourceOut = parseResourceContent(content, this.name);
    if (resourceOut) return resourceOut;

    const textBlock = content.find((c) => c.type === "text" && typeof c.text === "string");
    if (!textBlock?.text) {
      throw new DecomposeAcceleratorError(`MCP 加速器 ${this.name} 未返回结构化内容、文本载荷或资源块`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(textBlock.text);
    } catch {
      throw new DecomposeAcceleratorError(
        `MCP 加速器 ${this.name} 文本载荷不是合法 JSON: ${textBlock.text.slice(0, 160)}`,
      );
    }
    return parseStructuredPayload(parsed, this.name);
  }
}

/** 拆图加速器工厂入口：当前统一支持标准 mcp-http，未知传输协议显式报错。 */
export function createDecomposeAccelerator(config: AcceleratorConfig): DecomposeAcceleratorPort {
  return new McpHttpDecomposeAccelerator(config);
}

/** 对单个拆图加速器执行轻量探活（默认 5s 超时），返回严格脱敏的可达性与状态报告。 */
export async function checkAcceleratorHealth(
  config: AcceleratorConfig,
  timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
): Promise<AcceleratorHealthStatus> {
  const client = new McpHttpDecomposeAccelerator(config);
  return client.probeHealth(timeoutMs);
}

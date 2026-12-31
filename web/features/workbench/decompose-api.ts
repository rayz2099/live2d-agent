import type { RigStrategyId } from "../../../src/rig-strategy/catalog";
import type { MaskStroke } from "../../../src/inpaint/raster-ops";

export type { MaskStroke };

export type DecomposeVariantRole = "base" | "variant" | "prop" | "reference";

/** 编辑态 PSD 图层树节点（含稳定 lyid、显隐、混合属性与语义角色）。 */
export interface DecomposeLayerItem {
  lyid: number;
  name: string;
  kind: "layer" | "group";
  hidden: boolean;
  opacity: number;
  blendMode: string;
  clipping: boolean;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  blobHash?: string;
  blobUrl?: string;
  tags?: string[];
  variantRole?: DecomposeVariantRole;
  children?: DecomposeLayerItem[];
}

export interface DecomposeBatchCandidate {
  index: number;
  previewUrl: string;
  partUrl?: string;
  baseUrl?: string;
  metrics?: Record<string, number>;
}

export interface DecomposeBatch {
  batchId: string;
  kind: "peel" | "inpaint" | "variant";
  targetLyid?: number;
  name: string;
  prompt: string;
  createdAt: string;
  appliedIndex?: number;
  candidates: DecomposeBatchCandidate[];
}

export interface DecomposeRsiMetrics {
  compositeRmse: number;
  maxChannelDiff: number;
  outsideMaskDriftPct: number;
  alphaHaloPixels: number;
  emptyLayerLyids: number[];
  layerCount: number;
  visibleLayerCount: number;
}

export interface DecomposeRsiArtifacts {
  compositeUrl: string;
  diffUrl: string;
  checkerUrl: string;
  contactUrl: string;
}

export interface DecomposeRsiSummary {
  revId: string;
  passed: boolean;
  issues: string[];
  metrics: DecomposeRsiMetrics;
  artifacts: DecomposeRsiArtifacts;
}

export type DecomposeBackdropKind =
  | "transparent"
  | "chroma_green"
  | "chroma_blue"
  | "solid_paper"
  | "complex";

export type DecomposePreflightReadiness = "ready" | "needs_prep" | "high_risk";
export type DecomposePreflightCheckStatus = "pass" | "warn" | "fail";

export interface DecomposePreflightCheck {
  id: string;
  label: string;
  status: DecomposePreflightCheckStatus;
  detail: string;
}

/** 原画预检（Pre-flight）报告快照，供拆图面板展示幕布风险与整改建议。 */
export interface DecomposePreflightSummary {
  rigStrategy?: RigStrategyId;
  score: number;
  readiness: DecomposePreflightReadiness;
  backdrop: {
    kind: DecomposeBackdropKind;
    borderOpaquePct: number;
  };
  margins: {
    top: number;
    bottom: number;
    left: number;
    right: number;
    minPct: number;
  };
  symmetryScore: number;
  limbSeparationScore: number;
  outlineThicknessPx: number;
  grainProfile: {
    grainStd: number;
  };
  checks: DecomposePreflightCheck[];
  recommendations: string[];
}

export interface DecomposePoseStressMetrics {
  tearSlitPixels: number;
  headGapPixels: number;
  shoulderGapPixels: number;
  hipGapPixels: number;
  expressionsTested: number;
}

/** 4 面板姿态压测 RSI 报告快照，量化关节撕裂缝隙与表情切换检查结果。 */
export interface DecomposePoseStressSummary {
  revId: string;
  passed: boolean;
  issues: string[];
  metrics: DecomposePoseStressMetrics;
  artifactUrl: string;
}

export interface DecomposeRevisionItem {
  revId: string;
  parentRevId: string | null;
  createdAt: string;
  summary: string;
}

export interface DecomposePlanPart {
  id: string;
  zhName: string;
  group?: string;
  kind: string;
  status: string;
  lyid?: number;
}

export interface DecomposePlanView {
  characterDesc?: string;
  facing?: string;
  targetFacing?: string;
  parts: DecomposePlanPart[];
}

export interface AcceleratorEngineInfo {
  id: string;
  name: string;
  category: "macro_layered" | "anatomy_slots" | "segment_cutout" | "inpaint_peel";
  description: string;
  available: boolean;
  error?: string | null;
  supportsAsync?: boolean;
  supportsPrompt?: boolean;
  supportsLayerPlan?: boolean;
  supportsBbox?: boolean;
  resolutions?: number[];
  defaultResolution?: number | null;
  maxLayers?: number | null;
  presets?: string[];
  optionsSchema?: Record<string, unknown>;
}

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
  error?: string;
}

export interface AcceleratorJobView {
  jobId: string;
  sessionId: string;
  acceleratorName: string;
  engine?: string;
  targetLyid?: number;
  status: "queued" | "running" | "importing" | "done" | "error" | "cancelled";
  phase: string;
  elapsedSec: number;
  queuePosition?: number;
  remoteJobId?: string;
  revId?: string;
  error?: string;
  createdAt: string;
  finishedAt?: string;
}

import type { PipelineJobView } from "./decompose-pipeline-api";

/** 拆图工作台前端消费的完整会话视图快照。 */
export interface DecomposeStateView {
  sessionId: string;
  engine: "live2d" | "spine";
  initialized: boolean;
  canvas: { width: number; height: number } | null;
  revId: string | null;
  /** 服务端最新 HEAD 修订号；只读查看历史修订时与 revId 不同。 */
  headRevId?: string | null;
  revisions: DecomposeRevisionItem[];
  layers: DecomposeLayerItem[];
  isFlatSingleLayer: boolean;
  /** 是否已存在可用于初始化拆图的源素材（PSD 或 original.png）。 */
  hasSourceAsset?: boolean;
  plan: DecomposePlanView | null;
  batches: DecomposeBatch[];
  latestRsi: DecomposeRsiSummary | null;
  latestPreflight?: DecomposePreflightSummary | null;
  latestPoseStress?: DecomposePoseStressSummary | null;
  accelerators: string[];
  imageProvider?: { api: string; model: string; source: string } | null;
  activeAccelJob?: AcceleratorJobView | null;
  activePipelineJob?: PipelineJobView | null;
}

export interface SessionImageItem {
  id: string;
  filename: string;
  mimeType?: string;
  width: number;
  height: number;
  createdAt?: string;
  url: string;
}

export interface DecomposeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 与后端 PsdDocEditOp 严格对齐的前端可触发算子集合。 */
export type DecomposePsdOp =
  | {
      op: "set_layer_props";
      lyid: number;
      hidden?: boolean;
      opacity?: number;
      blendMode?: string;
      clipping?: boolean;
      tags?: string[];
      variantRole?: DecomposeVariantRole;
    }
  | { op: "rename_node"; lyid: number; name: string }
  | { op: "split_connected"; lyid: number; minPixels?: number; groupName?: string }
  | { op: "flatten_group"; groupLyid: number; name?: string }
  | { op: "delete_nodes"; lyids: number[]; keepChildren?: boolean }
  | { op: "flip_canvas_horizontal" }
  | { op: "create_group"; name: string; parentGroupLyid?: number | null }
  | { op: "move_nodes"; lyids: number[]; targetGroupLyid: number | null; index?: number }
  | { op: "duplicate_layer"; lyid: number; newName?: string };

export interface DecomposePeelInput {
  targetLyid: number;
  partName: string;
  groupName?: string;
  prompt: string;
  maskStrokes?: MaskStroke[];
  referenceImageId?: string;
  candidateCount?: number;
}

export interface DecomposeInpaintInput {
  targetLyid: number;
  occluderLyids?: number[];
  maskStrokes?: MaskStroke[];
  prompt: string;
  referenceImageId?: string;
  candidateCount?: number;
}

export interface DecomposeVariantInput {
  name: string;
  variantRole: "variant" | "prop";
  roiRect: DecomposeRect;
  prompt: string;
  referenceImageId?: string;
  candidateCount?: number;
}

export interface DecomposeAccelerateInput {
  acceleratorName: string;
  engine?: string;
  targetLyid?: number;
  prompt?: string;
  roiRect?: DecomposeRect;
  bbox1000?: [number, number, number, number];
  roiPadPx?: number;
  roiReplaceTarget?: boolean;
  preserveSourcePixels?: boolean;
  maskOnly?: boolean;
  preserveSourceAlpha?: boolean;
  exclusiveOwnership?: boolean;
  autoOrderLayers?: boolean;
  bleedDepth?: number;
  options?: Record<string, unknown>;
}

export interface DecomposeReassignMaskInput {
  mode: "transfer" | "subtract" | "deduplicate";
  fromLyid?: number;
  toLyid?: number;
  targetLyid?: number;
  maskLyids?: number[];
  layers?: number[];
  regionRect?: DecomposeRect;
  bbox1000?: [number, number, number, number];
  polygon?: Array<[number, number]>;
  featherPx?: number;
  erodePx?: number;
  keepInSource?: boolean;
  preserveSourcePixels?: boolean;
}

export interface DecomposeRegenerateLayerInput {
  targetLyid: number;
  acceleratorName: string;
  engine?: string;
  prompt?: string;
  sourceMode?: "original" | "composite" | "layer";
  padPx?: number;
  layerIndex?: number;
  options?: Record<string, unknown>;
  preserveSourcePixels?: boolean;
  maskOnly?: boolean;
  preserveSourceAlpha?: boolean;
  exclusiveOwnership?: boolean;
  bleedDepth?: number;
}

export interface DecomposeApplyInput {
  batchId: string;
  candidateIndex: number;
  hidden?: boolean;
  tags?: string[];
}

export type DecomposeSeamEdge = "top" | "bottom" | "left" | "right" | "radial_inner";

export interface DecomposeChromaKeyInput {
  targetLyid?: number;
  padPx?: number;
  keyRgb?: [number, number, number];
  mode?: "green" | "blue" | "solid";
  despillStrength?: number;
  bleedDepth?: number;
}

export interface DecomposeChromaKeyMetrics {
  keyRgb?: [number, number, number];
  keyedPixels: number;
  despilledPixels: number;
  remainingHaloPixels: number;
}

export interface DecomposeSeamPolishInput {
  targetLyid: number;
  edge?: DecomposeSeamEdge;
  featherPx?: number;
  stripDarkOutlinePx?: number;
  matchGrainFromLyid?: number;
  toneStrength?: number;
  grainStrength?: number;
}

export interface DecomposePoseStressInput {
  maxSeamSlitPixels?: number;
}

export interface DecomposeRevResult {
  revId: string;
  state: DecomposeStateView;
}

export interface DecomposeBatchResult {
  batch: DecomposeBatch;
  state: DecomposeStateView;
}

export interface DecomposeVerifyResult {
  rsi: DecomposeRsiSummary;
  state: DecomposeStateView;
}

export interface DecomposePreflightResult {
  preflight: DecomposePreflightSummary;
  state: DecomposeStateView;
}

export interface DecomposeChromaKeyResult {
  result: DecomposeChromaKeyMetrics;
  revId: string;
  state: DecomposeStateView;
}

export interface DecomposePoseStressResult {
  stressRsi: DecomposePoseStressSummary;
  state: DecomposeStateView;
}

export interface DecomposePublishResult {
  ok: boolean;
  revId: string;
  psdPath: string;
  state: DecomposeStateView;
}

/** 严格提取后端错误字段，避免非 JSON 或网关异常时静默失败。 */
export function extractDecomposeError(status: number, rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return `请求失败（HTTP ${status}）`;
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown; code?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim();
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim();
    }
  } catch {
    // 非 JSON 文本直接保留给画师定位后端或反向代理报错。
  }
  return trimmed;
}

/** 校验 DecomposeStateView 关键结构字段，避免空对象或协议漂移导致界面隐式崩溃。 */
function assertStateView(raw: unknown): DecomposeStateView {
  if (!raw || typeof raw !== "object") {
    throw new Error("拆图接口返回为空或格式非法");
  }
  const obj = raw as Record<string, unknown>;
  const valid =
    typeof obj.sessionId === "string" &&
    typeof obj.initialized === "boolean" &&
    Array.isArray(obj.layers) &&
    Array.isArray(obj.revisions) &&
    Array.isArray(obj.batches) &&
    Array.isArray(obj.accelerators);
  if (!valid) {
    throw new Error("拆图状态响应缺少必需字段，请检查服务端版本是否一致");
  }
  return obj as unknown as DecomposeStateView;
}

/** 统一 JSON 请求封装：严格校验 HTTP 状态码与 JSON 解析，禁止任何静默降级。 */
async function decomposeRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const rawText = await res.text();
  if (!res.ok) {
    const errMsg = extractDecomposeError(res.status, rawText);
    throw new Error(errMsg);
  }
  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw new Error(`接口 ${url} 返回非 JSON 内容（HTTP ${res.status}）`);
  }
}

function jsonPostInit(payload?: unknown, signal?: AbortSignal): RequestInit {
  const headers = { "Content-Type": "application/json" };
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  return { method: "POST", headers, body, signal };
}

function sessionBase(sessionId: string): string {
  const encId = encodeURIComponent(sessionId);
  return `/api/sessions/${encId}/decompose`;
}

/** 拉取当前会话的编辑态 PSD、候选批次与最新 RSI 摘要；传入 revId 时只读查看指定历史修订。 */
export async function fetchDecomposeState(
  sessionId: string,
  signal?: AbortSignal,
  revId?: string,
): Promise<DecomposeStateView> {
  const base = sessionBase(sessionId);
  const url = revId ? `${base}?rev=${encodeURIComponent(revId)}` : base;
  // 禁用浏览器与 Electron HTTP 缓存，避免后台修订推进后重复命中旧 revId。
  const raw = await decomposeRequest<unknown>(url, { signal, cache: "no-store" });
  return assertStateView(raw);
}

/** 从原始 PSD/单层原画初始化编辑态 PSD；传入 file 时直接上传源素材并执行首次 RSI 校验。 */
export async function initDecompose(sessionId: string, file?: File): Promise<DecomposeStateView> {
  const url = `${sessionBase(sessionId)}/init`;
  if (file) {
    const form = new FormData();
    form.append("file", file);
    const raw = await decomposeRequest<unknown>(url, { method: "POST", body: form });
    return assertStateView(raw);
  }
  const raw = await decomposeRequest<unknown>(url, jsonPostInit({}));
  return assertStateView(raw);
}

/** 提交原子 PSD 编辑算子，生成新的不可变修订版本。 */
export async function applyDecomposeOps(
  sessionId: string,
  ops: DecomposePsdOp[],
  summary: string,
): Promise<DecomposeRevResult> {
  const url = `${sessionBase(sessionId)}/ops`;
  const init = jsonPostInit({ ops, summary });
  const res = await decomposeRequest<{ revId: string; state: unknown }>(url, init);
  return { revId: res.revId, state: assertStateView(res.state) };
}

/** 将编辑态 PSD 的 HEAD 无损切换回指定历史修订版本。 */
export async function checkoutDecomposeRevision(
  sessionId: string,
  revId: string,
): Promise<DecomposeRevResult> {
  const url = `${sessionBase(sessionId)}/checkout`;
  const init = jsonPostInit({ revId });
  const res = await decomposeRequest<{ revId: string; state: unknown }>(url, init);
  return { revId: res.revId, state: assertStateView(res.state) };
}

/** 在不改动当前 PSD 的前提下生成部件剥离候选批次。 */
export async function peelDecomposePart(
  sessionId: string,
  input: DecomposePeelInput,
): Promise<DecomposeBatchResult> {
  const url = `${sessionBase(sessionId)}/peel`;
  const init = jsonPostInit(input);
  const res = await decomposeRequest<{ batch: DecomposeBatch; state: unknown }>(url, init);
  return { batch: res.batch, state: assertStateView(res.state) };
}

/** 对选中底层执行像素冻结的遮挡区域原位补底并生成候选批次。 */
export async function inpaintDecomposeLayer(
  sessionId: string,
  input: DecomposeInpaintInput,
): Promise<DecomposeBatchResult> {
  const url = `${sessionBase(sessionId)}/inpaint`;
  const init = jsonPostInit(input);
  const res = await decomposeRequest<{ batch: DecomposeBatch; state: unknown }>(url, init);
  return { batch: res.batch, state: assertStateView(res.state) };
}

/** 在指定 ROI 区域生成独立表情/道具变体透明图候选批次。 */
export async function generateDecomposeVariant(
  sessionId: string,
  input: DecomposeVariantInput,
): Promise<DecomposeBatchResult> {
  const url = `${sessionBase(sessionId)}/variant`;
  const init = jsonPostInit(input);
  const res = await decomposeRequest<{ batch: DecomposeBatch; state: unknown }>(url, init);
  return { batch: res.batch, state: assertStateView(res.state) };
}

/** 调用已在 YAML 中配置的 MCP 拆图加速器，直接写入新修订版本。 */
export async function runDecomposeAccelerator(
  sessionId: string,
  input: DecomposeAccelerateInput,
): Promise<DecomposeRevResult> {
  const url = `${sessionBase(sessionId)}/accelerate`;
  const init = jsonPostInit(input);
  const res = await decomposeRequest<{ revId: string; state: unknown }>(url, init);
  return { revId: res.revId, state: assertStateView(res.state) };
}

/** 轻量探测全部已配置外部拆图 MCP 的在线状态、GPU 显存与分类引擎能力。 */
export async function fetchAcceleratorsHealth(
  sessionId: string,
  signal?: AbortSignal,
): Promise<AcceleratorHealthStatus[]> {
  const url = `${sessionBase(sessionId)}/accelerators/health`;
  const res = await decomposeRequest<{ accelerators?: unknown }>(url, { signal });
  return Array.isArray(res.accelerators) ? (res.accelerators as AcceleratorHealthStatus[]) : [];
}

/** 提交异步外部拆图任务，立即返回 job 供轮询进度与取消。 */
export async function startAccelerateJob(
  sessionId: string,
  input: DecomposeAccelerateInput,
): Promise<AcceleratorJobView> {
  const url = `${sessionBase(sessionId)}/accelerate/jobs`;
  const res = await decomposeRequest<{ job?: AcceleratorJobView }>(url, jsonPostInit(input));
  if (!res.job || typeof res.job.jobId !== "string") {
    throw new Error("异步拆图提交响应缺少 job 字段");
  }
  return res.job;
}

/** 查询异步拆图任务进度；完成时后端同时返回最新 DecomposeStateView。 */
export async function getAccelerateJob(
  sessionId: string,
  jobId: string,
  signal?: AbortSignal,
): Promise<{ job: AcceleratorJobView; state?: DecomposeStateView }> {
  const url = `${sessionBase(sessionId)}/accelerate/jobs/${encodeURIComponent(jobId)}`;
  const res = await decomposeRequest<{ job: AcceleratorJobView; state?: unknown }>(url, {
    signal,
    cache: "no-store",
  });
  return {
    job: res.job,
    ...(res.state ? { state: assertStateView(res.state) } : {}),
  };
}

/** 取消正在排队或运行中的异步拆图任务。 */
export async function cancelAccelerateJob(
  sessionId: string,
  jobId: string,
): Promise<AcceleratorJobView> {
  const url = `${sessionBase(sessionId)}/accelerate/jobs/${encodeURIComponent(jobId)}/cancel`;
  const res = await decomposeRequest<{ job: AcceleratorJobView }>(url, jsonPostInit({}));
  return res.job;
}

/** 执行多层遮罩归属修正（迁移/扣除/排他去重）。 */
export async function reassignDecomposeMask(
  sessionId: string,
  input: DecomposeReassignMaskInput,
): Promise<{ revId: string; affectedPixels: number; deletedLyids: number[]; state: DecomposeStateView }> {
  const url = `${sessionBase(sessionId)}/reassign-mask`;
  const res = await decomposeRequest<{ revId: string; affectedPixels: number; deletedLyids: number[]; state: unknown }>(
    url,
    jsonPostInit(input),
  );
  return {
    revId: res.revId,
    affectedPixels: res.affectedPixels,
    deletedLyids: res.deletedLyids ?? [],
    state: assertStateView(res.state),
  };
}

/** 单层局部重新生成并原地替换（保持原 lyid / 名称 / 分组 / 层序）。 */
export async function regenerateDecomposeLayer(
  sessionId: string,
  input: DecomposeRegenerateLayerInput,
): Promise<{ revId: string; matchedLayerName: string; matchedIou: number; state: DecomposeStateView }> {
  const url = `${sessionBase(sessionId)}/regenerate-layer`;
  const res = await decomposeRequest<{ revId: string; matchedLayerName: string; matchedIou: number; state: unknown }>(
    url,
    jsonPostInit(input),
  );
  return {
    revId: res.revId,
    matchedLayerName: res.matchedLayerName,
    matchedIou: res.matchedIou,
    state: assertStateView(res.state),
  };
}

/** 将指定候选批次中的单个候选原子提交到编辑态 PSD。 */
export async function applyDecomposeBatch(
  sessionId: string,
  input: DecomposeApplyInput,
): Promise<DecomposeRevResult> {
  const url = `${sessionBase(sessionId)}/apply`;
  const init = jsonPostInit(input);
  const res = await decomposeRequest<{ revId: string; state: unknown }>(url, init);
  return { revId: res.revId, state: assertStateView(res.state) };
}

/** 触发服务端重新合成并计算定量 RSI 质量闸门指标与 4 张对比图。 */
export async function verifyDecomposeRsi(sessionId: string): Promise<DecomposeVerifyResult> {
  const url = `${sessionBase(sessionId)}/verify`;
  const init = jsonPostInit({});
  const res = await decomposeRequest<{ rsi: DecomposeRsiSummary; state: unknown }>(url, init);
  return { rsi: res.rsi, state: assertStateView(res.state) };
}

export interface DecomposePreflightInput {
  rigStrategy?: RigStrategyId;
}

/** 对当前编辑态原画执行预检审计，评估背景幕布、留白、对称度与线条噪点风险；支持传入显式建模策略覆盖阈值。 */
export async function runPreflight(
  sessionId: string,
  input: DecomposePreflightInput = {},
): Promise<DecomposePreflightResult> {
  const url = `${sessionBase(sessionId)}/preflight`;
  const payload = input.rigStrategy ? { rigStrategy: input.rigStrategy } : {};
  const init = jsonPostInit(payload);
  const res = await decomposeRequest<{ preflight?: unknown; state?: unknown }>(url, init);
  if (!res.preflight || typeof res.preflight !== "object") {
    throw new Error("原画预检接口响应缺少 preflight 报告");
  }
  const preflight = res.preflight as DecomposePreflightSummary;
  const state = assertStateView(res.state);
  return { preflight, state };
}

/** 清除绿幕/蓝幕纯色背景并执行去溢色与颜色外延，提交为新的编辑态修订。 */
export async function extractChromaKey(
  sessionId: string,
  input: DecomposeChromaKeyInput = {},
): Promise<DecomposeChromaKeyResult> {
  const url = `${sessionBase(sessionId)}/chroma-key`;
  const init = jsonPostInit(input);
  const res = await decomposeRequest<{ result?: unknown; revId?: unknown; state?: unknown }>(url, init);
  if (!res.result || typeof res.result !== "object" || typeof res.revId !== "string") {
    throw new Error("绿幕抠图接口响应缺少 result 或 revId");
  }
  const result = res.result as DecomposeChromaKeyMetrics;
  const state = assertStateView(res.state);
  return { result, revId: res.revId, state };
}

/** 对指定图层的接缝边界执行羽化、去黑线与颗粒色温对齐，提交为新的编辑态修订。 */
export async function polishSeam(
  sessionId: string,
  input: DecomposeSeamPolishInput,
): Promise<DecomposeRevResult> {
  const url = `${sessionBase(sessionId)}/seam-polish`;
  const init = jsonPostInit(input);
  const res = await decomposeRequest<{ revId?: unknown; state?: unknown }>(url, init);
  if (typeof res.revId !== "string") {
    throw new Error("接缝润色接口响应缺少 revId");
  }
  const state = assertStateView(res.state);
  return { revId: res.revId, state };
}

/** 触发 4 面板姿态压测 RSI，模拟转头/抬臂/抬腿与表情切换并输出关节撕裂统计。 */
export async function runPoseStressRsi(
  sessionId: string,
  input: DecomposePoseStressInput = {},
): Promise<DecomposePoseStressResult> {
  const url = `${sessionBase(sessionId)}/stress-rsi`;
  const init = jsonPostInit(input);
  const res = await decomposeRequest<{ stressRsi?: unknown; state?: unknown }>(url, init);
  if (!res.stressRsi || typeof res.stressRsi !== "object") {
    throw new Error("姿态压测接口响应缺少 stressRsi 报告");
  }
  const stressRsi = res.stressRsi as DecomposePoseStressSummary;
  const state = assertStateView(res.state);
  return { stressRsi, state };
}

/** 物化当前修订为标准分层 PSD 并同步推送到 Live2D / Spine 绑定管线。 */
export async function publishDecomposePsd(sessionId: string): Promise<DecomposePublishResult> {
  const url = `${sessionBase(sessionId)}/publish`;
  const init = jsonPostInit({});
  const res = await decomposeRequest<{
    ok: boolean;
    revId: string;
    psdPath: string;
    state: unknown;
  }>(url, init);
  return {
    ok: Boolean(res.ok),
    revId: res.revId,
    psdPath: res.psdPath,
    state: assertStateView(res.state),
  };
}

/** 读取当前会话已落盘的对话参考图清单，供剥离/补底/变体直接引用。 */
export async function fetchSessionImages(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionImageItem[]> {
  const encId = encodeURIComponent(sessionId);
  const url = `/api/sessions/${encId}/images`;
  const res = await decomposeRequest<{ images?: unknown }>(url, { signal, cache: "no-store" });
  if (!Array.isArray(res.images)) {
    throw new Error("参考图接口响应格式非法：缺少 images 数组");
  }
  return res.images as SessionImageItem[];
}

/** 构造编辑态分层 PSD 下载地址。 */
export function decomposePsdDownloadUrl(sessionId: string): string {
  return `${sessionBase(sessionId)}/psd`;
}

/** 构造单层全画布预览 PNG 地址，附加 rev 参数规避同名 lyid 像素更新后的浏览器缓存。 */
export function decomposeLayerImageUrl(
  sessionId: string,
  lyid: number,
  revId?: string | null,
): string {
  const base = `${sessionBase(sessionId)}/layers/${lyid}.png?full=1`;
  if (!revId) return base;
  const encRev = encodeURIComponent(revId);
  return `${base}&rev=${encRev}`;
}

/** 紧裁包围盒尺寸的图层 PNG 地址（不带 full=1），供无 blobUrl 时缩略图与实时定位叠层复用。 */
export function decomposeLayerTrimmedImageUrl(
  sessionId: string,
  lyid: number,
  revId?: string | null,
): string {
  const base = `${sessionBase(sessionId)}/layers/${lyid}.png`;
  if (!revId) return base;
  return `${base}?rev=${encodeURIComponent(revId)}`;
}

export type DecomposeIslandKind = "dust" | "suspicious" | "secondary_part";

export interface DecomposeLayerIsland {
  id: number;
  kind: DecomposeIslandKind;
  area: number;
  maxAlpha: number;
  meanAlpha: number;
  score: number;
  bbox: [number, number, number, number];
  bbox1000: [number, number, number, number];
  distanceToMainPx: number;
}

export interface DecomposeHaloCluster {
  id: number;
  pixelCount: number;
  bbox: [number, number, number, number];
  bbox1000: [number, number, number, number];
}

export interface DecomposeCleanupInspectResult {
  revId: string;
  targetLyid: number;
  layerName: string;
  canvas: { width: number; height: number };
  layerBounds: DecomposeRect;
  mainComponent: { area: number; bbox: [number, number, number, number] } | null;
  totalIslands: number;
  dustCount: number;
  suspiciousCount: number;
  secondaryPartCount: number;
  edgeHaloPixels: number;
  islands: DecomposeLayerIsland[];
  haloClusters: DecomposeHaloCluster[];
  artifactFile: string;
  previewUrl: string;
}

export interface DecomposeCleanupInspectInput {
  targetLyid: number;
  alphaThreshold?: number;
  maxDustArea?: number;
  maxSuspiciousArea?: number;
  maxCrops?: number;
  regionRect?: DecomposeRect;
  bbox1000?: [number, number, number, number];
}

export interface DecomposeCleanupEraseInput {
  targetLyid: number;
  autoDust?: boolean;
  alphaThreshold?: number;
  maxDustArea?: number;
  islandIds?: number[];
  regionRect?: DecomposeRect;
  bbox1000?: [number, number, number, number];
  polygon?: Array<[number, number]>;
  maskStrokes?: MaskStroke[];
  magicWand?: { seed: [number, number]; tolerance?: number; contiguous?: boolean };
  featherPx?: number;
  opacity?: number;
}

export interface DecomposeCleanupRestoreInput {
  targetLyid: number;
  regionRect?: DecomposeRect;
  bbox1000?: [number, number, number, number];
  polygon?: Array<[number, number]>;
  maskStrokes?: MaskStroke[];
  featherPx?: number;
  strength?: number;
}

export interface DecomposeCleanupDefringeInput {
  targetLyid: number;
  chokePx?: number;
  decontaminatePx?: number;
  alphaCutoff?: number;
  featherPx?: number;
  regionRect?: DecomposeRect;
  bbox1000?: [number, number, number, number];
  polygon?: Array<[number, number]>;
  maskStrokes?: MaskStroke[];
}

export interface DecomposeCleanupHealInput {
  targetLyid: number;
  fillRect?: DecomposeRect;
  bbox1000?: [number, number, number, number];
  maskStrokes?: MaskStroke[];
  expandPx?: number;
  erodeSourcePx?: number;
}

export interface DecomposeCleanupEditResponse {
  changed: boolean;
  revId: string;
  affectedPixels: number;
  removedIslandIds?: number[];
  defringedPixels?: number;
  chokedPixels?: number;
  remainingOpaquePixels?: number;
  state: DecomposeStateView;
}

/** 扫描单层离群连通岛与外缘色晕，返回编号列表与棋盘格放大审视图 URL。 */
export async function inspectDecomposeArtifacts(
  sessionId: string,
  input: DecomposeCleanupInspectInput,
): Promise<DecomposeCleanupInspectResult> {
  return decomposeRequest<DecomposeCleanupInspectResult>(
    `${sessionBase(sessionId)}/cleanup/inspect`,
    jsonPostInit(input),
  );
}

/** 调用 PS 智能橡皮擦（清微尘 / 删岛 / 选区羽化擦除 / 魔棒）。 */
export async function eraseDecomposeRegion(
  sessionId: string,
  input: DecomposeCleanupEraseInput,
): Promise<DecomposeCleanupEditResponse> {
  const res = await decomposeRequest<DecomposeCleanupEditResponse>(
    `${sessionBase(sessionId)}/cleanup/erase`,
    jsonPostInit(input),
  );
  return { ...res, state: assertStateView(res.state) };
}

/** 从无损原画 original.png 按选区刷回误擦像素。 */
export async function restoreDecomposeSource(
  sessionId: string,
  input: DecomposeCleanupRestoreInput,
): Promise<DecomposeCleanupEditResponse> {
  const res = await decomposeRequest<DecomposeCleanupEditResponse>(
    `${sessionBase(sessionId)}/cleanup/restore`,
    jsonPostInit(input),
  );
  return { ...res, state: assertStateView(res.state) };
}

/** 执行边缘去色晕与收边。 */
export async function defringeDecomposeEdge(
  sessionId: string,
  input: DecomposeCleanupDefringeInput,
): Promise<DecomposeCleanupEditResponse> {
  const res = await decomposeRequest<DecomposeCleanupEditResponse>(
    `${sessionBase(sessionId)}/cleanup/defringe`,
    jsonPostInit(input),
  );
  return { ...res, state: assertStateView(res.state) };
}

/** 对选区内脏污块执行离线 EDT 局部填补修复。 */
export async function healDecomposePatch(
  sessionId: string,
  input: DecomposeCleanupHealInput,
): Promise<{ revId: string; filledPixels: number; state: DecomposeStateView }> {
  const res = await decomposeRequest<{ revId: string; filledPixels: number; state: unknown }>(
    `${sessionBase(sessionId)}/cleanup/heal`,
    jsonPostInit(input),
  );
  return { revId: res.revId, filledPixels: res.filledPixels, state: assertStateView(res.state) };
}

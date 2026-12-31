import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Layer as AgPsdLayer } from "ag-psd";
import type { ImageConfig } from "../config";
import type { RgbaImage } from "../inpaint/image";
import { buildOcclusionMask, type MaskStroke, type PixelRect } from "../inpaint/raster-ops";
import type { Logger } from "../log";
import type { RigStrategyId } from "../rig-strategy";
import {
  buildPsdDocBlobUrl,
  importPsdInWorker,
  indexNodes,
  type PsdBlendMode,
  type PsdDocEditOp,
  type PsdDocHeadChangeEvent,
  type PsdDocManifest,
  type PsdDocNode,
  type PsdDocStore,
  type PsdLayerVariantRole,
} from "../psd-doc";
import type { PipelineJobView } from "./dag-pipeline";
import type { DecomposeInpaintAdapter } from "./inpaint-adapter";
import type { PoseStressMetrics } from "./pose-stress-rsi";
import type { ArtworkPreflightReport } from "./preflight";
import { pngToRgbaBuffer, writeFileAtomic } from "./rgba-utils";
import type {
  AcceleratorConfig, AcceleratorJobView, AcceleratorOutput, AcceleratorPostProcessOptions,
  AcceleratorProgress, CanvasRect, CharacterFacing, DecomposeAcceleratorPort,
  DecomposeMotionBudget, DecomposePartKind, DecomposePartSpec, DecomposePartStatus,
  DecomposePlan, PartDeformMode, PeelOptions, RgbaBuffer, RsiMetrics,
} from "./types";

const FACINGS = new Set<CharacterFacing>(["left", "right", "front"]);
const PART_KINDS = new Set<DecomposePartKind>(["peel", "cut", "inpaint_base", "variant", "prop"]);
const PART_STATUS = new Set<DecomposePartStatus>(["planned", "candidate_ready", "approved"]);
const DEFORM_MODES = new Set<PartDeformMode>(["rigid", "mesh_branch", "mesh_axial", "tucked_limb"]);

/** 拆图编排服务异常，携带 HTTP 语义状态码以区分参数错、配置缺失与资源不存在。 */
export class DecomposeServiceError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "DecomposeServiceError";
  }
}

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
  variantRole?: PsdLayerVariantRole;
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
  groupName?: string;
  variantRole?: PsdLayerVariantRole;
  prompt: string;
  createdAt: string;
  appliedIndex?: number;
  candidates: DecomposeBatchCandidate[];
}

export interface DecomposeRsiSummary {
  revId: string;
  baselineRevId?: string;
  passed: boolean;
  issues: string[];
  metrics: RsiMetrics;
  artifacts: { compositeUrl: string; diffUrl: string; checkerUrl: string; contactUrl: string };
}

/** 持久化在 state.json 中的 4 面板姿态压测结果摘要。 */
export interface PoseStressStateRecord {
  revId: string;
  passed: boolean;
  issues: string[];
  metrics: PoseStressMetrics;
}

/** 暴露给前端与 Agent 工具的姿态压测视图，附带可直接访问的 PNG 工件 URL。 */
export interface DecomposePoseStressSummary extends PoseStressStateRecord {
  artifactUrl: string;
}

export interface DecomposeRevisionItem {
  revId: string;
  parentRevId: string | null;
  createdAt: string;
  summary: string;
}

export interface DecomposeStateView {
  sessionId: string;
  engine: "live2d" | "spine" | "spine-editor";
  initialized: boolean;
  canvas: { width: number; height: number } | null;
  revId: string | null;
  /** 当前文档最新 HEAD 修订号；只读查看历史修订时与 revId 不同。 */
  headRevId?: string | null;
  revisions: DecomposeRevisionItem[];
  layers: DecomposeLayerItem[];
  isFlatSingleLayer: boolean;
  /** 是否已存在可用于初始化拆图的源素材（PSD 或 original.png）。 */
  hasSourceAsset?: boolean;
  plan: DecomposePlan | null;
  batches: DecomposeBatch[];
  latestRsi: DecomposeRsiSummary | null;
  latestPreflight: ArtworkPreflightReport | null;
  latestPoseStress: DecomposePoseStressSummary | null;
  accelerators: string[];
  /** 当前拆图内置生图后端脱敏摘要（绝不含 apiKey）。 */
  imageProvider?: { api: string; model: string; source: string } | null;
  /** 当前会话正在执行的异步加速任务快照。 */
  activeAccelJob?: AcceleratorJobView | null;
  /** 当前会话正在执行的分级 DAG 拆层流水线任务快照。 */
  activePipelineJob?: PipelineJobView | null;
}

export interface PeelPartInput {
  targetLyid: number;
  partName: string;
  groupName?: string;
  prompt: string;
  maskStrokes?: MaskStroke[];
  regionRect?: CanvasRect;
  /** 0..1000 归一化框选 [x1, y1, x2, y2]，与 regionRect 互斥，用于 VLM 直接输出选区。 */
  bbox1000?: [number, number, number, number];
  keepSeeds?: Array<[number, number]>;
  referenceImageId?: string;
  referenceCrop?: CanvasRect;
  candidateCount?: number;
  quality?: "medium" | "high";
  dilatePx?: number;
  featherPx?: number;
  peelOptions?: Omit<PeelOptions, "regionMask" | "keepSeeds">;
}

export interface InpaintLayerInput {
  targetLyid: number;
  occluderLyids?: number[];
  maskStrokes?: MaskStroke[];
  roiRect?: CanvasRect;
  polygon?: Array<[number, number]>;
  prompt: string;
  referenceImageId?: string;
  referenceCrop?: CanvasRect;
  candidateCount?: number;
  quality?: "medium" | "high";
  dilatePx?: number;
  featherPx?: number;
  bleedDepth?: number;
  /** 切口邻层暗色描边向目标内部清除的最大半径（0..24；传入遮挡/扩边时默认自动取 min(dilatePx, 10)）。 */
  stripCutOutlinePx?: number;
  /** 为 true 时对补全遮罩区自动应用 CIE Lab 色温与手绘颗粒对齐。 */
  matchGrain?: boolean;
  /** 指定颗粒采样参考图层 lyid；省略时从目标图层自身内部采样。 */
  grainRefLyid?: number;
}

export interface GenerateVariantInput {
  name: string;
  variantRole: "variant" | "prop";
  roiRect: CanvasRect;
  prompt: string;
  contextLyids?: number[];
  referenceImageId?: string;
  referenceCrop?: CanvasRect;
  candidateCount?: number;
  quality?: "medium" | "high";
  bleedDepth?: number;
}

export interface RunAcceleratorInput extends AcceleratorPostProcessOptions {
  acceleratorName: string;
  engine?: string;
  targetLyid?: number;
  prompt?: string;
  roiRect?: CanvasRect;
  bbox1000?: [number, number, number, number];
  roiPadPx?: number;
  roiReplaceTarget?: boolean;
  options?: Record<string, unknown>;
  signal?: AbortSignal;
  onProgress?: (progress: AcceleratorProgress) => void;
}

export interface ApplyBatchInput {
  batchId: string;
  candidateIndex: number;
  parentGroupLyid?: number | null;
  hidden?: boolean;
  tags?: string[];
}

export interface DecomposeServiceOptions {
  sessionId: string;
  sessionDir: string;
  engine: "live2d" | "spine" | "spine-editor";
  getRigStrategy?: () => Promise<RigStrategyId | undefined>;
  inpaintAdapter?: DecomposeInpaintAdapter;
  imageConfig?: ImageConfig;
  imageProviderSource?: string;
  providerBaseUrl?: string;
  log?: Logger;
  accelerators?: Record<string, AcceleratorConfig>;
  acceleratorFactory?: (cfg: AcceleratorConfig) => DecomposeAcceleratorPort;
  /** psd-doc HEAD 变动回调，用于驱动会话级实时热刷事件广播。 */
  onPsdDocChanged?: (ev: PsdDocHeadChangeEvent) => void;
}

export interface StoredCandidate {
  index: number;
  previewFile: string;
  partFile?: string;
  baseFile?: string;
  fullFile?: string;
  left: number;
  top: number;
  width: number;
  height: number;
  partLeft?: number;
  partTop?: number;
  baseLeft?: number;
  baseTop?: number;
  metrics?: Record<string, number>;
}

export interface StoredBatch {
  batchId: string;
  kind: "peel" | "inpaint" | "variant";
  targetLyid?: number;
  name: string;
  groupName?: string;
  variantRole?: PsdLayerVariantRole;
  prompt: string;
  createdAt: string;
  appliedIndex?: number;
  candidates: StoredCandidate[];
}

export interface StoredRsi {
  revId: string;
  baselineRevId?: string;
  passed: boolean;
  issues: string[];
  metrics: RsiMetrics;
}

export interface PersistedState {
  version: 1;
  plan: DecomposePlan | null;
  batches: StoredBatch[];
  latestRsi: StoredRsi | null;
  /** RSI 合图比对基准修订号；单层绿幕去底后更新为清洁透明修订，防止后续 RSI 误与绿幕比对。 */
  baselineRevId?: string;
  latestPreflight?: ArtworkPreflightReport | null;
  latestPoseStress?: PoseStressStateRecord | null;
}

export type DecomposeStateFile = PersistedState;

/** 模拟 PsdDocStore 的 lyid 分配序列，使单次原子修订内的 create_group 与 add_layer 精确关联父组。 */
export class LyidAllocator {
  private readonly used: Set<number>;
  private next: number;

  constructor(manifest: PsdDocManifest) {
    this.used = new Set<number>(indexNodes(manifest.nodes).keys());
    this.next = Math.max(1, manifest.nextLyid);
  }

  alloc(): number {
    while (this.used.has(this.next)) this.next++;
    const id = this.next;
    this.used.add(id);
    this.next = id + 1;
    return id;
  }
}

export function newBatchId(): string {
  const ts = Date.now().toString(36);
  const rand = crypto.randomUUID().slice(0, 8);
  return `batch-${ts}-${rand}`;
}

/** 将内部文档节点映射为前端与工具共享的视图项，附带不可变内容寻址 blobHash/blobUrl 供实时合图与缩略图缓存。 */
export function toLayerItem(node: PsdDocNode, sessionId?: string): DecomposeLayerItem {
  const base: DecomposeLayerItem = {
    lyid: node.lyid, name: node.name, kind: node.kind, hidden: node.hidden,
    opacity: node.opacity, blendMode: node.blendMode, clipping: node.clipping,
    ...(node.tags ? { tags: [...node.tags] } : {}),
    ...(node.variantRole ? { variantRole: node.variantRole } : {}),
  };
  if (node.kind === "layer") {
    const hashFields = node.blobHash
      ? { blobHash: node.blobHash, ...(sessionId ? { blobUrl: buildPsdDocBlobUrl(sessionId, node.blobHash) } : {}) }
      : {};
    Object.assign(base, { left: node.left, top: node.top, width: node.width, height: node.height, ...hashFields });
  } else {
    base.children = node.children.map((child) => toLayerItem(child, sessionId));
  }
  return base;
}

export function countLeafNodes(nodes: PsdDocNode[]): number {
  let count = 0;
  for (const n of nodes) count += n.kind === "layer" ? 1 : countLeafNodes(n.children);
  return count;
}

export function countAgPsdLeafLayers(children?: AgPsdLayer[]): number {
  if (!children) return 0;
  let count = 0;
  for (const c of children) count += Array.isArray(c.children) ? countAgPsdLeafLayers(c.children) : 1;
  return count;
}

export function assertRect(rect: CanvasRect, label: string): CanvasRect {
  const vals = [rect.x, rect.y, rect.width, rect.height];
  if (!vals.every(Number.isInteger) || rect.width <= 0 || rect.height <= 0) {
    throw new DecomposeServiceError(`${label} 必须是正宽高整数矩形`, 400);
  }
  return rect;
}

export function clampRect(rect: CanvasRect, cw: number, ch: number): CanvasRect {
  const x0 = Math.max(0, Math.min(cw - 1, Math.floor(rect.x)));
  const y0 = Math.max(0, Math.min(ch - 1, Math.floor(rect.y)));
  const x1 = Math.max(x0 + 1, Math.min(cw, Math.ceil(rect.x + rect.width)));
  const y1 = Math.max(y0 + 1, Math.min(ch, Math.ceil(rect.y + rect.height)));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

export function unionRects(a: CanvasRect, b: CanvasRect): CanvasRect {
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.width, b.x + b.width);
  const y1 = Math.max(a.y + a.height, b.y + b.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

export function validateStrokes(strokes?: MaskStroke[]): MaskStroke[] {
  if (!strokes) return [];
  if (!Array.isArray(strokes)) throw new DecomposeServiceError("maskStrokes 必须是数组", 400);
  for (const st of strokes) {
    const ok =
      (st.mode === "add" || st.mode === "erase") &&
      (st.shape === "rect" || st.shape === "brush") &&
      Array.isArray(st.points) &&
      st.points.every((n) => typeof n === "number" && Number.isFinite(n));
    if (!ok) throw new DecomposeServiceError("maskStrokes 包含非法笔迹定义", 400);
  }
  return strokes;
}

export function strokesBounds(strokes: MaskStroke[]): CanvasRect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const st of strokes) {
    if (st.shape === "rect" && st.points.length >= 4) {
      const [rx, ry, rw, rh] = st.points;
      minX = Math.min(minX, rx!, rx! + rw!);
      minY = Math.min(minY, ry!, ry! + rh!);
      maxX = Math.max(maxX, rx!, rx! + rw!);
      maxY = Math.max(maxY, ry!, ry! + rh!);
    } else if (st.shape === "brush" && st.points.length >= 2) {
      const pad = Math.max(2, st.radius ?? 16);
      for (let i = 0; i + 1 < st.points.length; i += 2) {
        const px = st.points[i]!;
        const py = st.points[i + 1]!;
        minX = Math.min(minX, px - pad);
        minY = Math.min(minY, py - pad);
        maxX = Math.max(maxX, px + pad);
        maxY = Math.max(maxY, py + pad);
      }
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  const x0 = Math.floor(minX);
  const y0 = Math.floor(minY);
  const w = Math.max(1, Math.ceil(maxX) - x0);
  const h = Math.max(1, Math.ceil(maxY) - y0);
  return { x: x0, y: y0, width: w, height: h };
}

/** 复用 raster-ops.buildOcclusionMask 统一栅格化矩形、遮挡层与画师笔迹，输出单通道 0/255 掩码。 */
export function buildByteMask(opts: {
  workRect: CanvasRect;
  regionRect?: CanvasRect;
  occluders?: Array<{ img: RgbaImage; box: PixelRect }>;
  strokes?: MaskStroke[];
}): Uint8Array {
  const allStrokes: MaskStroke[] = [];
  if (opts.regionRect) {
    const r = opts.regionRect;
    allStrokes.push({ mode: "add", shape: "rect", points: [r.x, r.y, r.width, r.height] });
  }
  if (opts.strokes) allStrokes.push(...opts.strokes);
  const occImgs = (opts.occluders ?? []).map((o) => o.img);
  const occBoxes = (opts.occluders ?? []).map((o) => o.box);
  const rgbaMask = buildOcclusionMask({
    roi: opts.workRect,
    occluders: occImgs,
    occluderBoxes: occBoxes,
    strokes: allStrokes,
    dilatePx: 0,
    featherPx: 0,
  });
  const total = opts.workRect.width * opts.workRect.height;
  const out = new Uint8Array(total);
  for (let i = 0; i < total; i++) out[i] = rgbaMask.data[i * 4 + 3]! > 0 ? 255 : 0;
  return out;
}

export function findMaskBounds(mask: Uint8Array, w: number, h: number): CanvasRect | null {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (mask[row + x]! === 0) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return maxX < minX || maxY < minY ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

export function sliceRgba(src: RgbaBuffer, rect: CanvasRect): RgbaBuffer {
  const out = new Uint8ClampedArray(rect.width * rect.height * 4);
  for (let y = 0; y < rect.height; y++) {
    const start = ((rect.y + y) * src.width + rect.x) * 4;
    const row = src.data.subarray(start, start + rect.width * 4);
    out.set(row, y * rect.width * 4);
  }
  return { width: rect.width, height: rect.height, data: out };
}

export function sliceMask(src: Uint8Array, srcW: number, rect: CanvasRect): Uint8Array {
  const out = new Uint8Array(rect.width * rect.height);
  for (let y = 0; y < rect.height; y++) {
    const start = (rect.y + y) * srcW + rect.x;
    const row = src.subarray(start, start + rect.width);
    out.set(row, y * rect.width);
  }
  return out;
}

export function blitRgbaInto(dst: RgbaBuffer, src: RgbaBuffer, offX: number, offY: number): void {
  const x0 = Math.max(0, -offX);
  const y0 = Math.max(0, -offY);
  const x1 = Math.min(src.width, dst.width - offX);
  const y1 = Math.min(src.height, dst.height - offY);
  if (x0 >= x1 || y0 >= y1) return;
  const span = (x1 - x0) * 4;
  for (let sy = y0; sy < y1; sy++) {
    const srcStart = (sy * src.width + x0) * 4;
    const dstStart = ((sy + offY) * dst.width + (x0 + offX)) * 4;
    const row = src.data.subarray(srcStart, srcStart + span);
    dst.data.set(row, dstStart);
  }
}

function parseOptionalBudgetDeg(
  raw: unknown,
  min: number,
  max: number,
  label: string,
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new DecomposeServiceError(`${label} 必须为 ${min}..${max} 之间的有限数字`, 400);
  }
  return raw;
}

function validateMotionBudget(raw: unknown): DecomposeMotionBudget | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DecomposeServiceError("motionBudget 必须是对象", 400);
  }
  const b = raw as Record<string, unknown>;
  const sourceVideoId =
    typeof b.sourceVideoId === "string" && b.sourceVideoId.trim() ? b.sourceVideoId.trim() : undefined;
  const targetActionSummary =
    typeof b.targetActionSummary === "string" && b.targetActionSummary.trim()
      ? b.targetActionSummary.trim()
      : undefined;
  const headTiltDeg = parseOptionalBudgetDeg(b.headTiltDeg, 5, 60, "motionBudget.headTiltDeg");
  const armSwingDeg = parseOptionalBudgetDeg(b.armSwingDeg, 10, 140, "motionBudget.armSwingDeg");
  const legStrideDeg = parseOptionalBudgetDeg(b.legStrideDeg, 10, 75, "motionBudget.legStrideDeg");
  const torsoLeanDeg = parseOptionalBudgetDeg(b.torsoLeanDeg, 0, 45, "motionBudget.torsoLeanDeg");
  return {
    ...(sourceVideoId ? { sourceVideoId } : {}),
    ...(targetActionSummary ? { targetActionSummary } : {}),
    ...(headTiltDeg !== undefined ? { headTiltDeg } : {}),
    ...(armSwingDeg !== undefined ? { armSwingDeg } : {}),
    ...(legStrideDeg !== undefined ? { legStrideDeg } : {}),
    ...(torsoLeanDeg !== undefined ? { torsoLeanDeg } : {}),
  };
}

/** 严格校验拆图规划，阻断重复部件 ID 或非法枚举进入会话持久化。 */
export function validateDecomposePlan(raw: unknown): DecomposePlan {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DecomposeServiceError("拆图规划必须是对象", 400);
  }
  const p = raw as Record<string, unknown>;
  if (p.version !== undefined && p.version !== 1) throw new DecomposeServiceError("拆图规划仅支持 version=1", 400);
  const desc = typeof p.characterDesc === "string" ? p.characterDesc.trim() : "";
  if (!desc) throw new DecomposeServiceError("characterDesc 必须是非空字符串", 400);
  if (typeof p.facing !== "string" || !FACINGS.has(p.facing as CharacterFacing)) {
    throw new DecomposeServiceError("facing 必须是 left | right | front", 400);
  }
  const tf = p.targetFacing;
  if (tf !== undefined && (typeof tf !== "string" || !FACINGS.has(tf as CharacterFacing))) {
    throw new DecomposeServiceError("targetFacing 必须是 left | right | front", 400);
  }
  const motionBudget = validateMotionBudget(p.motionBudget);
  if (!Array.isArray(p.parts)) throw new DecomposeServiceError("parts 必须是数组", 400);

  const seen = new Set<string>();
  const parts: DecomposePartSpec[] = p.parts.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new DecomposeServiceError(`parts[${i}] 必须是对象`, 400);
    }
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    const zhName = typeof o.zhName === "string" ? o.zhName.trim() : "";
    if (!id || !zhName || seen.has(id)) {
      throw new DecomposeServiceError(`parts[${i}] 缺少非空唯一 id 或 zhName`, 400);
    }
    seen.add(id);
    if (typeof o.zOrder !== "number" || !Number.isInteger(o.zOrder)) {
      throw new DecomposeServiceError(`parts[${i}].zOrder 必须是整数`, 400);
    }
    if (typeof o.kind !== "string" || !PART_KINDS.has(o.kind as DecomposePartKind)) {
      throw new DecomposeServiceError(`parts[${i}].kind 非法`, 400);
    }
    if (typeof o.status !== "string" || !PART_STATUS.has(o.status as DecomposePartStatus)) {
      throw new DecomposeServiceError(`parts[${i}].status 非法`, 400);
    }
    if (!Array.isArray(o.occlusionBehind) || !o.occlusionBehind.every((s) => typeof s === "string")) {
      throw new DecomposeServiceError(`parts[${i}].occlusionBehind 必须是字符串数组`, 400);
    }
    if (o.lyid !== undefined && (typeof o.lyid !== "number" || !Number.isInteger(o.lyid) || o.lyid < 1)) {
      throw new DecomposeServiceError(`parts[${i}].lyid 必须是正整数`, 400);
    }
    const maxSwingDeg = parseOptionalBudgetDeg(o.maxSwingDeg, 0, 180, `parts[${i}].maxSwingDeg`);
    const tuckMarginPx = parseOptionalBudgetDeg(o.tuckMarginPx, 0, 120, `parts[${i}].tuckMarginPx`);
    if (o.deformMode !== undefined && (typeof o.deformMode !== "string" || !DEFORM_MODES.has(o.deformMode as PartDeformMode))) {
      throw new DecomposeServiceError(`parts[${i}].deformMode 非法`, 400);
    }
    const refCrop =
      o.referenceCrop !== undefined ? assertRect(o.referenceCrop as CanvasRect, `parts[${i}].referenceCrop`) : undefined;
    return {
      id,
      zhName,
      zOrder: o.zOrder,
      kind: o.kind as DecomposePartKind,
      status: o.status as DecomposePartStatus,
      occlusionBehind: o.occlusionBehind as string[],
      ...(typeof o.group === "string" && o.group.trim() ? { group: o.group.trim() } : {}),
      ...(typeof o.lyid === "number" ? { lyid: o.lyid } : {}),
      ...(typeof o.notes === "string" && o.notes.trim() ? { notes: o.notes.trim() } : {}),
      ...(typeof o.referenceImageId === "string" && o.referenceImageId.trim()
        ? { referenceImageId: o.referenceImageId.trim() }
        : {}),
      ...(refCrop ? { referenceCrop: refCrop } : {}),
      ...(maxSwingDeg !== undefined ? { maxSwingDeg } : {}),
      ...(tuckMarginPx !== undefined ? { tuckMarginPx } : {}),
      ...(typeof o.deformMode === "string" ? { deformMode: o.deformMode as PartDeformMode } : {}),
    };
  });
  return {
    version: 1,
    characterDesc: desc,
    facing: p.facing as CharacterFacing,
    ...(tf ? { targetFacing: tf as CharacterFacing } : {}),
    ...(motionBudget ? { motionBudget } : {}),
    parts,
  };
}

const MAX_ACCEL_ASPECT_DIFF = 0.03;
const EXPLICIT_STRIP_BG_TAGS = new Set(["strip_background", "opaque_background", "paper_background", "accelerator_paper"]);
const BG_PAPER_NAME_RE = /^(background|bg|paper|canvas|white[_ -]?bg|背景|纸底|画纸|画布底)$/i;

export interface BuildAcceleratorOpsResult {
  ops: PsdDocEditOp[];
  layerCount: number;
  strippedCount: number;
  registeredFrom?: { width: number; height: number };
}

interface CanvasScaleSpec {
  scaleX: number;
  scaleY: number;
  needScale: boolean;
}

export interface NodeStyleMeta {
  blendMode?: PsdBlendMode;
  hidden?: boolean;
  opacity?: number;
  clipping?: boolean;
  tags?: string[];
  variantRole?: PsdLayerVariantRole;
}

type PreparedAccNode =
  | { kind: "group"; name: string; meta: NodeStyleMeta; children: PreparedAccNode[] }
  | { kind: "layer"; name: string; rgba: RgbaBuffer; left: number; top: number; meta: NodeStyleMeta };

const clampByteVal = (v: number): number => (v <= 0 ? 0 : v >= 255 ? 255 : v);

/** 校验直通 Alpha 缓冲是否存在至少一个可见像素，避免空图层触发 PsdDocStore 拒绝。 */
function hasVisibleAlpha(rgba: RgbaBuffer): boolean {
  const d = rgba.data;
  for (let i = 3; i < d.length; i += 4) if (d[i]! > 0) return true;
  return false;
}

/** 校验加速器输出画布与目标画布宽高比一致性（允许 <=3% 推理桶舍入误差），拒绝严重拉伸失真。 */
export function assertCompatibleCanvasScale(accW: number, accH: number, targetW: number, targetH: number): CanvasScaleSpec {
  const validAcc = Number.isInteger(accW) && Number.isInteger(accH) && accW > 0 && accH > 0;
  const validDst = Number.isInteger(targetW) && Number.isInteger(targetH) && targetW > 0 && targetH > 0;
  if (!validAcc || !validDst) {
    throw new DecomposeServiceError(`外部拆图加速器画布尺寸非法: 输出 ${accW}x${accH}, 目标 ${targetW}x${targetH}`, 502);
  }
  if (accW === targetW && accH === targetH) return { scaleX: 1, scaleY: 1, needScale: false };
  const scaleX = targetW / accW;
  const scaleY = targetH / accH;
  const ratioDiff = Math.abs(scaleX - scaleY) / Math.max(scaleX, scaleY);
  if (!Number.isFinite(ratioDiff) || ratioDiff > MAX_ACCEL_ASPECT_DIFF) {
    const pct = (ratioDiff * 100).toFixed(2);
    throw new DecomposeServiceError(
      `外部拆图加速器输出画布比例严重失真: 输出 ${accW}x${accH} 与目标 ${targetW}x${targetH} 宽高比偏差 ${pct}%（上限 3%）`,
      502,
    );
  }
  return { scaleX, scaleY, needScale: true };
}

/** 构造单轴重采样核（缩小时区域盒均值，放大时线性插值），预计算一次供整幅图复用。 */
function buildAxisTaps(srcLen: number, dstLen: number): Array<{ start: number; weights: number[] }> {
  const taps: Array<{ start: number; weights: number[] }> = new Array(dstLen);
  if (srcLen === dstLen) {
    for (let i = 0; i < dstLen; i++) taps[i] = { start: i, weights: [1] };
    return taps;
  }
  const scale = srcLen / dstLen;
  if (dstLen < srcLen) {
    for (let i = 0; i < dstLen; i++) {
      const s0 = i * scale;
      const s1 = (i + 1) * scale;
      const i0 = Math.floor(s0);
      const i1 = Math.min(srcLen - 1, Math.ceil(s1) - 1);
      const weights: number[] = [];
      let sum = 0;
      for (let k = i0; k <= i1; k++) {
        const w = Math.max(0, Math.min(s1, k + 1) - Math.max(s0, k));
        weights.push(w);
        sum += w;
      }
      const inv = sum > 0 ? 1 / sum : 0;
      for (let j = 0; j < weights.length; j++) weights[j]! *= inv;
      taps[i] = { start: i0, weights };
    }
    return taps;
  }
  for (let i = 0; i < dstLen; i++) {
    const f = Math.max(0, Math.min(srcLen - 1, (i + 0.5) * scale - 0.5));
    const i0 = Math.floor(f);
    const i1 = Math.min(srcLen - 1, i0 + 1);
    const t = f - i0;
    taps[i] = i0 === i1 ? { start: i0, weights: [1] } : { start: i0, weights: [1 - t, t] };
  }
  return taps;
}

/** 预乘 Alpha 两步可分离重采样：缩小时盒均值抗锯齿，放大时线性插值，最后反预乘杜绝边缘发黑。 */
export function resampleRgbaPremul(src: RgbaBuffer, dstW: number, dstH: number): RgbaBuffer {
  const sw = src.width;
  const sh = src.height;
  if (sw === dstW && sh === dstH) return src;
  const sd = src.data;
  const xTaps = buildAxisTaps(sw, dstW);
  const yTaps = buildAxisTaps(sh, dstH);
  const mid = new Float32Array(dstW * sh * 4);
  for (let y = 0; y < sh; y++) {
    const srcRow = y * sw;
    const midRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const tap = xTaps[x]!;
      let pr = 0, pg = 0, pb = 0, pa = 0;
      for (let j = 0; j < tap.weights.length; j++) {
        const si = (srcRow + tap.start + j) * 4;
        const wa = (sd[si + 3]! / 255) * tap.weights[j]!;
        pr += sd[si]! * wa;
        pg += sd[si + 1]! * wa;
        pb += sd[si + 2]! * wa;
        pa += wa;
      }
      const mi = (midRow + x) * 4;
      mid[mi] = pr;
      mid[mi + 1] = pg;
      mid[mi + 2] = pb;
      mid[mi + 3] = pa;
    }
  }
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const tap = yTaps[y]!;
    const dstRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      let pr = 0, pg = 0, pb = 0, pa = 0;
      for (let j = 0; j < tap.weights.length; j++) {
        const w = tap.weights[j]!;
        const mi = ((tap.start + j) * dstW + x) * 4;
        pr += mid[mi]! * w;
        pg += mid[mi + 1]! * w;
        pb += mid[mi + 2]! * w;
        pa += mid[mi + 3]! * w;
      }
      const di = (dstRow + x) * 4;
      const ab = clampByteVal(Math.round(pa * 255));
      out[di + 3] = ab;
      if (ab === 0 || pa <= 1e-6) continue;
      out[di] = clampByteVal(Math.round(pr / pa));
      out[di + 1] = clampByteVal(Math.round(pg / pa));
      out[di + 2] = clampByteVal(Math.round(pb / pa));
    }
  }
  return { width: dstW, height: dstH, data: out };
}

/** 将单层像素与包围盒配准回目标画布坐标，利用端点取整差值保持邻接边界无缝对齐。 */
export function registerLayerPixels(
  rgba: RgbaBuffer,
  srcLeft: number,
  srcTop: number,
  scale: CanvasScaleSpec,
): { rgba: RgbaBuffer; left: number; top: number } | null {
  if (!scale.needScale) {
    return hasVisibleAlpha(rgba) ? { rgba, left: Math.round(srcLeft), top: Math.round(srcTop) } : null;
  }
  const dstLeft = Math.round(srcLeft * scale.scaleX);
  const dstTop = Math.round(srcTop * scale.scaleY);
  const dstW = Math.max(1, Math.round((srcLeft + rgba.width) * scale.scaleX) - dstLeft);
  const dstH = Math.max(1, Math.round((srcTop + rgba.height) * scale.scaleY) - dstTop);
  const resampled = resampleRgbaPremul(rgba, dstW, dstH);
  return hasVisibleAlpha(resampled) ? { rgba: resampled, left: dstLeft, top: dstTop } : null;
}

/** 仅在显式标记（标签或 stripOpaqueBackground 选项）且确为满画布不透明底纸时剥除，绝不误删语义层。 */
export function isMarkedOpaquePaperLayer(opts: {
  name: string;
  tags?: string[];
  rgba: RgbaBuffer;
  left: number;
  top: number;
  accW: number;
  accH: number;
  stripBg: boolean;
}): boolean {
  const { name, tags, rgba, left, top, accW, accH, stripBg } = opts;
  const hasTag = (tags ?? []).some((t) => EXPLICIT_STRIP_BG_TAGS.has(t.trim().toLowerCase()));
  if (!hasTag && !(stripBg && BG_PAPER_NAME_RE.test(name.trim()))) return false;
  const x0 = Math.max(0, left);
  const y0 = Math.max(0, top);
  const x1 = Math.min(accW, left + rgba.width);
  const y1 = Math.min(accH, top + rgba.height);
  const canvasPx = accW * accH;
  if (x0 >= x1 || y0 >= y1 || (x1 - x0) * (y1 - y0) < canvasPx * 0.95) return false;
  let opaqueCount = 0;
  const d = rgba.data;
  for (let cy = y0; cy < y1; cy++) {
    const rowOff = (cy - top) * rgba.width;
    for (let cx = x0; cx < x1; cx++) {
      if (d[(rowOff + (cx - left)) * 4 + 3]! >= 250) opaqueCount++;
    }
  }
  return opaqueCount >= canvasPx * 0.95;
}

/** 为导入的语义图层分配全局唯一不重名（大小写不敏感），防止下游 Spine/Live2D 槽位碰撞。 */
export class UniqueNameRegistry {
  private readonly usedLower = new Set<string>();

  constructor(existingNodes: PsdDocNode[], removeLyids: number[]) {
    const rmSet = new Set(removeLyids);
    const collect = (nodes: PsdDocNode[]): void => {
      for (const n of nodes) {
        if (rmSet.has(n.lyid)) continue;
        this.usedLower.add(n.name.trim().toLowerCase());
        if (n.kind === "group") collect(n.children);
      }
    };
    collect(existingNodes);
  }

  claim(rawName: string): string {
    const base = rawName.trim() || "Layer";
    const key = base.toLowerCase();
    if (!this.usedLower.has(key)) {
      this.usedLower.add(key);
      return base;
    }
    let idx = 2;
    while (this.usedLower.has(`${key}_${idx}`)) idx++;
    const unique = `${base}_${idx}`;
    this.usedLower.add(unique.toLowerCase());
    return unique;
  }
}

/** 将外部 MCP 加速器返回的 PSD 或多图层列表配准至规范画布并转译为原子 PsdDocEditOp。 */
export async function buildAcceleratorOps(params: {
  psdDoc: PsdDocStore;
  decomposeDir: string;
  manifest: PsdDocManifest;
  output: AcceleratorOutput;
  targetWidth: number;
  targetHeight: number;
  offsetX: number;
  offsetY: number;
  targetParent: number | null;
  targetIdx?: number;
  removeLyids: number[];
  stripOpaqueBackground?: boolean;
}): Promise<BuildAcceleratorOpsResult> {
  const { psdDoc, decomposeDir, manifest, output, targetWidth, targetHeight, offsetX, offsetY, targetParent, removeLyids } = params;
  const stripBg = params.stripOpaqueBackground === true;
  const ops: PsdDocEditOp[] = [];
  const alloc = new LyidAllocator(manifest);
  const names = new UniqueNameRegistry(manifest.nodes, removeLyids);
  let cursor = params.targetIdx;
  let layerCount = 0;
  let strippedCount = 0;
  let registeredFrom: { width: number; height: number } | undefined;
  let prepared: PreparedAccNode[] = [];

  if (output.kind === "layers") {
    const accW = output.canvas.width;
    const accH = output.canvas.height;
    const scale = assertCompatibleCanvasScale(accW, accH, targetWidth, targetHeight);
    if (scale.needScale) registeredFrom = { width: accW, height: accH };
    const groupNodes = new Map<string, Extract<PreparedAccNode, { kind: "group" }>>();
    for (const layer of output.layers) {
      const decoded = await pngToRgbaBuffer(layer.png);
      const srcLeft = Math.round(layer.left);
      const srcTop = Math.round(layer.top);
      const paperOpts = { name: layer.name, tags: layer.tags, rgba: decoded, left: srcLeft, top: srcTop, accW, accH, stripBg };
      if (isMarkedOpaquePaperLayer(paperOpts)) {
        strippedCount++;
        continue;
      }
      const reg = registerLayerPixels(decoded, layer.left, layer.top, scale);
      if (!reg) continue;
      const item: PreparedAccNode = {
        kind: "layer",
        name: layer.name,
        rgba: reg.rgba,
        left: reg.left + offsetX,
        top: reg.top + offsetY,
        meta: { hidden: layer.hidden, tags: layer.tags },
      };
      if (layer.group) {
        let grp = groupNodes.get(layer.group);
        if (!grp) {
          grp = { kind: "group", name: layer.group, meta: {}, children: [] };
          groupNodes.set(layer.group, grp);
          prepared.push(grp);
        }
        grp.children.push(item);
      } else {
        prepared.push(item);
      }
    }
  } else {
    await mkdir(decomposeDir, { recursive: true });
    const tmpPsd = join(decomposeDir, `acc-${crypto.randomUUID()}.psd`);
    try {
      await writeFileAtomic(tmpPsd, output.psdBuffer);
      const imported = await importPsdInWorker(tmpPsd, psdDoc.blobsDir);
      const accW = imported.manifest.canvas.width;
      const accH = imported.manifest.canvas.height;
      const scale = assertCompatibleCanvasScale(accW, accH, targetWidth, targetHeight);
      if (scale.needScale) registeredFrom = { width: accW, height: accH };

      const walk = async (nodes: PsdDocNode[]): Promise<PreparedAccNode[]> => {
        const out: PreparedAccNode[] = [];
        for (const n of nodes) {
          const meta: NodeStyleMeta = {
            blendMode: n.blendMode,
            hidden: n.hidden,
            opacity: n.opacity,
            clipping: n.clipping,
            tags: n.tags,
            variantRole: n.variantRole,
          };
          if (n.kind === "group") {
            const children = await walk(n.children);
            if (children.length > 0) out.push({ kind: "group", name: n.name, meta, children });
          } else if (n.width >= 1 && n.height >= 1 && n.blobHash) {
            const rgba = await psdDoc.blobs.getRgba(n.blobHash);
            const paperOpts = { name: n.name, tags: n.tags, rgba, left: n.left, top: n.top, accW, accH, stripBg };
            if (isMarkedOpaquePaperLayer(paperOpts)) {
              strippedCount++;
              continue;
            }
            const reg = registerLayerPixels(rgba, n.left, n.top, scale);
            if (reg) out.push({ kind: "layer", name: n.name, rgba: reg.rgba, left: reg.left + offsetX, top: reg.top + offsetY, meta });
          }
        }
        return out;
      };
      prepared = await walk(imported.manifest.nodes);
    } finally {
      await rm(tmpPsd, { force: true }).catch(() => undefined);
    }
  }

  const emit = (nodes: PreparedAccNode[], parentId: number | null, rootLevel: boolean): void => {
    for (const node of nodes) {
      const idxOpt = rootLevel && cursor !== undefined ? cursor++ : undefined;
      if (node.kind === "group") {
        const gid = alloc.alloc();
        ops.push({
          op: "create_group",
          name: names.claim(node.name),
          parentGroupLyid: parentId,
          ...(idxOpt !== undefined ? { index: idxOpt } : {}),
          ...node.meta,
        });
        emit(node.children, gid, false);
      } else {
        alloc.alloc();
        layerCount++;
        ops.push({
          op: "add_layer",
          pixels: node.rgba,
          left: node.left,
          top: node.top,
          name: names.claim(node.name),
          parentGroupLyid: parentId,
          ...(idxOpt !== undefined ? { index: idxOpt } : {}),
          ...node.meta,
        });
      }
    }
  };
  emit(prepared, targetParent, true);

  if (layerCount === 0) throw new DecomposeServiceError("外部拆图加速器未产出任何有效非空图层", 502);
  if (removeLyids.length > 0) ops.push({ op: "delete_nodes", lyids: removeLyids });
  return { ops, layerCount, strippedCount, ...(registeredFrom ? { registeredFrom } : {}) };
}

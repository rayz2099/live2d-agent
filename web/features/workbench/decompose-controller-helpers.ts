import type { RigEngine, RigStrategyId } from "../../../src/rig-strategy/catalog";
import type {
  AcceleratorHealthStatus,
  AcceleratorJobView,
  DecomposeAccelerateInput,
  DecomposeApplyInput,
  DecomposeBatch,
  DecomposeChromaKeyInput,
  DecomposeChromaKeyResult,
  DecomposeCleanupDefringeInput,
  DecomposeCleanupEditResponse,
  DecomposeCleanupEraseInput,
  DecomposeCleanupHealInput,
  DecomposeCleanupInspectInput,
  DecomposeCleanupInspectResult,
  DecomposeCleanupRestoreInput,
  DecomposeInpaintInput,
  DecomposeLayerItem,
  DecomposePeelInput,
  DecomposePoseStressInput,
  DecomposePoseStressSummary,
  DecomposePreflightInput,
  DecomposePreflightSummary,
  DecomposePsdOp,
  DecomposePublishResult,
  DecomposeReassignMaskInput,
  DecomposeRect,
  DecomposeRegenerateLayerInput,
  DecomposeRevisionItem,
  DecomposeRsiSummary,
  DecomposeSeamPolishInput,
  DecomposeStateView,
  DecomposeVariantInput,
  MaskStroke,
  SessionImageItem,
} from "./decompose-api";
import type {
  BatchSplitRequest,
  BatchSplitResponse,
  SmartInpaintRequest,
  SmartInpaintResponse,
} from "./decompose-smart-api";

export type DecomposeStageMode = "composite" | "diff" | "checker" | "contact" | "layer" | "pose-stress";
export type DecomposeMaskTool = "none" | "rect" | "polygon" | "wand" | "brush" | "eraser" | "restore";
export type DecomposeBackdrop = "checker" | "dark" | "white" | "green";

export interface DecomposePreviewCandidate {
  batchId: string;
  candidateIndex: number;
  previewUrl: string;
  label: string;
}

export interface UseDecomposeOptions {
  /** 仅在拆图页签激活时自动拉取接口，避免未打开拆图时产生多余请求。 */
  active?: boolean;
  /** 同步分层 PSD 到绑定引擎成功后通知外层工作台刷新工程快照。 */
  onPublished?: () => void | Promise<void>;
  /** 上传源素材并初始化编辑态 PSD 成功后通知外层更新 PSD 同步可用状态。 */
  onInitialized?: () => void;
  /** 当前会话所属建模引擎（未传入时在状态加载后回读 state.engine）。 */
  engine?: RigEngine;
  /** 会话当前激活的建模策略，供预检与策略条同步展示。 */
  rigStrategy?: RigStrategyId;
  /** 在拆图面板切换建模策略并持久化成功后回写外层工程状态。 */
  onRigStrategyChanged?: (next?: RigStrategyId) => void;
}

export interface DecomposeController {
  sessionId: string | null;
  engine: RigEngine | null;
  rigStrategy: RigStrategyId | undefined;
  state: DecomposeStateView | null;
  /** 手动只读预览的非最新历史修订号；null 表示自动跟随最新 HEAD。 */
  viewedRevId: string | null;
  loading: boolean;
  busyAction: string | null;
  busy: boolean;
  error: string | null;
  statusNote: string | null;
  selectedLyid: number | null;
  hoveredLyid: number | null;
  stageMode: DecomposeStageMode;
  maskTool: DecomposeMaskTool;
  brushRadius: number;
  maskStrokes: MaskStroke[];
  redoMaskStrokes?: MaskStroke[];
  redoRevStack?: readonly string[];
  referenceImages: SessionImageItem[];
  previewCandidate: DecomposePreviewCandidate | null;
  acceleratorsHealth: AcceleratorHealthStatus[];
  healthLoading: boolean;
  activeAccelJob: AcceleratorJobView | null;
  latestCleanupInspect: DecomposeCleanupInspectResult | null;
  clearError(): void;
  clearStatus(): void;
  reportError?(message: string): void;
  setRigStrategy(next?: RigStrategyId): void;
  setSelectedLyid(lyid: number | null): void;
  setHoveredLyid(lyid: number | null): void;
  setStageMode(mode: DecomposeStageMode): void;
  setMaskTool(tool: DecomposeMaskTool): void;
  setBrushRadius(radius: number): void;
  addMaskStroke(stroke: MaskStroke): void;
  undoMaskStroke(): void;
  redoMaskStroke?(): void;
  clearMaskStrokes(): void;
  setPreviewCandidate(cand: DecomposePreviewCandidate | null): void;
  refresh(): Promise<void>;
  /** 只读切换查看任意历史修订（不改动服务端 HEAD）；传入 null 或最新修订号恢复自动跟随。 */
  inspectRevision(revId: string | null): Promise<DecomposeStateView | null>;
  init(file?: File): Promise<DecomposeStateView | null>;
  applyOp(opOrOps: DecomposePsdOp | DecomposePsdOp[], summary: string): Promise<DecomposeStateView | null>;
  checkout(revId: string): Promise<DecomposeStateView | null>;
  undoRevision?(): Promise<DecomposeStateView | null>;
  redoRevision?(): Promise<DecomposeStateView | null>;
  peel(input: DecomposePeelInput): Promise<DecomposeBatch | null>;
  inpaint(input: DecomposeInpaintInput): Promise<DecomposeBatch | null>;
  variant(input: DecomposeVariantInput): Promise<DecomposeBatch | null>;
  accelerate(input: DecomposeAccelerateInput): Promise<DecomposeStateView | null>;
  refreshAcceleratorsHealth(): Promise<AcceleratorHealthStatus[]>;
  startAccelerateJob(input: DecomposeAccelerateInput): Promise<AcceleratorJobView | null>;
  cancelAccelerateJob(jobId: string): Promise<AcceleratorJobView | null>;
  reassignMask(input: DecomposeReassignMaskInput): Promise<DecomposeStateView | null>;
  regenerateLayer(input: DecomposeRegenerateLayerInput): Promise<DecomposeStateView | null>;
  applyBatch(input: DecomposeApplyInput): Promise<DecomposeStateView | null>;
  verifyRsi(): Promise<DecomposeRsiSummary | null>;
  runPreflight(input?: DecomposePreflightInput): Promise<DecomposePreflightSummary | null>;
  extractChromaKey(input?: DecomposeChromaKeyInput): Promise<DecomposeChromaKeyResult | null>;
  polishSeam(input: DecomposeSeamPolishInput): Promise<DecomposeStateView | null>;
  runPoseStressRsi(input?: DecomposePoseStressInput): Promise<DecomposePoseStressSummary | null>;
  inspectArtifacts(input: DecomposeCleanupInspectInput): Promise<DecomposeCleanupInspectResult | null>;
  eraseRegion(input: DecomposeCleanupEraseInput): Promise<DecomposeCleanupEditResponse | null>;
  restoreSource(input: DecomposeCleanupRestoreInput): Promise<DecomposeCleanupEditResponse | null>;
  defringeEdge(input: DecomposeCleanupDefringeInput): Promise<DecomposeCleanupEditResponse | null>;
  healPatch(input: DecomposeCleanupHealInput): Promise<{ revId: string; filledPixels: number; state: DecomposeStateView } | null>;
  smartInpaint(input: SmartInpaintRequest): Promise<SmartInpaintResponse | null>;
  batchSplit(input: BatchSplitRequest): Promise<BatchSplitResponse | null>;
  publish(): Promise<DecomposePublishResult | null>;
  downloadPsd(): void;
}

export interface FlatDecomposeLayer {
  item: DecomposeLayerItem;
  depth: number;
  parentLyid: number | null;
}

/** 提取修订号中的数字序号（如 rev-0012 -> 12），用于在无本地栈时定位最新子修订。 */
export function parseRevSeq(revId: string): number {
  const m = /(\d+)$/.exec(revId);
  return m ? Number(m[1]) : 0;
}

/**
 * 基于不可变修订 DAG 的 parentRevId 与本地 redo 栈计算撤销/重做目标修订。
 * 后端 listRevisions() 按升序返回且检出回退后继续编辑会产生分支，故不可按数组下标简单加减。
 */
export function resolveRevisionHistoryTargets(
  revisions: readonly DecomposeRevisionItem[],
  currentRevId: string | null | undefined,
  redoStack: readonly string[] = [],
): { undoRevId: string | null; redoRevId: string | null } {
  if (!currentRevId || revisions.length === 0) {
    return { undoRevId: null, redoRevId: null };
  }
  const byId = new Map<string, DecomposeRevisionItem>();
  for (const rev of revisions) byId.set(rev.revId, rev);

  const cur = byId.get(currentRevId);
  if (!cur) return { undoRevId: null, redoRevId: null };

  const undoRevId = cur.parentRevId && byId.has(cur.parentRevId) ? cur.parentRevId : null;

  // 优先沿用户刚刚撤销出的 redo 栈原路前进，保证多分支历史下重做路径确定。
  let redoRevId: string | null = null;
  for (let i = redoStack.length - 1; i >= 0; i -= 1) {
    const candId = redoStack[i]!;
    const cand = byId.get(candId);
    if (cand && cand.parentRevId === cur.revId) {
      redoRevId = cand.revId;
      break;
    }
  }

  // 刷新页面后本地 redo 栈为空时，若当前 HEAD 存在直接子修订则取序号最新的子修订作为重做目标。
  if (!redoRevId) {
    let best: DecomposeRevisionItem | null = null;
    for (const rev of revisions) {
      if (rev.parentRevId !== cur.revId) continue;
      if (!best || parseRevSeq(rev.revId) > parseRevSeq(best.revId)) {
        best = rev;
      }
    }
    if (best) redoRevId = best.revId;
  }

  return { undoRevId, redoRevId };
}

/** 将嵌套 PSD 图层树展开为带缩进深度的扁平列表，便于选择器与遮挡层勾选复用。 */
export function flattenDecomposeLayers(
  layers: DecomposeLayerItem[],
  depth = 0,
  parentLyid: number | null = null,
): FlatDecomposeLayer[] {
  const out: FlatDecomposeLayer[] = [];
  for (const item of layers) {
    out.push({ item, depth, parentLyid });
    if (item.children && item.children.length > 0) {
      const nested = flattenDecomposeLayers(item.children, depth + 1, item.lyid);
      for (const child of nested) out.push(child);
    }
  }
  return out;
}

/** 按稳定正整数 lyid 在递归图层树中查找节点。 */
export function findDecomposeLayer(
  layers: DecomposeLayerItem[],
  lyid: number | null,
): DecomposeLayerItem | null {
  if (lyid === null) return null;
  for (const item of layers) {
    if (item.lyid === lyid) return item;
    if (item.children && item.children.length > 0) {
      const found = findDecomposeLayer(item.children, lyid);
      if (found) return found;
    }
  }
  return null;
}

/** 默认优先选中首个叶子图层，避免新开会话时操作面板停留在空选择态。 */
export function pickDefaultLyid(layers: DecomposeLayerItem[]): number | null {
  const flat = flattenDecomposeLayers(layers);
  const firstLeaf = flat.find((entry) => entry.item.kind === "layer");
  if (firstLeaf) return firstLeaf.item.lyid;
  return flat[0]?.item.lyid ?? null;
}

/** 从画布上绘制的矩形/画笔选区计算紧致 ROI 像素包围盒，用于一键填入变体生成区域。 */
export function computeMaskStrokesBounds(
  strokes: MaskStroke[],
  canvas: { width: number; height: number } | null,
): DecomposeRect | null {
  if (!strokes.length || !canvas) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const st of strokes) {
    if (st.mode === "erase") continue;
    if (st.shape === "rect" && st.points.length >= 4) {
      const [rx, ry, rw, rh] = st.points;
      minX = Math.min(minX, rx!);
      minY = Math.min(minY, ry!);
      maxX = Math.max(maxX, rx! + rw!);
      maxY = Math.max(maxY, ry! + rh!);
    } else if (st.shape === "brush") {
      const rad = st.radius ?? 20;
      for (let i = 0; i + 1 < st.points.length; i += 2) {
        const px = st.points[i]!;
        const py = st.points[i + 1]!;
        minX = Math.min(minX, px - rad);
        minY = Math.min(minY, py - rad);
        maxX = Math.max(maxX, px + rad);
        maxY = Math.max(maxY, py + rad);
      }
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  const x = Math.max(0, Math.floor(minX));
  const y = Math.max(0, Math.floor(minY));
  const right = Math.min(canvas.width, Math.ceil(maxX));
  const bottom = Math.min(canvas.height, Math.ceil(maxY));
  const width = right - x;
  const height = bottom - y;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

import { useCallback, useEffect, useRef, useState } from "react";
import type { RigEngine, RigStrategyId } from "../../../src/rig-strategy/catalog";
import { triggerUrlDownload } from "./project-helpers";
import {
  batchSplitDecompose,
  smartInpaintDecompose,
  type BatchSplitRequest,
  type BatchSplitResponse,
  type SmartInpaintRequest,
  type SmartInpaintResponse,
} from "./decompose-smart-api";
import {
  applyDecomposeBatch,
  applyDecomposeOps,
  cancelAccelerateJob as cancelRemoteAccelerateJob,
  checkoutDecomposeRevision,
  defringeDecomposeEdge,
  decomposePsdDownloadUrl,
  eraseDecomposeRegion,
  extractChromaKey as extractDecomposeChromaKey,
  fetchAcceleratorsHealth,
  fetchDecomposeState,
  fetchSessionImages,
  generateDecomposeVariant,
  getAccelerateJob,
  healDecomposePatch,
  initDecompose,
  inpaintDecomposeLayer,
  inspectDecomposeArtifacts,
  peelDecomposePart,
  polishSeam as polishDecomposeSeam,
  publishDecomposePsd,
  reassignDecomposeMask,
  regenerateDecomposeLayer,
  restoreDecomposeSource,
  runDecomposeAccelerator,
  runPoseStressRsi as runDecomposePoseStressRsi,
  runPreflight as runDecomposePreflight,
  startAccelerateJob as startRemoteAccelerateJob,
  verifyDecomposeRsi,
  type AcceleratorHealthStatus,
  type AcceleratorJobView,
  type DecomposeAccelerateInput,
  type DecomposeCleanupDefringeInput,
  type DecomposeCleanupEditResponse,
  type DecomposeCleanupEraseInput,
  type DecomposeCleanupHealInput,
  type DecomposeCleanupInspectInput,
  type DecomposeCleanupInspectResult,
  type DecomposeCleanupRestoreInput,
  type DecomposeReassignMaskInput,
  type DecomposeRegenerateLayerInput,
  type DecomposeApplyInput,
  type DecomposeBatch,
  type DecomposeChromaKeyInput,
  type DecomposeChromaKeyResult,
  type DecomposeInpaintInput,
  type DecomposeLayerItem,
  type DecomposePeelInput,
  type DecomposePoseStressInput,
  type DecomposePoseStressSummary,
  type DecomposePreflightInput,
  type DecomposePreflightReadiness,
  type DecomposePreflightSummary,
  type DecomposePsdOp,
  type DecomposePublishResult,
  type DecomposeRect,
  type DecomposeRsiSummary,
  type DecomposeSeamPolishInput,
  type DecomposeStateView,
  type DecomposeVariantInput,
  type MaskStroke,
  type SessionImageItem,
} from "./decompose-api";

export type DecomposeStageMode = "composite" | "diff" | "checker" | "contact" | "layer" | "pose-stress";
export type DecomposeMaskTool = "none" | "rect" | "polygon" | "wand" | "brush" | "eraser" | "restore";
export type DecomposeBackdrop = "checker" | "dark" | "white" | "green";

const PREFLIGHT_READINESS_LABEL: Record<DecomposePreflightReadiness, string> = {
  ready: "就绪",
  needs_prep: "需预处理",
  high_risk: "高风险",
};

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

export interface FlatDecomposeLayer {
  item: DecomposeLayerItem;
  depth: number;
  parentLyid: number | null;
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

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface DecomposeController {
  sessionId: string | null;
  engine: RigEngine | null;
  rigStrategy: RigStrategyId | undefined;
  state: DecomposeStateView | null;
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
  referenceImages: SessionImageItem[];
  previewCandidate: DecomposePreviewCandidate | null;
  acceleratorsHealth: AcceleratorHealthStatus[];
  healthLoading: boolean;
  activeAccelJob: AcceleratorJobView | null;
  latestCleanupInspect: DecomposeCleanupInspectResult | null;
  clearError(): void;
  clearStatus(): void;
  setRigStrategy(next?: RigStrategyId): void;
  setSelectedLyid(lyid: number | null): void;
  setHoveredLyid(lyid: number | null): void;
  setStageMode(mode: DecomposeStageMode): void;
  setMaskTool(tool: DecomposeMaskTool): void;
  setBrushRadius(radius: number): void;
  addMaskStroke(stroke: MaskStroke): void;
  undoMaskStroke(): void;
  clearMaskStrokes(): void;
  setPreviewCandidate(cand: DecomposePreviewCandidate | null): void;
  refresh(): Promise<void>;
  init(file?: File): Promise<DecomposeStateView | null>;
  applyOp(opOrOps: DecomposePsdOp | DecomposePsdOp[], summary: string): Promise<DecomposeStateView | null>;
  checkout(revId: string): Promise<DecomposeStateView | null>;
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

/**
 * 拆图工作台统一状态控制器 Hook：
 * 同时服务 Live2D 与 Spine 检查器和中心画布，隔离异步世代并严格暴露所有后端错误。
 */
export function useDecomposeController(
  sessionId: string | null,
  options?: UseDecomposeOptions,
): DecomposeController {
  const active = options?.active ?? true;
  const [state, setState] = useState<DecomposeStateView | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [selectedLyid, setSelectedLyid] = useState<number | null>(null);
  const [hoveredLyid, setHoveredLyid] = useState<number | null>(null);
  const [stageMode, setStageMode] = useState<DecomposeStageMode>("composite");
  const [maskTool, setMaskTool] = useState<DecomposeMaskTool>("none");
  const [brushRadius, setBrushRadius] = useState(24);
  const [maskStrokes, setMaskStrokes] = useState<MaskStroke[]>([]);
  const [referenceImages, setReferenceImages] = useState<SessionImageItem[]>([]);
  const [previewCandidate, setPreviewCandidate] = useState<DecomposePreviewCandidate | null>(null);
  const [rigStrategyState, setRigStrategyState] = useState<RigStrategyId | undefined>(options?.rigStrategy);
  const [acceleratorsHealth, setAcceleratorsHealth] = useState<AcceleratorHealthStatus[]>([]);
  const [healthLoading, setHealthLoading] = useState(false);
  const [activeAccelJob, setActiveAccelJob] = useState<AcceleratorJobView | null>(null);
  const [latestCleanupInspect, setLatestCleanupInspect] = useState<DecomposeCleanupInspectResult | null>(null);

  const genRef = useRef(0);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevSessionIdRef = useRef<string | null>(sessionId);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const onPublishedRef = useRef(options?.onPublished);
  onPublishedRef.current = options?.onPublished;
  const onInitializedRef = useRef(options?.onInitialized);
  onInitializedRef.current = options?.onInitialized;
  const onRigStrategyChangedRef = useRef(options?.onRigStrategyChanged);
  onRigStrategyChangedRef.current = options?.onRigStrategyChanged;
  const rigStrategyRef = useRef(rigStrategyState);
  rigStrategyRef.current = rigStrategyState;
  const strokesRef = useRef(maskStrokes);
  strokesRef.current = maskStrokes;
  const stateRef = useRef(state);
  stateRef.current = state;

  const hasPropStrategy = Boolean(options && "rigStrategy" in options);
  useEffect(() => {
    if (hasPropStrategy) {
      setRigStrategyState(options?.rigStrategy);
    }
  }, [hasPropStrategy, options?.rigStrategy]);

  /** 应用最新服务端状态并保持 lyid 选择合法，避免已删除图层悬空引用。 */
  const commitState = useCallback((next: DecomposeStateView) => {
    setState(next);
    if (next.activeAccelJob) {
      setActiveAccelJob(next.activeAccelJob);
    }
    setSelectedLyid((prev) => {
      if (prev !== null && findDecomposeLayer(next.layers, prev)) return prev;
      return pickDefaultLyid(next.layers);
    });
    setHoveredLyid((prev) => (prev !== null && findDecomposeLayer(next.layers, prev) ? prev : null));
  }, []);

  const stopAccelPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => stopAccelPoll(), [stopAccelPoll]);

  // 仅在会话 ID 真正切换时重置本地状态并作废旧请求，避免首屏挂载触发无意义的二次渲染。
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    genRef.current += 1;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    stopAccelPoll();
    setState(null);
    setLoading(false);
    setBusyAction(null);
    setError(null);
    setStatusNote(null);
    setSelectedLyid(null);
    setHoveredLyid(null);
    setStageMode("composite");
    setMaskTool("none");
    setMaskStrokes([]);
    setReferenceImages([]);
    setPreviewCandidate(null);
    setAcceleratorsHealth([]);
    setHealthLoading(false);
    setActiveAccelJob(null);
    setLatestCleanupInspect(null);
    setRigStrategyState(options?.rigStrategy);
  }, [sessionId, stopAccelPoll]);

  // 选中层或修订变化后立即作废旧巡检结果，防止用上一修订的 island id 误删其他像素。
  useEffect(() => {
    setLatestCleanupInspect((prev) => {
      if (!prev) return prev;
      if (prev.targetLyid !== selectedLyid || (state?.revId && prev.revId !== state.revId)) return null;
      return prev;
    });
  }, [selectedLyid, state?.revId]);

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    refreshAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    refreshAbortRef.current = abortCtrl;
    const gen = genRef.current;
    setLoading(true);
    setError(null);

    const [stateRes, imagesRes] = await Promise.allSettled([
      fetchDecomposeState(sessionId, abortCtrl.signal),
      fetchSessionImages(sessionId, abortCtrl.signal),
    ]);
    if (abortCtrl.signal.aborted || gen !== genRef.current) return;

    const errs: string[] = [];
    if (stateRes.status === "fulfilled") {
      commitState(stateRes.value);
    } else {
      errs.push(`读取拆图状态失败：${errorMessageOf(stateRes.reason)}`);
    }

    if (imagesRes.status === "fulfilled") {
      setReferenceImages(imagesRes.value);
    } else {
      errs.push(`读取参考图清单失败：${errorMessageOf(imagesRes.reason)}`);
    }

    if (errs.length > 0) setError(errs.join("；"));
    setLoading(false);
  }, [sessionId, commitState]);

  useEffect(() => {
    if (!active || !sessionId) return;
    void refresh();
    return () => {
      refreshAbortRef.current?.abort();
    };
  }, [active, sessionId, refresh]);

  const runAction = useCallback(
    async <T,>(actionKey: string, task: () => Promise<T>): Promise<T | null> => {
      if (!sessionId) {
        setError("尚未打开项目会话，无法执行拆图操作");
        return null;
      }
      const gen = genRef.current;
      setBusyAction(actionKey);
      setError(null);
      try {
        const result = await task();
        if (gen !== genRef.current) return null;
        return result;
      } catch (err) {
        if (gen === genRef.current) {
          setError(errorMessageOf(err));
          setStatusNote(null);
        }
        return null;
      } finally {
        if (gen === genRef.current) setBusyAction(null);
      }
    },
    [sessionId],
  );

  const init = useCallback(async (file?: File) => {
    return runAction("init", async () => {
      const next = await initDecompose(sessionId!, file);
      commitState(next);
      onInitializedRef.current?.();
      setStatusNote(
        file
          ? `已上传 ${file.name} 并初始化拆图（${next.revId ?? "已就绪"}）`
          : `编辑态 PSD 已初始化（${next.revId ?? "已就绪"}）`,
      );
      return next;
    });
  }, [runAction, sessionId, commitState]);

  const applyOp = useCallback(
    async (opOrOps: DecomposePsdOp | DecomposePsdOp[], summary: string) => {
      const ops = Array.isArray(opOrOps) ? opOrOps : [opOrOps];
      return runAction("ops", async () => {
        const res = await applyDecomposeOps(sessionId!, ops, summary);
        commitState(res.state);
        setStatusNote(`已提交修订 ${res.revId}：${summary}`);
        return res.state;
      });
    },
    [runAction, sessionId, commitState],
  );

  const checkout = useCallback(
    async (revId: string) => {
      return runAction("checkout", async () => {
        const res = await checkoutDecomposeRevision(sessionId!, revId);
        commitState(res.state);
        setPreviewCandidate(null);
        setStatusNote(`已切换到修订 ${res.revId}`);
        return res.state;
      });
    },
    [runAction, sessionId, commitState],
  );

  const peel = useCallback(
    async (input: DecomposePeelInput) => {
      const strokes = input.maskStrokes ?? (strokesRef.current.length > 0 ? strokesRef.current : undefined);
      const payload: DecomposePeelInput = strokes ? { ...input, maskStrokes: strokes } : input;
      return runAction("peel", async () => {
        const res = await peelDecomposePart(sessionId!, payload);
        commitState(res.state);
        const count = res.batch.candidates.length;
        setStatusNote(`已生成 ${count} 个剥离候选（${res.batch.name}），请检视后采纳`);
        return res.batch;
      });
    },
    [runAction, sessionId, commitState],
  );

  const inpaint = useCallback(
    async (input: DecomposeInpaintInput) => {
      const strokes = input.maskStrokes ?? (strokesRef.current.length > 0 ? strokesRef.current : undefined);
      const payload: DecomposeInpaintInput = strokes ? { ...input, maskStrokes: strokes } : input;
      return runAction("inpaint", async () => {
        const res = await inpaintDecomposeLayer(sessionId!, payload);
        commitState(res.state);
        const count = res.batch.candidates.length;
        setStatusNote(`已生成 ${count} 个原位补底候选，请检视后采纳`);
        return res.batch;
      });
    },
    [runAction, sessionId, commitState],
  );

  const variant = useCallback(
    async (input: DecomposeVariantInput) => {
      return runAction("variant", async () => {
        const res = await generateDecomposeVariant(sessionId!, input);
        commitState(res.state);
        const count = res.batch.candidates.length;
        setStatusNote(`已生成 ${count} 个变体候选（${res.batch.name}），请检视后采纳`);
        return res.batch;
      });
    },
    [runAction, sessionId, commitState],
  );

  const accelerate = useCallback(
    async (input: DecomposeAccelerateInput) => {
      return runAction("accelerate", async () => {
        const res = await runDecomposeAccelerator(sessionId!, input);
        commitState(res.state);
        setStatusNote(`MCP 加速器 ${input.acceleratorName} 已生成修订 ${res.revId}`);
        return res.state;
      });
    },
    [runAction, sessionId, commitState],
  );

  const refreshAcceleratorsHealth = useCallback(async () => {
    if (!sessionId) return [];
    const gen = genRef.current;
    setHealthLoading(true);
    try {
      const list = await fetchAcceleratorsHealth(sessionId);
      if (gen === genRef.current) setAcceleratorsHealth(list);
      return list;
    } catch (err) {
      if (gen === genRef.current) setError(errorMessageOf(err));
      return [];
    } finally {
      if (gen === genRef.current) setHealthLoading(false);
    }
  }, [sessionId]);

  const scheduleAccelPoll = useCallback(
    (jobId: string, gen: number) => {
      stopAccelPoll();
      pollTimerRef.current = setTimeout(async () => {
        pollTimerRef.current = null;
        if (!sessionId || gen !== genRef.current) return;
        try {
          const res = await getAccelerateJob(sessionId, jobId);
          if (gen !== genRef.current) return;
          setActiveAccelJob(res.job);
          if (res.job.status === "done") {
            if (res.state) commitState(res.state);
            setStatusNote(`异步拆图已完成，当前修订 ${res.job.revId ?? ""}`.trim());
            return;
          }
          if (res.job.status === "error") {
            setError(res.job.error ?? "异步拆图任务失败");
            return;
          }
          if (res.job.status === "cancelled") {
            setStatusNote("异步拆图任务已取消");
            return;
          }
          scheduleAccelPoll(jobId, gen);
        } catch (err) {
          if (gen === genRef.current) setError(errorMessageOf(err));
        }
      }, 1500);
    },
    [sessionId, commitState, stopAccelPoll],
  );

  const startAccelerateJob = useCallback(
    async (input: DecomposeAccelerateInput) => {
      if (!sessionId) {
        setError("尚未打开项目会话，无法启动拆图任务");
        return null;
      }
      const gen = genRef.current;
      setError(null);
      try {
        const job = await startRemoteAccelerateJob(sessionId, input);
        if (gen !== genRef.current) return null;
        setActiveAccelJob(job);
        setStatusNote(`已提交异步拆图任务（${job.engine ?? input.acceleratorName}）`);
        scheduleAccelPoll(job.jobId, gen);
        return job;
      } catch (err) {
        if (gen === genRef.current) setError(errorMessageOf(err));
        return null;
      }
    },
    [sessionId, scheduleAccelPoll],
  );

  const cancelAccelerateJob = useCallback(
    async (jobId: string) => {
      if (!sessionId) return null;
      stopAccelPoll();
      try {
        const job = await cancelRemoteAccelerateJob(sessionId, jobId);
        setActiveAccelJob(job);
        setStatusNote("已请求取消异步拆图任务");
        return job;
      } catch (err) {
        setError(errorMessageOf(err));
        return null;
      }
    },
    [sessionId, stopAccelPoll],
  );

  const reassignMask = useCallback(
    async (input: DecomposeReassignMaskInput) => {
      return runAction("reassign-mask", async () => {
        const res = await reassignDecomposeMask(sessionId!, input);
        commitState(res.state);
        setStatusNote(`已完成遮罩归属修正（${input.mode}，${res.affectedPixels}px），修订 ${res.revId}`);
        return res.state;
      });
    },
    [runAction, sessionId, commitState],
  );

  const regenerateLayer = useCallback(
    async (input: DecomposeRegenerateLayerInput) => {
      return runAction("regenerate-layer", async () => {
        const res = await regenerateDecomposeLayer(sessionId!, input);
        commitState(res.state);
        setStatusNote(`单层重拆完成（#${input.targetLyid} 匹配 ${res.matchedLayerName}，IoU=${res.matchedIou.toFixed(2)}），修订 ${res.revId}`);
        return res.state;
      });
    },
    [runAction, sessionId, commitState],
  );

  const applyBatch = useCallback(
    async (input: DecomposeApplyInput) => {
      return runAction("apply", async () => {
        const res = await applyDecomposeBatch(sessionId!, input);
        commitState(res.state);
        setPreviewCandidate(null);
        setMaskStrokes([]);
        setStatusNote(`已采纳候选 #${input.candidateIndex + 1}，当前修订 ${res.revId}`);
        return res.state;
      });
    },
    [runAction, sessionId, commitState],
  );

  const verifyRsi = useCallback(async () => {
    return runAction("verify", async () => {
      const res = await verifyDecomposeRsi(sessionId!);
      commitState(res.state);
      const verdict = res.rsi.passed ? "通过" : `待修（${res.rsi.issues.length} 项）`;
      setStatusNote(`RSI 校验完成（${res.rsi.revId}）：${verdict}`);
      return res.rsi;
    });
  }, [runAction, sessionId, commitState]);

  /** 触发原画预检审计，将背景幕布与姿态准备度同步到状态栏与预检卡片。 */
  const runPreflight = useCallback(async (input?: DecomposePreflightInput) => {
    return runAction("preflight", async () => {
      const strategy = input?.rigStrategy ?? rigStrategyRef.current;
      const res = await runDecomposePreflight(sessionId!, strategy ? { rigStrategy: strategy } : {});
      commitState(res.state);
      const readinessLabel = PREFLIGHT_READINESS_LABEL[res.preflight.readiness];
      setStatusNote(`原画预检完成：${readinessLabel}（${res.preflight.score}/100）`);
      return res.preflight;
    });
  }, [runAction, sessionId, commitState]);

  /** 一键执行绿幕/蓝幕抠图与去溢色，提交清洁透明底新修订并清除候选浮层。 */
  const extractChromaKey = useCallback(
    async (input?: DecomposeChromaKeyInput) => {
      return runAction("chroma-key", async () => {
        const res = await extractDecomposeChromaKey(sessionId!, input);
        commitState(res.state);
        setPreviewCandidate(null);
        const keyedPx = res.result.keyedPixels;
        const despillPx = res.result.despilledPixels;
        setStatusNote(`已完成抠图去溢色（${res.revId}）：清理 ${keyedPx} px，去溢色 ${despillPx} px`);
        return res;
      });
    },
    [runAction, sessionId, commitState],
  );

  /** 对指定图层执行接缝羽化、去黑边与噪点色温对齐，便于消除关节拼接硬边。 */
  const polishSeam = useCallback(
    async (input: DecomposeSeamPolishInput) => {
      return runAction("seam-polish", async () => {
        const res = await polishDecomposeSeam(sessionId!, input);
        commitState(res.state);
        setStatusNote(`已完成接缝润色（${res.revId}，目标 #${input.targetLyid}）`);
        return res.state;
      });
    },
    [runAction, sessionId, commitState],
  );

  /** 运行 4 面板姿态压测 RSI，验证各关节大幅度形变下的撕裂缝隙并回传预览图地址。 */
  const runPoseStressRsi = useCallback(
    async (input?: DecomposePoseStressInput) => {
      return runAction("stress-rsi", async () => {
        const res = await runDecomposePoseStressRsi(sessionId!, input);
        commitState(res.state);
        const stress = res.stressRsi;
        const verdict = stress.passed ? "通过" : `发现接缝风险（${stress.issues.length} 项）`;
        setStatusNote(`姿态压测完成（${stress.revId}）：${verdict}`);
        return stress;
      });
    },
    [runAction, sessionId, commitState],
  );

  /** 扫描单层污点孤岛与外缘色晕，缓存巡检结果供勾选删岛和画布预览。 */
  const inspectArtifacts = useCallback(
    async (input: DecomposeCleanupInspectInput) => {
      return runAction("cleanup-inspect", async () => {
        const res = await inspectDecomposeArtifacts(sessionId!, input);
        setLatestCleanupInspect(res);
        setStatusNote(
          `污点巡检完成（#${res.targetLyid}）：微尘 ${res.dustCount} / 可疑 ${res.suspiciousCount} / 色晕 ${res.edgeHaloPixels}px`,
        );
        return res;
      });
    },
    [runAction, sessionId],
  );

  /** 执行智能橡皮擦（自动微尘 / 勾选孤岛 / 画布选区），成功后清空已消耗选区。 */
  const eraseRegion = useCallback(
    async (input: DecomposeCleanupEraseInput) => {
      return runAction("cleanup-erase", async () => {
        const payload = input.maskStrokes ? input : strokesRef.current.length > 0 && !input.autoDust && !input.islandIds?.length && !input.regionRect && !input.bbox1000 && !input.polygon && !input.magicWand ? { ...input, maskStrokes: strokesRef.current } : input;
        const res = await eraseDecomposeRegion(sessionId!, payload);
        commitState(res.state);
        if (res.changed) {
          setLatestCleanupInspect(null);
          if (payload.maskStrokes?.length) setMaskStrokes([]);
          setPreviewCandidate(null);
          setStatusNote(`已擦除 ${res.affectedPixels}px（修订 ${res.revId}）`);
        } else {
          setStatusNote("未命中可擦除像素，修订保持不变");
        }
        return res;
      });
    },
    [runAction, sessionId, commitState],
  );

  /** 从无损 original.png 按画布选区刷回误擦像素。 */
  const restoreSource = useCallback(
    async (input: DecomposeCleanupRestoreInput) => {
      return runAction("cleanup-restore", async () => {
        const payload =
          input.maskStrokes || input.regionRect || input.bbox1000 || input.polygon
            ? input
            : { ...input, maskStrokes: strokesRef.current };
        const res = await restoreDecomposeSource(sessionId!, payload);
        commitState(res.state);
        if (res.changed) {
          setLatestCleanupInspect(null);
          if (payload.maskStrokes?.length) setMaskStrokes([]);
          setPreviewCandidate(null);
          setStatusNote(`已从原画还原 ${res.affectedPixels}px（修订 ${res.revId}）`);
        } else {
          setStatusNote("目标选区已与原画一致");
        }
        return res;
      });
    },
    [runAction, sessionId, commitState],
  );

  /** 执行边缘去色晕与收边。 */
  const defringeEdge = useCallback(
    async (input: DecomposeCleanupDefringeInput) => {
      return runAction("cleanup-defringe", async () => {
        const res = await defringeDecomposeEdge(sessionId!, input);
        commitState(res.state);
        if (res.changed) {
          setLatestCleanupInspect(null);
          if (input.maskStrokes?.length) setMaskStrokes([]);
          setPreviewCandidate(null);
          setStatusNote(
            `已完成去晕收边（去晕 ${res.defringedPixels ?? 0}px / 收边 ${res.chokedPixels ?? 0}px，修订 ${res.revId}）`,
          );
        } else {
          setStatusNote("边缘已干净，无需去晕收边");
        }
        return res;
      });
    },
    [runAction, sessionId, commitState],
  );

  /** 对选区内脏污块执行离线 EDT 局部填补修复。 */
  const healPatch = useCallback(
    async (input: DecomposeCleanupHealInput) => {
      return runAction("cleanup-heal", async () => {
        const payload =
          input.maskStrokes || input.fillRect || input.bbox1000
            ? input
            : { ...input, maskStrokes: strokesRef.current };
        const res = await healDecomposePatch(sessionId!, payload);
        commitState(res.state);
        if (res.filledPixels > 0) {
          setLatestCleanupInspect(null);
          if (payload.maskStrokes?.length) setMaskStrokes([]);
          setPreviewCandidate(null);
          setStatusNote(`已完成选区修补（填充 ${res.filledPixels}px，修订 ${res.revId}）`);
        } else {
          setStatusNote("选区内无可修补空洞");
        }
        return res;
      });
    },
    [runAction, sessionId, commitState],
  );

  const publish = useCallback(async () => {
    return runAction("publish", async () => {
      const res = await publishDecomposePsd(sessionId!);
      commitState(res.state);
      setStatusNote(`已将修订 ${res.revId} 同步到绑定管线`);
      await onPublishedRef.current?.();
      return res;
    });
  }, [runAction, sessionId, commitState]);

  const downloadPsd = useCallback(() => {
    const cur = stateRef.current;
    if (!sessionId || !cur?.initialized) {
      setError("请先初始化编辑态 PSD 后再下载分层文件");
      return;
    }
    const url = decomposePsdDownloadUrl(sessionId);
    const fileName = `${sessionId}-${cur.revId ?? "layered"}.psd`;
    triggerUrlDownload(url, fileName);
  }, [sessionId]);

  const addMaskStroke = useCallback((stroke: MaskStroke) => {
    setMaskStrokes((prev) => [...prev, stroke]);
  }, []);

  const undoMaskStroke = useCallback(() => {
    setMaskStrokes((prev) => prev.slice(0, -1));
  }, []);

  const clearMaskStrokes = useCallback(() => {
    setMaskStrokes([]);
  }, []);

  /** 统一智能补图：auto 按面积与生图配置自动决定纹理延拓或生成式补底并一步提交。 */
  const smartInpaint = useCallback(
    async (input: SmartInpaintRequest) => {
      return runAction("smart-inpaint", async () => {
        const res = await smartInpaintDecompose(sessionId!, input);
        commitState(res.state);
        setLatestCleanupInspect(null);
        setMaskStrokes([]);
        setPreviewCandidate(null);
        setStatusNote(
          `智能补图完成（${res.strategyUsed === "generative" ? "生成式" : "纹理合成"}，修订 ${res.revId}）`,
        );
        return res;
      });
    },
    [runAction, sessionId, commitState],
  );

  /** 批量多边形/矩形切层并可选自动对切口补底。 */
  const batchSplit = useCallback(
    async (input: BatchSplitRequest) => {
      return runAction("batch-split", async () => {
        const res = await batchSplitDecompose(sessionId!, input);
        commitState(res.state);
        setLatestCleanupInspect(null);
        setMaskStrokes([]);
        setPreviewCandidate(null);
        setStatusNote(
          `已提取 ${res.createdLayers.length} 个新层${res.inpaintedCount > 0 ? `并自动补底 ${res.inpaintedCount} 处` : ""}（修订 ${res.revId}）`,
        );
        return res;
      });
    },
    [runAction, sessionId, commitState],
  );

  const clearError = useCallback(() => setError(null), []);
  const clearStatus = useCallback(() => setStatusNote(null), []);
  /** 同步拆图控制器与外层工程的当前建模策略，确保后续预检立即按新策略阈值执行。 */
  const setRigStrategy = useCallback((next?: RigStrategyId) => {
    setRigStrategyState(next);
    onRigStrategyChangedRef.current?.(next);
  }, []);

  return {
    sessionId,
    engine: (state?.engine === "spine"
      ? "spine-editor"
      : state?.engine === "live2d"
        ? "live2d-editor"
        : options?.engine) ?? null,
    rigStrategy: rigStrategyState,
    state,
    loading,
    busyAction,
    busy: loading || busyAction !== null,
    error,
    statusNote,
    selectedLyid,
    hoveredLyid,
    stageMode,
    maskTool,
    brushRadius,
    maskStrokes,
    referenceImages,
    previewCandidate,
    acceleratorsHealth,
    healthLoading,
    activeAccelJob,
    latestCleanupInspect,
    clearError,
    clearStatus,
    setRigStrategy,
    setSelectedLyid,
    setHoveredLyid,
    setStageMode,
    setMaskTool,
    setBrushRadius,
    addMaskStroke,
    undoMaskStroke,
    clearMaskStrokes,
    setPreviewCandidate,
    refresh,
    init,
    applyOp,
    checkout,
    peel,
    inpaint,
    variant,
    accelerate,
    refreshAcceleratorsHealth,
    startAccelerateJob,
    cancelAccelerateJob,
    reassignMask,
    regenerateLayer,
    applyBatch,
    verifyRsi,
    runPreflight,
    extractChromaKey,
    polishSeam,
    runPoseStressRsi,
    inspectArtifacts,
    eraseRegion,
    restoreSource,
    defringeEdge,
    healPatch,
    smartInpaint,
    batchSplit,
    publish,
    downloadPsd,
  };
}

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

import {
  computeMaskStrokesBounds,
  findDecomposeLayer,
  flattenDecomposeLayers,
  pickDefaultLyid,
  resolveRevisionHistoryTargets,
  type DecomposeBackdrop,
  type DecomposeController,
  type DecomposeMaskTool,
  type DecomposePreviewCandidate,
  type DecomposeStageMode,
  type FlatDecomposeLayer,
  type UseDecomposeOptions,
} from "./decompose-controller-helpers";
export {
  computeMaskStrokesBounds,
  findDecomposeLayer,
  flattenDecomposeLayers,
  pickDefaultLyid,
  resolveRevisionHistoryTargets,
  type DecomposeBackdrop,
  type DecomposeController,
  type DecomposeMaskTool,
  type DecomposePreviewCandidate,
  type DecomposeStageMode,
  type FlatDecomposeLayer,
  type UseDecomposeOptions,
};

const PREFLIGHT_READINESS_LABEL: Record<DecomposePreflightReadiness, string> = {
  ready: "就绪",
  needs_prep: "需预处理",
  high_risk: "高风险",
};

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
  const [viewedRevId, setViewedRevId] = useState<string | null>(null);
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
  const [redoMaskStrokes, setRedoMaskStrokes] = useState<MaskStroke[]>([]);
  const [redoRevStack, setRedoRevStack] = useState<string[]>([]);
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
  const viewedRevIdRef = useRef<string | null>(viewedRevId);
  viewedRevIdRef.current = viewedRevId;
  const redoRevStackRef = useRef<string[]>(redoRevStack);
  redoRevStackRef.current = redoRevStack;

  const hasPropStrategy = Boolean(options && "rigStrategy" in options);
  useEffect(() => {
    if (hasPropStrategy) {
      setRigStrategyState(options?.rigStrategy);
    }
  }, [hasPropStrategy, options?.rigStrategy]);

  /** 应用最新服务端状态并保持 lyid 选择合法；非 undo/redo 导致的 HEAD 推进自动清空 redo 栈。 */
  const commitState = useCallback((next: DecomposeStateView, opts?: { preserveRedoStack?: boolean }) => {
    const prevHead = stateRef.current?.headRevId ?? stateRef.current?.revId ?? null;
    const nextHead = next.headRevId ?? next.revId ?? null;
    if (!opts?.preserveRedoStack && prevHead && nextHead && prevHead !== nextHead && redoRevStackRef.current.length > 0) {
      redoRevStackRef.current = [];
      setRedoRevStack([]);
    }
    if (next.headRevId && next.revId === next.headRevId && viewedRevIdRef.current !== null) {
      viewedRevIdRef.current = null;
      setViewedRevId(null);
    }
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
    viewedRevIdRef.current = null;
    setViewedRevId(null);
    setLoading(false);
    setBusyAction(null);
    setError(null);
    setStatusNote(null);
    setSelectedLyid(null);
    setHoveredLyid(null);
    setStageMode("composite");
    setMaskTool("none");
    setMaskStrokes([]);
    setRedoMaskStrokes([]);
    redoRevStackRef.current = [];
    setRedoRevStack([]);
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
      fetchDecomposeState(sessionId, abortCtrl.signal, viewedRevIdRef.current ?? undefined),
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

  /** 只读拉取指定历史修订快照（不写 HEAD、不受写锁限制）；切回最新修订时恢复自动跟随。 */
  const inspectRevision = useCallback(async (revId: string | null) => {
    if (!sessionId) return null;
    const headRev = stateRef.current?.headRevId ?? (viewedRevIdRef.current === null ? stateRef.current?.revId : null);
    const targetRev = !revId || (headRev && revId === headRev) ? null : revId;
    const prevViewed = viewedRevIdRef.current;
    viewedRevIdRef.current = targetRev;
    setViewedRevId(targetRev);
    refreshAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    refreshAbortRef.current = abortCtrl;
    const gen = genRef.current;
    setError(null);
    try {
      const next = await fetchDecomposeState(sessionId, abortCtrl.signal, targetRev ?? undefined);
      if (abortCtrl.signal.aborted || gen !== genRef.current) return null;
      commitState(next);
      setPreviewCandidate(null);
      return next;
    } catch (err) {
      if (!abortCtrl.signal.aborted && gen === genRef.current) {
        viewedRevIdRef.current = prevViewed;
        setViewedRevId(prevViewed);
        setError(`读取修订失败：${errorMessageOf(err)}`);
      }
      return null;
    }
  }, [sessionId, commitState]);

  const checkout = useCallback(
    async (revId: string) => {
      return runAction("checkout", async () => {
        const res = await checkoutDecomposeRevision(sessionId!, revId);
        viewedRevIdRef.current = null;
        setViewedRevId(null);
        commitState(res.state);
        setPreviewCandidate(null);
        setStatusNote(`已切换到修订 ${res.revId}`);
        return res.state;
      });
    },
    [runAction, sessionId, commitState],
  );

  /** 按修订 DAG 的 parentRevId 回退 HEAD，并记录原修订号以支撑精确多步重做。 */
  const undoRevision = useCallback(async () => {
    const cur = stateRef.current;
    if (!cur?.revId) return null;
    const { undoRevId } = resolveRevisionHistoryTargets(cur.revisions, cur.revId, redoRevStackRef.current);
    if (!undoRevId) return null;
    const fromRevId = cur.revId;
    return runAction("checkout", async () => {
      const res = await checkoutDecomposeRevision(sessionId!, undoRevId);
      viewedRevIdRef.current = null;
      setViewedRevId(null);
      const nextStack = [...redoRevStackRef.current.filter((id) => id !== fromRevId), fromRevId];
      redoRevStackRef.current = nextStack;
      setRedoRevStack(nextStack);
      commitState(res.state, { preserveRedoStack: true });
      setPreviewCandidate(null);
      setStatusNote(`已撤销至修订 ${res.revId}`);
      return res.state;
    });
  }, [runAction, sessionId, commitState]);

  /** 沿 redo 栈（或最新直接子修订）前进 HEAD，恢复刚撤销的编辑修订。 */
  const redoRevision = useCallback(async () => {
    const cur = stateRef.current;
    if (!cur?.revId) return null;
    const { redoRevId } = resolveRevisionHistoryTargets(cur.revisions, cur.revId, redoRevStackRef.current);
    if (!redoRevId) return null;
    return runAction("checkout", async () => {
      const res = await checkoutDecomposeRevision(sessionId!, redoRevId);
      viewedRevIdRef.current = null;
      setViewedRevId(null);
      const idx = redoRevStackRef.current.lastIndexOf(redoRevId);
      const nextStack = idx >= 0 ? redoRevStackRef.current.slice(0, idx) : [];
      redoRevStackRef.current = nextStack;
      setRedoRevStack(nextStack);
      commitState(res.state, { preserveRedoStack: true });
      setPreviewCandidate(null);
      setStatusNote(`已重做至修订 ${res.revId}`);
      return res.state;
    });
  }, [runAction, sessionId, commitState]);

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
    setRedoMaskStrokes((prev) => (prev.length === 0 ? prev : []));
  }, []);

  const undoMaskStroke = useCallback(() => {
    setMaskStrokes((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1]!;
      setRedoMaskStrokes((r) => [...r, last]);
      return prev.slice(0, -1);
    });
  }, []);

  const redoMaskStroke = useCallback(() => {
    setRedoMaskStrokes((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1]!;
      setMaskStrokes((m) => [...m, last]);
      return prev.slice(0, -1);
    });
  }, []);

  const clearMaskStrokes = useCallback(() => {
    setMaskStrokes((prev) => (prev.length === 0 ? prev : []));
    setRedoMaskStrokes((prev) => (prev.length === 0 ? prev : []));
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
  const reportError = useCallback((message: string) => {
    setError(message);
    setStatusNote(null);
  }, []);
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
    viewedRevId,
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
    redoMaskStrokes,
    redoRevStack,
    referenceImages,
    previewCandidate,
    acceleratorsHealth,
    healthLoading,
    activeAccelJob,
    latestCleanupInspect,
    clearError,
    clearStatus,
    reportError,
    setRigStrategy,
    setSelectedLyid,
    setHoveredLyid,
    setStageMode,
    setMaskTool,
    setBrushRadius,
    addMaskStroke,
    undoMaskStroke,
    redoMaskStroke,
    clearMaskStrokes,
    setPreviewCandidate,
    refresh,
    inspectRevision,
    init,
    applyOp,
    checkout,
    undoRevision,
    redoRevision,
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

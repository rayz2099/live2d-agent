import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type DragEvent,
  type ErrorInfo,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Camera, X } from "lucide-react";
import type { ProjectSummary, SessionMeta } from "../../../src/session/store";
import type { ContextMenuProvider } from "../../../packages/live2d-editor/src/editor/contextMenu";
import { comboOf } from "../../../packages/live2d-editor/src/editor/hotkeys";
import { Live2dEditorHost } from "../../../packages/live2d-editor/src/index";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import type { ExportCubism53Options } from "../../../packages/live2d-editor/src/store/types";
import { toast, uiStore, useUi } from "../../../packages/live2d-editor/src/store/ui";
import { useAuthSettings } from "../auth/login-gate";
import { isMacDesktop } from "../settings/desktop-bridge";
import {
  formatKeybinding,
  getKeybinding,
  isKeybindingCustomized,
  matchesKeybinding,
  useKeybindings,
} from "../settings/keybindings";
import { Chat, type ChatHandle } from "../workbench/chat";
import type { ChatController } from "../workbench/chat-model";
import { CreateDialog } from "../workbench/create-dialog";
import { useDecomposeController } from "../workbench/decompose-controller";
import { isEditableElement } from "../workbench/layer-ps-hotkeys";
import { request, type BusyNotice, type HealthResponse } from "../workbench/project-helpers";
import {
  buildAgentHotkeyGroups,
  findAgentHotkeyOwner,
  formatShortcut,
  isGlobalEditableSafeCombo,
  matchAgentHotkey,
  useAgentHotkeys,
} from "./agent-hotkeys";
import { formatPsdDocChangedNotice } from "./live-layer-sync";
import { Live2dEditorBridge, type Live2dBridgeSnapshot } from "./bridge";
import { buildL2dCanvasContext } from "./commands";
import { GhostPreviewBar, L2dCanvasContextPill } from "./overlays";
import { captureCurrentFrameBase64 } from "./render-capture";
import type { ExportCubism53Response, ExportVideoResponse, Live2dVideoFormat } from "./types";
import { videoJobManager, type VideoRenderJobSnapshot } from "./video-jobs";
import {
  buildExportDialogStatus,
  DecomposeViewPane,
  ExportSummaryBanner,
  TopCollaborationStatus,
  VideoExportBanner,
  VideoRenderProgressBanner,
  WorkbenchTopBarLeft,
  WorkbenchTopBarRight,
} from "./workbench-bars";

const CHAT_WIDTH_KEY = "live2d-editor.chat-width";

function clampChatWidth(w: number): number {
  const vw = typeof window !== "undefined" ? Math.max(360, window.innerWidth || 1280) : 1280;
  return Math.round(Math.max(320, Math.min(620, vw - 24, w)));
}

function readChatWidth(): number {
  try {
    const n = Number(localStorage.getItem(CHAT_WIDTH_KEY) ?? NaN);
    return Number.isFinite(n) ? clampChatWidth(n) : clampChatWidth(390);
  } catch { return clampChatWidth(390); }
}

/**
 * 编辑器主舞台局部错误边界：隔离时间轴/画布渲染异常，避免卸载整个工作台、
 * 断开 WS/写租约或关闭 AI 助手抽屉，并允许一键撤销上一步直接恢复。
 */
class EditorStageErrorBoundary extends Component<
  { children: ReactNode; onRecover?: (kind: "undo" | "retry") => void },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[EditorStageErrorBoundary]", error, info.componentStack);
  }

  private handleUndoAndRecover = () => {
    if (docStore.canUndo) docStore.undo();
    this.setState({ error: null });
    this.props.onRecover?.("undo");
  };

  private handleRetry = () => {
    this.setState({ error: null });
    this.props.onRecover?.("retry");
  };

  render() {
    if (!this.state.error) return this.props.children;
    const canUndo = docStore.canUndo;
    const undoLabel = docStore.undoLabel;
    return (
      <div
        role="alert"
        data-testid="l2d-stage-error-boundary"
        style={{
          flex: 1, minWidth: 0, minHeight: 0, display: "flex", alignItems: "center", justifyContent: "center",
          padding: 24, background: "var(--bg)", color: "var(--text)",
        }}
      >
        <div
          style={{
            maxWidth: 520, width: "100%", padding: 20, borderRadius: 12,
            border: "1px solid var(--border-strong)", background: "var(--panel)",
            display: "flex", flexDirection: "column", gap: 12,
          }}
        >
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--danger)" }}>
            编辑器舞台渲染异常（AI 助手与连接已保留）
          </div>
          <div
            style={{
              fontSize: 12, padding: 10, borderRadius: 6, overflowWrap: "anywhere",
              background: "var(--danger-soft)", color: "var(--danger)", fontFamily: "ui-monospace, monospace",
            }}
          >
            {this.state.error.message || String(this.state.error)}
          </div>
          <div style={{ fontSize: 12, color: "var(--text-2)" }}>
            {canUndo
              ? `可尝试撤销上一步「${undoLabel ?? "未命名操作"}」并重新渲染舞台，或直接重试渲染。`
              : "当前没有可撤销的历史记录，可直接重试渲染或在右侧 AI 助手中继续排查。"}
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {canUndo && (
              <button
                type="button"
                data-testid="l2d-stage-undo-recover"
                className="l2d-btn l2d-btn-primary"
                onClick={this.handleUndoAndRecover}
              >
                撤销上一步并恢复
              </button>
            )}
            <button
              type="button"
              data-testid="l2d-stage-retry-render"
              className="l2d-btn"
              onClick={this.handleRetry}
            >
              重新渲染编辑器
            </button>
          </div>
        </div>
      </div>
    );
  }
}

/**
 * Live2D 交互式编辑器工作台（跟随宿主全局 `:root` 主题）。
 * 底层 WebGL2 编辑器独占全视口；右侧 AI 抽屉采用绝对定位悬浮层，开合零布局抖动。
 */
export function Live2dEditorWorkbench({ id, editorSlot }: { id: string; editorSlot?: ReactNode }) {
  const authSettings = useAuthSettings();
  const agentHotkeys = useAgentHotkeys();
  const keybindingOverrides = useKeybindings();
  const chatRef = useRef<ChatHandle>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);

  const [chatCtrl, setChatCtrl] = useState<ChatController | null>(null);
  const [bridge, setBridge] = useState<Live2dEditorBridge | null>(null);
  const [projectMeta, setProjectMeta] = useState<ProjectSummary | SessionMeta | null>(null);
  const [projectList, setProjectList] = useState<ProjectSummary[] | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [healthModel, setHealthModel] = useState<string | null>(null);
  const [chatBusy, setChatBusy] = useState(false);
  const [busyNotice, setBusyNotice] = useState<BusyNotice | undefined>(undefined);
  const [busySince, setBusySince] = useState<number | null>(null);
  const [busyElapsedSec, setBusyElapsedSec] = useState(0);
  const [turnRollback, setTurnRollback] = useState<{ depth: number; steps: number } | null>(null);
  const turnSavepointRef = useRef<{ depth: number; revision: number } | null>(null);
  const prevLockedRef = useRef(false);
  const ignoringDocRevRef = useRef(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatWidth, setChatWidth] = useState<number>(readChatWidth);
  const [actionBusy, setActionBusy] = useState<"" | "sync" | "save" | "import" | "export" | "video" | "optimize">("");
  const [exportReport, setExportReport] = useState<ExportCubism53Response | null>(null);
  const [videoReport, setVideoReport] = useState<ExportVideoResponse | null>(null);
  const [activeVideoJob, setActiveVideoJob] = useState<VideoRenderJobSnapshot | null>(() => videoJobManager.getActiveJob(id));
  const lastCompletedVideoJobRef = useRef<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: "info" | "error" | "ok"; text: string } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const lastProtectedWarnSigRef = useRef<string | null>(null);
  const providerConfigured = Boolean(authSettings?.settingsView?.effective.availableModels.length || healthModel !== null);

  useEffect(() => {
    const ctrl = new AbortController();
    void request<SessionMeta>(`/api/projects/${id}/open`, { method: "POST", signal: ctrl.signal })
      .then((meta) => {
        if (!ctrl.signal.aborted) {
          setProjectMeta(meta);
          document.title = `${meta.name} · Live2D 编辑器`;
        }
      })
      .catch(() => {});
    void request<HealthResponse>("/api/health", { signal: ctrl.signal })
      .then((h) => { if (!ctrl.signal.aborted) setHealthModel(h.model ?? null); })
      .catch(() => {});
    return () => ctrl.abort();
  }, [id]);

  useEffect(() => {
    if (!chatCtrl) return;
    const instance = new Live2dEditorBridge(id, chatCtrl);
    setBridge(instance);
    void instance.mount();
    return () => {
      instance.dispose();
      setBridge((prev) => (prev === instance ? null : prev));
    };
  }, [id, chatCtrl]);

  useEffect(() => {
    const sync = () => {
      setActiveVideoJob(videoJobManager.getActiveJob(id));
      const latest = videoJobManager.listJobs(id)[0];
      if (latest && latest.status === "completed" && latest.result && lastCompletedVideoJobRef.current !== latest.jobId) {
        lastCompletedVideoJobRef.current = latest.jobId;
        setExportReport(null);
        setVideoReport(latest.result);
      }
    };
    sync();
    return videoJobManager.subscribe(sync);
  }, [id]);

  const [fallbackState] = useState<Live2dBridgeSnapshot>(() => ({
    loading: true, hydrated: false, error: "", stageMode: "editor",
    lease: { activeLeaseId: null, holderClientId: null, clientId: "", hasLease: false },
    agentLock: { locked: false }, canvasContext: buildL2dCanvasContext("editor", false),
    checkpoints: [], psdSyncAvailable: false, saving: false, dirty: false, lastSavedAt: null, lastExport: null,
  }));
  const subscribeBridge = useCallback((fn: () => void) => (bridge ? bridge.subscribe(fn) : () => {}), [bridge]);
  const getBridgeSnapshot = useCallback(() => (bridge ? bridge.getSnapshot() : fallbackState), [bridge, fallbackState]);
  const bridgeState = useSyncExternalStore(subscribeBridge, getBridgeSnapshot);
  const ghostActive = useUi((s) => s.ghostProject !== null);
  const agentLocked = chatBusy || bridgeState.agentLock.locked;
  const externalBusy = Boolean(busyNotice?.external);
  const lockPhase = bridgeState.agentLock.locked
    ? bridgeState.agentLock.label || bridgeState.agentLock.op || "执行工具"
    : busyNotice?.phase || (externalBusy ? "执行外部任务" : "思考中");
  const lockMessage = agentLocked
    ? `${externalBusy ? "外部 MCP" : "AI"} 正在修改（${lockPhase}），只读浏览：可切换图层只读查看或建模/动画播放预览，编辑已锁定；点「停止并接管」或按 Shift+Esc 可中止`
    : null;

  // 维护 Turn 级锁的计时与 Savepoint 生命周期：加锁瞬间记基准，解锁若产生新历史则暴露一键回滚。
  useEffect(() => {
    const wasLocked = prevLockedRef.current;
    prevLockedRef.current = agentLocked;
    if (agentLocked && !wasLocked) {
      turnSavepointRef.current = docStore.captureSavepoint();
      setTurnRollback(null);
      setBusySince(Date.now());
      setBusyElapsedSec(0);
      return;
    }
    if (!agentLocked && wasLocked) {
      setBusySince(null);
      setBusyElapsedSec(0);
      const sp = turnSavepointRef.current;
      turnSavepointRef.current = null;
      if (sp && docStore.undoDepth > sp.depth) {
        setTurnRollback({ depth: sp.depth, steps: docStore.undoDepth - sp.depth });
      }
    }
  }, [agentLocked]);

  useEffect(() => {
    if (!agentLocked || busySince === null) return;
    const timer = window.setInterval(() => {
      setBusyElapsedSec(Math.max(1, Math.floor((Date.now() - busySince) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [agentLocked, busySince]);

  // 解锁后若画师开始新一轮手动编辑，自动收起旧的「撤销本轮 AI 修改」提示按钮。
  useEffect(() => {
    if (!turnRollback || agentLocked) return;
    const baseRev = docStore.revision;
    return docStore.subscribe(() => {
      if (ignoringDocRevRef.current) return;
      if (docStore.revision !== baseRev) setTurnRollback(null);
    });
  }, [turnRollback, agentLocked]);

  const decomposeCtrl = useDecomposeController(id, {
    active: bridgeState.stageMode === "decompose",
    engine: "live2d-editor",
    rigStrategy: projectMeta?.rigStrategy,
    onInitialized: () => bridge?.markPsdSyncAvailable(),
    onPublished: async () => { if (bridge) await bridge.syncPsd(); },
  });

  const decomposeCtrlRef = useRef(decomposeCtrl);
  decomposeCtrlRef.current = decomposeCtrl;

  useEffect(() => {
    lastProtectedWarnSigRef.current = null;
  }, [id]);

  useEffect(() => () => {
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
  }, []);

  const showNotice = useCallback((text: string, kind: "info" | "error" | "ok" = "info") => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setStatusMessage({ kind, text });
    toast(text, kind === "error" ? "error" : "info");
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setStatusMessage((prev) => (prev?.text === text ? null : prev));
    }, 5200);
  }, []);

  const curDoc = docStore.get();
  const isSourceLinked = bridgeState.psdSyncAvailable && !(curDoc.textures.uvsAddressPages && curDoc.textures.pages.length > 0);

  useEffect(() => {
    if (!bridge) return;
    bridge.setOnPsdDocChanged((ev, notice) => {
      const ctrl = decomposeCtrlRef.current;
      // 本地操作刚提交的 revId 已在控制器中更新，跳过重复 refresh 以免引发加载闪烁。
      if (bridgeState.stageMode === "decompose" && ctrl.state?.revId !== ev.revId) {
        void ctrl.refresh();
      }
      const formatted = formatPsdDocChangedNotice(ev, notice, lastProtectedWarnSigRef.current);
      if (formatted) {
        lastProtectedWarnSigRef.current = formatted.nextProtectedSig;
        showNotice(formatted.text, formatted.kind);
      }
    });
    return () => bridge.setOnPsdDocChanged(null);
  }, [bridge, bridgeState.stageMode, showNotice]);

  const handleChatChanged = useCallback(() => {
    if (bridgeState.stageMode === "decompose") void decomposeCtrl.refresh();
  }, [bridgeState.stageMode, decomposeCtrl]);

  const handleChatBusy = useCallback((busy: boolean, info?: BusyNotice) => {
    setChatBusy(busy);
    setBusyNotice(info);
  }, []);

  const toggleProjectMenu = async () => {
    if (projectList) { setProjectList(null); return; }
    try {
      setProjectList(await request<ProjectSummary[]>("/api/projects"));
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "加载项目列表失败", "error");
    }
  };

  useEffect(() => {
    if (!projectList) return;
    const onDown = (ev: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(ev.target as Node)) setProjectList(null);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [projectList]);

  const handleSaveCheckpoint = useCallback(async () => {
    if (!bridge) return;
    setActionBusy("save");
    try {
      if (await bridge.saveCheckpoint()) showNotice("已保存工程快照检查点", "ok");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "保存检查点失败", "error");
    } finally {
      setActionBusy("");
    }
  }, [bridge, showNotice]);

  const handleSyncPsd = useCallback(async () => {
    if (!bridge) return;
    setActionBusy("sync");
    try {
      const res = await bridge.syncPsd();
      if (res.mode === "initialized") {
        showNotice(`已从图层文档初始化 Live2D 工程（${res.meshes ?? 0} 个网格，${res.parts ?? 0} 个部件）`, "ok");
      } else if (res.mode === "rebuilt") {
        showNotice(`已自动备份检查点，并按最新图层重建部件（${res.meshes ?? 0} 个网格，${res.parts ?? 0} 个部件）`, "ok");
      } else {
        showNotice(`已非破坏同步图层（新增 ${res.addedAssets.length}，更新 ${res.updatedAssets.length}）`, "ok");
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "同步图层失败", "error");
    } finally {
      setActionBusy("");
    }
  }, [bridge, showNotice]);

  const handleMigrateSourceLayers = useCallback(async () => {
    if (!bridge) return;
    setActionBusy("sync");
    try {
      const res = await bridge.migrateToSourceLayers();
      showNotice(`已切回单源图层实时直连模式（${res.migratedMeshes.length} 个网格 · ${res.revision}）`, "ok");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "迁移单源图层失败", "error");
    } finally {
      setActionBusy("");
    }
  }, [bridge, showNotice]);

  const handleImportFile = useCallback(async (file: File) => {
    if (!bridge) return;
    if (!/\.(cmo3|psd|png|jpe?g|webp)$/i.test(file.name)) {
      showNotice("仅支持导入 .cmo3、.psd 或 .png/.jpg/.webp 文件", "error");
      return;
    }
    setActionBusy("import");
    try {
      const res = await bridge.importFile(file);
      if (res.importedKind === "image" || res.stageMode === "decompose") {
        void decomposeCtrl.refresh();
        showNotice(`已导入原画 ${file.name} 并进入图层工作区`, "ok");
      } else {
        showNotice(`已导入 ${file.name}（${res.images.length} 张贴图）`, "ok");
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "导入工程失败", "error");
    } finally {
      setActionBusy("");
    }
  }, [bridge, decomposeCtrl, showNotice]);

  const handleOptimizeAtlases = useCallback(async () => {
    if (!bridge) return;
    setActionBusy("optimize");
    try {
      const res = await bridge.optimizeAtlases();
      if (!res.changed) {
        showNotice(`当前图集已是最优（${res.stats.oldPages} 页，未继续缩减）`, "info");
      } else {
        showNotice(
          `图集优化完成：${res.stats.oldPages} → ${res.stats.newPages} 页，省显存 ${res.stats.savedPct}%（旋转 ${res.stats.rotatedSlots} 块）`,
          "ok",
        );
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "优化图集失败", "error");
    } finally {
      setActionBusy("");
    }
  }, [bridge, showNotice]);

  const handleExportCubism = useCallback(async (opts?: ExportCubism53Options) => {
    if (!bridge) return;
    setActionBusy("export");
    setExportError(null);
    setExportReport(null);
    setVideoReport(null);
    try {
      const res = await bridge.exportCubism53(opts);
      setExportReport(res);
      const lossMsg = res.losses.length > 0 ? `，含 ${res.losses.length} 条损耗说明` : "，零损耗";
      showNotice(`导出完成（${res.runtime} / MOC3 v${res.moc3Version ?? "?"} / ${res.files.length} 文件${lossMsg}）`, "ok");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "导出 Cubism 5.3 失败";
      setExportError(msg);
      showNotice(msg, "error");
    } finally {
      setActionBusy("");
    }
  }, [bridge, showNotice]);

  const handleExportVideo = useCallback(async (format: Live2dVideoFormat = "webm") => {
    if (!bridge) return;
    if (bridgeState.stageMode !== "editor") {
      bridge.setStageMode("editor");
      await new Promise((r) => window.setTimeout(r, 100));
    }
    setActionBusy("video");
    try {
      const out = await bridge.exportVideo(undefined, format);
      setExportReport(null);
      setVideoReport(out);
      const label =
        format === "webm"
          ? "WebM 透明预览视频"
          : format === "mov"
            ? "MOV 透明母版 (ProRes 4444)"
            : "MP4 分享视频";
      showNotice(`已开始下载 ${label}：${out.fileName}`, "ok");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "视频导出失败", "error");
    } finally {
      setActionBusy("");
    }
  }, [bridge, bridgeState.stageMode, showNotice]);

  const captureToAgent = useCallback(() => {
    setChatOpen(true);
    try {
      const frame = captureCurrentFrameBase64({ width: 768, height: 768, showDeformers: true, includeAnnotations: true });
      const annCount = uiStore.get().annotations.length;
      chatRef.current?.attach({
        image: { mimeType: frame.mimeType, data: frame.imageBase64 },
        ...(annCount > 0 ? { text: `（附带画布当前红线标注 ${annCount} 条）` } : {}),
      });
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "视口截屏失败", "error");
    } finally {
      requestAnimationFrame(() => chatRef.current?.focus());
    }
  }, [showNotice]);

  const handleStopAndTakeover = useCallback(() => {
    chatRef.current?.abort();
    bridge?.abortAgentLock();
    showNotice("已停止 AI 任务并接管编辑", "info");
  }, [bridge, showNotice]);

  const handleUndoAiTurn = useCallback(() => {
    if (!turnRollback || agentLocked) return;
    ignoringDocRevRef.current = true;
    const rolled = docStore.rollbackToSavepoint(turnRollback.depth);
    ignoringDocRevRef.current = false;
    setTurnRollback(null);
    if (rolled > 0) showNotice(`已撤销本轮 AI 修改（${rolled} 步）`, "ok");
  }, [agentLocked, showNotice, turnRollback]);

  const handleDropImport = (ev: DragEvent<HTMLDivElement>) => {
    const file = ev.dataTransfer.files?.[0];
    if (!file || !/\.(cmo3|psd|png|jpe?g|webp)$/i.test(file.name)) return;
    ev.preventDefault();
    if (agentLocked) {
      showNotice("AI 修改期间已锁定导入，请先停止并接管", "info");
      return;
    }
    void handleImportFile(file);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      const activeEl = document.activeElement as HTMLElement | null;
      if (target?.closest?.('[role="menu"]') || activeEl?.closest?.('[role="menu"]')) return;

      const inEditable = isEditableElement(target) || isEditableElement(activeEl);
      const hasModifierSafe = e.ctrlKey || e.metaKey || e.altKey || /^F\d{1,2}$/.test(e.key);

      // 优先响应全局设置快捷键（默认 Mod+,），输入框内仅在带修饰键时生效。
      if (matchesKeybinding(e, "general.openSettings") && (!inEditable || hasModifierSafe)) {
        e.preventDefault();
        authSettings?.openSettings();
        return;
      }

      // 优先按统一 keybindings 注册表匹配助手热键，未自定义时兼容 agent-hotkeys。
      const matchedAction: "agentToggle" | "agentCapture" | "agentStage" | null = (() => {
        if (matchesKeybinding(e, "live2d.agentToggle")) return "agentToggle";
        if (matchesKeybinding(e, "live2d.agentCapture")) return "agentCapture";
        if (matchesKeybinding(e, "live2d.agentStage")) return "agentStage";
        const combo = comboOf(e);
        if (!combo) return null;
        const legacy = matchAgentHotkey(combo, agentHotkeys);
        if (!legacy) return null;
        const actionId =
          legacy === "agentToggle"
            ? "live2d.agentToggle"
            : legacy === "agentCapture"
              ? "live2d.agentCapture"
              : "live2d.agentStage";
        // 用户在设置面板改过该动作时不再按旧默认键误触发。
        return isKeybindingCustomized(actionId) ? null : legacy;
      })();

      if (matchedAction) {
        const combo = comboOf(e);
        if (inEditable && !(combo ? isGlobalEditableSafeCombo(combo) : hasModifierSafe)) return;
        e.preventDefault();
        if (matchedAction === "agentToggle") {
          setChatOpen((prev) => {
            const next = !prev;
            if (next) requestAnimationFrame(() => chatRef.current?.focus());
            return next;
          });
        } else if (matchedAction === "agentCapture") captureToAgent();
        else if (matchedAction === "agentStage") {
          const cur = bridge?.getSnapshot().stageMode ?? "editor";
          bridge?.setStageMode(cur === "editor" ? "decompose" : "editor");
        }
        return;
      }
      if (e.key === "Escape" && e.shiftKey) {
        e.preventDefault();
        chatRef.current?.abort();
        bridge?.abortAgentLock();
        return;
      }
      if (e.key === "Escape" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && chatOpen) {
        if (!target?.closest?.('[data-l2d-chat-dock="true"]') && !activeEl?.closest?.('[data-l2d-chat-dock="true"]')) return;
        e.preventDefault();
        if (chatBusy || bridgeState.agentLock.locked) {
          chatRef.current?.abort();
          bridge?.abortAgentLock();
        } else setChatOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [agentHotkeys, agentLocked, authSettings, bridge, bridgeState.agentLock.locked, captureToAgent, chatBusy, chatOpen, keybindingOverrides, showNotice]);

  const startResizeWidth = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = chatWidth;
    const onMove = (ev: PointerEvent) => setChatWidth(clampChatWidth(startW - (ev.clientX - startX)));
    const onUp = (ev: PointerEvent) => {
      const next = clampChatWidth(startW - (ev.clientX - startX));
      setChatWidth(next);
      try { localStorage.setItem(CHAT_WIDTH_KEY, String(next)); } catch { /* 忽略受限存储 */ }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  useEffect(() => {
    const onResize = () => setChatWidth((w) => clampChatWidth(w));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const extraHotkeyGroups = useMemo(() => buildAgentHotkeyGroups(agentHotkeys), [agentHotkeys]);
  const toggleKeyLabel = isKeybindingCustomized("live2d.agentToggle", keybindingOverrides)
    ? formatKeybinding(getKeybinding("live2d.agentToggle", keybindingOverrides))
    : formatShortcut(agentHotkeys.agentToggle);
  const captureKeyLabel = isKeybindingCustomized("live2d.agentCapture", keybindingOverrides)
    ? formatKeybinding(getKeybinding("live2d.agentCapture", keybindingOverrides))
    : formatShortcut(agentHotkeys.agentCapture);
  const stageKeyLabel = isKeybindingCustomized("live2d.agentStage", keybindingOverrides)
    ? formatKeybinding(getKeybinding("live2d.agentStage", keybindingOverrides))
    : formatShortcut(agentHotkeys.agentStage);
  // 保持数组引用稳定，避免每次渲染反复注册与注销右键菜单提供方。
  const extraContextMenuProviders = useMemo<ContextMenuProvider[]>(
    () => [
      {
        id: "workbench:ai-capture",
        scopes: ["canvas"],
        priority: 200,
        getItems: () => [
          {
            id: "workbench-capture-annotate",
            label: "截屏与标注发给助手",
            shortcut: captureKeyLabel,
            group: "ai",
            onSelect: captureToAgent,
          },
        ],
      },
    ],
    [captureKeyLabel, captureToAgent],
  );
  const agentBusy = chatBusy || bridgeState.agentLock.locked;

  const exportStatus = useMemo(
    () => buildExportDialogStatus(actionBusy === "export", exportError, exportReport),
    [actionBusy, exportError, exportReport],
  );
  const viewportOverlaySlot = useMemo(
    () => (
      <GhostPreviewBar
        visible={ghostActive && !agentLocked}
        onAccept={() => {
          bridge?.acceptGhost();
          showNotice("已采纳残影候选并写入撤销栈", "ok");
        }}
        onDiscard={() => {
          bridge?.discardGhost();
          showNotice("已丢弃残影候选", "info");
        }}
      />
    ),
    [agentLocked, bridge, ghostActive, showNotice],
  );

  const statusLineLeftSlot = useMemo(
    () => (
      <TopCollaborationStatus
        bridgeState={bridgeState}
        agentLocked={agentLocked}
        externalBusy={externalBusy}
        lockPhase={lockPhase}
        elapsedSec={busyElapsedSec}
        canStop={chatBusy || bridgeState.agentLock.locked}
        turnRollbackSteps={turnRollback?.steps ?? 0}
        onStopAndTakeover={handleStopAndTakeover}
        onUndoAiTurn={handleUndoAiTurn}
        onTakeoverLease={() => void bridge?.acquireLease(true)}
      />
    ),
    [
      agentLocked,
      bridge,
      bridgeState,
      busyElapsedSec,
      chatBusy,
      externalBusy,
      handleStopAndTakeover,
      handleUndoAiTurn,
      lockPhase,
      turnRollback,
    ],
  );

  const noticeText = statusMessage?.text || bridgeState.error || "";
  const noticeIsErr = statusMessage?.kind === "error" || Boolean(bridgeState.error);
  const macDesktop = isMacDesktop();
  // 按当前阶段与平台顶栏实际高度对齐抽屉顶边：建模态为顶栏(44/40)+状态条(26)+2px，拆图态无状态条直接贴齐顶栏底缘(40/32)+6px。
  const aiDrawerTop =
    bridgeState.stageMode === "decompose" ? (macDesktop ? 46 : 38) : macDesktop ? 72 : 68;

  return (
    <div
      className={`l2d-editor-root${macDesktop ? " l2d-mac-desktop" : ""}`}
      data-mac-titlebar={macDesktop ? "true" : undefined}
      style={{ position: "relative", height: "100dvh", width: "100vw" }}
      onDragOver={(ev) => { if ([...ev.dataTransfer.types].includes("Files")) ev.preventDefault(); }}
      onDrop={handleDropImport}
    >
      {noticeText && (
        <div
          role={noticeIsErr ? "alert" : "status"}
          data-testid="l2d-floating-status-banner"
          style={{
            position: "absolute",
            bottom: 32,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 95,
            maxWidth: "min(620px, calc(100vw - 48px))",
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "5px 10px",
            fontSize: 11,
            borderRadius: 10,
            border: "1px solid var(--border-strong)",
            boxShadow: "0 6px 20px rgba(15, 23, 42, 0.16)",
            pointerEvents: "auto",
            color: noticeIsErr ? "var(--danger)" : statusMessage?.kind === "ok" ? "var(--accent)" : "var(--text)",
            background: noticeIsErr ? "var(--danger-soft)" : statusMessage?.kind === "ok" ? "var(--accent-soft)" : "var(--panel)",
          }}
        >
          <span
            title={noticeText}
            style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          >
            {noticeText}
          </span>
          {statusMessage && (
            <button
              type="button"
              className="l2d-btn l2d-btn-sm l2d-btn-ghost"
              style={{ flexShrink: 0 }}
              onClick={() => setStatusMessage(null)}
            >
              关闭
            </button>
          )}
        </div>
      )}

      {exportReport && <ExportSummaryBanner report={exportReport} macDesktop={macDesktop} onClose={() => setExportReport(null)} />}
      {activeVideoJob && (
        <VideoRenderProgressBanner
          job={activeVideoJob}
          macDesktop={macDesktop}
          onCancel={(jobId) => {
            videoJobManager.cancelJob(id, jobId);
            showNotice("已取消后台视频导出", "info");
          }}
        />
      )}
      {videoReport && <VideoExportBanner report={videoReport} macDesktop={macDesktop} onClose={() => setVideoReport(null)} />}

      <div style={{ position: "relative", flex: 1, minHeight: 0, display: "flex", overflow: "hidden" }}>
        {bridgeState.loading ? (
          <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-2)" }}>
            正在加载 Live2D 编辑器工程与贴图资源…
          </div>
        ) : (
          <EditorStageErrorBoundary key={id}>
            {bridgeState.stageMode === "decompose" && (
              <DecomposeViewPane
                ctrl={decomposeCtrl}
                actionBusy={actionBusy}
                agentLocked={agentLocked}
                sourceLinked={isSourceLinked}
                psdRevision={bridgeState.psdRevision}
                onBackToEditor={() => bridge?.setStageMode("editor")}
                onSyncPsd={() => void handleSyncPsd()}
                onMigrateSourceLayers={
                  bridgeState.psdSyncAvailable && !isSourceLinked
                    ? () => void handleMigrateSourceLayers()
                    : undefined
                }
                onAttach={(v) => { setChatOpen(true); requestAnimationFrame(() => chatRef.current?.attach(v)); }}
              />
            )}
            <div style={{ display: bridgeState.stageMode === "editor" ? "flex" : "none", flex: 1, minWidth: 0, minHeight: 0 }}>
              {editorSlot ?? (
                <Live2dEditorHost
                  projectName={projectMeta?.name || id}
                  stageMode={bridgeState.stageMode}
                  stageKeyLabel={stageKeyLabel}
                  onStageModeChange={(nextStage) => {
                    bridge?.setStageMode(nextStage);
                  }}
                  topBarLeftSlot={
                    <WorkbenchTopBarLeft
                      id={id}
                      displayName={projectMeta?.name || id}
                      projectMeta={projectMeta}
                      projectList={projectList}
                      projectMenuRef={projectMenuRef}
                      onToggleMenu={() => void toggleProjectMenu()}
                      onCloseMenu={() => setProjectList(null)}
                      onOpenCreate={() => setCreateOpen(true)}
                      onRenamed={(updated) => {
                        setProjectMeta(updated);
                        document.title = `${updated.name} · Live2D 编辑器`;
                        setProjectList((prev) => (prev ? prev.map((p) => (p.id === updated.id ? updated : p)) : prev));
                      }}
                    />
                  }
                  topBarRightSlot={
                    <WorkbenchTopBarRight
                      importInputRef={importInputRef}
                      bridgeState={bridgeState}
                      agentLocked={agentLocked}
                      actionBusy={actionBusy}
                      chatOpen={chatOpen}
                      agentBusy={agentBusy}
                      toggleKeyLabel={toggleKeyLabel}
                      captureKeyLabel={captureKeyLabel}
                      onImportFile={(file) => void handleImportFile(file)}
                      onSaveCheckpoint={() => void handleSaveCheckpoint()}
                      onExportVideo={(fmt) => void handleExportVideo(fmt)}
                      onCapture={captureToAgent}
                      onToggleChat={() => setChatOpen((v) => { const next = !v; if (next) requestAnimationFrame(() => chatRef.current?.focus()); return next; })}
                    />
                  }
                  statusLineLeftSlot={statusLineLeftSlot}
                  viewportOverlaySlot={viewportOverlaySlot}
                  extraHotkeyGroups={extraHotkeyGroups}
                  extraHotkeyOwner={findAgentHotkeyOwner}
                  extraContextMenuProviders={extraContextMenuProviders}
                  onSave={() => void handleSaveCheckpoint()}
                  onExport={(opts) => void handleExportCubism(opts)}
                  onExportVideo={(fmt) => void handleExportVideo(fmt)}
                  exportingVideo={actionBusy === "video"}
                  onOptimizeAtlases={() => handleOptimizeAtlases()}
                  optimizingAtlases={actionBusy === "optimize"}
                  exportStatus={exportStatus}
                  onCaptureAnnotate={captureToAgent}
                  onOpenDecompose={() => {
                    bridge?.setStageMode("decompose");
                  }}
                  readOnly={!bridgeState.lease.hasLease || agentLocked}
                  agentLocked={agentLocked}
                  lockMessage={lockMessage}
                />
              )}
            </div>
          </EditorStageErrorBoundary>
        )}

        <aside
          data-l2d-chat-dock="true"
          data-allow-native-contextmenu="true"
          data-no-drag="true"
          data-open={chatOpen ? "true" : "false"}
          aria-hidden={!chatOpen}
          className="l2d-ai-drawer"
          style={{
            // 按当前阶段顶栏总高度严丝合缝对齐抽屉顶边，并显式声明 no-drag 避免被底层的桌面标题栏拖动区吞掉点击。
            position: "absolute", right: 10, top: aiDrawerTop, bottom: 10, width: chatWidth, maxWidth: "calc(100vw - 20px)",
            zIndex: 70, display: "flex", flexDirection: "column", overflow: "hidden", borderRadius: 12,
            border: "1px solid var(--border-strong)", background: "var(--panel)",
            boxShadow: "0 18px 48px rgba(15,23,42,0.18), 0 2px 8px rgba(15,23,42,0.08)",
            pointerEvents: chatOpen ? "auto" : "none", visibility: chatOpen ? "visible" : "hidden",
            opacity: chatOpen ? 1 : 0, transition: "opacity 120ms ease",
            WebkitAppRegion: "no-drag",
          } as CSSProperties}
        >
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="调整 AI 抽屉宽度"
            onPointerDown={startResizeWidth}
            style={{ position: "absolute", insetBlock: 0, left: 0, width: 6, zIndex: 20, cursor: "col-resize", touchAction: "none" }}
          />
          <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, overflow: "hidden" }}>
            <Chat
              key={id}
              id={id}
              engine="live2d-editor"
              ref={chatRef}
              changed={handleChatChanged}
              busy={handleChatBusy}
              providerConfigured={providerConfigured}
              modelRef={projectMeta?.modelRef ?? null}
              onModelChanged={(updated) => setProjectMeta(updated)}
              handleEscape={false}
              composerTop={<L2dCanvasContextPill context={bridgeState.canvasContext} />}
              composerExtra={
                <button type="button" data-testid="l2d-agent-capture-btn" title={`截取当前视口与红线标注 (${captureKeyLabel})`} onClick={captureToAgent} className="l2d-btn l2d-btn-sm">
                  <Camera size={12} /> 截屏
                </button>
              }
              headerRight={
                <button
                  type="button"
                  data-testid="l2d-agent-chat-close"
                  data-no-drag="true"
                  aria-label="收起智能助手"
                  title={`收起 (${toggleKeyLabel} / Esc)`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    setChatOpen(false);
                  }}
                  className="l2d-btn l2d-btn-icon l2d-btn-sm shrink-0"
                  style={{ flexShrink: 0, WebkitAppRegion: "no-drag" } as CSSProperties}
                >
                  <X size={13} />
                </button>
              }
              onControllerReady={setChatCtrl}
            />
          </div>
        </aside>
      </div>

      {createOpen && (
        <CreateDialog
          close={() => setCreateOpen(false)}
          opened={(meta) => { setCreateOpen(false); window.location.assign(`/projects/${meta.id}`); }}
        />
      )}
    </div>
  );
}

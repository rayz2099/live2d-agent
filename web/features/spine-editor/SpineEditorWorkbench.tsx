import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  BookmarkPlus,
  Camera,
  ChevronDown,
  CircleHelp,
  Download,
  Film,
  Layers,
  LayoutGrid,
  Lock,
  Redo2,
  RefreshCw,
  Settings,
  Sparkles,
  Undo2,
  Wand2,
  X,
} from "lucide-react";
import type { ProjectSummary, SessionMeta } from "../../../src/session/store";
import { Bone2DEditorHost } from "../../../packages/bone2d/src/editor/App";
import type { Command } from "../../../packages/bone2d/src/editor/commands";
import { comboOf } from "../../../packages/bone2d/src/editor/hotkeys";
import { tr } from "../../../packages/bone2d/src/i18n";
import { openAutoRig } from "../../../packages/bone2d/src/store/autoRigDialog";
import { docStore, useProject as useBoneProject } from "../../../packages/bone2d/src/store/doc";
import { VIEW_LIST } from "../../../packages/bone2d/src/store/layout";
import { setMode } from "../../../packages/bone2d/src/store/sessionActions";
import { uiStore, useUi } from "../../../packages/bone2d/src/store/ui";
import { toggleView } from "../../../packages/bone2d/src/store/viewActions";
import { Button } from "../../shared/ui/button";
import { useAuthSettings } from "../auth/login-gate";
import { Chat, type ChatHandle } from "../workbench/chat";
import type { ChatController } from "../workbench/chat-model";
import { CreateDialog } from "../workbench/create-dialog";
import { useDecomposeController } from "../workbench/decompose-controller";
import { isEditableElement } from "../workbench/layer-ps-hotkeys";
import { LayerPsWorkspace } from "../workbench/layer-ps-workspace";
import { patchProjectName, request, type BusyNotice, type HealthResponse } from "../workbench/project-helpers";
import { InlineProjectRename } from "../workbench/rename-inline";
import {
  buildAgentHelpGroups,
  buildAgentSettingsGroups,
  findAgentHotkeyOwner,
  formatShortcut,
  isGlobalEditableSafeCombo,
  matchAgentHotkey,
  resetAllAgentHotkeys,
  useAgentHotkeys,
} from "./agent-hotkeys";
import { SpineEditorBridge, type BridgeSnapshot } from "./bridge";
import { AgentWriteLockBanner, CanvasContextPill, ViewportQuickMatrix } from "./loongbones-overlays";
import { captureSkeletonFramePngBase64, type SpineVideoFormat } from "./render-capture";
import { SpineWorkbenchHeader } from "./spine-workbench-bars";

const CHAT_WIDTH_KEY = "spine-editor.chat-width";

function getViewportWidth(): number {
  if (typeof window === "undefined") return 1280;
  return Math.max(360, window.innerWidth || 1280);
}

function clampChatWidth(w: number, vw = getViewportWidth()): number {
  return Math.round(Math.max(320, Math.min(640, vw - 20, w)));
}

function readChatWidth(): number {
  try {
    const raw = localStorage.getItem(CHAT_WIDTH_KEY);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? clampChatWidth(n) : clampChatWidth(400);
  } catch {
    return clampChatWidth(400);
  }
}

export function SpineEditorWorkbench({ id, editorSlot }: { id: string; editorSlot?: ReactNode }) {
  const authSettings = useAuthSettings();
  const agentHotkeys = useAgentHotkeys();
  const chatRef = useRef<ChatHandle>(null);
  const [chatCtrl, setChatCtrl] = useState<ChatController | null>(null);
  const [bridge, setBridge] = useState<SpineEditorBridge | null>(null);

  const [projectMeta, setProjectMeta] = useState<ProjectSummary | SessionMeta | null>(null);
  const [projectList, setProjectList] = useState<ProjectSummary[] | null>(null);
  const [viewsOpen, setViewsOpen] = useState(false);
  const [videoMenuOpen, setVideoMenuOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [healthModel, setHealthModel] = useState<string | null>(null);
  const [chatBusy, setChatBusy] = useState(false);
  const [busyNotice, setBusyNotice] = useState<BusyNotice | undefined>(undefined);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatWidth, setChatWidth] = useState<number>(readChatWidth);
  const [actionBusy, setActionBusy] = useState<"" | "sync" | "save" | "export42" | "video">("");
  const [statusMessage, setStatusMessage] = useState<{ kind: "info" | "error" | "ok"; text: string } | null>(null);

  const projectMenuRef = useRef<HTMLDivElement>(null);
  const viewsMenuRef = useRef<HTMLDivElement>(null);
  const videoMenuRef = useRef<HTMLDivElement>(null);

  const providerConfigured = Boolean(
    authSettings?.settingsView?.effective.availableModels.length || healthModel !== null,
  );

  // 拉取项目元信息与全局模型可用状态。
  useEffect(() => {
    const ctrl = new AbortController();
    void request<SessionMeta>(`/api/projects/${id}/open`, { method: "POST", signal: ctrl.signal })
      .then(meta => {
        if (!ctrl.signal.aborted) {
          setProjectMeta(meta);
          document.title = `${meta.name} · 骨骼编辑器`;
        }
      })
      .catch(() => {});
    void request<HealthResponse>("/api/health", { signal: ctrl.signal })
      .then(h => {
        if (!ctrl.signal.aborted) setHealthModel(h.model ?? null);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [id]);

  // 挂载共享 WS-RPC + 租约 + 快照自动同步桥接器。
  useEffect(() => {
    if (!chatCtrl) return;
    const instance = new SpineEditorBridge(id, chatCtrl);
    setBridge(instance);
    void instance.mount();
    return () => {
      instance.dispose();
      setBridge(prev => (prev === instance ? null : prev));
    };
  }, [id, chatCtrl]);

  const [fallbackSnapshot] = useState<BridgeSnapshot>(() => ({
    loading: true,
    hydrated: false,
    error: "",
    stageMode: "editor",
    lease: { activeLeaseId: null, holderClientId: null, clientId: "", hasLease: false },
    agentLock: { locked: false },
    canvasContext: {
      stageMode: "editor",
      mode: "setup",
      tool: "select",
      skeleton: { id: "", name: "", boneCount: 0, slotCount: 0, constraintCount: 0, animationCount: 0, meshCount: 0 },
      animation: { id: null, name: null, time: 0, duration: 0, fps: 30, playing: false },
      selection: { bones: [], slot: null, attachment: null, constraint: null, vertices: [] },
      camera: { x: 0, y: 0, zoom: 1, flip: false },
      visibility: { bones: true, images: true, meshes: true, constraints: true, hiddenBoneCount: 0, hiddenSlotCount: 0, lockedBoneCount: 0, lockedSlotCount: 0 },
      revision: 0,
      assetCount: 0,
    },
    checkpoints: [],
    psdSyncAvailable: false,
    saving: false,
    dirty: false,
    lastSavedAt: null,
    lastExportDownloadUrl: null,
  }));
  const subscribeBridge = useCallback((fn: () => void) => (bridge ? bridge.subscribe(fn) : () => {}), [bridge]);
  const getBridgeSnapshot = useCallback(() => (bridge ? bridge.getSnapshot() : fallbackSnapshot), [bridge, fallbackSnapshot]);
  const bridgeState = useSyncExternalStore(subscribeBridge, getBridgeSnapshot);

  const editorMode = useUi(s => s.mode);
  const views = useUi(s => s.views);
  const boneProject = useBoneProject();
  const docRevision = docStore.revision;
  const canUndo = docStore.canUndo;
  const canRedo = docStore.canRedo;
  const undoLabel = docStore.undoLabel;
  const redoLabel = docStore.redoLabel;

  const decomposeCtrl = useDecomposeController(id, {
    active: bridgeState.stageMode === "decompose",
    onPublished: async () => {
      if (bridge) await bridge.syncFromPsd();
    },
  });

  const decomposeCtrlRef = useRef(decomposeCtrl);
  decomposeCtrlRef.current = decomposeCtrl;

  // 订阅后台 psd_doc_changed 事件，在拆图视图下自动跟随最新修订刷新图层树与画布。
  useEffect(() => {
    if (!bridge) return;
    bridge.setOnPsdDocChanged((ev) => {
      const ctrl = decomposeCtrlRef.current;
      if (bridgeState.stageMode === "decompose" && ctrl.state?.revId !== ev.revId) {
        void ctrl.refresh();
      }
    });
    return () => bridge.setOnPsdDocChanged(null);
  }, [bridge, bridgeState.stageMode]);

  // 关闭顶部菜单。
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (projectList && projectMenuRef.current && target && !projectMenuRef.current.contains(target)) {
        setProjectList(null);
      }
      if (viewsOpen && viewsMenuRef.current && target && !viewsMenuRef.current.contains(target)) {
        setViewsOpen(false);
      }
      if (videoMenuOpen && videoMenuRef.current && target && !videoMenuRef.current.contains(target)) {
        setVideoMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [projectList, viewsOpen, videoMenuOpen]);

  const showToast = useCallback((text: string, kind: "info" | "error" | "ok" = "info") => {
    setStatusMessage({ kind, text });
    window.setTimeout(() => {
      setStatusMessage(prev => (prev?.text === text ? null : prev));
    }, 4500);
  }, []);

  const handleChatChanged = useCallback(() => {
    if (bridgeState.stageMode === "decompose") {
      void decomposeCtrl.refresh();
    }
  }, [bridgeState.stageMode, decomposeCtrl]);

  const handleChatBusy = useCallback((busy: boolean, info?: BusyNotice) => {
    setChatBusy(busy);
    setBusyNotice(info);
  }, []);

  const openProjectMenu = async () => {
    if (projectList) {
      setProjectList(null);
      return;
    }
    try {
      const list = await request<ProjectSummary[]>("/api/projects");
      setProjectList(list);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "加载项目列表失败", "error");
    }
  };

  const navigateToProject = (meta: ProjectSummary) => {
    setProjectList(null);
    if (meta.id === id) return;
    window.location.assign(`/projects/${meta.id}`);
  };

  const handleSyncPsd = async () => {
    if (!bridge) return;
    setActionBusy("sync");
    try {
      const res = await bridge.syncFromPsd();
      showToast(
        `已同步 PSD 图层（新增 ${res.addedLayers.length}，更新 ${res.updatedLayers.length}，待绑 ${res.unboundNewLayers.length}）`,
        "ok",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "同步 PSD 失败", "error");
    } finally {
      setActionBusy("");
    }
  };

  const handleSaveCheckpoint = useCallback(async () => {
    if (!bridge) return;
    setActionBusy("save");
    try {
      if (!bridgeState.lease.hasLease) {
        const ok = await bridge.acquireLease(true);
        if (!ok) throw new Error("未能取得写租约");
      }
      const label = `检查点 ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
      const ok = await bridge.flushSnapshot(label);
      if (ok) showToast(`已保存：${label}`, "ok");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存检查点失败", "error");
    } finally {
      setActionBusy("");
    }
  }, [bridge, bridgeState.lease.hasLease, showToast]);

  const handleExportSpine42 = useCallback(async () => {
    if (!bridge) return;
    setActionBusy("export42");
    try {
      const res = await bridge.exportSpine42();
      const warnCount = res.warnings?.length ?? 0;
      showToast(
        warnCount > 0 ? `Spine 4.2 已导出（${warnCount} 条降级警告）` : `Spine 4.2 导出成功：${res.filename || "ZIP"}`,
        "ok",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Spine 4.2 导出失败", "error");
    } finally {
      setActionBusy("");
    }
  }, [bridge, showToast]);

  const handleExportVideo = async (format: SpineVideoFormat = "webm") => {
    if (!bridge) return;
    if (bridgeState.stageMode !== "editor") {
      bridge.setStageMode("editor");
      await new Promise(r => window.setTimeout(r, 120));
    }
    setActionBusy("video");
    try {
      const out = await bridge.exportVideo(undefined, format);
      const label =
        format === "webm"
          ? "WebM 透明预览"
          : format === "mov"
            ? "MOV 透明母版 (ProRes 4444)"
            : "MP4 分享视频";
      showToast(`${label}导出成功：${out.filename || out.filePath || "已保存"}`, "ok");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "视频导出失败", "error");
    } finally {
      setActionBusy("");
    }
  };

  const captureToAgent = useCallback(async () => {
    setChatOpen(true);
    try {
      const frame = await captureSkeletonFramePngBase64({
        useCurrentPose: true,
        showBones: true,
        width: 960,
        height: 720,
      });
      chatRef.current?.attach({
        image: { mimeType: "image/png", data: frame.pngBase64 },
      });
      requestAnimationFrame(() => chatRef.current?.focus());
    } catch (err) {
      showToast(err instanceof Error ? err.message : "视口截屏失败", "error");
      requestAnimationFrame(() => chatRef.current?.focus());
    }
  }, [showToast]);

  const toggleKeyLabel = formatShortcut(agentHotkeys.agentToggle);
  const toggleAliasLabel = formatShortcut("Ctrl+J");
  const toggleHint =
    agentHotkeys.agentToggle === "Ctrl+J" ? toggleKeyLabel : `${toggleKeyLabel} 或 ${toggleAliasLabel}`;
  const captureKeyLabel = formatShortcut(agentHotkeys.agentCapture);
  const stageKeyLabel = formatShortcut(agentHotkeys.agentStage);

  const agentHelpGroups = useMemo(() => buildAgentHelpGroups(agentHotkeys), [agentHotkeys]);
  const agentSettingsGroups = useMemo(() => buildAgentSettingsGroups(agentHotkeys), [agentHotkeys]);
  const extraCommands = useMemo<Command[]>(
    () => [
      {
        id: "agent.toggle",
        group: "智能助手",
        title: "唤出 / 收起助手",
        keys: toggleKeyLabel,
        run: () => {
          setChatOpen(prev => {
            const next = !prev;
            if (next) requestAnimationFrame(() => chatRef.current?.focus());
            return next;
          });
        },
      },
      {
        id: "agent.capture",
        group: "智能助手",
        title: "视口截屏发给助手",
        keys: captureKeyLabel,
        run: () => void captureToAgent(),
      },
      {
        id: "agent.stage",
        group: "智能助手",
        title: "切换图层 / 骨骼阶段",
        keys: stageKeyLabel,
        run: () => {
          const cur = bridge?.getSnapshot().stageMode ?? "editor";
          bridge?.setStageMode(cur === "editor" ? "decompose" : "editor");
        },
      },
      {
        id: "agent.abort",
        group: "智能助手",
        title: "中止助手任务",
        keys: "Shift+Esc",
        run: () => {
          chatRef.current?.abort();
          bridge?.abortAgentLock();
        },
      },
    ],
    [bridge, captureKeyLabel, captureToAgent, stageKeyLabel, toggleKeyLabel],
  );

  // 智能助手快捷键：默认 Ctrl+/ (及 Ctrl+J) 唤出收起、Alt+/ 截屏附图、Ctrl+\ 切阶段、Shift+Esc 全局中止、抽屉内 Esc 中止/收起（支持在 设置 → 快捷键 自定义）。
  useEffect(() => {
    const returnFocusToCanvas = () => {
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl?.closest?.('[data-spine-chat-dock="true"]')) {
        activeEl.blur();
      }
      requestAnimationFrame(() => {
        (document.querySelector(".bone2d-root") as HTMLElement | null)?.focus({ preventScroll: true });
      });
    };

    const toggleAgentDrawer = () => {
      setChatOpen(prev => {
        const next = !prev;
        if (next) requestAnimationFrame(() => chatRef.current?.focus());
        else returnFocusToCanvas();
        return next;
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const hasOpenModal = Boolean(document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]'));
      if (hasOpenModal) return;

      const target = e.target as HTMLElement | null;
      const activeEl = document.activeElement as HTMLElement | null;
      const inMenu = Boolean(target?.closest?.('[role="menu"]') || activeEl?.closest?.('[role="menu"]'));
      if (inMenu) return;

      const mod = e.ctrlKey || e.metaKey;
      const combo = comboOf(e);
      if (combo) {
        const matched = matchAgentHotkey(combo, agentHotkeys);
        if (matched) {
          const inEditable = isEditableElement(target) || isEditableElement(activeEl);
          if (inEditable && !isGlobalEditableSafeCombo(combo)) return;
          e.preventDefault();
          if (matched === "agentToggle") {
            toggleAgentDrawer();
          } else if (matched === "agentCapture") {
            void captureToAgent();
          } else if (matched === "agentStage") {
            const cur = bridge?.getSnapshot().stageMode ?? "editor";
            bridge?.setStageMode(cur === "editor" ? "decompose" : "editor");
          }
          return;
        }
      }

      if (e.key === "Escape" && e.shiftKey) {
        e.preventDefault();
        chatRef.current?.abort();
        bridge?.abortAgentLock();
        return;
      }

      if (e.key === "Escape" && !e.shiftKey && !mod && !e.altKey && chatOpen) {
        const insideDock = Boolean(
          target?.closest?.('[data-spine-chat-dock="true"]') || activeEl?.closest?.('[data-spine-chat-dock="true"]'),
        );
        if (!insideDock) return;
        e.preventDefault();
        if (chatBusy || bridgeState.agentLock.locked) {
          chatRef.current?.abort();
          bridge?.abortAgentLock();
        } else {
          setChatOpen(false);
          returnFocusToCanvas();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [agentHotkeys, bridge, bridgeState.agentLock.locked, captureToAgent, chatBusy, chatOpen]);

  const startResizeWidth = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = chatWidth;
    const onMove = (ev: PointerEvent) => {
      setChatWidth(clampChatWidth(startW - (ev.clientX - startX)));
    };
    const onUp = (ev: PointerEvent) => {
      const next = clampChatWidth(startW - (ev.clientX - startX));
      setChatWidth(next);
      try {
        localStorage.setItem(CHAT_WIDTH_KEY, String(next));
      } catch {
        /* 忽略存储受限错误 */
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  useEffect(() => {
    const onResize = () => {
      setChatWidth(w => clampChatWidth(w));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const viewportOverlay = useMemo(
    () => (
      <>
        <AgentWriteLockBanner
          agentLock={bridgeState.agentLock}
          lease={bridgeState.lease}
          onAbortLock={() => bridge?.abortAgentLock()}
          onTakeoverLease={() => void bridge?.acquireLease(true)}
        />
        <ViewportQuickMatrix />
      </>
    ),
    [bridge, bridgeState.agentLock, bridgeState.lease],
  );

  const displayName = projectMeta?.name || boneProject.name || id;
  const animations = boneProject.skeleton.animations;
  const agentBusy = chatBusy || bridgeState.agentLock.locked;

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-surface text-foreground">
      <SpineWorkbenchHeader
        id={id}
        displayName={displayName}
        projectMeta={projectMeta}
        projectList={projectList}
        setProjectMeta={setProjectMeta}
        setProjectList={setProjectList}
        projectMenuRef={projectMenuRef}
        viewsMenuRef={viewsMenuRef}
        videoMenuRef={videoMenuRef}
        viewsOpen={viewsOpen}
        setViewsOpen={setViewsOpen}
        videoMenuOpen={videoMenuOpen}
        setVideoMenuOpen={setVideoMenuOpen}
        setCreateOpen={setCreateOpen}
        bridge={bridge}
        bridgeState={bridgeState}
        editorMode={editorMode}
        animations={animations}
        canUndo={canUndo}
        canRedo={canRedo}
        undoLabel={undoLabel}
        redoLabel={redoLabel}
        views={views}
        docRevision={docRevision}
        actionBusy={actionBusy}
        chatOpen={chatOpen}
        agentBusy={agentBusy}
        stageKeyLabel={stageKeyLabel}
        toggleKeyLabel={toggleKeyLabel}
        toggleHint={toggleHint}
        openProjectMenu={openProjectMenu}
        navigateToProject={navigateToProject}
        handleSaveCheckpoint={handleSaveCheckpoint}
        handleExportSpine42={handleExportSpine42}
        handleExportVideo={handleExportVideo}
        onToggleChat={() =>
          setChatOpen(v => {
            const next = !v;
            if (next) requestAnimationFrame(() => chatRef.current?.focus());
            return next;
          })
        }
      />

      {/* 状态提示条 */}
      {(statusMessage || bridgeState.error) && (
        <div
          role={statusMessage?.kind === "error" || bridgeState.error ? "alert" : "status"}
          className={`flex shrink-0 items-center justify-between border-b px-3 py-1 text-xs ${
            statusMessage?.kind === "error" || bridgeState.error
              ? "border-danger/30 bg-danger-soft text-danger"
              : statusMessage?.kind === "ok"
                ? "border-success/30 bg-success-soft text-success"
                : "border-border bg-secondary text-foreground"
          }`}
        >
          <span>{statusMessage?.text || bridgeState.error}</span>
          {statusMessage && (
            <button type="button" className="cursor-pointer text-[11px] opacity-80 hover:opacity-100" onClick={() => setStatusMessage(null)}>
              关闭
            </button>
          )}
        </div>
      )}

      {/* 主工作区：编辑器独占全宽视口，AI 助手收拢为右下角召唤图标 + 不挤占布局的悬浮抽屉 */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {bridgeState.loading ? (
            <div className="flex flex-1 items-center justify-center text-sm text-muted">
              正在加载骨骼编辑器工程与贴图资源…
            </div>
          ) : (
            <>
              {bridgeState.stageMode === "decompose" && (
                <LayerPsWorkspace
                  ctrl={decomposeCtrl}
                  actionBusy={actionBusy}
                  agentLocked={false}
                  onBackToEditor={() => bridge?.setStageMode("editor")}
                  onSyncPsd={() => void handleSyncPsd()}
                  onAttach={v => {
                    setChatOpen(true);
                    requestAnimationFrame(() => chatRef.current?.attach(v));
                  }}
                />
              )}

              <div className={bridgeState.stageMode === "editor" ? "flex min-h-0 min-w-0 flex-1" : "hidden"}>
                {editorSlot ?? (
                  <Bone2DEditorHost
                    embedded
                    hideTopBar
                    active={bridgeState.stageMode === "editor"}
                    onSave={handleSaveCheckpoint}
                    onExportSpine42={handleExportSpine42}
                    extraHotkeyGroups={agentHelpGroups}
                    extraSettingsHotkeys={agentSettingsGroups}
                    onResetExtraHotkeys={resetAllAgentHotkeys}
                    checkExternalHotkeyConflict={findAgentHotkeyOwner}
                    extraCommands={extraCommands}
                    viewportOverlay={viewportOverlay}
                  />
                )}
              </div>
            </>
          )}
        </div>

        {/* 收起态：右下角圆形/状态胶囊召唤按钮 */}
        {!chatOpen && (
          <button
            type="button"
            data-testid="agent-chat-launcher"
            aria-label="唤出智能助手"
            title={
              bridgeState.agentLock.locked
                ? `助手操作中：${bridgeState.agentLock.label || bridgeState.agentLock.op}`
                : chatBusy
                  ? busyNotice?.phase || "助手处理中…"
                  : `唤出智能助手 (${toggleHint})`
            }
            onClick={() => {
              setChatOpen(true);
              requestAnimationFrame(() => chatRef.current?.focus());
            }}
            className="fixed right-4 bottom-4 z-40 flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-border-strong bg-background/95 px-3 text-foreground shadow-[0_8px_24px_rgba(15,23,42,0.16)] backdrop-blur transition-colors hover:border-primary/60 hover:bg-primary-soft/60"
          >
            <Sparkles className={`size-4 shrink-0 text-primary ${agentBusy ? "animate-pulse" : ""}`} />
            <span className={`max-w-[160px] truncate text-xs font-medium ${agentBusy ? "text-primary-ink" : "text-foreground"}`}>
              {agentBusy
                ? bridgeState.agentLock.locked
                  ? "助手操作中…"
                  : busyNotice?.phase || "助手思考中…"
                : "助手"}
            </span>
            <kbd
              data-testid="agent-launcher-kbd"
              className="rounded border border-border-strong/70 bg-secondary px-1.5 py-0.5 font-sans text-[10px] leading-none text-muted"
            >
              {toggleKeyLabel}
            </kbd>
          </button>
        )}

        {/* 展开态：右侧铺满顶栏以下高度的独立 fixed 悬浮对话窗（不挤占底层编辑器布局、零抖动，常驻挂载不断连） */}
        <aside
          data-spine-chat-dock="true"
          data-no-drag="true"
          data-open={chatOpen ? "true" : "false"}
          aria-hidden={!chatOpen}
          style={{ width: chatWidth, contain: "layout style", WebkitAppRegion: "no-drag" } as CSSProperties}
          className={`fixed top-[54px] right-2.5 bottom-2.5 z-50 flex max-w-[calc(100vw-20px)] min-h-0 flex-col overflow-hidden rounded-xl border border-border-strong bg-background shadow-[0_18px_48px_rgba(15,23,42,0.18),0_2px_8px_rgba(15,23,42,0.08)] transition-opacity duration-120 ${
            chatOpen
              ? "pointer-events-auto visible opacity-100"
              : "pointer-events-none invisible opacity-0"
          }`}
        >
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="调整悬浮窗宽度"
            onPointerDown={startResizeWidth}
            className="absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize touch-none hover:bg-primary/35"
          />
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <Chat
              key={id}
              id={id}
              engine="spine-editor"
              ref={chatRef}
              changed={handleChatChanged}
              busy={handleChatBusy}
              providerConfigured={providerConfigured}
              modelRef={projectMeta?.modelRef ?? null}
              onModelChanged={updated => setProjectMeta(updated)}
              handleEscape={false}
              composerTop={<CanvasContextPill context={bridgeState.canvasContext} />}
              composerExtra={
                <button
                  type="button"
                  data-testid="agent-capture-frame-btn"
                  title={`截取当前编辑视口并附带到对话 (${captureKeyLabel})`}
                  onClick={() => void captureToAgent()}
                  className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 text-[11px] font-medium text-foreground hover:bg-accent"
                >
                  <Camera className="size-3.5 text-muted" />
                  <span>截屏</span>
                  <kbd className="rounded border border-border bg-secondary px-1 py-0.5 font-sans text-[10px] leading-none text-muted">
                    {captureKeyLabel}
                  </kbd>
                </button>
              }
              headerRight={
                <button
                  type="button"
                  data-testid="agent-chat-close"
                  data-no-drag="true"
                  aria-label="收起智能助手"
                  title={`收起为图标 (${toggleHint} / Esc)`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    setChatOpen(false);
                  }}
                  style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded border border-border bg-surface text-muted hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3.5" />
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
          opened={meta => {
            setCreateOpen(false);
            window.location.assign(`/projects/${meta.id}`);
          }}
        />
      )}
    </div>
  );
}

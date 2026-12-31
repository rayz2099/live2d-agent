import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  BookmarkPlus,
  ChevronDown,
  CircleHelp,
  Download,
  Film,
  Layers,
  LayoutGrid,
  Lock,
  Redo2,
  Settings,
  Sparkles,
  Undo2,
  Wand2,
} from "lucide-react";
import { tr } from "../../../packages/bone2d/src/i18n";
import { openAutoRig } from "../../../packages/bone2d/src/store/autoRigDialog";
import { docStore } from "../../../packages/bone2d/src/store/doc";
import { VIEW_LIST, type ViewId } from "../../../packages/bone2d/src/store/layout";
import { setMode } from "../../../packages/bone2d/src/store/sessionActions";
import { uiStore } from "../../../packages/bone2d/src/store/ui";
import { toggleView } from "../../../packages/bone2d/src/store/viewActions";
import type { ProjectSummary, SessionMeta } from "../../../src/session/store";
import { Button } from "../../shared/ui/button";
import { useAuthSettings } from "../auth/login-gate";
import { getDesktopBridge, isMacDesktop } from "../settings/desktop-bridge";
import { InlineProjectRename } from "../workbench/rename-inline";
import { patchProjectName } from "../workbench/project-helpers";
import { formatShortcut } from "./agent-hotkeys";
import type { BridgeSnapshot, SpineEditorBridge } from "./bridge";
import type { SpineVideoFormat } from "./render-capture";

export interface SpineWorkbenchHeaderProps {
  id: string;
  displayName: string;
  projectMeta: ProjectSummary | SessionMeta | null;
  projectList: ProjectSummary[] | null;
  setProjectMeta: Dispatch<SetStateAction<ProjectSummary | SessionMeta | null>>;
  setProjectList: Dispatch<SetStateAction<ProjectSummary[] | null>>;
  projectMenuRef: RefObject<HTMLDivElement | null>;
  viewsMenuRef: RefObject<HTMLDivElement | null>;
  videoMenuRef: RefObject<HTMLDivElement | null>;
  viewsOpen: boolean;
  setViewsOpen: Dispatch<SetStateAction<boolean>>;
  videoMenuOpen: boolean;
  setVideoMenuOpen: Dispatch<SetStateAction<boolean>>;
  setCreateOpen: Dispatch<SetStateAction<boolean>>;
  bridge: SpineEditorBridge | null;
  bridgeState: BridgeSnapshot;
  editorMode: "setup" | "animate";
  animations: readonly unknown[];
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string | null;
  redoLabel?: string | null;
  views: Record<string, boolean>;
  docRevision: number;
  actionBusy: "" | "sync" | "save" | "export42" | "video";
  chatOpen: boolean;
  agentBusy: boolean;
  stageKeyLabel: string;
  toggleKeyLabel: string;
  toggleHint: string;
  openProjectMenu: () => Promise<void>;
  navigateToProject: (meta: ProjectSummary) => void;
  handleSaveCheckpoint: () => Promise<void>;
  handleExportSpine42: () => Promise<void>;
  handleExportVideo: (format?: SpineVideoFormat) => Promise<void>;
  onToggleChat: () => void;
}

/** 骨骼编辑器 44px 统一亮色顶栏（从 SpineEditorWorkbench.tsx 拆出以控制单文件体积）。 */
export function SpineWorkbenchHeader(props: SpineWorkbenchHeaderProps) {
  const {
    id,
    displayName,
    projectMeta,
    projectList,
    setProjectMeta,
    setProjectList,
    projectMenuRef,
    viewsMenuRef,
    videoMenuRef,
    viewsOpen,
    setViewsOpen,
    videoMenuOpen,
    setVideoMenuOpen,
    setCreateOpen,
    bridge,
    bridgeState,
    editorMode,
    animations,
    canUndo,
    canRedo,
    undoLabel,
    redoLabel,
    views,
    docRevision,
    actionBusy,
    chatOpen,
    agentBusy,
    stageKeyLabel,
    toggleKeyLabel,
    toggleHint,
    openProjectMenu,
    navigateToProject,
    handleSaveCheckpoint,
    handleExportSpine42,
    handleExportVideo,
    onToggleChat,
  } = props;

  // 桌面模式下隐藏冗余版本徽章并保留极简设置入口；macOS 启用 hiddenInset 沉浸式顶栏拖拽与交通灯留白。
  const authSettings = useAuthSettings();
  const isDesktop = authSettings?.appMode === "desktop" || Boolean(getDesktopBridge());
  const macDesktop = isMacDesktop();

  return (
      <header
        data-mac-titlebar={macDesktop ? "true" : undefined}
        className={`flex h-[44px] min-w-0 shrink-0 items-center justify-between gap-1.5 border-b border-border bg-background xl:gap-2 ${
          macDesktop ? "desktop-titlebar-drag pl-[78px] pr-3" : "px-2.5 xl:px-3"
        }`}
      >
        <div className="flex min-w-0 items-center gap-1.5 xl:gap-2">
          <a
            href="/"
            className="inline-flex h-7 shrink-0 items-center rounded-md border border-border bg-surface px-1.5 text-xs whitespace-nowrap text-muted no-underline hover:bg-accent hover:text-foreground xl:px-2"
            title="返回项目库"
          >
            ← 项目库
          </a>

          <div ref={projectMenuRef} className="relative flex min-w-0 items-center gap-1">
            <button
              type="button"
              onClick={() => void openProjectMenu()}
              className="inline-flex h-7 max-w-[108px] cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 text-xs font-medium text-foreground hover:bg-accent xl:max-w-[180px]"
              title="切换或重命名项目"
            >
              <span className="truncate">{displayName}</span>
              <ChevronDown className="size-3.5 shrink-0 text-muted" />
            </button>
            <Button className="h-7 px-2 text-xs" variant="ghost" onClick={() => setCreateOpen(true)}>
              新建
            </Button>
            {!isDesktop && (globalThis as { __APP_VERSION__?: string }).__APP_VERSION__ && (
              <span
                data-testid="app-version-badge"
                title={`SekiLive v${(globalThis as { __APP_VERSION__?: string }).__APP_VERSION__}${(globalThis as { __APP_GIT_HASH__?: string }).__APP_GIT_HASH__ ? ` (${(globalThis as { __APP_GIT_HASH__?: string }).__APP_GIT_HASH__})` : ""}`}
                className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted"
              >
                v{(globalThis as { __APP_VERSION__?: string }).__APP_VERSION__}
              </span>
            )}

            {projectList && (
              <div
                role="menu"
                className="absolute top-9 left-0 z-50 max-h-[60vh] w-[320px] overflow-auto rounded-xl border border-border bg-background p-1 shadow-xl"
              >
                {projectMeta && (
                  <div className="mb-1 border-b border-border px-2 py-1.5">
                    <InlineProjectRename
                      name={projectMeta.name}
                      triggerLabel="重命名当前项目"
                      inputLabel="当前项目名称"
                      prefixText="当前："
                      stopPropagation
                      onSave={async nextName => {
                        const updated = await patchProjectName(id, nextName);
                        setProjectMeta(updated);
                        document.title = `${updated.name} · 骨骼编辑器`;
                        setProjectList(prev => (prev ? prev.map(p => (p.id === updated.id ? updated : p)) : prev));
                      }}
                    />
                  </div>
                )}
                {projectList.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    data-current={item.id === id}
                    onClick={() => navigateToProject(item)}
                    className="flex w-full cursor-pointer flex-col items-start rounded-md border-0 bg-transparent px-2 py-1.5 text-left hover:bg-accent data-[current=true]:bg-primary-soft"
                  >
                    <span className="text-xs font-medium text-foreground">{item.name}</span>
                    <span className="text-[11px] text-muted">
                      {item.engine === "spine-editor" ? "骨骼编辑器" : "Live2D 编辑器"} ·{" "}
                      {item.psdName || "空工程"}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="h-4 w-px bg-border" />

          {/* 图层 ↔ 骨骼 工作阶段切换 */}
          <div className="inline-flex h-7 items-center rounded-md border border-border bg-secondary p-0.5 text-xs" role="tablist" aria-label="工作模式">
            <button
              type="button"
              role="tab"
              aria-selected={bridgeState.stageMode === "decompose"}
              onClick={() => bridge?.setStageMode("decompose")}
              title={`图层拆修与补底 (${stageKeyLabel})`}
              className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-xs font-medium transition-colors ${
                bridgeState.stageMode === "decompose"
                  ? "bg-primary text-primary-foreground"
                  : "bg-transparent text-muted hover:text-foreground"
              }`}
            >
              <Layers className="size-3.5" />
              图层
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bridgeState.stageMode === "editor"}
              onClick={() => bridge?.setStageMode("editor")}
              title={`骨骼绑定与动画 (${stageKeyLabel})`}
              className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-xs font-medium transition-colors ${
                bridgeState.stageMode === "editor"
                  ? "bg-primary text-primary-foreground"
                  : "bg-transparent text-muted hover:text-foreground"
              }`}
            >
              骨骼
            </button>
          </div>
        </div>

        {/* 中段：骨骼编辑器常用动作 */}
        {bridgeState.stageMode === "editor" && (
          <div className="hidden shrink-0 items-center gap-1 lg:flex xl:gap-1.5">
            <div className="inline-flex h-7 items-center rounded-md border border-border bg-secondary p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setMode("setup")}
                title="切换到装配模式 (Tab)"
                className={`h-6 cursor-pointer rounded px-2 text-xs font-medium transition-colors ${
                  editorMode === "setup" ? "bg-[#04724d] text-white" : "bg-transparent text-muted hover:text-foreground"
                }`}
              >
                装配
              </button>
              <button
                type="button"
                onClick={() => setMode("animate")}
                disabled={!animations.length}
                title={animations.length ? "切换到动画模式 (Tab)" : "请先在时间轴新建至少 1 个动画"}
                className={`h-6 cursor-pointer rounded px-2 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                  editorMode === "animate" ? "bg-[#92400e] text-white" : "bg-transparent text-muted hover:text-foreground"
                }`}
              >
                动画
              </button>
            </div>

            <button
              type="button"
              disabled={!canUndo}
              onClick={() => docStore.undo()}
              title={undoLabel ? `撤销：${undoLabel} (${formatShortcut("Ctrl+Z")})` : `撤销 (${formatShortcut("Ctrl+Z")})`}
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-border bg-surface text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Undo2 className="size-3.5" />
            </button>
            <button
              type="button"
              disabled={!canRedo}
              onClick={() => docStore.redo()}
              title={redoLabel ? `重做：${redoLabel} (${formatShortcut("Ctrl+Shift+Z")})` : `重做 (${formatShortcut("Ctrl+Shift+Z")})`}
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-border bg-surface text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Redo2 className="size-3.5" />
            </button>

            <button
              type="button"
              onClick={() => openAutoRig()}
              title="自动绑骨向导"
              className="hidden h-7 cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 text-xs text-foreground hover:bg-accent xl:inline-flex"
            >
              <Wand2 className="size-3.5 text-primary" />
              自动绑骨
            </button>

            <div ref={viewsMenuRef} className="relative hidden xl:block">
              <button
                type="button"
                onClick={() => setViewsOpen(v => !v)}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 text-xs text-foreground hover:bg-accent"
                title="显示或隐藏编辑面板 (F9)"
              >
                <LayoutGrid className="size-3.5" />
                面板
              </button>
              {viewsOpen && (
                <div className="absolute top-9 left-0 z-50 w-[200px] rounded-xl border border-border bg-background p-1 shadow-xl">
                  {VIEW_LIST.map((v: { id: ViewId; label: string }) => (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => toggleView(v.id)}
                      className="flex w-full cursor-pointer items-center justify-between rounded px-2 py-1 text-left text-xs text-foreground hover:bg-accent"
                    >
                      <span>{tr(v.label)}</span>
                      <span className="font-mono text-[10px] text-primary">{views[v.id] ? "✓" : ""}</span>
                    </button>
                  ))}
                  <div className="my-1 border-t border-border" />
                  <button
                    type="button"
                    onClick={() => {
                      setViewsOpen(false);
                      uiStore.patch({ settingsOpen: true });
                    }}
                    className="flex w-full cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-left text-xs text-foreground hover:bg-accent"
                  >
                    <Settings className="size-3.5" />
                    编辑器设置…
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              data-testid="shortcuts-help-btn"
              onClick={() => uiStore.patch({ helpOpen: true })}
              title="快捷键说明 (?)"
              aria-label="快捷键说明"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-border bg-surface text-muted hover:bg-accent hover:text-foreground"
            >
              <CircleHelp className="size-3.5" />
            </button>
          </div>
        )}

        {/* 右段：状态/保存/导出/录屏/智能助手 */}
        <div className="flex shrink-0 items-center gap-1 xl:gap-1.5">
          {bridgeState.lease.hasLease ? (
            <span
              title={`工程版本 ${docRevision}`}
              className="hidden items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-700 xl:inline-flex"
            >
              <Lock className="size-3" />
              {bridgeState.agentLock.locked ? "助手写入中" : bridgeState.saving ? "保存中…" : bridgeState.dirty ? "待保存" : "可编辑"}
            </span>
          ) : (
            <button
              type="button"
              onClick={() => void bridge?.acquireLease(true)}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-rose-300 bg-rose-50 px-2 text-xs font-medium text-rose-700 hover:bg-rose-100"
            >
              接管编辑权
            </button>
          )}

          <Button
            className="h-7 px-2 text-xs"
            variant="ghost"
            disabled={!bridgeState.hydrated || actionBusy !== ""}
            onClick={() => void handleSaveCheckpoint()}
            title={`保存快照检查点 (${formatShortcut("Ctrl+S")})`}
          >
            <BookmarkPlus className="mr-1 size-3.5" />
            {actionBusy === "save" ? "保存中…" : "保存"}
          </Button>

          <Button
            className="h-7 px-2.5 text-xs"
            variant="default"
            disabled={!bridgeState.hydrated || actionBusy !== ""}
            onClick={() => void handleExportSpine42()}
            title={`导出 Spine 4.2 压缩包 (${formatShortcut("Ctrl+E")})`}
          >
            <Download className="mr-1 size-3.5" />
            {actionBusy === "export42" ? "导出中…" : "导出"}
          </Button>

          <div ref={videoMenuRef} className="relative inline-flex items-center">
            <Button
              data-testid="spine-export-video-btn"
              className="h-7 rounded-r-none px-2 text-xs"
              variant="ghost"
              disabled={!bridgeState.hydrated || actionBusy !== ""}
              onClick={() => {
                setVideoMenuOpen(false);
                void handleExportVideo("webm");
              }}
              title="确定性离屏导出 WebM 透明预览（VP9 Alpha）；点击右侧箭头切换 MOV (AE 透明母版) 或 MP4 (发人分享)"
            >
              <Film className="mr-1 size-3.5" />
              {actionBusy === "video" ? "录制中…" : "录屏"}
            </Button>
            <Button
              data-testid="spine-export-video-menu-btn"
              aria-label="选择视频导出格式"
              aria-haspopup="menu"
              aria-expanded={videoMenuOpen}
              className="-ml-px h-7 rounded-l-none px-1 text-xs"
              variant="ghost"
              disabled={!bridgeState.hydrated || actionBusy !== ""}
              onClick={() => setVideoMenuOpen(v => !v)}
              title="切换 WebM 透明预览 / MOV 透明母版 (AE) / MP4 通用分享"
            >
              <ChevronDown className="size-3" />
            </Button>
            {videoMenuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-8 z-50 w-60 rounded-xl border border-border-strong bg-surface p-1 shadow-lg"
              >
                <button
                  type="button"
                  role="menuitem"
                  data-testid="spine-export-video-webm"
                  className="flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                  onClick={() => {
                    setVideoMenuOpen(false);
                    void handleExportVideo("webm");
                  }}
                >
                  <span className="text-xs font-medium text-foreground">导出 WebM 透明预览（默认）</span>
                  <span className="text-[10px] text-muted">VP9 + Alpha · 体积小，浏览器直接透明预览</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="spine-export-video-mov"
                  className="flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                  onClick={() => {
                    setVideoMenuOpen(false);
                    void handleExportVideo("mov");
                  }}
                >
                  <span className="text-xs font-medium text-foreground">导出 MOV 透明母版 (AE)</span>
                  <span className="text-[10px] text-muted">ProRes 4444 · 16-bit Alpha，交 AE / PR / 剪映</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="spine-export-video-mp4"
                  className="flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                  onClick={() => {
                    setVideoMenuOpen(false);
                    void handleExportVideo("mp4");
                  }}
                >
                  <span className="text-xs font-medium text-foreground">导出 MP4 通用分享</span>
                  <span className="text-[10px] text-muted">H.264 · 不透明背景，发微信 / 飞书给别人看</span>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            data-testid="agent-chat-toggle"
            aria-expanded={chatOpen}
            onClick={onToggleChat}
            className={`relative inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors ${
              chatOpen
                ? "border-primary/50 bg-primary-soft text-primary-ink"
                : "border-border bg-surface text-foreground hover:bg-accent"
            }`}
            title={chatOpen ? `收起智能助手 (${toggleHint})` : `唤出智能助手 (${toggleHint})`}
          >
            <Sparkles className="size-3.5 text-primary" />
            <span>助手</span>
            <kbd
              data-testid="agent-toggle-kbd"
              className="rounded border border-border-strong/70 bg-secondary px-1 py-0.5 font-sans text-[10px] leading-none text-muted"
            >
              {toggleKeyLabel}
            </kbd>
            {!chatOpen && agentBusy && (
              <span className="pointer-events-none absolute -top-0.5 -right-0.5 size-2 animate-pulse rounded-full bg-warning" aria-hidden="true" />
            )}
          </button>

          {isDesktop && authSettings && (
            <button
              type="button"
              aria-label="设置"
              title={macDesktop ? "设置 (⌘,)" : "设置 (Ctrl+,)"}
              onClick={() => authSettings.openSettings()}
              className="relative inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-border bg-surface text-muted hover:bg-accent hover:text-foreground"
            >
              <Settings className="size-3.5" />
              {authSettings.hasUpdate && (
                <span
                  aria-label="有可用更新"
                  className="pointer-events-none absolute -top-0.5 -right-0.5 size-2 rounded-full bg-danger ring-2 ring-background"
                />
              )}
            </button>
          )}
        </div>
      </header>


  );
}

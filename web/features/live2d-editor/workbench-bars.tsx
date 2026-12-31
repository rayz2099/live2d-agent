import { useEffect, useRef, useState, type RefObject } from "react";
import {
  BookmarkPlus,
  Camera,
  ChevronDown,
  Download,
  Film,
  Layers,
  Lock,
  Play,
  RefreshCw,
  Settings,
  ShieldAlert,
  Sparkles,
  Square,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import type { ProjectSummary, SessionMeta } from "../../../src/session/store";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { EditorTooltip } from "../../../packages/live2d-editor/src/editor/ui/Tooltip";
import type { ExportDialogStatus } from "../../../packages/live2d-editor/src/store/types";
import { useAuthSettings } from "../auth/login-gate";
import { getDesktopBridge, isMacDesktop } from "../settings/desktop-bridge";
import { formatShortcut } from "./agent-hotkeys";
import type { DecomposeController } from "../workbench/decompose-controller";
import { LayerPsWorkspace } from "../workbench/layer-ps-workspace";
import type { Attachment } from "../workbench/chat";
import { InlineProjectRename } from "../workbench/rename-inline";
import type { Live2dBridgeSnapshot } from "./bridge";
import type { ExportCubism53Response, ExportSummaryLoss, ExportVideoResponse, Live2dVideoFormat } from "./types";

/** 将服务端导出报告转换为 ExportCubism53Dialog 展示状态（保留全部 losses）。 */
export function buildExportDialogStatus(
  busy: boolean,
  error: string | null,
  report: ExportCubism53Response | null,
): ExportDialogStatus {
  if (!report) return { busy, error, result: null };
  return {
    busy,
    error,
    result: {
      filename: report.filename,
      downloadUrl: report.downloadUrl,
      cmo3FileFormatVersion: report.cmo3FileFormatVersion,
      moc3Version: report.moc3Version,
      losses: report.losses.map((l) =>
        typeof l === "string"
          ? { target: "export", object: "*", feature: "loss", handling: "notice", note: l }
          : {
              target: l.target ?? "export",
              object: l.object ?? "*",
              feature: l.feature ?? "loss",
              handling: l.handling ?? "approximated",
              ...(l.note ?? l.error ? { note: l.note ?? l.error } : {}),
            },
      ),
    },
  };
}

function formatLossItem(loss: string | ExportSummaryLoss): string {
  if (typeof loss === "string") return loss;
  return [
    loss.target ? `[${loss.target}]` : "",
    loss.object && loss.object !== "*" ? loss.object : "",
    loss.feature ?? "",
    loss.handling ? `(${loss.handling})` : "",
    loss.note ?? loss.error ?? "",
  ]
    .filter(Boolean)
    .join(" ");
}

function engineBadge(engine?: ProjectSummary["engine"]): string {
  return engine === "spine-editor" ? "骨骼编辑器" : "Live2D 编辑器";
}

/** 顶栏左侧插槽：项目库返回、工程切换/内联重命名（阶段切换已统一并入宿主三态开关）。 */
export function WorkbenchTopBarLeft({
  id,
  displayName,
  projectMeta,
  projectList,
  projectMenuRef,
  onToggleMenu,
  onCloseMenu,
  onOpenCreate,
  onRenamed,
}: {
  id: string;
  displayName: string;
  projectMeta: ProjectSummary | SessionMeta | null;
  projectList: ProjectSummary[] | null;
  projectMenuRef: RefObject<HTMLDivElement | null>;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  onOpenCreate: () => void;
  onRenamed: (updated: ProjectSummary) => void;
}) {
  const authSettings = useAuthSettings();
  const isDesktop = authSettings?.appMode === "desktop" || Boolean(getDesktopBridge());
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
      <EditorTooltip title="返回项目库" description="返回项目列表与资源浏览页。">
        <a href="/" className="l2d-btn l2d-btn-sm" style={{ textDecoration: "none" }}>
          ← 库
        </a>
      </EditorTooltip>
      <div ref={projectMenuRef} style={{ position: "relative", display: "flex", alignItems: "center", gap: 4 }}>
        <EditorTooltip title="切换或重命名项目" description="打开最近项目列表，或内联重命名当前工程。">
          <button type="button" className="l2d-btn l2d-btn-sm" onClick={onToggleMenu} style={{ maxWidth: 145 }}>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{displayName}</span>
            <ChevronDown size={12} />
          </button>
        </EditorTooltip>
        <EditorTooltip title="新建项目" description="基于新 PSD 或模板创建 Live2D 工程。">
          <button type="button" className="l2d-btn l2d-btn-sm l2d-btn-ghost" onClick={onOpenCreate}>
            新建
          </button>
        </EditorTooltip>
        {!isDesktop && (globalThis as { __APP_VERSION__?: string }).__APP_VERSION__ && (
          <span
            data-testid="app-version-badge"
            title={`SekiLive v${(globalThis as { __APP_VERSION__?: string }).__APP_VERSION__}${(globalThis as { __APP_GIT_HASH__?: string }).__APP_GIT_HASH__ ? ` (${(globalThis as { __APP_GIT_HASH__?: string }).__APP_GIT_HASH__})` : ""}`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              height: 20,
              padding: "0 6px",
              borderRadius: 4,
              background: "var(--panel-2)",
              color: "var(--text-2)",
              fontFamily: "ui-monospace, monospace",
              fontSize: 10,
              flexShrink: 0,
            }}
          >
            v{(globalThis as { __APP_VERSION__?: string }).__APP_VERSION__}
          </span>
        )}
        {projectList && (
          <div
            role="menu"
            className="l2d-ai-drawer"
            style={{
              position: "absolute",
              top: 32,
              left: 0,
              zIndex: 80,
              width: 300,
              maxHeight: "60vh",
              overflow: "auto",
              borderRadius: 10,
              border: "1px solid var(--border-strong)",
              background: "var(--panel)",
              padding: 6,
              boxShadow: "0 12px 32px rgba(15,23,42,0.14)",
            }}
          >
            {projectMeta && (
              <div style={{ borderBottom: "1px solid var(--border)", paddingBottom: 6, marginBottom: 4 }}>
                <InlineProjectRename
                  name={projectMeta.name}
                  triggerLabel="重命名"
                  inputLabel="当前项目名称"
                  prefixText="当前："
                  stopPropagation
                  compactTrigger
                  onSave={async (nextName) => {
                    const res = await fetch(`/api/projects/${id}`, {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ name: nextName }),
                    });
                    const body = (await res.json()) as { project?: ProjectSummary; error?: string };
                    if (!res.ok || !body.project) throw new Error(body.error ?? `重命名失败 (HTTP ${res.status})`);
                    onRenamed(body.project);
                  }}
                />
              </div>
            )}
            {projectList.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  onCloseMenu();
                  if (item.id !== id) window.location.assign(`/projects/${item.id}`);
                }}
                style={{
                  width: "100%",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "flex-start",
                  gap: 2,
                  padding: "6px 8px",
                  borderRadius: 6,
                  border: "none",
                  background: item.id === id ? "var(--primary-soft)" : "transparent",
                  color: "var(--text)",
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                <span style={{ fontSize: 12, fontWeight: 500 }}>{item.name}</span>
                <span style={{ fontSize: 10, color: "var(--text-2)" }}>
                  {engineBadge(item.engine)} · {item.psdName || "空工程"}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="l2d-topbar-sep" />
    </div>
  );
}

/** 顶栏右侧插槽：导入、保存检查点、录屏、截屏与 AI 助手开关（锁态状态已统一收口至顶部 StatusLine）。 */
export function WorkbenchTopBarRight({
  importInputRef,
  bridgeState,
  agentLocked,
  actionBusy,
  chatOpen,
  agentBusy,
  toggleKeyLabel,
  captureKeyLabel,
  onImportFile,
  onSaveCheckpoint,
  onExportVideo,
  onCapture,
  onToggleChat,
}: {
  importInputRef: RefObject<HTMLInputElement | null>;
  bridgeState: Live2dBridgeSnapshot;
  agentLocked: boolean;
  actionBusy: string;
  chatOpen: boolean;
  agentBusy: boolean;
  toggleKeyLabel: string;
  captureKeyLabel: string;
  onImportFile: (file: File) => void;
  onSaveCheckpoint: () => void;
  onExportVideo: (format?: Live2dVideoFormat) => void;
  onCapture: () => void;
  onToggleChat: () => void;
}) {
  const authSettings = useAuthSettings();
  const isDesktop = authSettings?.appMode === "desktop" || Boolean(getDesktopBridge());
  const macDesktop = isMacDesktop();
  const [videoMenuOpen, setVideoMenuOpen] = useState(false);
  const videoMenuRef = useRef<HTMLDivElement>(null);
  const writeDisabled = !bridgeState.hydrated || !bridgeState.lease.hasLease || agentLocked || actionBusy !== "";
  const videoDisabled = !bridgeState.hydrated || agentLocked || actionBusy !== "";

  useEffect(() => {
    if (!videoMenuOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (videoMenuRef.current && !videoMenuRef.current.contains(ev.target as Node)) {
        setVideoMenuOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setVideoMenuOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [videoMenuOpen]);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
      <input
        ref={importInputRef}
        type="file"
        accept=".cmo3,.psd,.png,.jpg,.jpeg,.webp"
        hidden
        onChange={(ev) => {
          const file = ev.target.files?.[0];
          ev.target.value = "";
          if (file) onImportFile(file);
        }}
      />
      <EditorTooltip
        title="导入工程"
        description={agentLocked ? "AI 修改期间已锁定导入。" : "导入 .cmo3 / .psd 工程，或 .png / .jpg / .webp 原画直接进入图层工作区。"}
      >
        <button
          type="button"
          className="l2d-btn l2d-btn-sm"
          disabled={writeDisabled}
          onClick={() => importInputRef.current?.click()}
        >
          <Upload size={12} /> {actionBusy === "import" ? "导入中…" : "导入"}
        </button>
      </EditorTooltip>

      <EditorTooltip
        title="保存检查点"
        shortcut={formatShortcut("Ctrl+S")}
        description={agentLocked ? "AI 修改期间已锁定保存。" : "立即持久化当前工程并写入可回退检查点。"}
      >
        <button
          type="button"
          className="l2d-btn l2d-btn-sm"
          disabled={writeDisabled}
          onClick={onSaveCheckpoint}
        >
          <BookmarkPlus size={12} /> {actionBusy === "save" ? "保存中" : "保存"}
        </button>
      </EditorTooltip>

      <div ref={videoMenuRef} style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
        <EditorTooltip
          title="录制并导出 WebM 透明预览"
          description={agentLocked ? "AI 修改期间已锁定录屏。" : "确定性离屏渲染当前动作并导出 VP9 Alpha 透明 WebM（浏览器可直接透明预览）；点击右侧箭头可切换 MOV (AE 透明母版) 或 MP4 (发人分享)。"}
        >
          <button
            type="button"
            data-testid="l2d-export-video-btn"
            className="l2d-btn l2d-btn-sm"
            style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}
            disabled={videoDisabled}
            onClick={() => {
              setVideoMenuOpen(false);
              onExportVideo("webm");
            }}
          >
            <Film size={12} /> {actionBusy === "video" ? "录制中…" : "录屏"}
          </button>
        </EditorTooltip>
        <EditorTooltip
          title="选择视频导出格式"
          description="切换导出 WebM 透明预览（VP9 Alpha）、MOV 透明母版（ProRes 4444，交 AE）或 MP4 通用分享（H.264，不透明）。"
        >
          <button
            type="button"
            data-testid="l2d-export-video-menu-btn"
            aria-label="选择视频导出格式"
            aria-haspopup="menu"
            aria-expanded={videoMenuOpen}
            className="l2d-btn l2d-btn-sm"
            style={{ borderTopLeftRadius: 0, borderBottomLeftRadius: 0, marginLeft: -1, padding: "0 4px" }}
            disabled={videoDisabled}
            onClick={() => setVideoMenuOpen((v) => !v)}
          >
            <ChevronDown size={11} />
          </button>
        </EditorTooltip>
        {videoMenuOpen && (
          <div
            role="menu"
            className="l2d-ai-drawer"
            style={{
              position: "absolute",
              top: 30,
              right: 0,
              zIndex: 80,
              width: 244,
              borderRadius: 10,
              border: "1px solid var(--border-strong)",
              background: "var(--panel)",
              padding: 4,
              boxShadow: "0 12px 32px rgba(15,23,42,0.14)",
            }}
          >
            <button
              type="button"
              role="menuitem"
              data-testid="l2d-export-video-webm"
              onClick={() => {
                setVideoMenuOpen(false);
                onExportVideo("webm");
              }}
              style={{
                width: "100%",
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-start",
                gap: 1,
                padding: "6px 8px",
                borderRadius: 6,
                border: "none",
                background: "transparent",
                color: "var(--text)",
                textAlign: "left",
                cursor: "pointer",
              }}
            >
              <span style={{ fontSize: 12, fontWeight: 500 }}>导出 WebM 透明预览（默认）</span>
              <span style={{ fontSize: 10, color: "var(--text-2)" }}>VP9 + Alpha · 体积小，浏览器直接透明预览</span>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="l2d-export-video-mov"
              onClick={() => {
                setVideoMenuOpen(false);
                onExportVideo("mov");
              }}
              style={{
                width: "100%",
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-start",
                gap: 1,
                padding: "6px 8px",
                borderRadius: 6,
                border: "none",
                background: "transparent",
                color: "var(--text)",
                textAlign: "left",
                cursor: "pointer",
              }}
            >
              <span style={{ fontSize: 12, fontWeight: 500 }}>导出 MOV 透明母版 (AE)</span>
              <span style={{ fontSize: 10, color: "var(--text-2)" }}>ProRes 4444 · 16-bit Alpha，交 AE / PR / 剪映</span>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="l2d-export-video-mp4"
              onClick={() => {
                setVideoMenuOpen(false);
                onExportVideo("mp4");
              }}
              style={{
                width: "100%",
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-start",
                gap: 1,
                padding: "6px 8px",
                borderRadius: 6,
                border: "none",
                background: "transparent",
                color: "var(--text)",
                textAlign: "left",
                cursor: "pointer",
              }}
            >
              <span style={{ fontSize: 12, fontWeight: 500 }}>导出 MP4 通用分享</span>
              <span style={{ fontSize: 10, color: "var(--text-2)" }}>H.264 · 不透明背景，发微信 / 飞书给别人看</span>
            </button>
          </div>
        )}
      </div>

      <EditorTooltip
        title="截屏与标注发给助手"
        shortcut={captureKeyLabel}
        description="截取当前画布与红线标注并附加到 AI 对话输入框。"
      >
        <button type="button" className="l2d-btn l2d-btn-sm" onClick={onCapture}>
          <Camera size={12} />
        </button>
      </EditorTooltip>

      <EditorTooltip
        title={chatOpen ? "收起智能助手" : "唤出智能助手"}
        shortcut={toggleKeyLabel}
        description="打开右侧 AI 建模助手抽屉，按意图协同调整网格、绑骨与动画。"
        status={agentBusy ? "状态：AI 正在处理中" : chatOpen ? "当前：已打开" : "当前：已收起"}
      >
        <button
          type="button"
          data-testid="l2d-agent-chat-toggle"
          aria-expanded={chatOpen}
          className={`l2d-btn l2d-btn-sm${chatOpen ? " is-active" : ""}`}
          onClick={onToggleChat}
        >
          <Sparkles size={12} color={agentBusy ? "var(--warn)" : "var(--primary)"} />
          <span>助手</span>
          <kbd style={{ padding: "0 4px", borderRadius: 3, border: "1px solid var(--border-strong)", background: "var(--panel)", color: "var(--text-2)", fontSize: 10 }}>
            {toggleKeyLabel}
          </kbd>
        </button>
      </EditorTooltip>

      {isDesktop && authSettings && (
        <EditorTooltip
          title="设置"
          shortcut={macDesktop ? "⌘," : "Ctrl+,"}
          description="打开桌面端应用设置、模型 Key 与更新检查。"
        >
          <button
            type="button"
            aria-label="设置"
            className="l2d-btn l2d-btn-sm l2d-btn-ghost"
            style={{ position: "relative" }}
            onClick={() => authSettings.openSettings()}
          >
            <Settings size={12} />
            {authSettings.hasUpdate && (
              <span
                aria-label="有可用更新"
                style={{
                  position: "absolute",
                  top: 2,
                  right: 2,
                  width: 6,
                  height: 6,
                  borderRadius: "9999px",
                  background: "var(--danger)",
                }}
              />
            )}
          </button>
        </EditorTooltip>
      )}
    </div>
  );
}

/** 顶部 StatusLine 左侧协作状态区：锁态/耗时/停止并接管/Turn 级回滚/只读接管与保存状态。 */
export function TopCollaborationStatus({
  bridgeState,
  agentLocked,
  externalBusy,
  lockPhase,
  elapsedSec,
  canStop,
  turnRollbackSteps,
  onStopAndTakeover,
  onUndoAiTurn,
  onTakeoverLease,
}: {
  bridgeState: Live2dBridgeSnapshot;
  agentLocked: boolean;
  externalBusy: boolean;
  lockPhase: string;
  elapsedSec: number;
  canStop: boolean;
  turnRollbackSteps: number;
  onStopAndTakeover: () => void;
  onUndoAiTurn: () => void;
  onTakeoverLease: () => void;
}) {
  if (!bridgeState.lease.hasLease) {
    return (
      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <span className="l2d-chip is-error" data-testid="l2d-readonly-lease-badge" style={{ gap: 4, fontSize: 10 }}>
          <ShieldAlert size={11} />
          只读租约
        </span>
        <button type="button" className="l2d-btn l2d-btn-sm l2d-btn-danger" style={{ height: 20, fontSize: 10 }} onClick={onTakeoverLease}>
          接管编辑权
        </button>
      </div>
    );
  }

  if (agentLocked) {
    const label = externalBusy ? "外部 MCP 修改中" : "AI 修改中";
    return (
      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <span className="l2d-chip is-warn" data-testid="l2d-agent-write-lock-badge" style={{ gap: 4, fontSize: 10 }}>
          <Sparkles size={11} />
          <span>{lockPhase ? `${label} · ${lockPhase}` : label}</span>
          {elapsedSec > 0 && <span className="l2d-mono">· {elapsedSec}s</span>}
        </span>
        {canStop && (
          <button
            type="button"
            data-testid="l2d-stop-takeover-btn"
            className="l2d-btn l2d-btn-sm l2d-btn-danger"
            style={{ height: 20, fontSize: 10, padding: "0 6px" }}
            title="中止当前 AI 修改并解锁编辑 (Shift+Esc)"
            onClick={onStopAndTakeover}
          >
            <Square size={9} fill="currentColor" />
            停止并接管
          </button>
        )}
      </div>
    );
  }

  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
      <span className="l2d-chip is-ok" title={`工程版本 ${docStore.revision}`} style={{ gap: 4, fontSize: 10 }}>
        <Lock size={10} />
        {bridgeState.saving ? "保存中" : bridgeState.dirty ? "待保存" : "可编辑"}
      </span>
      {turnRollbackSteps > 0 && (
        <button
          type="button"
          data-testid="l2d-undo-ai-turn-btn"
          className="l2d-btn l2d-btn-sm"
          style={{ height: 20, fontSize: 10, padding: "0 6px" }}
          title="将本轮 AI 提交的所有修改一次性撤销回加锁前状态"
          onClick={onUndoAiTurn}
        >
          <Undo2 size={10} />
          撤销本轮 AI 修改 ({turnRollbackSteps} 步)
        </button>
      )}
    </div>
  );
}

/** 显式汇报 Cubism 5.3 编译导出结果：版本魔数、下载链接与全部 losses。 */
export function ExportSummaryBanner({
  report,
  macDesktop = false,
  onClose,
}: {
  report: ExportCubism53Response;
  macDesktop?: boolean;
  onClose: () => void;
}) {
  return (
    <div
      role="status"
      data-testid="l2d-export-summary-banner"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 4,
        // 该横幅位于顶栏之上，macOS hiddenInset 下须避开左上角交通灯区域。
        padding: macDesktop ? "10px 12px 10px 84px" : "8px 12px",
        fontSize: 11,
        borderBottom: "1px solid var(--primary)",
        background: "var(--primary-soft)",
        color: "var(--primary-ink)",
        flexShrink: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Download size={13} color="var(--primary)" />
        <strong>导出成功：{report.runtime}</strong>
        <span className="l2d-mono" style={{ color: "var(--text-2)" }}>
          CMO3 {report.cmo3FileFormatVersion ?? "—"} · MOC3 v{report.moc3Version ?? "—"} · {report.files.length} 个文件
        </span>
        <a href={report.downloadUrl} download={report.filename} style={{ color: "var(--primary)", textDecoration: "underline", marginLeft: 8 }}>
          下载 {report.filename}
        </a>
        <button type="button" className="l2d-btn l2d-btn-sm l2d-btn-ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
          <X size={12} />
        </button>
      </div>
      {report.losses.length > 0 && (
        <div style={{ color: "var(--warn)", fontSize: 10 }}>
          损耗报告（{report.losses.length} 条）：
          {report.losses.map((l, idx) => (
            <div key={idx}>• {formatLossItem(l)}</div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 展示正在后台执行的离屏 WebM 透明 / MOV 透明母版 / MP4 视频导出实时进度、剩余时间估算与一键取消入口。 */
export function VideoRenderProgressBanner({
  job,
  macDesktop = false,
  onCancel,
}: {
  job: {
    jobId: string;
    format?: Live2dVideoFormat;
    motion: string;
    phase: string;
    renderedFrames: number;
    totalFrames: number;
    progressPct: number;
    estimatedRemainingMs: number | null;
  };
  macDesktop?: boolean;
  onCancel: (jobId: string) => void;
}) {
  const formatPrefix = job.format === "webm" ? "WebM 透明 · " : job.format === "mov" ? "MOV 透明 · " : "MP4 · ";
  const phaseLabel =
    job.phase === "warming_physics"
      ? "物理预热中"
      : job.phase === "uploading"
        ? "分块上传中"
        : job.phase === "transcoding"
          ? "FFmpeg 转码中"
          : job.phase === "queued"
            ? "准备中"
            : "离屏渲染中";
  const etaText =
    job.estimatedRemainingMs !== null && job.estimatedRemainingMs > 0
      ? ` · 约剩 ${Math.max(1, Math.ceil(job.estimatedRemainingMs / 1000))}s`
      : "";
  return (
    <div
      role="status"
      data-testid="l2d-video-progress-banner"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        padding: macDesktop ? "9px 12px 9px 84px" : "7px 12px",
        fontSize: 11,
        borderBottom: "1px solid var(--border-strong)",
        background: "var(--panel-2)",
        color: "var(--text)",
        flexShrink: 0,
      }}
    >
      <Film size={13} color="var(--primary)" />
      <strong>{formatPrefix}{phaseLabel}</strong>
      <span className="l2d-mono" style={{ color: "var(--text-2)" }}>
        {job.motion} · {job.renderedFrames}/{job.totalFrames} 帧 ({job.progressPct}%){etaText}
      </span>
      <div
        style={{
          flex: "0 1 160px",
          height: 6,
          borderRadius: 999,
          overflow: "hidden",
          background: "var(--border)",
        }}
      >
        <div
          style={{
            width: `${Math.max(0, Math.min(100, job.progressPct))}%`,
            height: "100%",
            background: "var(--primary)",
            transition: "width 180ms ease-out",
          }}
        />
      </div>
      <button
        type="button"
        data-testid="l2d-video-progress-cancel"
        className="l2d-btn l2d-btn-sm l2d-btn-ghost"
        style={{ marginLeft: "auto", color: "var(--danger)" }}
        onClick={() => onCancel(job.jobId)}
      >
        取消
      </button>
    </div>
  );
}

/** 展示最近导出的 WebM 透明预览 / MOV 透明母版 / MP4 分享视频摘要、棋盘格内联预览与重下链接。 */
export function VideoExportBanner({
  report,
  macDesktop = false,
  onClose,
}: {
  report: ExportVideoResponse;
  macDesktop?: boolean;
  onClose: () => void;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const totalBytes = report.files[0]?.bytes ?? 0;
  const sizeText = totalBytes > 0 ? ` · ${(totalBytes / (1024 * 1024)).toFixed(2)} MB` : "";
  const titleLabel =
    report.target === "webm"
      ? "WebM 透明视频已导出"
      : report.target === "mov"
        ? "MOV 透明母版已导出"
        : "MP4 分享视频已导出";
  const canInlinePreview = report.target === "webm" || report.target === "mp4";
  return (
    <div
      role="status"
      data-testid="l2d-video-export-banner"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: macDesktop ? "10px 12px 10px 84px" : "8px 12px",
        fontSize: 11,
        borderBottom: "1px solid var(--primary)",
        background: "var(--primary-soft)",
        color: "var(--primary-ink)",
        flexShrink: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Film size={13} color="var(--primary)" />
        <strong>{titleLabel}</strong>
        <span className="l2d-mono" style={{ color: "var(--text-2)" }}>
          {report.motion}
          {sizeText}
        </span>
        {canInlinePreview && (
          <button
            type="button"
            data-testid="l2d-video-banner-preview"
            className="l2d-btn l2d-btn-sm"
            onClick={() => setPreviewOpen((v) => !v)}
          >
            <Play size={11} /> {previewOpen ? "收起预览" : "预览"}
          </button>
        )}
        <a
          href={report.downloadUrl}
          download={report.fileName}
          style={{ color: "var(--primary)", textDecoration: "underline", marginLeft: 8 }}
        >
          下载 {report.fileName}
        </a>
        <button
          type="button"
          data-testid="l2d-video-banner-close"
          aria-label="关闭导出提示"
          className="l2d-btn l2d-btn-sm l2d-btn-ghost"
          style={{ marginLeft: "auto" }}
          onClick={onClose}
        >
          <X size={12} />
        </button>
      </div>
      {previewOpen && canInlinePreview && (
        <div
          className={report.target === "webm" ? "checker-image" : undefined}
          style={{
            display: "inline-flex",
            alignSelf: "flex-start",
            borderRadius: 10,
            border: "1px solid var(--border-strong)",
            overflow: "hidden",
            background: report.target === "webm" ? undefined : "#0f172a",
          }}
        >
          <video
            data-testid="l2d-video-banner-player"
            controls
            autoPlay
            loop
            muted
            playsInline
            src={report.downloadUrl}
            style={{ display: "block", maxHeight: 220, maxWidth: "100%" }}
          />
        </div>
      )}
    </div>
  );
}

/** 图层拆修与补底阶段视图：采用 Photoshop 风格三栏布局（左竖排工具栏 | 中央画布+浮动选区条 | 右图层栈与折叠抽屉）。 */
export function DecomposeViewPane({
  ctrl,
  actionBusy,
  agentLocked,
  sourceLinked,
  psdRevision,
  onBackToEditor,
  onSyncPsd,
  onMigrateSourceLayers,
  onAttach,
}: {
  ctrl: DecomposeController;
  actionBusy: string;
  agentLocked: boolean;
  sourceLinked?: boolean;
  psdRevision?: string;
  onBackToEditor: () => void;
  onSyncPsd: () => void;
  onMigrateSourceLayers?: () => void;
  onAttach: (v: Attachment) => void;
}) {
  return (
    <LayerPsWorkspace
      ctrl={ctrl}
      actionBusy={actionBusy}
      agentLocked={agentLocked}
      topFlush
      sourceLinked={sourceLinked}
      psdRevision={psdRevision}
      onBackToEditor={onBackToEditor}
      onSyncPsd={onSyncPsd}
      onMigrateSourceLayers={onMigrateSourceLayers}
      onAttach={onAttach}
    />
  );
}

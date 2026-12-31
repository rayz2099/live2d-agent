/**
 * Photoshop 风格右侧紧凑图层面板（默认 256px，支持拖拽调宽 220–380px 与折叠隐藏）：
 * 聚焦实时缩略图图层栈、混合模式/不透明度、修订撤销重做与 Z 序调整；
 * 将 AI 自动拆层、质量检查与高级变体表单折叠进底部抽屉。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eye,
  EyeOff,
  Layers,
  PanelRightClose,
  Redo2,
  RefreshCw,
  ScanEye,
  Scissors,
  Sparkles,
  Trash2,
  Undo2,
} from "lucide-react";
import type { Attachment } from "./chat";
import { DecomposeAcceleratorPane } from "./decompose-accelerator-pane";
import { DecomposePipelinePane } from "./decompose-pipeline-pane";
import { decomposeLayerTrimmedImageUrl, type DecomposeLayerItem } from "./decompose-api";
import { resolveRevisionHistoryTargets, type DecomposeController } from "./decompose-controller";
import { flattenLayersTopFirst } from "./decompose-stage-helpers";
import { DecomposePanel } from "./decompose-panel";
import {
  DecomposePoseStressCard,
  DecomposePreflightCard,
  DecomposeRsiCard,
} from "./decompose-review";
import {
  LayerContextMenuOverlay,
  LayerCopyNoticePill,
  shouldAllowNativeContextMenu,
  useLayerCopyNotice,
  type LayerContextMenuItem,
  type LayerContextMenuState,
} from "./layer-context-menu";
import {
  clampLayersWidth,
  computeShowAllLayerOps,
  computeSoloLayerOps,
  formatPsKey,
} from "./layer-ps-hotkeys";

const BLEND_MODES = [
  ["normal", "正常"],
  ["multiply", "正片叠底"],
  ["screen", "滤色"],
  ["overlay", "叠加"],
  ["darken", "变暗"],
  ["lighten", "变亮"],
] as const;

function Drawer({
  title,
  badge,
  defaultOpen = false,
  children,
}: {
  title: string;
  badge?: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border-t border-border">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-1.5 bg-surface px-2 py-1.5 text-left text-[10px] font-medium text-foreground hover:bg-secondary"
      >
        <span className="inline-flex items-center gap-1">
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          {title}
        </span>
        {badge && (
          <span className="rounded border border-border bg-background px-1 py-0.5 font-mono text-[9px] text-muted">
            {badge}
          </span>
        )}
      </button>
      {open && <div className="bg-background p-1.5">{children}</div>}
    </div>
  );
}

export function LayerPsPanel({
  ctrl,
  actionBusy,
  agentLocked,
  readOnly = false,
  macTopFlush = false,
  hasLocalPreview = false,
  onResetLocalPreview,
  onToggleEditMode,
  onToggleLayerVisibility,
  sourceLinked,
  psdRevision,
  width = 260,
  onResizeWidth,
  onCollapse,
  onSoloLayer,
  onShowAllLayers,
  onSyncPsd,
  onMigrateSourceLayers,
  onAttach,
}: {
  ctrl: DecomposeController;
  actionBusy: string;
  agentLocked: boolean;
  readOnly?: boolean;
  /** macOS hiddenInset 贴顶时仅在首行标题条支持拖拽窗口，避免下延覆盖 AI 抽屉顶栏。 */
  macTopFlush?: boolean;
  hasLocalPreview?: boolean;
  onResetLocalPreview?(): void;
  onToggleEditMode?(): void;
  onToggleLayerVisibility?(lyid: number): void;
  sourceLinked?: boolean;
  psdRevision?: string;
  width?: number;
  onResizeWidth?(next: number): void;
  onCollapse?(): void;
  onSoloLayer?(lyid: number): void | Promise<void>;
  onShowAllLayers?(): void | Promise<void>;
  onSyncPsd?: () => void;
  onMigrateSourceLayers?: () => void;
  onAttach: (v: Attachment) => void;
}) {
  const [search, setSearch] = useState("");
  const [renamingLyid, setRenamingLyid] = useState<number | null>(null);
  const [renameText, setRenameText] = useState("");
  const [draftOpacity, setDraftOpacity] = useState<number | null>(null);
  const [contextMenu, setContextMenu] = useState<LayerContextMenuState | null>(null);
  const localSoloSnapRef = useRef<Record<number, boolean> | null>(null);
  const draggingOpacityRef = useRef(false);
  const { notice: copyNotice, copyLayerName } = useLayerCopyNotice();
  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  const state = ctrl.state;
  const allLayers = useMemo(() => flattenLayersTopFirst(state?.layers ?? []), [state?.layers]);
  const layers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? allLayers.filter((f) => f.item.name.toLowerCase().includes(q) || String(f.item.lyid).includes(q)) : allLayers;
  }, [allLayers, search]);
  const hiddenCount = useMemo(() => allLayers.filter((f) => f.item.hidden).length, [allLayers]);

  const handleSolo = (lyid: number) => {
    if (onSoloLayer) {
      void onSoloLayer(lyid);
      return;
    }
    const plan = computeSoloLayerOps(allLayers, lyid, localSoloSnapRef.current);
    localSoloSnapRef.current = plan.nextSnapshot;
    if (plan.ops.length > 0) void ctrl.applyOp(plan.ops, plan.summary);
  };

  const handleShowAll = () => {
    if (onShowAllLayers) {
      void onShowAllLayers();
      return;
    }
    const ops = computeShowAllLayerOps(allLayers);
    localSoloSnapRef.current = null;
    if (ops.length > 0) void ctrl.applyOp(ops, "显示全部图层");
  };

  const selectedLayer = useMemo(
    () => allLayers.find((f) => f.item.lyid === ctrl.selectedLyid)?.item ?? null,
    [allLayers, ctrl.selectedLyid],
  );

  const revisions = state?.revisions ?? [];
  const headRevId = state?.headRevId ?? null;
  const isViewingHistory = Boolean(
    (ctrl.viewedRevId && state?.revId === ctrl.viewedRevId) ||
    (headRevId && state?.revId && state.revId !== headRevId),
  );
  const { undoRevId, redoRevId } = useMemo(
    () => resolveRevisionHistoryTargets(revisions, state?.revId ?? null, ctrl.redoRevStack ?? []),
    [revisions, state?.revId, ctrl.redoRevStack],
  );
  const hasUndoStroke = ctrl.maskStrokes.length > 0;
  const hasRedoStroke = (ctrl.redoMaskStrokes?.length ?? 0) > 0 && Boolean(ctrl.redoMaskStroke);
  const canUndoAction = hasUndoStroke || Boolean(undoRevId);
  const canRedoAction = hasRedoStroke || Boolean(redoRevId);

  const writeDisabled = readOnly || agentLocked || ctrl.busy || isViewingHistory;
  const viewDisabled = !readOnly && (agentLocked || ctrl.busy);
  const exportDisabled = agentLocked || ctrl.busy;
  const writeDisabledReason = agentLocked
    ? "AI 运行期间已锁定"
    : readOnly
      ? "切换到顶部「编辑」模式后可修改"
      : isViewingHistory
        ? "正在只读预览历史修订，切回最新修订后可修改"
        : ctrl.busy
          ? "操作处理中"
          : undefined;
  const propsDisabledReason = writeDisabledReason ?? (!selectedLayer ? "请先选择一个图层" : undefined);

  // 切换选中层、修订或写锁态变化时清空拖拽中的临时不透明度草稿。
  useEffect(() => {
    draggingOpacityRef.current = false;
    setDraftOpacity(null);
  }, [selectedLayer?.lyid, selectedLayer?.opacity, state?.revId, writeDisabled]);

  const commitOpacity = useCallback(
    (lyid: number, pct: number) => {
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      void ctrl.applyOp(
        [{ op: "set_layer_props", lyid, opacity: clamped / 100 }],
        `调整不透明度 #${lyid}`,
      );
    },
    [ctrl],
  );

  // 锁态或修订切换后立即收起旧菜单，避免菜单项闭包持有过期写权限或旧节点状态。
  useEffect(() => {
    setContextMenu(null);
  }, [readOnly, agentLocked, state?.revId]);

  const openLayerContextMenu = (e: ReactMouseEvent<HTMLLIElement>, item: DecomposeLayerItem) => {
    if (shouldAllowNativeContextMenu(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    ctrl.setSelectedLyid(item.lyid);
    const items: LayerContextMenuItem[] = [
      {
        id: "copy-layer-name",
        label: "复制图层名",
        icon: <Copy size={12} />,
        onSelect: () => void copyLayerName(item.name),
      },
      { id: "sep-view", kind: "separator" },
      {
        id: "toggle-visible",
        label: item.hidden ? "显示图层" : "隐藏图层",
        shortcut: formatPsKey("Ctrl+,"),
        icon: item.hidden ? <Eye size={12} /> : <EyeOff size={12} />,
        disabled: viewDisabled,
        disabledReason: agentLocked ? "AI 运行期间已锁定" : ctrl.busy ? "操作处理中" : undefined,
        onSelect: () => {
          if (onToggleLayerVisibility) {
            onToggleLayerVisibility(item.lyid);
            return;
          }
          void ctrl.applyOp(
            [{ op: "set_layer_props", lyid: item.lyid, hidden: !item.hidden }],
            item.hidden ? `显示 #${item.lyid}` : `隐藏 #${item.lyid}`,
          );
        },
      },
      {
        id: "solo-layer",
        label: "仅查看此层",
        shortcut: formatPsKey("Alt+,"),
        icon: <ScanEye size={12} />,
        disabled: viewDisabled,
        disabledReason: agentLocked ? "AI 运行期间已锁定" : ctrl.busy ? "操作处理中" : undefined,
        onSelect: () => handleSolo(item.lyid),
      },
    ];
    if (item.kind === "layer") {
      items.push({
        id: "inspect-single",
        label: "单层检视",
        shortcut: "\\",
        onSelect: () => {
          ctrl.setSelectedLyid(item.lyid);
          ctrl.setPreviewCandidate(null);
          ctrl.setStageMode("layer");
        },
      });
    }
    items.push(
      { id: "sep-edit", kind: "separator" },
      {
        id: "rename-layer",
        label: "重命名",
        disabled: writeDisabled,
        disabledReason: writeDisabledReason,
        onSelect: () => {
          if (writeDisabled) return;
          setRenamingLyid(item.lyid);
          setRenameText(item.name);
        },
      },
      {
        id: "delete-layer",
        label: "删除图层",
        danger: true,
        icon: <Trash2 size={12} />,
        disabled: writeDisabled,
        disabledReason: writeDisabledReason,
        onSelect: () => {
          if (writeDisabled) return;
          void ctrl.applyOp([{ op: "delete_nodes", lyids: [item.lyid] }], `删除 #${item.lyid}`);
        },
      },
    );
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };
  const hasAccelerators = (ctrl.state?.accelerators.length ?? 0) > 0;
  const bananaConfigured = ctrl.state?.imageProvider?.api === "gemini-interactions";
  const mingOnline = ctrl.acceleratorsHealth.some(
    (h) => h.reachable && (h.engines?.some((e) => e.id === "ming-image" && e.available) || h.name.toLowerCase().includes("ming")),
  );

  const handleQuickMingImage = async () => {
    const hit = ctrl.acceleratorsHealth.find(
      (h) => h.reachable && h.engines?.some((e) => e.id === "ming-image" && e.available),
    );
    const accName = hit?.name ?? ctrl.acceleratorsHealth.find((h) => h.reachable)?.name;
    if (!accName) {
      await ctrl.refreshAcceleratorsHealth();
      return;
    }
    const eng = hit?.engines?.find((e) => e.id === "ming-image");
    const resolution = eng?.defaultResolution ?? 512;
    await ctrl.startAccelerateJob({
      acceleratorName: accName,
      engine: "ming-image",
      preserveSourcePixels: true,
      preserveSourceAlpha: true,
      autoOrderLayers: true,
      options: { resolution, num_layers: 6, dit_quant: "int8", reuse_embeds: true },
    });
  };

  const handleMoveOrder = async (lyid: number, delta: -1 | 1) => {
    const leaves = layers.filter((f) => f.item.kind === "layer");
    const pos = leaves.findIndex((f) => f.item.lyid === lyid);
    if (pos < 0) return;
    const targetPos = pos + delta;
    if (targetPos < 0 || targetPos >= leaves.length) return;
    // psd-doc move_nodes index 0 为底层，面板展示为顶层在前，故按倒序下标换算。
    const revIndex = leaves.length - 1 - targetPos;
    await ctrl.applyOp(
      [{ op: "move_nodes", lyids: [lyid], targetGroupLyid: null, index: revIndex }],
      delta < 0 ? `上移图层 #${lyid}` : `下移图层 #${lyid}`,
    );
  };

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!onResizeWidth) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: PointerEvent) => {
      onResizeWidth(clampLayersWidth(startW - (ev.clientX - startX)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <aside
      aria-label="Photoshop 风格图层面板"
      data-testid="ps-layers-panel"
      style={{ width: clampLayersWidth(width) }}
      className="relative flex shrink-0 flex-col overflow-hidden border-l border-border-strong bg-panel text-foreground"
    >
      {onResizeWidth && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整图层面板宽度"
          onPointerDown={startResize}
          className="absolute inset-y-0 left-0 z-20 w-1 cursor-col-resize touch-none hover:bg-primary/40"
        />
      )}

      {/* 顶栏：仅首行 40px 承接 macOS 拖动带，导航统一收口至左侧顶栏 */}
      <div className="border-b border-border bg-background">
        <div className={`flex items-center justify-between gap-1.5 px-2 ${macTopFlush ? "desktop-titlebar-drag h-10" : "py-1.5"}`}>
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold whitespace-nowrap">
            <Layers size={15} className="text-primary" /> 图层
            <span className="font-mono text-[9px] font-normal text-muted">({layers.length})</span>
          </span>
          <div className="flex shrink-0 flex-nowrap items-center gap-0.5">
            <button
              type="button"
              disabled={writeDisabled || !canUndoAction}
              title={
                writeDisabledReason
                  ?? (hasUndoStroke
                    ? `撤销上一笔选区 (${formatPsKey("Ctrl+Z")})`
                    : undoRevId
                      ? `撤销至 ${undoRevId} (${formatPsKey("Ctrl+Z")})`
                      : "当前已是初始修订")
              }
              aria-label="撤销修订"
              onClick={() => {
                if (hasUndoStroke) {
                  ctrl.undoMaskStroke();
                  return;
                }
                if (!undoRevId) return;
                if (ctrl.undoRevision) void ctrl.undoRevision();
                else void ctrl.checkout(undoRevId);
              }}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-slate-600 transition-colors hover:bg-secondary hover:text-slate-900 disabled:opacity-35"
            >
              <Undo2 size={15} />
            </button>
            <button
              type="button"
              disabled={writeDisabled || !canRedoAction}
              title={
                writeDisabledReason
                  ?? (hasRedoStroke
                    ? `重做上一笔选区 (${formatPsKey("Ctrl+Shift+Z")})`
                    : redoRevId
                      ? `重做至 ${redoRevId} (${formatPsKey("Ctrl+Shift+Z")})`
                      : "没有可重做的修订")
              }
              aria-label="重做修订"
              onClick={() => {
                if (hasRedoStroke && ctrl.redoMaskStroke) {
                  ctrl.redoMaskStroke();
                  return;
                }
                if (!redoRevId) return;
                if (ctrl.redoRevision) void ctrl.redoRevision();
                else void ctrl.checkout(redoRevId);
              }}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-slate-600 transition-colors hover:bg-secondary hover:text-slate-900 disabled:opacity-35"
            >
              <Redo2 size={15} />
            </button>
            <button
              type="button"
              disabled={exportDisabled || !state?.initialized}
              title="导出分层 PSD"
              aria-label="下载 PSD"
              onClick={() => ctrl.downloadPsd()}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-slate-600 transition-colors hover:bg-secondary hover:text-slate-900 disabled:opacity-35"
            >
              <Download size={15} />
            </button>
            {onCollapse && (
              <button
                type="button"
                aria-label="隐藏图层面板"
                title={`隐藏图层面板 (${formatPsKey("Shift+Tab")} / F7)`}
                onClick={onCollapse}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-secondary hover:text-slate-900"
              >
                <PanelRightClose size={16} />
              </button>
            )}
          </div>
        </div>

        <div className="flex w-full min-w-0 items-center gap-1.5 overflow-hidden px-2 pb-1.5">
          {revisions.length > 0 && (
            <select
              aria-label="切换修订版本"
              title={
                isViewingHistory
                  ? `正在只读预览历史修订 ${state?.revId ?? ""}（切换至最新修订 ${headRevId ?? ""} 恢复自动跟随）`
                  : `${revisions.find((r) => r.revId === state?.revId)?.summary ?? state?.revId ?? "切换修订版本"}（可自由切换只读查看历史修订）`
              }
              value={state?.revId ?? ""}
              onChange={(e) => e.target.value && void ctrl.inspectRevision(e.target.value)}
              className="h-6 min-w-0 flex-1 rounded border border-border bg-surface px-1.5 font-mono text-[10px] text-foreground"
            >
              {revisions.map((r) => (
                <option key={r.revId} value={r.revId}>
                  {r.revId} · {r.summary}
                </option>
              ))}
            </select>
          )}
          {isViewingHistory && (
            <button
              type="button"
              data-testid="ps-back-to-head-rev"
              title={headRevId ? `返回最新修订 ${headRevId} 并恢复自动跟随` : "返回最新修订"}
              onClick={() => void ctrl.inspectRevision(null)}
              className="inline-flex h-5 shrink-0 items-center rounded border border-primary bg-primary-soft px-1.5 text-[9px] font-medium text-primary-ink hover:opacity-90"
            >
              最新
            </button>
          )}
          {readOnly ? (
            <>
              {hasLocalPreview && onResetLocalPreview && (
                <button
                  type="button"
                  data-testid="ps-reset-local-preview"
                  title="恢复与当前修订一致的原始图层显隐"
                  onClick={onResetLocalPreview}
                  className="inline-flex h-5 shrink-0 items-center rounded border border-border bg-surface px-1.5 text-[9px] text-foreground hover:bg-secondary"
                >
                  重置预览
                </button>
              )}
              <button
                type="button"
                data-testid="ps-panel-mode-pill"
                title="当前为只读模式（点击切换至编辑模式以修改并同步 Live2D 建模）"
                disabled={agentLocked}
                onClick={onToggleEditMode}
                className="shrink-0 rounded-full border border-border bg-surface px-1.5 py-0.5 font-mono text-[9px] text-muted hover:border-primary hover:text-primary-ink disabled:opacity-50"
              >
                只读
              </button>
            </>
          ) : sourceLinked ? (
            <span
              title="已与建模/动画共享 psd-doc 单一数据源，修图自动毫秒级热刷"
              className="shrink-0 rounded-full border border-border bg-primary-soft px-1.5 py-0.5 font-mono text-[9px] text-primary-ink"
            >
              直连{psdRevision ? ` · ${psdRevision}` : ""}
            </span>
          ) : onMigrateSourceLayers ? (
            <button
              type="button"
              disabled={writeDisabled || actionBusy !== ""}
              onClick={onMigrateSourceLayers}
              className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded border border-primary bg-primary px-1.5 text-[9px] text-white disabled:opacity-50"
            >
              <RefreshCw size={9} /> 切回单源
            </button>
          ) : onSyncPsd ? (
            <button
              type="button"
              disabled={writeDisabled || actionBusy !== ""}
              onClick={onSyncPsd}
              className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded border border-primary bg-primary px-1.5 text-[9px] text-white disabled:opacity-50"
            >
              <RefreshCw size={9} /> 同步
            </button>
          ) : null}
        </div>
      </div>

      {agentLocked && (
        <div className="border-b border-border bg-warning-soft px-2 py-1 text-[10px] text-warning">
          AI 正在运行：当前为只读预览（可查看/独显图层或返回建模），编辑写入已锁定。
        </div>
      )}

      {/* 混合模式 + 不透明度属性条：增加左右内边距与间距，避免在默认宽度下贴边紧绷 */}
      <div className="flex items-center gap-2 border-b border-border bg-surface px-2.5 py-1.5 text-[10px]">
        <select
          aria-label="图层混合模式"
          title={propsDisabledReason ?? "调整当前选中图层的混合模式"}
          disabled={writeDisabled || !selectedLayer}
          value={selectedLayer?.blendMode ?? "normal"}
          onChange={(e) =>
            selectedLayer &&
            void ctrl.applyOp([{ op: "set_layer_props", lyid: selectedLayer.lyid, blendMode: e.target.value as never }], `混合模式 ${e.target.value}`)
          }
          className="h-6 w-[74px] shrink-0 rounded border border-border bg-background px-1.5 text-[10px] disabled:cursor-not-allowed disabled:opacity-45"
        >
          {BLEND_MODES.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <label
          title={propsDisabledReason ?? "拖动调整当前选中图层的不透明度"}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-[10px] text-muted"
        >
          <span className="shrink-0 whitespace-nowrap">不透明</span>
          <input
            type="range"
            aria-label="图层不透明度"
            title={propsDisabledReason ?? "拖动调整当前选中图层的不透明度"}
            min={0}
            max={100}
            disabled={writeDisabled || !selectedLayer}
            value={draftOpacity ?? Math.round((selectedLayer?.opacity ?? 1) * 100)}
            onPointerDown={() => {
              draggingOpacityRef.current = true;
            }}
            onChange={(e) => {
              const pct = Number(e.target.value);
              setDraftOpacity(pct);
              if (!draggingOpacityRef.current && selectedLayer) {
                commitOpacity(selectedLayer.lyid, pct);
              }
            }}
            onPointerUp={() => {
              if (!draggingOpacityRef.current) return;
              draggingOpacityRef.current = false;
              if (selectedLayer && draftOpacity !== null) {
                commitOpacity(selectedLayer.lyid, draftOpacity);
              }
            }}
            onPointerCancel={() => {
              draggingOpacityRef.current = false;
              setDraftOpacity(null);
            }}
            className="w-full min-w-[48px] flex-1 accent-primary disabled:cursor-not-allowed"
          />
          <span className="w-8 shrink-0 text-right font-mono tabular-nums text-foreground">
            {draftOpacity ?? Math.round((selectedLayer?.opacity ?? 1) * 100)}%
          </span>
        </label>
      </div>

      {/* 搜索过滤 + 仅看当前层 / 显示全部 */}
      <div className="flex items-center gap-1.5 border-b border-border bg-background px-2.5 py-1.5">
        <input
          type="search"
          aria-label="筛选图层"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索图层名 / #lyid..."
          className="h-7 min-w-0 flex-1 rounded-md border border-border bg-surface px-2 text-[10px] text-foreground placeholder:text-subtle"
        />
        <button
          type="button"
          aria-label="仅查看当前选中层"
          title={`仅查看当前选中层 / 取消独显 (${formatPsKey("Alt+,")})`}
          disabled={viewDisabled || !selectedLayer}
          onClick={() => selectedLayer && handleSolo(selectedLayer.lyid)}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-slate-600 transition-colors hover:bg-secondary hover:text-slate-900 disabled:opacity-40"
        >
          <ScanEye size={15} />
        </button>
        <button
          type="button"
          aria-label="显示全部图层"
          title={`显示全部隐藏图层 (${hiddenCount} 层已隐藏 · ${formatPsKey("Ctrl+Shift+,")})`}
          disabled={viewDisabled || hiddenCount === 0}
          onClick={handleShowAll}
          className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors disabled:opacity-40 ${
            hiddenCount > 0
              ? "border-primary bg-primary-soft text-primary-ink hover:opacity-90"
              : "border-border bg-surface text-slate-600 hover:bg-secondary hover:text-slate-900"
          }`}
        >
          <Eye size={15} />
        </button>
      </div>

      {/* 紧凑 Photoshop 风格图层列表（清零 ul 默认左缩进与边距） */}
      <div className="min-h-0 flex-1 overflow-auto p-1">
        {layers.length === 0 ? (
          <div className="px-2 py-6 text-center text-[10px] text-muted">
            {state?.initialized ? "未匹配到图层" : "尚未导入原画素材，请在下方展开「高级 / 变体」上传 PNG/PSD"}
          </div>
        ) : (
          <ul className="m-0 grid list-none gap-0.5 p-0">
            {layers.map(({ item, depth }) => {
              const selected = item.lyid === ctrl.selectedLyid;
              const isLeaf = item.kind === "layer";
              const thumbUrl =
                isLeaf && ctrl.sessionId
                  ? (item.blobUrl ?? decomposeLayerTrimmedImageUrl(ctrl.sessionId, item.lyid, state?.revId))
                  : null;
              const rowTooltip = readOnly
                ? `${item.name} (#${item.lyid}${item.width && item.height ? ` · ${item.width}×${item.height}` : ""}) — 只读预览`
                : `${item.name} (#${item.lyid}${item.width && item.height ? ` · ${item.width}×${item.height}` : ""}) — 双击重命名`;
              return (
                <li
                  key={item.lyid}
                  onMouseEnter={() => ctrl.setHoveredLyid(item.lyid)}
                  onMouseLeave={() => ctrl.setHoveredLyid(null)}
                  onClick={() => ctrl.setSelectedLyid(item.lyid)}
                  onContextMenu={(e) => openLayerContextMenu(e, item)}
                  style={{ paddingLeft: `${4 + depth * 10}px` }}
                  className={`group flex h-[26px] cursor-pointer items-center gap-1.5 rounded border pr-1 text-[11px] transition-colors ${
                    selected
                      ? "border-primary bg-primary-soft/80 text-primary-ink"
                      : "border-transparent bg-surface/60 text-foreground hover:border-border hover:bg-secondary"
                  }`}
                >
                  <button
                    type="button"
                    aria-label={item.hidden ? `显示 ${item.name}` : `隐藏 ${item.name}`}
                    title={`点击隐藏/显示 (${formatPsKey("Ctrl+,")}) · Alt+点击仅查看此层 (${formatPsKey("Alt+,")})`}
                    disabled={viewDisabled}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (e.altKey) {
                        handleSolo(item.lyid);
                        return;
                      }
                      if (onToggleLayerVisibility) {
                        onToggleLayerVisibility(item.lyid);
                        return;
                      }
                      void ctrl.applyOp([{ op: "set_layer_props", lyid: item.lyid, hidden: !item.hidden }], item.hidden ? `显示 #${item.lyid}` : `隐藏 #${item.lyid}`);
                    }}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded border-0 bg-transparent p-0 text-slate-600 hover:text-slate-900 disabled:opacity-35"
                  >
                    {item.hidden ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>

                  {thumbUrl ? (
                    <img
                      src={thumbUrl}
                      alt={item.name}
                      loading="lazy"
                      className="size-5 shrink-0 rounded-[2px] border border-border bg-[conic-gradient(#d8dce2_25%,#f4f6f9_0_50%,#d8dce2_0_75%,#f4f6f9_0)] bg-[length:6px_6px] object-contain"
                    />
                  ) : (
                    <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-[2px] border border-border bg-background text-muted">
                      <Layers size={10} />
                    </span>
                  )}

                  <div className="flex min-w-0 flex-1 items-center gap-1 leading-none">
                    {renamingLyid === item.lyid ? (
                      <form
                        className="min-w-0 flex-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const nm = renameText.trim();
                          setRenamingLyid(null);
                          if (nm && nm !== item.name) {
                            void ctrl.applyOp([{ op: "rename_node", lyid: item.lyid, name: nm }], `重命名 #${item.lyid}`);
                          }
                        }}
                      >
                        <input
                          autoFocus
                          value={renameText}
                          onChange={(e) => setRenameText(e.target.value)}
                          onBlur={() => setRenamingLyid(null)}
                          onClick={(e) => e.stopPropagation()}
                          className="h-4 w-full rounded border border-primary bg-background px-1 text-[10px]"
                        />
                      </form>
                    ) : (
                      <>
                        <span
                          className={`min-w-0 flex-1 truncate font-medium ${item.hidden ? "opacity-50 line-through" : ""}`}
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            if (writeDisabled) return;
                            setRenamingLyid(item.lyid);
                            setRenameText(item.name);
                          }}
                          title={rowTooltip}
                        >
                          {item.name}
                        </span>
                        <span className="shrink-0 font-mono text-[9px] text-muted">#{item.lyid}</span>
                        {item.opacity < 0.999 ? (
                          <span className="shrink-0 font-mono text-[9px] text-muted">{Math.round(item.opacity * 100)}%</span>
                        ) : null}
                      </>
                    )}
                  </div>

                  <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                    <button
                      type="button"
                      aria-label={`仅查看 ${item.name}`}
                      title={`仅查看此层 / 取消独显 (${formatPsKey("Alt+,")})`}
                      disabled={viewDisabled}
                      onClick={(e) => { e.stopPropagation(); handleSolo(item.lyid); }}
                      className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent p-0 text-slate-600 hover:text-primary"
                    >
                      <ScanEye size={13} />
                    </button>
                    {!readOnly && isLeaf && (
                      <>
                        <button
                          type="button"
                          title={`上移层级 (${formatPsKey("Ctrl+]")})`}
                          disabled={writeDisabled}
                          onClick={(e) => { e.stopPropagation(); void handleMoveOrder(item.lyid, -1); }}
                          className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent p-0 text-slate-600 hover:text-slate-900"
                        >
                          <ArrowUp size={13} />
                        </button>
                        <button
                          type="button"
                          title={`下移层级 (${formatPsKey("Ctrl+[")})`}
                          disabled={writeDisabled}
                          onClick={(e) => { e.stopPropagation(); void handleMoveOrder(item.lyid, 1); }}
                          className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent p-0 text-slate-600 hover:text-slate-900"
                        >
                          <ArrowDown size={13} />
                        </button>
                        <button
                          type="button"
                          title="连通域拆层"
                          disabled={writeDisabled}
                          onClick={(e) => { e.stopPropagation(); void ctrl.applyOp([{ op: "split_connected", lyid: item.lyid }], `连通域拆层 #${item.lyid}`); }}
                          className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent p-0 text-slate-600 hover:text-slate-900"
                        >
                          <Scissors size={13} />
                        </button>
                      </>
                    )}
                    {!readOnly && (
                      <button
                        type="button"
                        title="删除图层"
                        disabled={writeDisabled}
                        onClick={(e) => { e.stopPropagation(); void ctrl.applyOp([{ op: "delete_nodes", lyids: [item.lyid] }], `删除 #${item.lyid}`); }}
                        className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent p-0 text-slate-600 hover:text-danger"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* 底部折叠抽屉：默认收起，不挤压图层栈空间 */}
      <div className="max-h-[45%] shrink-0 overflow-auto border-t border-border-strong bg-surface">
        <Drawer
          title="AI 自动拆层"
          badge={readOnly ? "只读" : bananaConfigured ? "Nano Banana" : mingOnline ? "Ming-Image 在线" : "按需探测"}
        >
          {readOnly ? (
            <div className="flex items-center justify-between gap-2 rounded border border-border bg-surface px-2 py-1.5 text-[10px] text-muted">
              <span>只读模式：切换到「编辑」后可拆层、修图并同步到 Live2D 建模</span>
              {onToggleEditMode && (
                <button
                  type="button"
                  disabled={agentLocked}
                  onClick={onToggleEditMode}
                  className="shrink-0 rounded border border-primary bg-primary-soft px-1.5 py-0.5 text-[10px] font-medium text-primary-ink hover:opacity-90 disabled:opacity-45"
                >
                  进入编辑
                </button>
              )}
            </div>
          ) : (
            <div className="grid gap-1.5">
              <DecomposePipelinePane ctrl={ctrl} disabled={writeDisabled} />
              {hasAccelerators && (
                <>
                  <button
                    type="button"
                    disabled={writeDisabled || !state?.initialized}
                    onClick={() => void handleQuickMingImage()}
                    className="inline-flex h-6 w-full items-center justify-center gap-1 rounded border border-border-strong bg-surface px-2 text-[10px] font-medium text-foreground hover:bg-secondary disabled:opacity-45"
                  >
                    <Sparkles size={11} /> 单步 Ming-Image 宏观拆层
                  </button>
                  <DecomposeAcceleratorPane ctrl={ctrl} selectedLeaf={selectedLayer?.kind === "layer" ? selectedLayer : null} />
                </>
              )}
            </div>
          )}
        </Drawer>
        <Drawer title="质量检查 (RSI / 预检 / 压测)">
          <div className="grid gap-1.5">
            <DecomposePreflightCard ctrl={ctrl} preflight={state?.latestPreflight ?? null} attach={onAttach} />
            <DecomposeRsiCard ctrl={ctrl} rsi={state?.latestRsi ?? null} attach={onAttach} />
            <DecomposePoseStressCard ctrl={ctrl} stress={state?.latestPoseStress ?? null} attach={onAttach} />
          </div>
        </Drawer>
        <Drawer title="高级 / 变体 / 候选批次" badge={readOnly ? "只读" : undefined}>
          {readOnly ? (
            <div className="flex items-center justify-between gap-2 rounded border border-border bg-surface px-2 py-1.5 text-[10px] text-muted">
              <span>只读模式：切换到「编辑」后可拆层、修图并同步到 Live2D 建模</span>
              {onToggleEditMode && (
                <button
                  type="button"
                  disabled={agentLocked}
                  onClick={onToggleEditMode}
                  className="shrink-0 rounded border border-primary bg-primary-soft px-1.5 py-0.5 text-[10px] font-medium text-primary-ink hover:opacity-90 disabled:opacity-45"
                >
                  进入编辑
                </button>
              )}
            </div>
          ) : (
            <DecomposePanel ctrl={ctrl} attach={onAttach} />
          )}
        </Drawer>
      </div>
      <LayerContextMenuOverlay state={contextMenu} onClose={closeContextMenu} />
      <LayerCopyNoticePill notice={copyNotice} />
    </aside>
  );
}

/**
 * Photoshop 风格图层工作区的紧凑顶栏、底栏状态条与快捷键速查弹层。
 * 拆出此文件以保持 decompose-stage.tsx 远低于 1000 行上限。
 */
import { useEffect, type RefObject } from "react";
import {
  ChevronDown,
  Keyboard,
  PanelRight,
  X,
} from "lucide-react";
import { Button } from "../../shared/ui/button";
import type {
  DecomposeLayerItem,
  DecomposePoseStressSummary,
  DecomposeRsiSummary,
  MaskStroke,
} from "./decompose-api";
import type { DecomposeController, DecomposeMaskTool, DecomposeStageMode } from "./decompose-controller";
import {
  BACKDROPS,
  BRUSH_RADII,
  MASK_TOOLS,
  MODE_TABS,
  getBrushToolVisual,
  normalizeRect,
  pointsToSvgPath,
  type DraftStroke,
  type StageBackdrop,
} from "./decompose-stage-helpers";
import {
  PS_SHORTCUT_GROUPS,
  PS_TOOL_SPECS,
  formatPsKey,
  type LayerChromeState,
  type LayerWorkspaceMode,
} from "./layer-ps-hotkeys";

export type LayerChromeToggleKey = "showTools" | "showLayers" | "showTopBar" | "showStatusBar" | "all";

export function LayerStageTopBar({
  ctrl,
  compactToolbar,
  backdropOverride,
  localBackdrop,
  onSelectLocalBackdrop,
  isCanvasAligned,
  selectedLayer,
  layerShowWhole,
  onChangeLayerShowWhole,
  compositeUrl,
  zoomBtnRef,
  onZoomAct,
  workspaceMode,
  agentLocked = false,
  macTopFlush = false,
  showBackToLibrary = false,
  onChangeWorkspaceMode,
  chrome,
  onToggleChrome,
  onOpenShortcuts,
  onBackToEditor,
}: {
  ctrl: DecomposeController;
  compactToolbar: boolean;
  backdropOverride: boolean;
  localBackdrop: StageBackdrop;
  onSelectLocalBackdrop(next: StageBackdrop): void;
  isCanvasAligned: boolean;
  selectedLayer: DecomposeLayerItem | null;
  layerShowWhole: boolean;
  onChangeLayerShowWhole(show: boolean): void;
  compositeUrl: string | null;
  zoomBtnRef: RefObject<HTMLButtonElement | null>;
  onZoomAct(act: "in" | "out" | "fit" | "100"): void;
  workspaceMode?: LayerWorkspaceMode;
  agentLocked?: boolean;
  /** macOS hiddenInset 贴顶时统一抬高至 40px 并注入安全左侧留白与窗口拖动，防止交通灯遮挡左上导航。 */
  macTopFlush?: boolean;
  /** 独立贴顶拆图页（无外层编辑器顶栏时）在左上角展示「← 库」，与建模编辑器导航位对齐。 */
  showBackToLibrary?: boolean;
  onChangeWorkspaceMode?(next: LayerWorkspaceMode): void;
  chrome?: LayerChromeState;
  onToggleChrome?(key: LayerChromeToggleKey): void;
  onOpenShortcuts?(): void;
  onBackToEditor?(): void;
}) {
  const { stageMode, previewCandidate, maskTool, brushRadius, maskStrokes, busy } = ctrl;
  // 左侧工具栏展开时宽 36px，顶栏补 46px 即可使总左侧留白达 82px（超过交通灯 78px 安全区）；工具栏折叠时直接留白 78px。
  // 非 macOS（含 Windows 125%/150% DPI 窄屏）保留至少 32px 高度，避免横向溢出出现 6px 占位滚动条时裁切内部 24-28px 按钮。
  const macPaddingClass = macTopFlush
    ? chrome?.showTools
      ? "desktop-titlebar-drag h-10 min-h-[40px] pl-[46px] pr-2"
      : "desktop-titlebar-drag h-10 min-h-[40px] pl-[78px] pr-2"
    : "min-h-8 py-0.5 px-1.5";

  return (
    <div
      data-testid="ps-stage-topbar"
      data-mac-titlebar={macTopFlush ? "true" : undefined}
      className={`z-[5] flex shrink-0 flex-nowrap items-center gap-1.5 overflow-x-auto overflow-y-hidden border-b border-border bg-background/95 backdrop-blur ${macPaddingClass}`}
    >
      {(showBackToLibrary || onBackToEditor) && (
        <div
          data-testid="ps-topbar-nav"
          className="flex shrink-0 flex-nowrap items-center gap-1"
        >
          {showBackToLibrary && (
            <a
              href="/"
              data-testid="ps-back-to-library"
              title="返回项目库"
              className="inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-md border border-border-strong bg-surface px-2 text-[11px] font-medium text-foreground no-underline transition-colors hover:bg-secondary"
            >
              ← 库
            </a>
          )}
          {onBackToEditor && (
            <button
              type="button"
              data-testid="ps-back-to-editor"
              title="返回建模编辑器"
              onClick={onBackToEditor}
              className="inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-md border border-border-strong bg-surface px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-secondary"
            >
              返回建模
            </button>
          )}
          <div className="mx-0.5 h-3.5 w-px shrink-0 bg-border" />
        </div>
      )}

      {workspaceMode && onChangeWorkspaceMode && (
        <div
          role="group"
          aria-label="图层工作区模式"
          data-testid="ps-mode-toggle"
          className="flex shrink-0 gap-0.5 rounded border border-border bg-surface p-[1px]"
        >
          <Button
            data-testid="ps-mode-readonly"
            variant={workspaceMode === "readonly" ? "default" : "ghost"}
            className="h-5 shrink-0 whitespace-nowrap rounded-[3px] px-1.5 text-[10px]"
            aria-pressed={workspaceMode === "readonly"}
            title="只读预览模式：显隐与 Solo 仅在本地生效，不写入修订、不同步到 Live2D 建模"
            onClick={() => onChangeWorkspaceMode("readonly")}
          >
            只读
          </Button>
          <Button
            data-testid="ps-mode-edit"
            variant={workspaceMode === "edit" ? "default" : "ghost"}
            className="h-5 shrink-0 whitespace-nowrap rounded-[3px] px-1.5 text-[10px]"
            disabled={agentLocked}
            aria-pressed={workspaceMode === "edit"}
            title={
              agentLocked
                ? "AI 正在运行，图层仅允许只读预览，待 AI 完成或停止后可进入编辑"
                : "编辑模式：允许修图、拆层、调整层级并同步到 Live2D 建模"
            }
            onClick={() => onChangeWorkspaceMode("edit")}
          >
            编辑
          </Button>
        </div>
      )}

      {/* 用 mx-auto 替代 justify-center，防止 1024x680 小屏横向溢出时把左侧模式按钮裁到不可滚动区。 */}
      <div className="mx-auto flex min-w-max shrink-0 flex-nowrap items-center gap-1">
        <div
          role="group"
          aria-label="拆图画布模式"
          className="flex shrink-0 gap-0.5 rounded border border-border bg-surface p-[1px]"
        >
          {MODE_TABS.map(([id, label]) => {
            const active = previewCandidate === null && stageMode === id;
            return (
              <Button
                key={id}
                variant={active ? "default" : "ghost"}
                className="h-5 shrink-0 whitespace-nowrap rounded-[3px] px-1.5 text-[10px]"
                aria-pressed={active}
                onClick={() => {
                  ctrl.setPreviewCandidate(null);
                  ctrl.setStageMode(id);
                }}
              >
                {label}
              </Button>
            );
          })}
        </div>

        {previewCandidate === null && stageMode === "layer" && (
          <div
            role="group"
            aria-label="单层底图叠加"
            className="flex shrink-0 gap-0.5 rounded border border-border bg-surface p-[1px]"
          >
            <Button
              variant={layerShowWhole ? "default" : "ghost"}
              className="h-5 rounded-[3px] px-1.5 text-[10px]"
              aria-pressed={layerShowWhole}
              disabled={!compositeUrl}
              title={compositeUrl ? "在暗化整图背景上高亮单层，快速判断组件空间位置" : "刷新 RSI 生成合成图后可叠加整体"}
              onClick={() => onChangeLayerShowWhole(true)}
            >
              叠加整体
            </Button>
            <Button
              variant={!layerShowWhole ? "default" : "ghost"}
              className="h-5 rounded-[3px] px-1.5 text-[10px]"
              aria-pressed={!layerShowWhole}
              onClick={() => onChangeLayerShowWhole(false)}
            >
              仅看单层
            </Button>
          </div>
        )}

        {!compactToolbar && (
          <div
            role="group"
            aria-label="选区标记工具"
            className="flex shrink-0 items-center gap-0.5 rounded border border-border bg-surface p-[1px]"
          >
            {MASK_TOOLS.map(([toolId, label]) => (
              <Button
                key={toolId}
                variant={maskTool === toolId ? "default" : "ghost"}
                className="h-5 rounded-[3px] px-1.5 text-[10px]"
                aria-pressed={maskTool === toolId}
                onClick={() => ctrl.setMaskTool(toolId)}
              >
                {label}
              </Button>
            ))}
            {maskTool === "brush" && (
              <select
                aria-label="画笔半径"
                className="h-5 rounded border border-border-strong bg-background px-1 font-mono text-[10px]"
                value={brushRadius}
                onChange={(e) => ctrl.setBrushRadius(Number(e.target.value))}
              >
                {BRUSH_RADII.map((r) => (
                  <option key={r} value={r}>
                    {r}px
                  </option>
                ))}
              </select>
            )}
            {maskStrokes.length > 0 && (
              <>
                {isCanvasAligned && selectedLayer?.kind === "layer" && (
                  <>
                    <Button
                      data-testid="stage-quick-erase-btn"
                      variant="outline"
                      className="h-5 px-1.5 text-[10px] text-danger"
                      disabled={busy}
                      onClick={() =>
                        void ctrl.eraseRegion({
                          targetLyid: selectedLayer.lyid,
                          maskStrokes,
                          featherPx: 2,
                        })
                      }
                    >
                      擦除选区
                    </Button>
                    <Button
                      data-testid="stage-quick-restore-btn"
                      variant="outline"
                      className="h-5 px-1.5 text-[10px]"
                      disabled={busy}
                      onClick={() =>
                        void ctrl.restoreSource({
                          targetLyid: selectedLayer.lyid,
                          maskStrokes,
                          featherPx: 2,
                        })
                      }
                    >
                      还原原画
                    </Button>
                    <Button
                      data-testid="stage-quick-defringe-btn"
                      variant="outline"
                      className="h-5 px-1.5 text-[10px]"
                      disabled={busy}
                      onClick={() =>
                        void ctrl.defringeEdge({
                          targetLyid: selectedLayer.lyid,
                          chokePx: 0,
                          decontaminatePx: 2,
                          alphaCutoff: 10,
                          maskStrokes,
                        })
                      }
                    >
                      去晕
                    </Button>
                  </>
                )}
                <Button
                  variant="ghost"
                  className="h-5 px-1.5 text-[10px]"
                  onClick={() => ctrl.undoMaskStroke()}
                >
                  撤销({maskStrokes.length})
                </Button>
                <Button
                  variant="ghost"
                  className="h-5 px-1.5 text-[10px] text-danger hover:bg-danger-soft hover:text-danger"
                  onClick={() => ctrl.clearMaskStrokes()}
                >
                  清空选区
                </Button>
              </>
            )}
          </div>
        )}

        <div className="flex shrink-0 items-center gap-0.5 rounded border border-border bg-surface p-[1px]">
          <Button
            variant="ghost"
            className="h-5 px-1 text-[10px]"
            title={`缩小 (${formatPsKey("Ctrl+-")})`}
            onClick={() => onZoomAct("out")}
          >
            −
          </Button>
          <Button
            ref={zoomBtnRef}
            variant="ghost"
            className="h-5 min-w-[40px] px-1 font-mono text-[10px] text-muted tabular-nums"
            title="点击重置为实际像素 100%"
            onClick={() => onZoomAct("100")}
          >
            100%
          </Button>
          <Button
            variant="ghost"
            className="h-5 px-1 text-[10px]"
            title={`放大 (${formatPsKey("Ctrl++")})`}
            onClick={() => onZoomAct("in")}
          >
            ＋
          </Button>
          <Button
            variant="ghost"
            className="h-5 px-1.5 text-[10px]"
            title={`适应屏幕 (${formatPsKey("Ctrl+0")})`}
            onClick={() => onZoomAct("fit")}
          >
            适应
          </Button>
        </div>

        {!backdropOverride && (
          <div
            role="group"
            aria-label="画布底色"
            className="flex shrink-0 gap-0.5 rounded border border-border bg-surface p-[1px]"
          >
            {BACKDROPS.map(([bgId, label]) => (
              <Button
                key={bgId}
                variant={localBackdrop === bgId ? "default" : "ghost"}
                className="h-5 rounded-[3px] px-1.5 text-[10px]"
                aria-pressed={localBackdrop === bgId}
                onClick={() => onSelectLocalBackdrop(bgId)}
              >
                {label}
              </Button>
            ))}
          </div>
        )}
      </div>

      {chrome && onToggleChrome && (
        <div
          data-testid="ps-topbar-actions"
          className="flex shrink-0 flex-nowrap items-center gap-1 border-l border-border pl-1.5"
        >
          <button
            type="button"
            aria-label={chrome.showLayers ? "隐藏图层面板" : "显示图层面板"}
            aria-pressed={chrome.showLayers}
            title={`切换右侧图层栏 (${formatPsKey("Shift+Tab")} / F7)`}
            onClick={() => onToggleChrome("showLayers")}
            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors ${
              chrome.showLayers
                ? "border-border bg-primary-soft text-primary-ink"
                : "border-transparent text-slate-600 hover:bg-secondary hover:text-slate-900"
            }`}
          >
            <PanelRight size={15} />
          </button>
          {onOpenShortcuts && (
            <button
              type="button"
              aria-label="PS 快捷键速查 (?)"
              title="快捷键速查 (?)"
              onClick={onOpenShortcuts}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-transparent text-slate-600 transition-colors hover:bg-secondary hover:text-slate-900"
            >
              <Keyboard size={15} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function LayerStageFooter({
  revId,
  canvas,
  previewActive,
  activeModeLabel,
  maskTool,
  brushRadius,
  spacePanning,
  selectedLayer,
  maskStrokes,
  rsi,
  poseStress,
  statusNote,
  workspaceMode,
  agentLocked = false,
  onHide,
}: {
  revId: string | null;
  canvas: { width: number; height: number } | null;
  previewActive: boolean;
  activeModeLabel: string;
  maskTool: DecomposeMaskTool;
  brushRadius: number;
  spacePanning?: boolean;
  selectedLayer: DecomposeLayerItem | null;
  maskStrokes: MaskStroke[];
  rsi: DecomposeRsiSummary | null;
  poseStress: DecomposePoseStressSummary | null;
  statusNote?: string | null;
  workspaceMode?: LayerWorkspaceMode;
  agentLocked?: boolean;
  onHide?(): void;
}) {
  const toolSpec = PS_TOOL_SPECS.find((s) => s.id === maskTool);
  const showBrush = maskTool === "brush" || maskTool === "eraser" || maskTool === "restore";

  return (
    <footer
      data-testid="ps-stage-statusbar"
      className="flex h-[22px] shrink-0 items-center gap-2.5 overflow-hidden border-t border-border bg-background px-2 font-mono text-[10px] whitespace-nowrap text-muted tabular-nums [&_b]:font-medium [&_b]:text-foreground"
    >
      {workspaceMode && (
        <span
          className={
            workspaceMode === "edit" && !agentLocked
              ? "rounded bg-primary-soft px-1.5 py-[1px] font-sans text-[9px] font-medium text-primary-ink"
              : agentLocked
                ? "rounded border border-warning/30 bg-warning-soft px-1.5 py-[1px] font-sans text-[9px] font-medium text-warning"
                : "rounded border border-border bg-surface px-1.5 py-[1px] font-sans text-[9px] font-medium text-muted"
          }
        >
          {agentLocked ? "AI 运行 · 只读预览" : workspaceMode === "edit" ? "编辑同步" : "只读预览"}
        </span>
      )}
      <span>
        修订 <b>{revId ?? "未初始化"}</b>
      </span>
      {canvas && (
        <span>
          画布 <b>{canvas.width}×{canvas.height}</b>
        </span>
      )}
      <span>
        视图 <b>{previewActive ? "候选预览" : activeModeLabel}</b>
      </span>
      <span>
        工具 <b>{spacePanning ? "空格抓手" : toolSpec ? `${toolSpec.label} (${toolSpec.key})` : maskTool}</b>
        {!spacePanning && showBrush ? ` ${brushRadius}px` : ""}
      </span>
      {selectedLayer && (
        <span className="min-w-0 truncate">
          选中 <b>#{selectedLayer.lyid} {selectedLayer.name}</b>
        </span>
      )}
      {maskStrokes.length > 0 && (
        <span>
          选区 <b>{maskStrokes.length} 笔</b>
        </span>
      )}
      {statusNote && (
        <span data-testid="ps-stage-status-note" className="min-w-0 truncate text-primary-ink" title={statusNote}>
          {statusNote}
        </span>
      )}
      <div className="flex-1" />
      {rsi && (
        <span className={rsi.passed ? "text-success" : "text-warning"}>
          RSI <b>{rsi.passed ? "通过" : `待修(${rsi.issues.length})`}</b> · RMSE {rsi.metrics.compositeRmse.toFixed(2)}
        </span>
      )}
      {poseStress && (
        <span className={poseStress.passed ? "text-success" : "text-danger"}>
          压测 <b>{poseStress.passed ? "通过" : `接缝(${poseStress.issues.length})`}</b> · {poseStress.metrics.tearSlitPixels}px
        </span>
      )}
      {onHide && (
        <button
          type="button"
          aria-label="隐藏状态栏"
          title="隐藏底栏状态条"
          onClick={onHide}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-secondary hover:text-slate-900"
        >
          <ChevronDown size={14} />
        </button>
      )}
    </footer>
  );
}

/** 轻量浮层：Photoshop 对齐快捷键速查卡片（点击外部或 Esc 关闭）。 */
export function LayerPsShortcutsModal({ onClose }: { onClose(): void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <div
      role="presentation"
      className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/25 p-4 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="PS 图层快捷键速查"
        data-testid="ps-shortcuts-modal"
        className="flex max-h-[calc(100dvh-32px)] w-full max-w-[620px] flex-col overflow-hidden rounded-xl border border-border-strong bg-background shadow-xl"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border bg-surface px-3 py-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Keyboard size={15} className="text-primary" />
            图层工作区 · PS 快捷键速查
          </span>
          <button
            type="button"
            aria-label="关闭快捷键速查"
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-secondary hover:text-slate-900"
          >
            <X size={16} />
          </button>
        </div>
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto p-3 sm:grid-cols-2">
          {PS_SHORTCUT_GROUPS.map((group) => (
            <section key={group.title} className="grid gap-1">
              <h3 className="m-0 border-b border-border pb-0.5 text-[10px] font-semibold tracking-wide text-muted">
                {group.title}
              </h3>
              {group.rows.map((row) => (
                <div key={row.label} className="flex items-center justify-between gap-2 text-[11px] text-foreground">
                  <span className="truncate">{row.label}</span>
                  <span className="flex shrink-0 items-center gap-1">
                    {row.keys.map((k) => (
                      <kbd
                        key={k}
                        className="rounded border border-border-strong bg-surface px-1 py-0.5 font-mono text-[9px] text-muted shadow-2xs"
                      >
                        {formatPsKey(k)}
                      </kbd>
                    ))}
                  </span>
                </div>
              ))}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

/** 拆图画布 SVG 选区/笔迹/多边形与实时笔刷光标渲染层（独立拆出以保持 decompose-stage.tsx <= 1000 行）。 */
export function DecomposeMaskOverlayContent({
  maskStrokes,
  polygonPts,
  polygonClosed,
  draft,
  showBrushCursor,
  cursorPt,
  maskTool,
  brushRadius,
}: {
  maskStrokes: MaskStroke[];
  polygonPts: Array<[number, number]>;
  polygonClosed: boolean;
  draft: DraftStroke | null;
  showBrushCursor: boolean;
  cursorPt: [number, number] | null;
  maskTool: DecomposeMaskTool;
  brushRadius: number;
}) {
  return (
    <>
      {maskStrokes.map((st, idx) => {
        const isErase = st.mode === "erase";
        if (st.shape === "rect") {
          const [rx, ry, rw, rh] = st.points;
          return (
            <rect
              key={idx}
              x={rx}
              y={ry}
              width={rw}
              height={rh}
              fill={isErase ? "rgba(6, 182, 212, 0.28)" : "rgba(244, 63, 94, 0.30)"}
              stroke={isErase ? "rgba(6, 182, 212, 0.9)" : "rgba(244, 63, 94, 0.92)"}
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          );
        }
        return (
          <path
            key={idx}
            d={pointsToSvgPath(st.points)}
            fill="none"
            stroke={isErase ? "rgba(6, 182, 212, 0.45)" : "rgba(244, 63, 94, 0.45)"}
            strokeWidth={(st.radius ?? 20) * 2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        );
      })}

      {polygonPts.length > 0 && (
        <g data-testid="decompose-polygon-overlay">
          {polygonClosed ? (
            <polygon
              points={polygonPts.map(([x, y]) => `${x},${y}`).join(" ")}
              fill="rgba(56, 189, 248, 0.25)"
              stroke="rgba(56, 189, 248, 0.95)"
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          ) : (
            <polyline
              points={polygonPts.map(([x, y]) => `${x},${y}`).join(" ")}
              fill="none"
              stroke="rgba(56, 189, 248, 0.95)"
              strokeDasharray="6 4"
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          )}
          {!polygonClosed &&
            polygonPts.map(([vx, vy], idx) => (
              <circle
                key={`${vx}:${vy}:${idx}`}
                cx={vx}
                cy={vy}
                r={idx === 0 ? 5 : 3}
                fill={idx === 0 ? "#38bdf8" : "#fff"}
                stroke="#0f172a"
                strokeWidth={1}
              />
            ))}
        </g>
      )}

      {draft &&
        (draft.tool === "rect" ? (
          (() => {
            const [rx, ry, rw, rh] = normalizeRect(draft.points);
            return (
              <rect
                x={rx}
                y={ry}
                width={rw}
                height={rh}
                fill="rgba(244, 63, 94, 0.25)"
                stroke="rgba(244, 63, 94, 0.95)"
                strokeDasharray="6 4"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            );
          })()
        ) : (
          <path
            data-testid="decompose-draft-brush"
            d={pointsToSvgPath(draft.points)}
            fill="none"
            stroke={getBrushToolVisual(draft.maskTool).stroke}
            strokeWidth={draft.radius * 2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}

      {showBrushCursor && cursorPt && (
        <circle
          data-testid="decompose-brush-cursor"
          cx={cursorPt[0]}
          cy={cursorPt[1]}
          r={brushRadius}
          fill={getBrushToolVisual(maskTool).cursorFill}
          stroke={getBrushToolVisual(maskTool).cursorStroke}
          strokeWidth={1.5}
          strokeDasharray={maskTool === "eraser" ? "4 3" : undefined}
          vectorEffect="non-scaling-stroke"
          className="pointer-events-none"
        />
      )}
    </>
  );
}

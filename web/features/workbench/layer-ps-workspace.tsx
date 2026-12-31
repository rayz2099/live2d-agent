/**
 * 统一的 Photoshop 风格图层工作区容器（Live2D 与 Spine 共用）：
 * 管理左工具栏/顶栏/右图层面板/底状态栏的独立折叠与 Tab/Shift+Tab/F7/F 专注模式，
 * 并集中分发与 Adobe Photoshop 对齐的全局快捷键。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, PanelLeftOpen, PanelRightOpen } from "lucide-react";
import { isMacDesktop } from "../settings/desktop-bridge";
import type { Attachment } from "./chat";
import { resolveRevisionHistoryTargets, type DecomposeBackdrop, type DecomposeController } from "./decompose-controller";
import { DecomposeStage, type DecomposeStageActions } from "./decompose-stage";
import { flattenLayersTopFirst } from "./decompose-stage-helpers";
import {
  DEFAULT_LAYER_CHROME,
  applyHiddenOpsToMap,
  applyLocalHiddenOverrides,
  clampLayersWidth,
  computeShowAllLayerOps,
  computeSoloLayerOps,
  cycleScreenMode,
  isEditableOrChatTarget,
  matchPsToolEvent,
  matchesDecomposeKeybinding,
  readLayerChrome,
  stepBrushRadius,
  toggleAllChrome,
  toggleRightChrome,
  writeLayerChrome,
  type LayerChromeState,
  type LayerWorkspaceMode,
} from "./layer-ps-hotkeys";
import { shouldAllowNativeContextMenu } from "./layer-context-menu";
import { LayerPsPanel } from "./layer-ps-panel";
import { LayerPsShortcutsModal, type LayerChromeToggleKey } from "./layer-stage-chrome";
import { LayerToolRail } from "./layer-tool-rail";

export function LayerPsWorkspace({
  ctrl,
  actionBusy = "",
  agentLocked = false,
  topFlush = false,
  sourceLinked,
  psdRevision,
  onBackToEditor,
  onSyncPsd,
  onMigrateSourceLayers,
  onAttach,
}: {
  ctrl: DecomposeController;
  actionBusy?: string;
  agentLocked?: boolean;
  /** 是否直接贴近浏览器/桌面窗口顶部（如 Live2D 拆图视图无外层顶栏）；用于仅在 macOS 注入交通灯安全留白，避免 Spine 双重留白。 */
  topFlush?: boolean;
  sourceLinked?: boolean;
  psdRevision?: string;
  onBackToEditor: () => void;
  onSyncPsd?: () => void;
  onMigrateSourceLayers?: () => void;
  onAttach: (v: Attachment) => void;
}) {
  const macTopFlush = Boolean(topFlush && isMacDesktop());
  const [backdrop, setBackdrop] = useState<DecomposeBackdrop>("checker");
  const [chrome, setChrome] = useState<LayerChromeState>(() => readLayerChrome());
  const [workspaceMode, setWorkspaceMode] = useState<LayerWorkspaceMode>("readonly");
  const [previewHidden, setPreviewHidden] = useState<Record<number, boolean> | null>(null);
  const [spacePanning, setSpacePanning] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const effectiveMode: LayerWorkspaceMode = agentLocked ? "readonly" : workspaceMode;
  const readOnly = effectiveMode === "readonly";
  const chromeSnapshotRef = useRef<LayerChromeState>({ ...DEFAULT_LAYER_CHROME });
  const stageActionsRef = useRef<DecomposeStageActions | null>(null);
  const soloSnapshotRef = useRef<Record<number, boolean> | null>(null);

  // 切换工程或服务端修订推进时重置本地显隐预览，防止陈旧覆盖遮蔽新图层状态。
  useEffect(() => {
    setPreviewHidden(null);
    soloSnapshotRef.current = null;
  }, [ctrl.sessionId, ctrl.state?.revId]);

  const ctrlRef = useRef(ctrl);
  ctrlRef.current = ctrl;

  // 仅在 AI 运行加锁切换瞬间切回抓手并清空选区，避免依赖每次渲染新建的 ctrl 对象触发死循环。
  useEffect(() => {
    if (!agentLocked) return;
    if (ctrlRef.current.maskTool !== "none") ctrlRef.current.setMaskTool("none");
    stageActionsRef.current?.clearSelection();
  }, [agentLocked]);

  const handleChangeWorkspaceMode = useCallback(
    (next: LayerWorkspaceMode) => {
      if (agentLocked && next === "edit") return;
      setWorkspaceMode(next);
      setPreviewHidden(null);
      soloSnapshotRef.current = null;
      if (next === "readonly") {
        if (ctrl.maskTool !== "none") ctrl.setMaskTool("none");
        stageActionsRef.current?.clearSelection();
      }
    },
    [agentLocked, ctrl],
  );

  // 只读模式下叠加本地显隐覆盖层，确保显隐/Solo 零后端写入且零 Live2D 同步。
  const viewCtrl = useMemo<DecomposeController>(() => {
    if (!readOnly || !previewHidden || !ctrl.state) return ctrl;
    return {
      ...ctrl,
      state: {
        ...ctrl.state,
        layers: applyLocalHiddenOverrides(ctrl.state.layers, previewHidden),
      },
    };
  }, [ctrl, readOnly, previewHidden]);

  const updateChrome = useCallback((updater: (prev: LayerChromeState) => LayerChromeState) => {
    setChrome((prev) => {
      const next = updater(prev);
      writeLayerChrome(next);
      return next;
    });
  }, []);

  const handleToggleChrome = useCallback(
    (key: LayerChromeToggleKey) => {
      if (key === "all") {
        updateChrome((prev) => toggleAllChrome(prev, chromeSnapshotRef));
      } else {
        updateChrome((prev) => ({ ...prev, [key]: !prev[key] }));
      }
    },
    [updateChrome],
  );

  const handleResizeLayersWidth = useCallback(
    (nextW: number) => {
      updateChrome((prev) => ({ ...prev, layersWidth: clampLayersWidth(nextW) }));
    },
    [updateChrome],
  );

  const handleNavigateLayer = useCallback(
    (delta: -1 | 1) => {
      const flat = flattenLayersTopFirst(viewCtrl.state?.layers ?? []);
      if (flat.length === 0) return;
      const curIdx = flat.findIndex((f) => f.item.lyid === viewCtrl.selectedLyid);
      if (curIdx < 0) {
        ctrl.setSelectedLyid(flat[0]!.item.lyid);
        return;
      }
      const nextIdx = Math.max(0, Math.min(flat.length - 1, curIdx + delta));
      if (nextIdx !== curIdx) ctrl.setSelectedLyid(flat[nextIdx]!.item.lyid);
    },
    [ctrl, viewCtrl],
  );

  const handleToggleLayerVisibility = useCallback(
    (lyid: number) => {
      const flat = flattenLayersTopFirst(viewCtrl.state?.layers ?? []);
      const target = flat.find((f) => f.item.lyid === lyid);
      if (!target) return;
      const nextHidden = !target.item.hidden;
      if (readOnly) {
        setPreviewHidden((prev) => applyHiddenOpsToMap(prev, [{ op: "set_layer_props", lyid, hidden: nextHidden }]));
        return;
      }
      void ctrl.applyOp(
        [{ op: "set_layer_props", lyid, hidden: nextHidden }],
        nextHidden ? `隐藏 #${lyid}` : `显示 #${lyid}`,
      );
    },
    [ctrl, viewCtrl, readOnly],
  );

  const handleToggleSelectedVisibility = useCallback(() => {
    if (viewCtrl.selectedLyid !== null) handleToggleLayerVisibility(viewCtrl.selectedLyid);
  }, [viewCtrl.selectedLyid, handleToggleLayerVisibility]);

  const handleSoloLayer = useCallback(
    (targetLyid: number) => {
      const flat = flattenLayersTopFirst(viewCtrl.state?.layers ?? []);
      const plan = computeSoloLayerOps(flat, targetLyid, soloSnapshotRef.current);
      soloSnapshotRef.current = plan.nextSnapshot;
      if (plan.ops.length === 0) return;
      if (readOnly) {
        setPreviewHidden((prev) => applyHiddenOpsToMap(prev, plan.ops));
        return;
      }
      void ctrl.applyOp(plan.ops, plan.summary);
    },
    [ctrl, viewCtrl, readOnly],
  );

  const handleShowAllLayers = useCallback(() => {
    const flat = flattenLayersTopFirst(viewCtrl.state?.layers ?? []);
    const ops = computeShowAllLayerOps(flat);
    soloSnapshotRef.current = null;
    if (ops.length === 0) return;
    if (readOnly) {
      setPreviewHidden((prev) => applyHiddenOpsToMap(prev, ops));
      return;
    }
    void ctrl.applyOp(ops, "显示全部图层");
  }, [ctrl, viewCtrl, readOnly]);

  const handleReorderLayer = useCallback(
    (delta: -1 | 1) => {
      if (readOnly || ctrl.selectedLyid === null) return;
      const leaves = flattenLayersTopFirst(ctrl.state?.layers ?? []).filter((f) => f.item.kind === "layer");
      const pos = leaves.findIndex((f) => f.item.lyid === ctrl.selectedLyid);
      if (pos < 0) return;
      const targetPos = pos + delta;
      if (targetPos < 0 || targetPos >= leaves.length) return;
      const revIndex = leaves.length - 1 - targetPos;
      void ctrl.applyOp(
        [{ op: "move_nodes", lyids: [ctrl.selectedLyid], targetGroupLyid: null, index: revIndex }],
        delta < 0 ? `上移图层 #${ctrl.selectedLyid}` : `下移图层 #${ctrl.selectedLyid}`,
      );
    },
    [ctrl, readOnly],
  );

  // 集中分发 PS 对齐快捷键；在 capture 阶段监听以便 Ctrl+J 在有选区时优先触发提取新层。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (shortcutsOpen) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setShortcutsOpen(false);
        }
        return;
      }
      if (isEditableOrChatTarget(e.target)) return;

      const mod = e.ctrlKey || e.metaKey;
      const alt = e.altKey;
      const shift = e.shiftKey;

      // ── 面板与屏幕模式（不锁写操作） ──
      if (matchesDecomposeKeybinding(e, "decompose.toggleAllChrome")) {
        e.preventDefault();
        updateChrome((prev) => toggleAllChrome(prev, chromeSnapshotRef));
        return;
      }
      if (matchesDecomposeKeybinding(e, "decompose.toggleLayersPanel")) {
        e.preventDefault();
        updateChrome((prev) => toggleRightChrome(prev));
        return;
      }
      if (matchesDecomposeKeybinding(e, "decompose.cycleScreenMode")) {
        e.preventDefault();
        updateChrome((prev) => cycleScreenMode(prev));
        return;
      }
      if ((e.key === "?" || (e.code === "Slash" && shift)) && !mod && !alt) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (matchesDecomposeKeybinding(e, "decompose.toggleStageMode")) {
        e.preventDefault();
        ctrl.setStageMode(ctrl.stageMode === "layer" ? "composite" : "layer");
        return;
      }

      // ── 视图缩放（不锁写操作） ──
      if (matchesDecomposeKeybinding(e, "decompose.fitCanvas")) {
        e.preventDefault();
        stageActionsRef.current?.zoom("fit");
        return;
      }
      if (!alt && (e.key === "=" || e.key === "+")) {
        e.preventDefault();
        stageActionsRef.current?.zoom("in");
        return;
      }
      if (!alt && e.key === "-") {
        e.preventDefault();
        stageActionsRef.current?.zoom("out");
        return;
      }

      // ── 临时抓手（只读与编辑均可平移浏览） ──
      if (e.code === "Space" && !mod && !alt && !shift) {
        e.preventDefault();
        setSpacePanning(true);
        return;
      }

      // ── 图层导航 Alt+[/]（只读与编辑均可用） ──
      if (alt && !mod && !shift && (e.key === "[" || e.key === "]")) {
        e.preventDefault();
        handleNavigateLayer(e.key === "[" ? 1 : -1);
        return;
      }

      // ── 图层显隐 / 独显（Solo） / 显示全部（只读仅改本地预览，编辑写入修订） ──
      const isComma = e.code === "Comma" || e.key === "," || e.key === "<";
      if (isComma && (readOnly || !ctrl.busy)) {
        if (mod && shift && !alt) {
          e.preventDefault();
          handleShowAllLayers();
          return;
        }
        if (mod && !alt && !shift) {
          e.preventDefault();
          handleToggleSelectedVisibility();
          return;
        }
        if (alt && !mod && !shift) {
          e.preventDefault();
          if (viewCtrl.selectedLyid !== null) handleSoloLayer(viewCtrl.selectedLyid);
          return;
        }
      }

      // 只读模式或 AI 运行锁定下拦截全部编辑工具、笔刷、选区修改、Z 序重排与修订撤销/重做快捷键。
      if (readOnly || agentLocked) return;

      // ── 工具切换与笔刷调节 ──
      const matchedTool = matchPsToolEvent(e);
      if (matchedTool) {
        e.preventDefault();
        ctrl.setMaskTool(matchedTool);
        return;
      }
      if (matchesDecomposeKeybinding(e, "decompose.brushSmaller")) {
        e.preventDefault();
        ctrl.setBrushRadius(stepBrushRadius(ctrl.brushRadius, -1));
        return;
      }
      if (matchesDecomposeKeybinding(e, "decompose.brushLarger")) {
        e.preventDefault();
        ctrl.setBrushRadius(stepBrushRadius(ctrl.brushRadius, 1));
        return;
      }

      // ── 选区闭合 / 取消（即使忙碌也允许取消选区） ──
      if (e.key === "Enter" && !mod && !alt && !shift) {
        if (stageActionsRef.current?.closePolygon()) {
          e.preventDefault();
        }
        return;
      }
      if (matchesDecomposeKeybinding(e, "decompose.deselect")) {
        e.preventDefault();
        stageActionsRef.current?.clearSelection();
        return;
      }
      if (e.key === "Escape" && !mod && !alt && !shift) {
        if (stageActionsRef.current?.hasSelection()) {
          e.preventDefault();
          stageActionsRef.current.clearSelection();
        }
        return;
      }

      if (ctrl.busy) return;

      // ── 选区编辑：智能补图 / 提取新层 / 擦除 ──
      const hasSel = stageActionsRef.current?.hasSelection() ?? false;
      if (matchesDecomposeKeybinding(e, "decompose.smartInpaint") && hasSel) {
        e.preventDefault();
        void stageActionsRef.current?.smartInpaintSelection();
        return;
      }
      if (matchesDecomposeKeybinding(e, "decompose.eraseSelection") && hasSel) {
        e.preventDefault();
        void stageActionsRef.current?.eraseSelection();
        return;
      }
      // 仅在存在选区时拦截提取新层热键（默认 Ctrl/Cmd+J），无选区时继续放行给 AI 助手抽屉热键。
      if (matchesDecomposeKeybinding(e, "decompose.extractSelection") && hasSel) {
        e.preventDefault();
        e.stopPropagation();
        stageActionsRef.current?.triggerExtractSelection();
        return;
      }

      // ── Z 序重排 Ctrl/Cmd+[/] ──
      if (mod && !alt && !shift && (e.key === "[" || e.key === "]")) {
        e.preventDefault();
        handleReorderLayer(e.key === "[" ? 1 : -1);
        return;
      }

      // ── 历史撤销 / 重做（仅在跟随最新 HEAD 时允许，防止只读检视历史修订时误改 HEAD） ──
      const isViewingHistory = Boolean(
        (ctrl.viewedRevId && ctrl.state?.revId === ctrl.viewedRevId) ||
        (ctrl.state?.headRevId && ctrl.state?.revId && ctrl.state.revId !== ctrl.state.headRevId),
      );
      if (isViewingHistory) return;
      const revisions = ctrl.state?.revisions ?? [];
      const { undoRevId, redoRevId } = resolveRevisionHistoryTargets(
        revisions,
        ctrl.state?.revId ?? null,
        ctrl.redoRevStack ?? [],
      );
      if (matchesDecomposeKeybinding(e, "decompose.undo")) {
        e.preventDefault();
        if (stageActionsRef.current?.undoPolygonPoint()) {
          return;
        }
        if (ctrl.maskStrokes.length > 0) {
          ctrl.undoMaskStroke();
        } else if (undoRevId) {
          if (ctrl.undoRevision) void ctrl.undoRevision();
          else void ctrl.checkout(undoRevId);
        }
        return;
      }
      if (matchesDecomposeKeybinding(e, "decompose.redo")) {
        e.preventDefault();
        if ((ctrl.redoMaskStrokes?.length ?? 0) > 0 && ctrl.redoMaskStroke) {
          ctrl.redoMaskStroke();
        } else if (redoRevId) {
          if (ctrl.redoRevision) void ctrl.redoRevision();
          else void ctrl.checkout(redoRevId);
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpacePanning(false);
    };
    const onBlur = () => setSpacePanning(false);

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [
    ctrl,
    viewCtrl,
    agentLocked,
    readOnly,
    shortcutsOpen,
    updateChrome,
    handleNavigateLayer,
    handleReorderLayer,
    handleToggleSelectedVisibility,
    handleSoloLayer,
    handleShowAllLayers,
  ]);

  return (
    <div
      data-testid="ps-layer-workspace"
      onContextMenu={(e) => {
        if (!shouldAllowNativeContextMenu(e.target)) {
          e.preventDefault();
        }
      }}
      className="relative flex min-h-0 flex-1 overflow-hidden bg-background text-foreground"
    >
      {chrome.showTools && (
        <LayerToolRail
          tool={ctrl.maskTool}
          brushRadius={ctrl.brushRadius}
          backdrop={backdrop}
          disabled={agentLocked}
          readOnly={readOnly}
          spacePanning={spacePanning}
          macTopFlush={macTopFlush}
          disableGlobalHotkeys
          onSelectTool={ctrl.setMaskTool}
          onChangeBrushRadius={ctrl.setBrushRadius}
          onChangeBackdrop={setBackdrop}
          onCollapse={() => handleToggleChrome("showTools")}
          onToggleShortcuts={() => setShortcutsOpen((v) => !v)}
        />
      )}

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {!chrome.showTools && (
          <button
            type="button"
            data-testid="ps-restore-tools"
            aria-label="展开左侧工具栏"
            title="展开左侧工具栏 (Tab)"
            onClick={() => handleToggleChrome("showTools")}
            className="absolute top-1/2 left-0 z-30 flex h-10 w-4 -translate-y-1/2 items-center justify-center rounded-r-lg border border-l-0 border-border-strong bg-background/85 text-muted opacity-55 shadow-sm backdrop-blur transition-opacity hover:opacity-100 hover:text-foreground"
          >
            <PanelLeftOpen size={10} />
          </button>
        )}

        {!chrome.showTopBar && (
          <div
            data-testid="ps-restore-topbar"
            className="absolute top-1.5 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border-strong bg-background/85 px-2 py-0.5 text-[10px] text-muted opacity-50 shadow-sm backdrop-blur transition-opacity hover:opacity-100"
          >
            <button
              type="button"
              onClick={() => handleToggleChrome("showTopBar")}
              className="inline-flex items-center gap-0.5 text-foreground hover:text-primary"
            >
              <ChevronDown size={10} /> 顶栏
            </button>
            <span className="text-border-strong">·</span>
            <button
              type="button"
              onClick={() => handleToggleChrome("all")}
              className="hover:text-foreground"
            >
              Tab 全部
            </button>
            {!chrome.showLayers && (
              <>
                <span className="text-border-strong">·</span>
                <button
                  type="button"
                  onClick={onBackToEditor}
                  className="hover:text-foreground"
                >
                  返回建模
                </button>
              </>
            )}
          </div>
        )}

        {!chrome.showLayers && (
          <button
            type="button"
            data-testid="ps-restore-layers"
            aria-label="展开图层面板"
            title="展开图层面板 (F7 / Shift+Tab)"
            onClick={() => handleToggleChrome("showLayers")}
            className="absolute top-1/2 right-0 z-30 flex h-10 w-4 -translate-y-1/2 items-center justify-center rounded-l-lg border border-r-0 border-border-strong bg-background/85 text-muted opacity-55 shadow-sm backdrop-blur transition-opacity hover:opacity-100 hover:text-foreground"
          >
            <PanelRightOpen size={10} />
          </button>
        )}

        <DecomposeStage
          ctrl={viewCtrl}
          backdrop={backdrop}
          compactToolbar
          readOnly={readOnly}
          agentLocked={agentLocked}
          macTopFlush={macTopFlush}
          showBackToLibrary={Boolean(topFlush)}
          workspaceMode={effectiveMode}
          onChangeWorkspaceMode={handleChangeWorkspaceMode}
          showTopBar={chrome.showTopBar}
          showStatusBar={chrome.showStatusBar}
          spacePanning={spacePanning}
          chrome={chrome}
          onToggleChrome={handleToggleChrome}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onBackToEditor={onBackToEditor}
          actionsRef={stageActionsRef}
        />
      </div>

      {chrome.showLayers && (
        <LayerPsPanel
          ctrl={viewCtrl}
          actionBusy={actionBusy}
          agentLocked={agentLocked}
          readOnly={readOnly}
          macTopFlush={macTopFlush}
          hasLocalPreview={readOnly && previewHidden !== null}
          onResetLocalPreview={() => {
            setPreviewHidden(null);
            soloSnapshotRef.current = null;
          }}
          onToggleEditMode={() => handleChangeWorkspaceMode(readOnly ? "edit" : "readonly")}
          onToggleLayerVisibility={handleToggleLayerVisibility}
          sourceLinked={sourceLinked}
          psdRevision={psdRevision}
          width={chrome.layersWidth}
          onResizeWidth={handleResizeLayersWidth}
          onCollapse={() => handleToggleChrome("showLayers")}
          onSoloLayer={handleSoloLayer}
          onShowAllLayers={handleShowAllLayers}
          onSyncPsd={onSyncPsd}
          onMigrateSourceLayers={onMigrateSourceLayers}
          onAttach={onAttach}
        />
      )}

      {shortcutsOpen && <LayerPsShortcutsModal onClose={() => setShortcutsOpen(false)} />}
    </div>
  );
}

import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { Button } from "../../shared/ui/button";
import { decomposeLayerImageUrl, type MaskStroke } from "./decompose-api";
import {
  findDecomposeLayer,
  type DecomposeBackdrop,
  type DecomposeController,
  type DecomposeMaskTool,
} from "./decompose-controller";
import {
  MODE_TABS,
  collectVisibleRenderLayers,
  normalizeRect,
  pointsToSvgPath,
  resolveLayerBounds,
  zoomStageAt,
  type DraftStroke,
  type StageBackdrop,
  type StageView,
} from "./decompose-stage-helpers";
import type { LayerChromeState, LayerWorkspaceMode } from "./layer-ps-hotkeys";
import {
  LayerStageFooter,
  LayerStageTopBar,
  type LayerChromeToggleKey,
} from "./layer-stage-chrome";
import { LayerSelectionBar } from "./layer-selection-bar";
import {
  LayerBboxHighlightSvg,
  placeViewportBadge,
  type CanvasBox,
} from "./layer-context-overlay";

/** 供 LayerPsWorkspace 统一分发 PS 快捷键的画布命令句柄。 */
export interface DecomposeStageActions {
  zoom(act: "in" | "out" | "fit" | "100"): void;
  hasSelection(): boolean;
  closePolygon(): boolean;
  clearSelection(): void;
  eraseSelection(): Promise<void>;
  smartInpaintSelection(): Promise<void>;
  triggerExtractSelection(): void;
}

/** 拆图中心画布：承载 RSI 四视图、单层「组件 + 整体」检视、树悬停定位与 PS 工具选区交互。 */
export function DecomposeStage({
  ctrl,
  backdrop: backdropOverride,
  compactToolbar = false,
  readOnly = false,
  agentLocked = false,
  macTopFlush = false,
  showBackToLibrary = false,
  workspaceMode,
  onChangeWorkspaceMode,
  showTopBar = true,
  showStatusBar = true,
  spacePanning = false,
  chrome,
  onToggleChrome,
  onOpenShortcuts,
  onBackToEditor,
  actionsRef,
}: {
  ctrl: DecomposeController;
  backdrop?: DecomposeBackdrop;
  compactToolbar?: boolean;
  readOnly?: boolean;
  agentLocked?: boolean;
  macTopFlush?: boolean;
  showBackToLibrary?: boolean;
  workspaceMode?: LayerWorkspaceMode;
  onChangeWorkspaceMode?(next: LayerWorkspaceMode): void;
  showTopBar?: boolean;
  showStatusBar?: boolean;
  spacePanning?: boolean;
  chrome?: LayerChromeState;
  onToggleChrome?(key: LayerChromeToggleKey): void;
  onOpenShortcuts?(): void;
  onBackToEditor?(): void;
  actionsRef?: MutableRefObject<DecomposeStageActions | null>;
}) {
  const {
    sessionId,
    state,
    loading,
    busy,
    selectedLyid,
    hoveredLyid,
    stageMode,
    maskTool,
    brushRadius,
    maskStrokes,
    previewCandidate,
  } = ctrl;

  const vpRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const sourceInputRef = useRef<HTMLInputElement>(null);
  const zoomBtnRef = useRef<HTMLButtonElement>(null);
  const selBadgeRef = useRef<HTMLDivElement>(null);
  const hoverBadgeRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<StageView>({ scale: 1, x: 0, y: 0, auto: true });
  const zoomActRef = useRef<(act: "in" | "out" | "fit" | "100") => void>(() => {});
  const drawPtrRef = useRef<number | null>(null);
  const maskToolRef = useRef<DecomposeMaskTool>(maskTool);
  maskToolRef.current = maskTool;
  const spacePanRef = useRef(spacePanning);
  spacePanRef.current = spacePanning;

  const [localBackdrop, setBackdrop] = useState<StageBackdrop>("checker");
  const activeBackdrop: DecomposeBackdrop = backdropOverride ?? localBackdrop;
  const [polygonPts, setPolygonPts] = useState<Array<[number, number]>>([]);
  const [polygonClosed, setPolygonClosed] = useState(false);
  const [extractRequestTick, setExtractRequestTick] = useState(0);
  const [layerShowWhole, setLayerShowWhole] = useState(true);
  const [dragOverSource, setDragOverSource] = useState(false);
  const [imgError, setImgError] = useState("");
  const [naturalDims, setNaturalDims] = useState<{ w: number; h: number } | null>(null);
  const [draft, setDraft] = useState<DraftStroke | null>(null);
  const missingSource = Boolean(state && !state.initialized && state.hasSourceAsset === false);

  const selectedLayer = state ? findDecomposeLayer(state.layers, selectedLyid) : null;
  const hoveredLayer = state ? findDecomposeLayer(state.layers, hoveredLyid) : null;
  const rsi = state?.latestRsi ?? null;
  const poseStress = state?.latestPoseStress ?? null;
  const canvasW = state?.canvas?.width ?? 0;
  const canvasH = state?.canvas?.height ?? 0;

  // 接触表与 4 面板姿态压测图采用拼版网格坐标，不与单张原画像素坐标系 1:1 对齐。
  const isCanvasAligned =
    previewCandidate === null &&
    stageMode !== "contact" &&
    stageMode !== "pose-stress" &&
    canvasW > 0 &&
    canvasH > 0;

  const selectedBounds = isCanvasAligned && stageMode === "layer" ? resolveLayerBounds(selectedLayer) : null;
  const canShowHover =
    isCanvasAligned &&
    (stageMode === "composite" || stageMode === "layer" || stageMode === "checker") &&
    hoveredLayer !== null &&
    !(stageMode === "layer" && hoveredLayer.lyid === selectedLyid);
  const hoveredBounds = canShowHover ? resolveLayerBounds(hoveredLayer) : null;
  const compositeUrl = rsi?.artifacts.compositeUrl ?? null;
  const showLayerWhole =
    previewCandidate === null && stageMode === "layer" && layerShowWhole && Boolean(compositeUrl);

  const selBoundsRef = useRef<CanvasBox | null>(selectedBounds);
  selBoundsRef.current = selectedBounds;
  const hoverBoundsRef = useRef<CanvasBox | null>(hoveredBounds);
  hoverBoundsRef.current = hoveredBounds;

  const useLiveComposite =
    previewCandidate === null &&
    Boolean(state?.initialized) &&
    Boolean(sessionId) &&
    (stageMode === "composite" || stageMode === "checker") &&
    canvasW > 0 &&
    canvasH > 0;

  const liveLayers = useMemo(
    () => (useLiveComposite && sessionId && state ? collectVisibleRenderLayers(state.layers, sessionId, state.revId) : []),
    [useLiveComposite, sessionId, state],
  );

  const activeImageUrl = (() => {
    if (previewCandidate) return previewCandidate.previewUrl;
    if (!state || !sessionId) return null;
    if (useLiveComposite) return null;
    if (stageMode === "layer") {
      if (!state.initialized || selectedLyid === null) return null;
      return decomposeLayerImageUrl(sessionId, selectedLyid, state.revId);
    }
    if (stageMode === "pose-stress") {
      return poseStress?.artifactUrl ?? null;
    }
    if (!rsi) return null;
    if (stageMode === "composite") return rsi.artifacts.compositeUrl;
    if (stageMode === "diff") return rsi.artifacts.diffUrl;
    if (stageMode === "checker") return rsi.artifacts.checkerUrl;
    return rsi.artifacts.contactUrl;
  })();

  const hasRenderableStage = useLiveComposite || Boolean(activeImageUrl);

  const stageW = isCanvasAligned ? canvasW : (naturalDims?.w ?? (canvasW || 1024));
  const stageH = isCanvasAligned ? canvasH : (naturalDims?.h ?? (canvasH || 1024));
  const drawingEnabled = !readOnly && isCanvasAligned && maskTool !== "none" && !spacePanning;

  useEffect(() => {
    setImgError("");
    setNaturalDims(null);
  }, [activeImageUrl]);

  // 切离多边形套索或点被清空时重置闭合状态。
  useEffect(() => {
    if (maskTool !== "polygon" && polygonPts.length < 3) {
      setPolygonClosed(false);
    }
    if (polygonPts.length === 0 && polygonClosed) {
      setPolygonClosed(false);
    }
  }, [maskTool, polygonPts.length, polygonClosed]);

  // 对外暴露命令句柄，使 LayerPsWorkspace 的全局 PS 快捷键可直接操作画布缩放与选区。
  useEffect(() => {
    if (!actionsRef) return;
    actionsRef.current = {
      zoom: (act) => zoomActRef.current(act),
      hasSelection: () => maskStrokes.length > 0 || polygonPts.length >= 3,
      closePolygon: () => {
        if (polygonPts.length >= 3 && !polygonClosed) {
          setPolygonClosed(true);
          return true;
        }
        return false;
      },
      clearSelection: () => {
        ctrl.clearMaskStrokes();
        setPolygonPts([]);
        setPolygonClosed(false);
      },
      eraseSelection: async () => {
        if (!selectedLayer || !isCanvasAligned || busy) return;
        if (polygonPts.length < 3 && maskStrokes.length === 0) return;
        await ctrl.eraseRegion({
          targetLyid: selectedLayer.lyid,
          ...(polygonPts.length >= 3 ? { polygon: polygonPts } : { maskStrokes }),
        });
        setPolygonPts([]);
        setPolygonClosed(false);
      },
      smartInpaintSelection: async () => {
        if (!selectedLayer || !isCanvasAligned || busy) return;
        if (polygonPts.length < 3 && maskStrokes.length === 0) return;
        await ctrl.smartInpaint({
          targetLyid: selectedLayer.lyid,
          mode: "auto",
          ...(polygonPts.length >= 3 ? { polygon: polygonPts } : { maskStrokes }),
        });
        setPolygonPts([]);
        setPolygonClosed(false);
      },
      triggerExtractSelection: () => {
        if (!selectedLayer || !isCanvasAligned || busy) return;
        if (polygonPts.length < 3 && maskStrokes.length === 0) return;
        setExtractRequestTick((t) => t + 1);
      },
    };
    return () => {
      actionsRef.current = null;
    };
  }, [actionsRef, ctrl, maskStrokes, polygonPts, polygonClosed, selectedLayer, isCanvasAligned, busy]);

  // 选中或悬停图层变化时同步更新屏幕坐标浮标，不重置画布缩放和平移。
  useEffect(() => {
    placeViewportBadge(vpRef.current, selBadgeRef.current, viewRef.current, selectedBounds, false);
    placeViewportBadge(vpRef.current, hoverBadgeRef.current, viewRef.current, hoveredBounds, Boolean(selectedBounds));
  }, [selectedBounds, hoveredBounds, hasRenderableStage]);

  useEffect(() => {
    const host = vpRef.current;
    const node = stageRef.current;
    if (!host || !node || !hasRenderableStage || stageW <= 0 || stageH <= 0) return;

    let pan: { x: number; y: number; ptr: number } | null = null;
    let lastRect: { width: number; height: number } | null = null;

    function apply() {
      const cur = viewRef.current;
      node!.style.transform = `translate(${cur.x}px, ${cur.y}px) scale(${cur.scale})`;
      if (zoomBtnRef.current) {
        zoomBtnRef.current.textContent = `${Math.round(cur.scale * 100)}%`;
      }
      placeViewportBadge(host, selBadgeRef.current, cur, selBoundsRef.current, false);
      placeViewportBadge(host, hoverBadgeRef.current, cur, hoverBoundsRef.current, Boolean(selBoundsRef.current));
    }

    function fit() {
      const rect = host!.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const sx = rect.width / stageW;
      const sy = rect.height / stageH;
      const scale = Math.min(sx, sy) * 0.94;
      const x = (rect.width - stageW * scale) / 2;
      const y = (rect.height - stageH * scale) / 2;
      viewRef.current = { scale, x, y, auto: true };
      apply();
    }

    function zoom(next: number, ax?: number, ay?: number) {
      const rect = host!.getBoundingClientRect();
      const cx = ax ?? rect.width / 2;
      const cy = ay ?? rect.height / 2;
      viewRef.current = zoomStageAt(viewRef.current, next, cx, cy);
      apply();
    }

    zoomActRef.current = (act) => {
      if (act === "fit") fit();
      else if (act === "in") zoom(viewRef.current.scale * 1.25);
      else if (act === "out") zoom(viewRef.current.scale / 1.25);
      else zoom(1);
    };

    fit();

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = host.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.0015);
      zoom(viewRef.current.scale * factor, e.clientX - rect.left, e.clientY - rect.top);
    };

    const onDown = (e: PointerEvent) => {
      if (e.button > 1) return;
      if (e.button === 0 && isCanvasAligned && maskToolRef.current !== "none" && !spacePanRef.current) return;
      pan = {
        x: e.clientX - viewRef.current.x,
        y: e.clientY - viewRef.current.y,
        ptr: e.pointerId,
      };
      host.setPointerCapture(e.pointerId);
      host.dataset.panning = "true";
    };

    const onMove = (e: PointerEvent) => {
      if (!pan || pan.ptr !== e.pointerId) return;
      const nx = e.clientX - pan.x;
      const ny = e.clientY - pan.y;
      viewRef.current = { ...viewRef.current, x: nx, y: ny, auto: false };
      apply();
    };

    const onUp = () => {
      pan = null;
      delete host.dataset.panning;
    };

    const onKey = (e: KeyboardEvent) => {
      if (actionsRef) return;
      const low = e.key.toLowerCase();
      if (low === "f" || e.key === "0") fit();
      else if (e.key === "=" || e.key === "+") zoom(viewRef.current.scale * 1.25);
      else if (e.key === "-") zoom(viewRef.current.scale / 1.25);
    };

    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      // 忽略亚像素级抖动，避免仅切换工具栏/状态提示时误触发缩放或平移偏移。
      if (lastRect && Math.abs(width - lastRect.width) < 1 && Math.abs(height - lastRect.height) < 1) {
        return;
      }
      if (lastRect) {
        if (viewRef.current.auto) {
          fit();
        } else {
          viewRef.current.x += (width - lastRect.width) / 2;
          viewRef.current.y += (height - lastRect.height) / 2;
          apply();
        }
      }
      lastRect = { width, height };
    });

    observer.observe(host);
    host.addEventListener("wheel", onWheel, { passive: false });
    host.addEventListener("pointerdown", onDown);
    host.addEventListener("pointermove", onMove);
    host.addEventListener("pointerup", onUp);
    host.addEventListener("pointercancel", onUp);
    host.addEventListener("lostpointercapture", onUp);
    host.addEventListener("keydown", onKey);

    return () => {
      observer.disconnect();
      host.removeEventListener("wheel", onWheel);
      host.removeEventListener("pointerdown", onDown);
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerup", onUp);
      host.removeEventListener("pointercancel", onUp);
      host.removeEventListener("lostpointercapture", onUp);
      host.removeEventListener("keydown", onKey);
      if (pan && host.hasPointerCapture(pan.ptr)) host.releasePointerCapture(pan.ptr);
      zoomActRef.current = () => {};
    };
  }, [hasRenderableStage, stageW, stageH, isCanvasAligned]);

  function toCanvasCoord(clientX: number, clientY: number): [number, number] {
    const el = svgRef.current;
    if (!el || canvasW <= 0 || canvasH <= 0) return [0, 0];
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return [0, 0];
    const rx = Math.round(((clientX - rect.left) / rect.width) * canvasW);
    const ry = Math.round(((clientY - rect.top) / rect.height) * canvasH);
    const cx = Math.max(0, Math.min(canvasW, rx));
    const cy = Math.max(0, Math.min(canvasH, ry));
    return [cx, cy];
  }

  const stageBgCls =
    stageMode === "checker"
      ? "checker-image"
      : activeBackdrop === "dark"
        ? "bg-slate-950"
        : activeBackdrop === "white"
          ? "bg-white"
          : activeBackdrop === "green"
            ? "bg-[#13c74a]"
            : "checker-image";
  const activeModeLabel = MODE_TABS.find(([id]) => id === stageMode)?.[1] ?? stageMode;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-canvas">
      {showTopBar && (
        <LayerStageTopBar
          ctrl={ctrl}
          compactToolbar={compactToolbar}
          backdropOverride={Boolean(backdropOverride)}
          localBackdrop={localBackdrop}
          onSelectLocalBackdrop={setBackdrop}
          isCanvasAligned={isCanvasAligned}
          selectedLayer={selectedLayer}
          layerShowWhole={layerShowWhole}
          onChangeLayerShowWhole={setLayerShowWhole}
          compositeUrl={compositeUrl}
          zoomBtnRef={zoomBtnRef}
          onZoomAct={(act) => zoomActRef.current(act)}
          workspaceMode={workspaceMode}
          agentLocked={agentLocked}
          macTopFlush={macTopFlush}
          showBackToLibrary={showBackToLibrary}
          onChangeWorkspaceMode={onChangeWorkspaceMode}
          chrome={chrome}
          onToggleChrome={onToggleChrome}
          onOpenShortcuts={onOpenShortcuts}
          onBackToEditor={onBackToEditor}
        />
      )}

      {previewCandidate && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-primary-soft px-3 py-1 text-[11px] text-primary-ink"
        >
          <span className="truncate font-medium">正在预览候选：{previewCandidate.label}</span>
          <Button
            variant="outline"
            className="h-6 px-2 text-[11px]"
            onClick={() => ctrl.setPreviewCandidate(null)}
          >
            返回常规视图
          </Button>
        </div>
      )}

      {!isCanvasAligned && maskTool !== "none" && (
        <div className="shrink-0 border-b border-warning/30 bg-warning-soft px-3 py-1 text-[11px] text-warning">
          当前视图与原画画布坐标不一致，请切换至「合成还原」或「单层检视」后再绘制选区。
        </div>
      )}

      {imgError && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-danger/30 bg-danger-soft px-3 py-1.5 text-xs text-danger"
        >
          <span className="truncate">{imgError}</span>
          <Button
            variant="outline"
            className="h-6 px-2 text-[11px]"
            disabled={busy}
            onClick={() => {
              if (stageMode === "pose-stress") void ctrl.runPoseStressRsi();
              else void ctrl.verifyRsi();
            }}
          >
            {stageMode === "pose-stress" ? "重新压测" : "刷新 RSI"}
          </Button>
        </div>
      )}

      <div
        ref={vpRef}
        tabIndex={0}
        aria-label="拆图预览画布"
        className={`relative min-h-0 flex-1 overflow-hidden data-[panning=true]:cursor-grabbing ${spacePanning || maskTool === "none" ? "cursor-grab" : ""}`}
      >
        {hasRenderableStage ? (
          <div
            ref={stageRef}
            className={`absolute top-0 left-0 origin-top-left shadow-[0_0_0_1px_var(--border-strong),0_6px_24px_rgb(15_23_42/0.1)] ${stageBgCls}`}
            style={{ width: stageW, height: stageH }}
          >
            {showLayerWhole && compositeUrl && (
              <img
                src={compositeUrl}
                alt="角色整体参考底图"
                data-testid="decompose-layer-whole"
                draggable={false}
                className="pointer-events-none absolute inset-0 block h-full w-full select-none"
                style={{ opacity: 0.26, filter: "saturate(0.65)" }}
              />
            )}

            {useLiveComposite ? (
              <div
                data-testid="decompose-live-composite"
                aria-label={`拆图预览 · ${activeModeLabel}`}
                className="relative z-[1] h-full w-full select-none"
                style={{ isolation: "isolate" }}
              >
                {liveLayers.map((layer) => (
                  <img
                    key={`${layer.lyid}:${layer.src}`}
                    data-testid={`live-layer-${layer.lyid}`}
                    src={layer.src}
                    alt={layer.name}
                    draggable={false}
                    className="pointer-events-none absolute block select-none"
                    style={{
                      left: layer.left,
                      top: layer.top,
                      width: layer.width,
                      height: layer.height,
                      opacity: layer.opacity,
                      mixBlendMode: layer.cssBlendMode,
                    }}
                  />
                ))}
              </div>
            ) : (
              <img
                src={activeImageUrl!}
                alt={previewCandidate ? previewCandidate.label : `拆图预览 · ${activeModeLabel}`}
                draggable={false}
                className="relative z-[1] block h-full w-full select-none"
                style={
                  showLayerWhole
                    ? { filter: "drop-shadow(0 0 10px rgba(56, 189, 248, 0.68)) drop-shadow(0 2px 6px rgba(15, 23, 42, 0.45))" }
                    : undefined
                }
                onLoad={(e) => {
                  setImgError("");
                  const img = e.currentTarget;
                  if (!isCanvasAligned && img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalDims({ w: img.naturalWidth, h: img.naturalHeight });
                  }
                }}
                onError={() => {
                  setImgError(`预览图加载失败：${activeImageUrl}`);
                }}
              />
            )}

            {isCanvasAligned && (
              <svg
                ref={svgRef}
                data-testid="decompose-mask-svg"
                viewBox={`0 0 ${canvasW} ${canvasH}`}
                className={
                  drawingEnabled
                    ? "pointer-events-auto absolute inset-0 z-[2] h-full w-full cursor-crosshair touch-none"
                    : "pointer-events-none absolute inset-0 z-[2] h-full w-full"
                }
                onPointerDown={(e) => {
                  if (!drawingEnabled || e.button !== 0) return;
                  e.stopPropagation();
                  const [px, py] = toCanvasCoord(e.clientX, e.clientY);
                  if (maskTool === "polygon") {
                    if (polygonClosed) {
                      setPolygonClosed(false);
                      setPolygonPts([[px, py]]);
                      return;
                    }
                    if (polygonPts.length >= 3) {
                      const [fx, fy] = polygonPts[0]!;
                      const dist = Math.hypot(px - fx, py - fy);
                      const snapThreshold = 12 / Math.max(0.05, viewRef.current.scale);
                      if (dist <= snapThreshold) {
                        setPolygonClosed(true);
                        return;
                      }
                    }
                    setPolygonPts((prev) => [...prev, [px, py]]);
                    return;
                  }
                  if (maskTool === "wand") {
                    if (selectedLyid !== null && !busy) {
                      void ctrl.eraseRegion({ targetLyid: selectedLyid, magicWand: { seed: [px, py], tolerance: 28, contiguous: true } });
                    }
                    return;
                  }
                  drawPtrRef.current = e.pointerId;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  const tool = maskTool === "rect" ? "rect" : "brush";
                  const initPts = tool === "rect" ? [px, py, px, py] : [px, py];
                  setDraft({ tool, points: initPts, radius: brushRadius });
                }}
                onPointerMove={(e) => {
                  if (drawPtrRef.current !== e.pointerId || !draft) return;
                  e.stopPropagation();
                  const [px, py] = toCanvasCoord(e.clientX, e.clientY);
                  if (draft.tool === "rect") {
                    const nextPts = [draft.points[0]!, draft.points[1]!, px, py];
                    setDraft({ ...draft, points: nextPts });
                    return;
                  }
                  const len = draft.points.length;
                  const dx = px - draft.points[len - 2]!;
                  const dy = py - draft.points[len - 1]!;
                  if (dx * dx + dy * dy < 4) return;
                  setDraft({ ...draft, points: [...draft.points, px, py] });
                }}
                onPointerUp={(e) => {
                  if (drawPtrRef.current !== e.pointerId || !draft) return;
                  e.stopPropagation();
                  drawPtrRef.current = null;
                  if (draft.tool === "rect") {
                    const [rx, ry, rw, rh] = normalizeRect(draft.points);
                    if (rw >= 2 && rh >= 2) {
                      const stroke: MaskStroke = { mode: "add", shape: "rect", points: [rx, ry, rw, rh] };
                      ctrl.addMaskStroke(stroke);
                    }
                  } else {
                    const stroke: MaskStroke = {
                      mode: "add",
                      shape: "brush",
                      points: draft.points,
                      radius: draft.radius,
                    };
                    if (maskTool === "eraser" && selectedLyid !== null) {
                      void ctrl.eraseRegion({ targetLyid: selectedLyid, maskStrokes: [stroke], featherPx: 2 });
                    } else if (maskTool === "restore" && selectedLyid !== null) {
                      void ctrl.restoreSource({ targetLyid: selectedLyid, maskStrokes: [stroke], featherPx: 2 });
                    } else {
                      ctrl.addMaskStroke(stroke);
                    }
                  }
                  setDraft(null);
                }}
                onPointerCancel={() => {
                  drawPtrRef.current = null;
                  setDraft(null);
                }}
                onDoubleClick={() => {
                  if (maskTool === "polygon" && polygonPts.length >= 3) {
                    setPolygonClosed(true);
                  }
                }}
              >
                {selectedBounds && (
                  <LayerBboxHighlightSvg
                    canvasW={canvasW}
                    canvasH={canvasH}
                    x={selectedBounds.x}
                    y={selectedBounds.y}
                    w={selectedBounds.w}
                    h={selectedBounds.h}
                    testId="decompose-layer-bbox"
                  />
                )}

                {hoveredBounds && (
                  <LayerBboxHighlightSvg
                    canvasW={canvasW}
                    canvasH={canvasH}
                    x={hoveredBounds.x}
                    y={hoveredBounds.y}
                    w={hoveredBounds.w}
                    h={hoveredBounds.h}
                    color={stageMode === "layer" ? "#f59e0b" : "#38bdf8"}
                    dashed
                    showCrosshairs={false}
                    testId="decompose-hover-bbox"
                  />
                )}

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
                  <g>
                    <polygon
                      points={polygonPts.map(([x, y]) => `${x},${y}`).join(" ")}
                      fill={polygonClosed ? "rgba(56, 189, 248, 0.25)" : "rgba(56, 189, 248, 0.14)"}
                      stroke="rgba(56, 189, 248, 0.95)"
                      strokeDasharray={polygonClosed ? undefined : "6 4"}
                      strokeWidth={2}
                    />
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
                        />
                      );
                    })()
                  ) : (
                    <path
                      d={pointsToSvgPath(draft.points)}
                      fill="none"
                      stroke="rgba(244, 63, 94, 0.55)"
                      strokeWidth={draft.radius * 2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  ))}
              </svg>
            )}
          </div>
        ) : (
          <div className="absolute inset-0 grid content-center justify-items-center gap-3 p-6 text-center text-xs text-muted">
            {loading ? (
              <>
                <div className="size-6 animate-spin rounded-full border-2 border-border border-t-primary" />
                <div role="status">正在加载拆图画布…</div>
              </>
            ) : !state?.initialized ? (
              missingSource ? (
                <div
                  className={`flex max-w-[380px] flex-col items-center gap-3 rounded-xl border-[1.5px] border-dashed px-8 py-7 transition-colors ${
                    dragOverSource ? "border-primary bg-primary-soft" : "border-border-strong bg-surface/60"
                  }`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOverSource(true);
                  }}
                  onDragLeave={() => setDragOverSource(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOverSource(false);
                    const picked = e.dataTransfer.files?.[0];
                    if (picked && !busy) void ctrl.init(picked);
                  }}
                >
                  <p className="m-0 leading-relaxed text-foreground">
                    当前工程尚未导入可拆图源素材，拖入或上传一张 .png / .jpg / .webp 原画（或分层 .psd）即可开始拆图与补底。
                  </p>
                  <input
                    ref={sourceInputRef}
                    type="file"
                    accept=".png,.jpg,.jpeg,.webp,.psd"
                    aria-label="画布上传拆图原画或 PSD 文件"
                    hidden
                    onChange={(e) => {
                      const picked = e.target.files?.[0];
                      e.target.value = "";
                      if (picked) void ctrl.init(picked);
                    }}
                  />
                  <Button
                    data-testid="decompose-stage-upload-source-btn"
                    disabled={busy || !sessionId}
                    onClick={() => sourceInputRef.current?.click()}
                  >
                    {ctrl.busyAction === "init" ? "上传并初始化中…" : "上传原画 PNG / PSD 开始拆图"}
                  </Button>
                </div>
              ) : (
                <>
                  <p className="m-0 max-w-[320px] leading-relaxed text-foreground">
                    {state?.isFlatSingleLayer
                      ? "当前素材为单层原画，初始化编辑态 PSD 后即可开展剥离、原位补底与 RSI 质量对比。"
                      : "尚未初始化编辑态 PSD，初始化后即可在此检视合成还原、差分与单层像素。"}
                  </p>
                  <Button disabled={busy || !sessionId} onClick={() => void ctrl.init()}>
                    初始化编辑态 PSD
                  </Button>
                </>
              )
            ) : stageMode === "layer" ? (
              <p className="m-0">请在左侧 PSD 图层树中选择一个图层以进行单层检视。</p>
            ) : stageMode === "pose-stress" ? (
              <>
                <p className="m-0 max-w-[340px] leading-relaxed text-foreground">
                  当前修订尚未运行姿态压测，请点击「姿态压测」生成 4 面板关节撕裂与表情切换检测图。
                </p>
                <Button variant="outline" disabled={busy} onClick={() => void ctrl.runPoseStressRsi()}>
                  {ctrl.busyAction === "stress-rsi" ? "压测中…" : "立即运行姿态压测"}
                </Button>
              </>
            ) : (
              <>
                <p className="m-0">当前修订尚未生成 RSI 校验预览图。</p>
                <Button variant="outline" disabled={busy} onClick={() => void ctrl.verifyRsi()}>
                  立即刷新 RSI 预览
                </Button>
              </>
            )}
          </div>
        )}

        {hasRenderableStage && selectedLayer && selectedBounds && (
          <div
            ref={selBadgeRef}
            data-testid="decompose-layer-bbox-badge"
            className="pointer-events-none absolute top-0 left-0 z-10 max-w-[calc(100%-20px)] truncate rounded-lg border border-sky-400/80 bg-slate-950/90 px-2 py-0.5 font-mono text-[11px] font-medium text-sky-100 shadow-md"
          >
            {selectedLayer.name} · #{selectedLayer.lyid} · ({selectedBounds.x},{selectedBounds.y}) {selectedBounds.w}×
            {selectedBounds.h}
          </div>
        )}

        {hasRenderableStage && hoveredLayer && hoveredBounds && (
          <div
            ref={hoverBadgeRef}
            data-testid="decompose-hover-badge"
            className={`pointer-events-none absolute top-0 left-0 z-10 max-w-[calc(100%-20px)] truncate rounded-lg border px-2 py-0.5 font-mono text-[11px] font-medium shadow-md ${
              stageMode === "layer"
                ? "border-amber-400/85 bg-slate-950/90 text-amber-100"
                : "border-sky-400/80 bg-slate-950/90 text-sky-100"
            }`}
          >
            {hoveredLayer.name} · #{hoveredLayer.lyid} · ({hoveredBounds.x},{hoveredBounds.y}) {hoveredBounds.w}×
            {hoveredBounds.h}
          </div>
        )}
        {!readOnly && selectedLayer && isCanvasAligned && (
          <LayerSelectionBar
            strokeCount={maskStrokes.length}
            polygonCount={polygonPts.length}
            targetLayerName={selectedLayer.name}
            busy={busy}
            extractRequestTick={extractRequestTick}
            onSmartInpaint={async (mode) => {
              await ctrl.smartInpaint({
                targetLyid: selectedLayer.lyid,
                mode,
                ...(polygonPts.length >= 3 ? { polygon: polygonPts } : { maskStrokes }),
              });
              setPolygonPts([]);
              setPolygonClosed(false);
            }}
            onExtractLayer={async (name, autoSmartInpaint) => {
              const firstRect = maskStrokes.find((s) => s.shape === "rect")?.points;
              await ctrl.batchSplit({
                sourceLyid: selectedLayer.lyid,
                items: [{
                  name,
                  ...(polygonPts.length >= 3
                    ? { polygon: polygonPts }
                    : firstRect
                      ? { regionRect: { x: firstRect[0]!, y: firstRect[1]!, width: firstRect[2]!, height: firstRect[3]! } }
                      : {}),
                  autoSmartInpaint,
                }],
              });
              setPolygonPts([]);
              setPolygonClosed(false);
            }}
            onErase={async () => {
              await ctrl.eraseRegion({
                targetLyid: selectedLayer.lyid,
                ...(polygonPts.length >= 3 ? { polygon: polygonPts } : { maskStrokes }),
              });
              setPolygonPts([]);
              setPolygonClosed(false);
            }}
            onRestore={async () => {
              await ctrl.restoreSource({
                targetLyid: selectedLayer.lyid,
                ...(polygonPts.length >= 3 ? { polygon: polygonPts } : { maskStrokes }),
              });
              setPolygonPts([]);
              setPolygonClosed(false);
            }}
            onDefringe={async () => {
              await ctrl.defringeEdge({
                targetLyid: selectedLayer.lyid,
                ...(polygonPts.length >= 3 ? { polygon: polygonPts } : { maskStrokes }),
              });
              setPolygonPts([]);
              setPolygonClosed(false);
            }}
            onClear={() => {
              ctrl.clearMaskStrokes();
              setPolygonPts([]);
              setPolygonClosed(false);
            }}
          />
        )}
      </div>

      {showStatusBar && (
        <LayerStageFooter
          revId={state?.revId ?? null}
          canvas={state?.canvas ?? null}
          previewActive={Boolean(previewCandidate)}
          activeModeLabel={activeModeLabel}
          maskTool={maskTool}
          brushRadius={brushRadius}
          spacePanning={spacePanning}
          selectedLayer={selectedLayer}
          maskStrokes={maskStrokes}
          rsi={rsi}
          poseStress={poseStress}
          workspaceMode={workspaceMode}
          agentLocked={agentLocked}
          onHide={onToggleChrome ? () => onToggleChrome("showStatusBar") : undefined}
        />
      )}
    </div>
  );
}

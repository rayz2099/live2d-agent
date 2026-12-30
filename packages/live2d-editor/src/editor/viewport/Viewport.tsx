import { type ReactNode, useEffect, useRef } from 'react';
import { GLRenderer } from '../../render/gl';
import { assets } from '../../store/assets';
import { docStore } from '../../store/doc';
import { getGhostScene, getScene } from '../../store/scene';
import { toast, uiStore } from '../../store/ui';
import { ViewportController } from './controller';
import { drawOverlay } from './overlay';
import { setTelemetryCursor, setTelemetryFps, viewportTelemetry } from './telemetry';

/** 暴露给宿主（render-capture.ts / bridge.ts）的视口相机与快照接口。 */
export const viewportApi: {
  controller: ViewportController | null;
  frame: () => void;
  frameSelection: () => void;
  zoom100: () => void;
  markUserCamera: () => void;
  size: () => [number, number];
  getCanvas: () => HTMLCanvasElement | null;
  invalidate: () => void;
} = {
  controller: null,
  frame: () => {},
  frameSelection: () => {},
  zoom100: () => {},
  markUserCamera: () => {},
  size: () => [800, 600],
  getCanvas: () => null,
  invalidate: () => {},
};

/** 60fps 双画布视口：WebGL2 实机合成层 + Canvas2D 交互覆盖层（状态栏已迁至顶部全宽 StatusLine）。 */
export function Viewport({ viewportOverlaySlot }: { viewportOverlaySlot?: ReactNode }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const glRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const backdrop = uiStore.get().view.backdrop;
  const viewBackdropRef = useRef(backdrop);
  viewBackdropRef.current = backdrop;

  useEffect(() => {
    const host = hostRef.current;
    const glCanvas = glRef.current;
    const overlay = overlayRef.current;
    if (!host || !glCanvas || !overlay) return;

    let renderer: GLRenderer | null = null;
    try {
      renderer = new GLRenderer(glCanvas, { alpha: true, preserveDrawingBuffer: true });
      renderer.source = assets.asTextureSource();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
      return;
    }

    const ctx = overlay.getContext('2d');
    if (!ctx) return;

    let glDirty = true;
    let overlayDirty = true;
    const invalidateAll = () => {
      glDirty = true;
      overlayDirty = true;
    };
    const invalidateOverlay = () => {
      overlayDirty = true;
    };
    let autoFitActive = true;
    let prevAutoFitW = 0;
    let prevAutoFitH = 0;
    const markUserCamera = () => {
      autoFitActive = false;
    };
    const controller = new ViewportController(host, invalidateOverlay, markUserCamera);
    controller.attach();
    viewportApi.controller = controller;
    viewportApi.invalidate = invalidateAll;
    viewportApi.markUserCamera = markUserCamera;
    viewportApi.getCanvas = () => glCanvas;
    viewportApi.size = () => [host.clientWidth, host.clientHeight];

    const fitBounds = (onlySelection: boolean) => {
      const project = docStore.get();
      const scene = getScene();
      const ui = uiStore.get();
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      const grow = (x: number, y: number) => {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      };
      if (onlySelection) {
        for (const id of ui.selection.meshIds) {
          const mesh = scene.meshes[id];
          if (!mesh) continue;
          for (let i = 0; i + 1 < mesh.positions.length; i += 2) grow(mesh.positions[i]!, mesh.positions[i + 1]!);
        }
        for (const id of ui.selection.deformerIds) {
          const def = scene.deformers[id];
          if (!def?.worldLattice) continue;
          for (let i = 0; i + 1 < def.worldLattice.length; i += 2) grow(def.worldLattice[i]!, def.worldLattice[i + 1]!);
        }
      }
      if (!Number.isFinite(minX)) {
        minX = 0;
        minY = 0;
        maxX = project.canvas.width;
        maxY = project.canvas.height;
      }
      const bw = Math.max(100, maxX - minX);
      const bh = Math.max(100, maxY - minY);
      const vw = Math.max(200, host.clientWidth - 48);
      const vh = Math.max(200, host.clientHeight - 48);
      const zoom = Math.max(0.05, Math.min(8, Math.min(vw / bw, vh / bh)));
      uiStore.patch({ camera: { x: (minX + maxX) / 2, y: (minY + maxY) / 2, zoom } });
      if (!onlySelection) {
        autoFitActive = true;
        prevAutoFitW = host.clientWidth;
        prevAutoFitH = host.clientHeight;
      } else {
        autoFitActive = false;
      }
      invalidateAll();
    };

    viewportApi.frame = () => fitBounds(false);
    viewportApi.frameSelection = () => fitBounds(true);
    viewportApi.zoom100 = () => {
      autoFitActive = false;
      const cur = uiStore.get().camera;
      uiStore.patch({ camera: { ...cur, zoom: 1 } });
      invalidateAll();
    };

    // 拆分 WebGL2 场景脏标记与 Canvas2D 叠加层脏标记，避免切工具/悬停/开弹窗触发全量重绘
    const snapGlState = () => {
      const ui = uiStore.get();
      return {
        camera: ui.camera,
        paramValues: ui.paramValues,
        activeClipId: ui.activeClipId,
        time: ui.time,
        playing: ui.playing,
        physicsEnabled: ui.physicsEnabled,
        physicsWind: ui.physicsWind,
        ghostProject: ui.ghostProject,
        clipping: ui.view.clipping,
        physicsView: ui.view.physics,
        mode: ui.mode,
      };
    };
    let prevGl = snapGlState();
    const onUiChange = () => {
      const next = snapGlState();
      const sceneChanged =
        next.camera !== prevGl.camera ||
        next.paramValues !== prevGl.paramValues ||
        next.activeClipId !== prevGl.activeClipId ||
        next.time !== prevGl.time ||
        next.playing !== prevGl.playing ||
        next.physicsEnabled !== prevGl.physicsEnabled ||
        next.physicsWind !== prevGl.physicsWind ||
        next.ghostProject !== prevGl.ghostProject ||
        next.clipping !== prevGl.clipping ||
        next.physicsView !== prevGl.physicsView ||
        next.mode !== prevGl.mode;
      prevGl = next;
      if (sceneChanged) glDirty = true;
      overlayDirty = true;
    };

    const unsubs = [docStore.subscribe(invalidateAll), uiStore.subscribe(onUiChange), assets.subscribe(invalidateAll)];

    let lastW = 0;
    let lastH = 0;
    let lastDpr = 0;

    const paintFrame = (dtSec: number, forceGl = false) => {
      const dpr = window.devicePixelRatio || 1;
      const w = host.clientWidth;
      const h = host.clientHeight;
      let resized = false;
      if (w !== lastW || h !== lastH || dpr !== lastDpr) {
        lastW = w;
        lastH = h;
        lastDpr = dpr;
        glCanvas.width = Math.max(1, Math.round(w * dpr));
        glCanvas.height = Math.max(1, Math.round(h * dpr));
        overlay.width = Math.max(1, Math.round(w * dpr));
        overlay.height = Math.max(1, Math.round(h * dpr));
        resized = true;
      }
      const ui = uiStore.get();
      const project = docStore.get();
      const scene = getScene(dtSec);

      if (glDirty || forceGl || resized) {
        renderer!.renderScene(
          scene,
          {
            x: ui.camera.x,
            y: ui.camera.y,
            scale: ui.camera.zoom * dpr,
            width: glCanvas.width,
            height: glCanvas.height,
          },
          {
            clear: [0, 0, 0, 0],
            clippingEnabled: ui.view.clipping,
          },
        );

        const ghost = getGhostScene();
        if (ghost) {
          renderer!.renderGhost(ghost, {
            x: ui.camera.x,
            y: ui.camera.y,
            scale: ui.camera.zoom * dpr,
            width: glCanvas.width,
            height: glCanvas.height,
          });
        }
        glDirty = false;
      }

      if (overlayDirty || forceGl || resized) {
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawOverlay(ctx, {
          project,
          scene,
          camera: ui.camera,
          selection: ui.selection,
          view: ui.view,
          tool: ui.tool,
          editLevel: ui.editLevel,
          playing: ui.playing,
          independentBox: ui.independentBox,
          brushRadius: ui.tool === 'brushSelect' ? ui.brushRadius : 0,
          glueSourceMeshId: controller.glueSourceMeshId,
          cursorWorld: controller.cursorWorld,
          lassoPoints: controller.lassoPoints,
          deformPathDraft: controller.deformPathDraft,
          activeAnnotationStroke: controller.activeAnnotationStroke,
          activeAnnotationRect: controller.activeAnnotationRect,
          annotations: ui.annotations,
          width: w,
          height: h,
        });
        ctx.restore();
        overlayDirty = false;
      }
    };

    const ro = new ResizeObserver(() => {
      controller.syncHostRect();
      const w = host.clientWidth;
      const h = host.clientHeight;
      // 仅在保持自动贴合模式且视口尺寸实质变化（如切动画模式展开时间轴或折叠侧栏）时重算 fit，避免打断手动缩放。
      if (autoFitActive && w > 64 && h > 64 && (Math.abs(w - prevAutoFitW) > 8 || Math.abs(h - prevAutoFitH) > 8)) {
        fitBounds(false);
      } else {
        invalidateAll();
      }
      paintFrame(0, true);
    });
    ro.observe(host);

    let raf = 0;
    let lastTs = performance.now();
    let fpsWindowStart = lastTs;
    let fpsFrames = 0;
    let wasContinuous = false;
    let lastCoordTick = 0;

    const tick = (now: number) => {
      const dtSec = Math.min(0.05, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;
      const ui = uiStore.get();
      // 只读浏览及 AI 录制 MP4 期间仍须推进播放头与预览求值，不写 docStore。
      const isPlayingAnim = ui.mode === 'animation' && ui.playing;
      if (isPlayingAnim) {
        const clip = docStore.get().clips.find((c) => c.id === ui.activeClipId) ?? docStore.get().clips[0];
        if (clip && clip.duration > 0) {
          let nextT = ui.time + dtSec;
          if (clip.loop) nextT %= clip.duration;
          else if (nextT >= clip.duration) {
            nextT = clip.duration;
            uiStore.patch({ playing: false });
          }
          uiStore.patch({ time: nextT });
          invalidateAll();
        }
      }
      const needsPhysicsTick = ui.physicsEnabled && (ui.view.physics || isPlayingAnim) && docStore.get().physics.groups.length > 0;
      const continuous = isPlayingAnim || needsPhysicsTick;
      if (continuous) {
        if (!wasContinuous) {
          wasContinuous = true;
          fpsFrames = 0;
          fpsWindowStart = now;
        }
        paintFrame(dtSec, needsPhysicsTick);
        fpsFrames++;
        const elapsedSec = (now - fpsWindowStart) / 1000;
        if (elapsedSec >= 0.5) {
          setTelemetryFps(Math.round(fpsFrames / elapsedSec));
          fpsFrames = 0;
          fpsWindowStart = now;
        }
      } else {
        if (wasContinuous || viewportTelemetry.get().fps !== null) {
          wasContinuous = false;
          fpsFrames = 0;
          fpsWindowStart = now;
          setTelemetryFps(null);
        }
        if (glDirty || overlayDirty) {
          paintFrame(dtSec, false);
        }
      }
      if (controller.cursorWorld === null) {
        setTelemetryCursor(null);
      } else if (now - lastCoordTick > 60) {
        setTelemetryCursor(controller.cursorWorld);
        lastCoordTick = now;
      }
      raf = requestAnimationFrame(tick);
    };

    const syncBackdrop = () => {
      const next = uiStore.get().view.backdrop;
      // dark 背景需显式挂载 is-dark-bg，否则主题样式永远无法切到深色底。
      host.className = `l2d-viewport-wrap${next === 'checker' ? ' is-checker' : next === 'light' ? ' is-light-bg' : ' is-dark-bg'}`;
    };
    unsubs.push(uiStore.subscribe(syncBackdrop));
    syncBackdrop();

    controller.syncHostRect();
    fitBounds(false);
    paintFrame(0);
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      controller.detach();
      for (const unsub of unsubs) unsub();
      setTelemetryCursor(null);
      viewportApi.controller = null;
      viewportApi.getCanvas = () => null;
      renderer?.dispose();
    };
  }, []);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 }}>
      <div ref={hostRef} className="l2d-viewport-wrap is-checker">
        <canvas ref={glRef} className="l2d-viewport-canvas" />
        <canvas ref={overlayRef} className="l2d-viewport-canvas" />
        {viewportOverlaySlot && <div className="l2d-viewport-overlay-slot">{viewportOverlaySlot}</div>}
      </div>
    </div>
  );
}

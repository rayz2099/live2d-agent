import { worldToParentLocal } from '../../core/eval';
import type { CanvasAnnotation } from '../../core/model';
import { warpInversePoint, warpTransformPoint } from '../../core/warp';
import {
  bendByDeformPathAtCurrentPose,
  buildDeformPathDragBaseline,
  createDeformPath,
} from '../../store/actions/deformPath';
import type { DeformPathDragBaseline } from '../../core/curvatureRig';
import { translateMeshVertices } from '../../store/actions/mesh';
import { insertMeshVertexAtWorld } from '../../store/actions/meshTopology';
import { nearestGridCoordinate } from '../../store/actions/keyform';
import { docStore } from '../../store/doc';
import { getScene, screenToWorld } from '../../store/scene';
import { notifyLockedHint, patchSelection, toast, uiStore } from '../../store/ui';
import { openContextMenu } from '../contextMenu';
import {
  applyBrushSelection,
  applyLassoSelection,
  handleGlueCanvasClick,
  hitTopMeshAtWorld,
} from './toolHandlers';
import {
  applyBoxScaleOrRotate,
  applyRotationDelta,
  applyRotationPivotDelta,
  computeRotationHandles,
  computeSelectionBox,
  hitMeshTriangles,
  isMeshSelectable,
  nudgeSelection,
  type BoxHandleId,
  type SelectionBoxBounds,
} from './transformOps';

type DragMode =
  | { kind: 'pan'; startX: number; startY: number; camX: number; camY: number }
  | { kind: 'vertex'; meshId: string; vertIndices: number[]; lastW: [number, number] }
  | { kind: 'warpPoint'; deformerId: string; pointIndices: number[]; lastW: [number, number]; containerOnly: boolean }
  | { kind: 'rotationAngle'; deformerId: string; pivotW: [number, number]; lastRad: number }
  | { kind: 'rotationPivot'; deformerId: string; lastW: [number, number] }
  | { kind: 'greenBoxRotate'; originW: [number, number]; lastRad: number }
  | {
      kind: 'greenBoxScale';
      handle: Exclude<BoxHandleId, 'rotate'>;
      bounds: SelectionBoxBounds;
      lastW: [number, number];
    }
  | { kind: 'greenBoxMove'; lastW: [number, number] }
  | { kind: 'lasso'; points: [number, number][]; add: boolean; sub: boolean }
  | { kind: 'brushPaint'; sub: boolean }
  | {
      kind: 'deformPathPoint';
      pathId: string;
      pointIdx: number;
      targetPoints: [number, number][];
      baseline: DeformPathDragBaseline;
    }
  | { kind: 'annotate'; startW: [number, number]; curW: [number, number] }
  | { kind: 'brushRadius'; startX: number; startRadius: number }
  | null;

/** 视口交互控制器：负责平移/缩放、精确三角形命中、旋转臂/绿框直接操纵、套索、笔刷与红线标注。 */
export class ViewportController {
  private host: HTMLElement;
  private onDirty: () => void;
  private onUserCameraMove?: () => void;
  private drag: DragMode = null;
  private pointerInside = false;
  spaceDown = false;
  bKeyDown = false;
  cursorWorld: [number, number] | null = null;
  lassoPoints: [number, number][] = [];
  deformPathDraft: [number, number][] = [];
  glueSourceMeshId: string | null = null;
  activeAnnotationRect: { x: number; y: number; w: number; h: number } | null = null;
  activeAnnotationStroke: number[] = [];

  private unsubUi: (() => void) | null = null;
  private unsubDoc: (() => void) | null = null;
  private lastDraftKey = '';
  // 缓存画布矩形避免 pointermove 期间反复读取 getBoundingClientRect() 触发同步布局回流。
  private hostRect: { left: number; top: number; width: number; height: number } = {
    left: 0,
    top: 0,
    width: 1,
    height: 1,
  };

  constructor(host: HTMLElement, onDirty: () => void, onUserCameraMove?: () => void) {
    this.host = host;
    this.onDirty = onDirty;
    this.onUserCameraMove = onUserCameraMove;
  }

  /** 同步缓存视口宿主矩形，供高频 pointermove 无回流换算世界坐标。 */
  syncHostRect(): void {
    const rect = this.host.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : this.host.clientWidth || 1;
    const height = rect.height > 0 ? rect.height : this.host.clientHeight || 1;
    this.hostRect = { left: rect.left, top: rect.top, width, height };
  }

  private onWindowLayoutChange = (): void => {
    this.syncHostRect();
  };

  attach(): void {
    this.syncHostRect();
    this.host.addEventListener('pointerenter', this.onPointerEnter);
    this.host.addEventListener('pointerleave', this.onPointerLeave);
    this.host.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    window.addEventListener('blur', this.onPointerUp);
    window.addEventListener('resize', this.onWindowLayoutChange);
    window.addEventListener('scroll', this.onWindowLayoutChange, { capture: true, passive: true });
    window.addEventListener('keydown', this.onKeyDown, true);
    this.host.addEventListener('wheel', this.onWheel, { passive: false });
    this.host.addEventListener('contextmenu', this.onContextMenu);
    this.lastDraftKey = `${uiStore.get().tool}:${uiStore.get().selection.meshIds[0] ?? ''}:${docStore.epoch}`;
    const checkDraftReset = (): void => {
      const uiNow = uiStore.get();
      if (uiNow.tool !== 'glue' && this.glueSourceMeshId) {
        this.glueSourceMeshId = null;
        this.onDirty();
      }
      const key = `${uiNow.tool}:${uiNow.selection.meshIds[0] ?? ''}:${docStore.epoch}`;
      if (key !== this.lastDraftKey) {
        this.lastDraftKey = key;
        if (this.deformPathDraft.length > 0) {
          this.deformPathDraft = [];
          this.onDirty();
        }
      }
    };
    this.unsubUi = uiStore.subscribe(checkDraftReset);
    this.unsubDoc = docStore.subscribe(checkDraftReset);
  }

  detach(): void {
    this.host.removeEventListener('pointerenter', this.onPointerEnter);
    this.host.removeEventListener('pointerleave', this.onPointerLeave);
    this.host.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    window.removeEventListener('blur', this.onPointerUp);
    window.removeEventListener('resize', this.onWindowLayoutChange);
    window.removeEventListener('scroll', this.onWindowLayoutChange, { capture: true });
    window.removeEventListener('keydown', this.onKeyDown, true);
    this.host.removeEventListener('wheel', this.onWheel);
    this.host.removeEventListener('contextmenu', this.onContextMenu);
    this.unsubUi?.();
    this.unsubDoc?.();
    this.unsubUi = null;
    this.unsubDoc = null;
  }

  private needsCursorOverlayRepaint(): boolean {
    return uiStore.get().tool === 'brushSelect' || this.deformPathDraft.length > 0;
  }

  private onPointerEnter = (e: PointerEvent): void => {
    this.pointerInside = true;
    this.syncHostRect();
    this.cursorWorld = this.toWorld(e.clientX, e.clientY);
    if (this.needsCursorOverlayRepaint()) this.onDirty();
  };

  private onPointerLeave = (): void => {
    this.pointerInside = false;
    // 未拖拽时移出画布立刻清空坐标，防止移至时间轴或侧栏仍显示画布外坐标。
    if (!this.drag) {
      this.cursorWorld = null;
      if (this.needsCursorOverlayRepaint()) this.onDirty();
    }
  };

  private commitDeformPathDraft(meshId: string): void {
    const draftPts = this.deformPathDraft;
    this.deformPathDraft = [];
    if (draftPts.length < 2) {
      this.onDirty();
      return;
    }
    try {
      createDeformPath(meshId, draftPts);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
    this.onDirty();
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    // 隐藏状态下（如图层 PS 工作区）不抢占 capture 阶段 Escape/Enter。
    if (this.host.offsetParent === null) return;
    const ui = uiStore.get();
    if (ui.tool !== 'deformPath' || this.deformPathDraft.length === 0) return;
    if (e.key === 'Escape') {
      // 在 capture 阶段拦截 Esc，仅取消草稿而不误清当前选中网格。
      e.preventDefault();
      e.stopPropagation();
      this.deformPathDraft = [];
      this.onDirty();
    } else if (e.key === 'Enter' && this.deformPathDraft.length >= 2) {
      const meshId = ui.selection.meshIds[0];
      if (meshId) {
        e.preventDefault();
        e.stopPropagation();
        this.commitDeformPathDraft(meshId);
      }
    }
  };

  private onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    const ui = uiStore.get();
    if (ui.tool === 'deformPath' && this.deformPathDraft.length > 0) {
      if (this.deformPathDraft.length >= 2) {
        const meshId = ui.selection.meshIds[0];
        if (meshId) this.commitDeformPathDraft(meshId);
      } else {
        this.deformPathDraft = [];
        this.onDirty();
      }
      return;
    }
    this.syncHostRect();
    const world = this.toWorld(e.clientX, e.clientY);
    const [sx, sy] = this.localCoords(e.clientX, e.clientY);
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    const scene = getScene();
    let targetKind: 'mesh' | 'deformer' | null = null;
    let targetId: string | null = null;

    if (ui.view.rotationArm) {
      for (const def of Object.values(scene.deformers)) {
        if (def.kind !== 'rotation' || !def.visible) continue;
        const handles = computeRotationHandles(def, ui.camera, w, h, ui.selection.deformerIds.includes(def.id));
        if (!handles) continue;
        if (
          dist2(handles.pivotScreen[0], handles.pivotScreen[1], sx, sy) <= 9 * 9 ||
          dist2(handles.tipScreen[0], handles.tipScreen[1], sx, sy) <= 9 * 9
        ) {
          if (!ui.selection.deformerIds.includes(def.id)) {
            patchSelection({ deformerIds: [def.id], meshIds: [], partIds: [], glueId: null });
          }
          targetKind = 'deformer';
          targetId = def.id;
          break;
        }
      }
    }
    if (!targetId) {
      const hitMeshId = hitTopMeshAtWorld(world[0], world[1]);
      if (hitMeshId) {
        if (!ui.selection.meshIds.includes(hitMeshId)) {
          patchSelection({ meshIds: [hitMeshId], deformerIds: [], partIds: [], glueId: null });
        }
        targetKind = 'mesh';
        targetId = hitMeshId;
      } else if (ui.selection.meshIds[0]) {
        targetKind = 'mesh';
        targetId = ui.selection.meshIds[0];
      } else if (ui.selection.deformerIds[0]) {
        targetKind = 'deformer';
        targetId = ui.selection.deformerIds[0];
      }
    }
    openContextMenu({
      scope: 'canvas',
      clientX: e.clientX,
      clientY: e.clientY,
      worldPos: world,
      targetKind,
      targetId,
      readOnly: ui.readOnly,
      agentLocked: ui.agentLocked,
    });
  };

  private localCoords(clientX: number, clientY: number): [number, number] {
    return [clientX - this.hostRect.left, clientY - this.hostRect.top];
  }

  private toWorld(clientX: number, clientY: number): [number, number] {
    const [sx, sy] = this.localCoords(clientX, clientY);
    const { camera } = uiStore.get();
    return screenToWorld(sx, sy, camera, this.hostRect.width, this.hostRect.height);
  }

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.syncHostRect();
    const { camera } = uiStore.get();
    const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
    const nextZoom = Math.max(0.05, Math.min(16, camera.zoom * factor));
    const [sx, sy] = this.localCoords(e.clientX, e.clientY);
    const w = this.hostRect.width;
    const h = this.hostRect.height;
    const before = screenToWorld(sx, sy, camera, w, h);
    const afterX = before[0] - (sx - w / 2) / nextZoom;
    const afterY = before[1] - (sy - h / 2) / nextZoom;
    uiStore.patch({ camera: { x: afterX, y: afterY, zoom: nextZoom } });
    this.onUserCameraMove?.();
    this.onDirty();
  };

  private onPointerDown = (e: PointerEvent): void => {
    this.syncHostRect();
    const ui = uiStore.get();
    if (e.button === 1 || this.spaceDown) {
      this.drag = {
        kind: 'pan',
        startX: e.clientX,
        startY: e.clientY,
        camX: ui.camera.x,
        camY: ui.camera.y,
      };
      return;
    }
    if (e.button !== 0) return;

    const world = this.toWorld(e.clientX, e.clientY);
    if (ui.tool === 'brushSelect' && this.bKeyDown) {
      this.drag = { kind: 'brushRadius', startX: e.clientX, startRadius: ui.brushRadius };
      return;
    }
    if (ui.tool === 'annotate') {
      this.drag = { kind: 'annotate', startW: world, curW: world };
      this.activeAnnotationRect = { x: world[0], y: world[1], w: 0, h: 0 };
      this.onDirty();
      return;
    }
    if (ui.tool === 'lasso') {
      this.lassoPoints = [world];
      this.drag = { kind: 'lasso', points: this.lassoPoints, add: e.shiftKey, sub: e.altKey };
      this.onDirty();
      return;
    }
    if (ui.tool === 'brushSelect') {
      applyBrushSelection(world[0], world[1], ui.brushRadius, e.shiftKey, e.altKey);
      this.drag = { kind: 'brushPaint', sub: e.altKey };
      this.onDirty();
      return;
    }
    if (ui.tool === 'glue') {
      if (ui.readOnly || ui.agentLocked) {
        notifyLockedHint();
        return;
      }
      handleGlueCanvasClick(world[0], world[1], this.glueSourceMeshId, (next) => {
        this.glueSourceMeshId = next;
      });
      this.onDirty();
      return;
    }
    if (ui.tool === 'deformPath') {
      const lockedPath = ui.readOnly || ui.agentLocked;
      if (lockedPath) {
        notifyLockedHint();
        return;
      }
      const project = docStore.get();
      const sceneNow = getScene();
      const tolPath = 10 / ui.camera.zoom;
      // 仅对可见且可选中的网格 DeformPath 做命中检测，并复用当前场景缓存避免 O(paths) 重复求值。
      for (const path of project.authoring.paths) {
        const sm = sceneNow.meshes[path.mesh];
        if (!sm?.visible || !isMeshSelectable(project, path.mesh)) continue;
        const pts: [number, number][] = path.points.map((pt) => [
          pt.wa * (sm.positions[pt.a * 2] ?? 0) + pt.wb * (sm.positions[pt.b * 2] ?? 0) + pt.wc * (sm.positions[pt.c * 2] ?? 0),
          pt.wa * (sm.positions[pt.a * 2 + 1] ?? 0) + pt.wb * (sm.positions[pt.b * 2 + 1] ?? 0) + pt.wc * (sm.positions[pt.c * 2 + 1] ?? 0),
        ]);
        for (let i = 0; i < pts.length; i++) {
          if (Math.hypot(pts[i]![0] - world[0], pts[i]![1] - world[1]) <= tolPath) {
            const baseline = buildDeformPathDragBaseline(project, path.id, ui.paramValues);
            docStore.beginGesture('沿变形路径弯曲网格');
            this.drag = {
              kind: 'deformPathPoint',
              pathId: path.id,
              pointIdx: i,
              targetPoints: pts.map((p) => [p[0], p[1]]),
              baseline,
            };
            this.onDirty();
            return;
          }
        }
      }
      let targetMeshId = ui.selection.meshIds[0];
      if (!targetMeshId) {
        const hitId = hitTopMeshAtWorld(world[0], world[1]);
        if (!hitId) {
          toast('请先点选一个网格，再绘制变形路径', 'warn');
          return;
        }
        patchSelection({ meshIds: [hitId], deformerIds: [], partIds: [], glueId: null });
        targetMeshId = hitId;
      }
      if (e.detail >= 2 && this.deformPathDraft.length >= 2) {
        this.commitDeformPathDraft(targetMeshId);
      } else {
        const prev = this.deformPathDraft[this.deformPathDraft.length - 1];
        if (!prev || Math.hypot(prev[0] - world[0], prev[1] - world[1]) > 2 / ui.camera.zoom) {
          this.deformPathDraft = [...this.deformPathDraft, world];
        }
        this.onDirty();
      }
      return;
    }

    const locked = ui.readOnly || ui.agentLocked;
    const [sx, sy] = this.localCoords(e.clientX, e.clientY);
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    const scene = getScene();
    const tol = (ui.editLevel === 1 ? 8 : 10) / ui.camera.zoom;

    // 优先命中独立绿色变换框手柄（旋转柄 / 8 缩放柄 / 框内整体平移）
    if (ui.independentBox) {
      const box = computeSelectionBox(scene, ui.selection, ui.camera, w, h);
      if (box) {
        const hitHandle = findHitBoxHandle(box.handles, sx, sy, 9);
        if (hitHandle) {
          if (locked) {
            notifyLockedHint();
            return;
          }
          if (hitHandle === 'rotate') {
            docStore.beginGesture('绿框旋转选区');
            this.drag = {
              kind: 'greenBoxRotate',
              originW: [box.bounds.centerX, box.bounds.centerY],
              lastRad: Math.atan2(world[1] - box.bounds.centerY, world[0] - box.bounds.centerX),
            };
          } else {
            docStore.beginGesture('绿框缩放选区');
            this.drag = { kind: 'greenBoxScale', handle: hitHandle, bounds: box.bounds, lastW: world };
          }
          return;
        }
        const inBox = sx >= box.x0 && sx <= box.x1 && sy >= box.y0 && sy <= box.y1;
        if (inBox && !e.shiftKey) {
          if (locked) {
            notifyLockedHint();
            return;
          }
          docStore.beginGesture('绿框平移选区');
          this.drag = { kind: 'greenBoxMove', lastW: world };
          return;
        }
      }
    }

    // 已选中的旋转变形器始终允许直接拖拽旋转臂尖端（调角度）与枢轴点（移枢轴）。
    for (const defId of ui.selection.deformerIds) {
      const def = scene.deformers[defId];
      if (!def || def.kind !== 'rotation' || !def.worldPivot) continue;
      const handles = computeRotationHandles(def, ui.camera, w, h, true);
      if (!handles) continue;
      if (dist2(handles.tipScreen[0], handles.tipScreen[1], sx, sy) <= 10 * 10) {
        if (locked) {
          notifyLockedHint();
          return;
        }
        docStore.beginGesture('旋转变形器调角');
        this.drag = {
          kind: 'rotationAngle',
          deformerId: defId,
          pivotW: def.worldPivot,
          lastRad: Math.atan2(world[1] - def.worldPivot[1], world[0] - def.worldPivot[0]),
        };
        return;
      }
      if (dist2(handles.pivotScreen[0], handles.pivotScreen[1], sx, sy) <= 10 * 10) {
        if (locked) {
          notifyLockedHint();
          return;
        }
        docStore.beginGesture('移动旋转枢轴');
        this.drag = { kind: 'rotationPivot', deformerId: defId, lastW: world };
        return;
      }
    }

    // 命中当前选中 Warp 控制点或 ArtMesh 顶点
    for (const defId of ui.selection.deformerIds) {
      const def = scene.deformers[defId];
      if (!def?.worldLattice) continue;
      const hitIdx = findNearestPointIndex(def.worldLattice, world[0], world[1], tol);
      if (hitIdx >= 0) {
        if (locked) {
          notifyLockedHint();
          return;
        }
        const current = ui.selection.latticeIndices[defId] ?? [];
        const indices = e.shiftKey ? [...new Set([...current, hitIdx])] : current.includes(hitIdx) ? current : [hitIdx];
        patchSelection({ latticeIndices: { ...ui.selection.latticeIndices, [defId]: indices } });
        const containerOnly = e.ctrlKey || e.metaKey;
        docStore.beginGesture(containerOnly ? '仅调整 Warp 容器' : '拖拽 Warp 控制点');
        this.drag = { kind: 'warpPoint', deformerId: defId, pointIndices: indices, lastW: world, containerOnly };
        this.onDirty();
        return;
      }
    }

    // 粗略编辑层级（3）且处于箭头工具时跳过单顶点拾取，优先拖拽整体与变形器。
    if (!(ui.editLevel === 3 && ui.tool === 'select')) {
      for (const meshId of ui.selection.meshIds) {
        const mesh = scene.meshes[meshId];
        if (!mesh) continue;
        const hitIdx = findNearestPointIndex(mesh.positions, world[0], world[1], tol);
        if (hitIdx >= 0) {
          if (locked) {
            notifyLockedHint();
            return;
          }
          const current = ui.selection.vertices[meshId] ?? [];
          const indices = e.shiftKey ? [...new Set([...current, hitIdx])] : current.includes(hitIdx) ? current : [hitIdx];
          patchSelection({ vertices: { ...ui.selection.vertices, [meshId]: indices } });
          docStore.beginGesture('拖拽网格顶点');
          this.drag = { kind: 'vertex', meshId, vertIndices: indices, lastW: world };
          this.onDirty();
          return;
        }
      }
    }

    // 网格编辑模式下若已选单张网格且未点中旧顶点，单击直接在点击处插入顶点（1->3 拆面或边界外延）。
    if (ui.tool === 'meshEdit' && ui.selection.meshIds.length === 1) {
      if (locked) {
        notifyLockedHint();
        return;
      }
      const meshId = ui.selection.meshIds[0]!;
      const newIdx = insertMeshVertexAtWorld(meshId, world[0], world[1], ui.paramValues);
      if (newIdx !== null) {
        patchSelection({ vertices: { ...ui.selection.vertices, [meshId]: [newIdx] } });
        this.onDirty();
        return;
      }
    }

    this.hitSelectOnly(world[0], world[1], sx, sy);
  };

  private onPointerMove = (e: PointerEvent): void => {
    const drag = this.drag;
    if (!drag) {
      // 兜底校验事件目标是否在画布内，避免首屏停留在画布内无坐标，或移入悬浮抽屉等覆盖层时仍更新坐标。
      const target = e.target;
      const isNode = Boolean(target && typeof (target as Node).nodeType === 'number');
      if (isNode) {
        if (!this.host.contains(target as Node)) {
          if (this.pointerInside || this.cursorWorld !== null) {
            this.pointerInside = false;
            this.cursorWorld = null;
            this.onDirty();
          }
          return;
        }
        this.pointerInside = true;
      } else if (!this.pointerInside) {
        return;
      }
    }
    const world = this.toWorld(e.clientX, e.clientY);
    this.cursorWorld = world;
    if (!drag) {
      if (uiStore.get().tool === 'brushSelect') this.onDirty();
      return;
    }

    if (drag.kind === 'pan') {
      const { camera } = uiStore.get();
      const dx = (e.clientX - drag.startX) / camera.zoom;
      const dy = (e.clientY - drag.startY) / camera.zoom;
      uiStore.patch({ camera: { ...camera, x: drag.camX - dx, y: drag.camY - dy } });
      this.onUserCameraMove?.();
      this.onDirty();
      return;
    }
    if (drag.kind === 'brushRadius') {
      const next = Math.max(8, Math.min(240, drag.startRadius + (e.clientX - drag.startX)));
      uiStore.patch({ brushRadius: Math.round(next) });
      this.onDirty();
      return;
    }
    if (drag.kind === 'annotate') {
      drag.curW = world;
      this.activeAnnotationRect = {
        x: Math.min(drag.startW[0], world[0]),
        y: Math.min(drag.startW[1], world[1]),
        w: Math.abs(world[0] - drag.startW[0]),
        h: Math.abs(world[1] - drag.startW[1]),
      };
      this.onDirty();
      return;
    }
    if (drag.kind === 'lasso') {
      drag.points.push(world);
      this.onDirty();
      return;
    }
    if (drag.kind === 'brushPaint') {
      const uiNow = uiStore.get();
      applyBrushSelection(world[0], world[1], uiNow.brushRadius, !drag.sub, drag.sub);
      this.onDirty();
      return;
    }
    if (drag.kind === 'deformPathPoint') {
      const uiNow = uiStore.get();
      if (uiNow.readOnly || uiNow.agentLocked) return;
      drag.targetPoints[drag.pointIdx] = world;
      try {
        bendByDeformPathAtCurrentPose(drag.pathId, drag.targetPoints, { dragBaseline: drag.baseline });
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), 'error');
        this.onPointerUp();
        return;
      }
      this.onDirty();
      return;
    }

    const project = docStore.get();
    const scene = getScene();
    const ui = uiStore.get();
    if (ui.readOnly || ui.agentLocked) return;

    if (drag.kind === 'rotationAngle') {
      const curRad = Math.atan2(world[1] - drag.pivotW[1], world[0] - drag.pivotW[0]);
      let deltaRad = curRad - drag.lastRad;
      while (deltaRad > Math.PI) deltaRad -= Math.PI * 2;
      while (deltaRad < -Math.PI) deltaRad += Math.PI * 2;
      applyRotationDelta(drag.deformerId, (deltaRad * 180) / Math.PI, ui.paramValues);
      drag.lastRad = curRad;
      this.onDirty();
      return;
    }
    if (drag.kind === 'rotationPivot') {
      const def = project.deformers.find((d) => d.id === drag.deformerId);
      if (!def) return;
      const prevL = worldToParentLocal(project, scene, def.parent, drag.lastW[0], drag.lastW[1]);
      const nextL = worldToParentLocal(project, scene, def.parent, world[0], world[1]);
      applyRotationPivotDelta(drag.deformerId, nextL[0] - prevL[0], nextL[1] - prevL[1], ui.paramValues);
      drag.lastW = world;
      this.onDirty();
      return;
    }
    if (drag.kind === 'greenBoxRotate') {
      const curRad = Math.atan2(world[1] - drag.originW[1], world[0] - drag.originW[0]);
      let deltaRad = curRad - drag.lastRad;
      while (deltaRad > Math.PI) deltaRad -= Math.PI * 2;
      while (deltaRad < -Math.PI) deltaRad += Math.PI * 2;
      applyBoxScaleOrRotate(ui.selection, drag.originW, 1, 1, deltaRad, ui.paramValues, '绿框旋转选区');
      drag.lastRad = curRad;
      this.onDirty();
      return;
    }
    if (drag.kind === 'greenBoxMove') {
      nudgeSelection(ui.selection, world[0] - drag.lastW[0], world[1] - drag.lastW[1], ui.paramValues, '绿框平移选区');
      drag.lastW = world;
      this.onDirty();
      return;
    }
    if (drag.kind === 'greenBoxScale') {
      const originW = e.altKey
        ? ([drag.bounds.centerX, drag.bounds.centerY] as [number, number])
        : oppositeAnchor(drag.handle, drag.bounds);
      const prevDx = drag.lastW[0] - originW[0];
      const prevDy = drag.lastW[1] - originW[1];
      const nextDx = world[0] - originW[0];
      const nextDy = world[1] - originW[1];
      let sx = 1;
      let sy = 1;
      const affectsX = drag.handle.includes('e') || drag.handle.includes('w');
      const affectsY = drag.handle.includes('n') || drag.handle.includes('s');
      if (affectsX && Math.abs(prevDx) > 4) sx = Math.max(0.05, Math.min(20, nextDx / prevDx));
      if (affectsY && Math.abs(prevDy) > 4) sy = Math.max(0.05, Math.min(20, nextDy / prevDy));
      if (e.shiftKey && affectsX && affectsY) {
        const uniform = Math.abs(sx - 1) >= Math.abs(sy - 1) ? sx : sy;
        sx = uniform;
        sy = uniform;
      }
      applyBoxScaleOrRotate(ui.selection, originW, sx, sy, 0, ui.paramValues, '绿框缩放选区');
      drag.lastW = world;
      this.onDirty();
      return;
    }

    if (drag.kind === 'vertex') {
      const mesh = project.meshes.find((item) => item.id === drag.meshId);
      if (!mesh) return;
      const prevL = worldToParentLocal(project, scene, mesh.parent, drag.lastW[0], drag.lastW[1]);
      const nextL = worldToParentLocal(project, scene, mesh.parent, world[0], world[1]);
      const coord = mesh.offsets ? nearestGridCoordinate(mesh.offsets, ui.paramValues, project) : [];
      translateMeshVertices(drag.meshId, drag.vertIndices, nextL[0] - prevL[0], nextL[1] - prevL[1], coord);
      drag.lastW = world;
      this.onDirty();
      return;
    }
    if (drag.kind === 'warpPoint') {
      const containerOnly = drag.containerOnly || e.ctrlKey || e.metaKey;
      docStore.update(containerOnly ? '仅调整 Warp 容器' : '移动 Warp 控制点', (draft) => {
        const def = draft.deformers.find((item) => item.id === drag.deformerId);
        if (!def || def.kind !== 'warp' || !def.lattice) return;
        const prevL = worldToParentLocal(project, scene, def.parent, drag.lastW[0], drag.lastW[1]);
        const nextL = worldToParentLocal(project, scene, def.parent, world[0], world[1]);
        const dx = nextL[0] - prevL[0];
        const dy = nextL[1] - prevL[1];
        const coord = nearestGridCoordinate(def.lattice, ui.paramValues, draft);
        const cell =
          def.lattice.cells.find((item) => item.coordinate.join(',') === coord.join(',')) ??
          def.lattice.cells[0];
        if (!cell) return;
        const oldLattice = containerOnly ? [...cell.form.points] : null;
        for (const pIdx of drag.pointIndices) {
          const ix = pIdx * 2;
          if (ix + 1 >= cell.form.points.length) continue;
          cell.form.points[ix] = (cell.form.points[ix] ?? 0) + dx;
          cell.form.points[ix + 1] = (cell.form.points[ix + 1] ?? 0) + dy;
        }
        // Cubism 5.3 Ctrl+拖拽：仅调整 Warp 容器范围，反向重算子网格局部坐标以保持视觉位置不变
        if (oldLattice) {
          for (const mesh of draft.meshes) {
            if (mesh.parent !== def.id || !mesh.geometry) continue;
            const pos = mesh.geometry.positions;
            for (let i = 0; i + 1 < pos.length; i += 2) {
              const [px, py] = warpTransformPoint(
                pos[i]!,
                pos[i + 1]!,
                oldLattice,
                def.rows,
                def.columns,
                def.bilinear,
              );
              const [nu, nv] = warpInversePoint(
                px,
                py,
                cell.form.points,
                def.rows,
                def.columns,
                def.bilinear,
              );
              pos[i] = nu;
              pos[i + 1] = nv;
            }
          }
        }
      });
      drag.lastW = world;
      this.onDirty();
    }
  };

  private onPointerUp = (): void => {
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;

    if (
      drag.kind === 'vertex' ||
      drag.kind === 'warpPoint' ||
      drag.kind === 'rotationAngle' ||
      drag.kind === 'rotationPivot' ||
      drag.kind === 'greenBoxRotate' ||
      drag.kind === 'greenBoxScale' ||
      drag.kind === 'greenBoxMove' ||
      drag.kind === 'deformPathPoint'
    ) {
      docStore.endGesture();
      if (!this.pointerInside) {
        this.cursorWorld = null;
        this.onDirty();
      }
      return;
    }
    if (drag.kind === 'brushPaint') {
      if (!this.pointerInside) {
        this.cursorWorld = null;
        this.onDirty();
      }
      return;
    }
    if (drag.kind === 'lasso' && drag.points.length > 2) {
      applyLassoSelection(drag.points, drag.add, drag.sub);
      this.lassoPoints = [];
      this.onDirty();
      return;
    }
    if (drag.kind === 'annotate' && this.activeAnnotationRect) {
      const r = this.activeAnnotationRect;
      const isPin = r.w < 6 && r.h < 6;
      const ann: CanvasAnnotation = isPin
        ? {
            id: `ann_${Date.now()}`,
            kind: 'pin',
            x: r.x,
            y: r.y,
            text: '',
            paramSnapshot: { ...uiStore.get().paramValues },
          }
        : {
            id: `ann_${Date.now()}`,
            kind: 'rect',
            x: r.x,
            y: r.y,
            width: r.w,
            height: r.h,
            text: '',
            paramSnapshot: { ...uiStore.get().paramValues },
          };
      uiStore.patch({ annotations: [...uiStore.get().annotations, ann] });
      this.activeAnnotationRect = null;
      this.onDirty();
    }
  };

  private hitSelectOnly(wx: number, wy: number, sx: number, sy: number): void {
    const project = docStore.get();
    const ui = uiStore.get();
    const scene = getScene();
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;

    // 可见旋转变形器的枢轴点与手柄支持直接点击选中。
    if (ui.view.rotationArm) {
      for (const def of Object.values(scene.deformers)) {
        if (def.kind !== 'rotation' || !def.visible) continue;
        const handles = computeRotationHandles(def, ui.camera, w, h, ui.selection.deformerIds.includes(def.id));
        if (!handles) continue;
        if (
          dist2(handles.pivotScreen[0], handles.pivotScreen[1], sx, sy) <= 9 * 9 ||
          dist2(handles.tipScreen[0], handles.tipScreen[1], sx, sy) <= 9 * 9
        ) {
          patchSelection({ deformerIds: [def.id], meshIds: [], partIds: [], glueId: null });
          this.onDirty();
          return;
        }
      }
    }

    const hitMeshId = hitTopMeshAtWorld(wx, wy);
    if (hitMeshId) {
      patchSelection({ meshIds: [hitMeshId], deformerIds: [], partIds: [], glueId: null });
      this.onDirty();
      return;
    }
    patchSelection({ meshIds: [], deformerIds: [], partIds: [], glueId: null });
    this.onDirty();
  }
}

function findNearestPointIndex(positions: readonly number[], wx: number, wy: number, tol: number): number {
  let best = -1;
  let bestSq = tol * tol;
  for (let i = 0; i + 1 < positions.length; i += 2) {
    const dx = positions[i]! - wx;
    const dy = positions[i + 1]! - wy;
    const sq = dx * dx + dy * dy;
    if (sq <= bestSq) {
      bestSq = sq;
      best = i / 2;
    }
  }
  return best;
}

function dist2(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
}

function findHitBoxHandle(
  handles: Record<BoxHandleId, [number, number]>,
  sx: number,
  sy: number,
  radius: number,
): BoxHandleId | null {
  const rSq = radius * radius;
  const order: BoxHandleId[] = ['rotate', 'nw', 'ne', 'se', 'sw', 'n', 'e', 's', 'w'];
  for (const key of order) {
    const [hx, hy] = handles[key];
    if (dist2(hx, hy, sx, sy) <= rSq) return key;
  }
  return null;
}

function oppositeAnchor(handle: Exclude<BoxHandleId, 'rotate'>, b: SelectionBoxBounds): [number, number] {
  const ax = handle.includes('e') ? b.minX : handle.includes('w') ? b.maxX : b.centerX;
  const ay = handle.includes('s') ? b.minY : handle.includes('n') ? b.maxY : b.centerY;
  return [ax, ay];
}

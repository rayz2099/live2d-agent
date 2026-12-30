import type { EvaluatedDeformer, EvaluatedScene } from '../../core/eval';
import type { CanvasAnnotation, Live2dProject } from '../../core/model';
import { worldToScreen } from '../../store/scene';
import type { Camera, EditLevel, EditorTool, Selection, ViewFlags } from '../../store/types';
import { computeRotationHandles, computeSelectionBox } from './transformOps';

export interface OverlayRuntimeState {
  project: Live2dProject;
  scene: EvaluatedScene;
  camera: Camera;
  selection: Selection;
  view: ViewFlags;
  tool: EditorTool;
  editLevel?: EditLevel;
  playing: boolean;
  independentBox: boolean;
  brushRadius: number;
  glueSourceMeshId?: string | null;
  cursorWorld: [number, number] | null;
  lassoPoints: [number, number][];
  deformPathDraft?: [number, number][];
  activeAnnotationStroke: number[];
  activeAnnotationRect: { x: number; y: number; w: number; h: number } | null;
  annotations: CanvasAnnotation[];
  width: number;
  height: number;
}

const COLOR_CYAN = '#0284c7';
const COLOR_PURPLE = '#7c3aed';
const COLOR_GREEN_BOX = '#059669';
const COLOR_RED = '#dc2626';
const COLOR_ORANGE = '#ea580c';

/** 绘制交互 Canvas2D 覆盖层（网格、变形器笼子、旋转臂、网格线框、独立绿框、套索、标注）。 */
export function drawOverlay(ctx: CanvasRenderingContext2D, state: OverlayRuntimeState): void {
  const { width, height, camera, view, project, scene, selection } = state;
  ctx.clearRect(0, 0, width, height);

  if (view.grid) drawGrid(ctx, state);
  drawCanvasBounds(ctx, project, camera, width, height);
  if (view.origin) drawOriginCross(ctx, project, camera, width, height);

  const suppressGizmos = state.playing && view.hideGizmosWhilePlaying;

  if (!suppressGizmos) {
    const selectedSet = new Set(selection.meshIds);
    const highlightSet = new Set(selection.highlightedIds);
    if (view.mesh) {
      // 用户显式开启“显示全部网格线框”且非播放态时始终绘制，避免商业大模型静默无反馈。
      const drawUnselectedWire = state.tool === 'meshEdit' || !state.playing;
      if (drawUnselectedWire) {
        ctx.save();
        ctx.strokeStyle = 'rgba(2, 132, 199, 0.24)';
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        for (let i = 0; i < scene.orderedMeshes.length; i++) {
          const mesh = scene.orderedMeshes[i]!;
          if (!mesh.visible || selectedSet.has(mesh.id) || highlightSet.has(mesh.id)) continue;
          appendMeshWirePath(ctx, mesh.positions, mesh.indices, camera, width, height);
        }
        ctx.stroke();
        ctx.restore();
      }
    }
    // 选中/高亮网格始终绘制线框与顶点，不受全局“显示全部网格线框”开关影响。
    const showSingleVertices = !(state.editLevel === 3 && state.tool === 'select');
    for (let i = 0; i < scene.orderedMeshes.length; i++) {
      const mesh = scene.orderedMeshes[i]!;
      if (!mesh.visible) continue;
      const isSelected = selectedSet.has(mesh.id);
      const isHighlight = highlightSet.has(mesh.id);
      if (!isSelected && !isHighlight) continue;
      drawMeshWireframe(ctx, mesh.positions, mesh.indices, camera, width, height, isSelected, isHighlight);
      if (isSelected && showSingleVertices) {
        drawMeshVertices(ctx, mesh.id, mesh.positions, selection.vertices[mesh.id] ?? [], camera, width, height);
      }
    }
    // 胶水两点缝合模式：虚线高亮待配对的起点网格。
    if (state.tool === 'glue' && state.glueSourceMeshId) {
      const srcMesh = scene.meshes[state.glueSourceMeshId];
      if (srcMesh?.visible && srcMesh.indices.length > 0) {
        ctx.save();
        ctx.strokeStyle = COLOR_ORANGE;
        ctx.setLineDash([5, 3]);
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        appendMeshWirePath(ctx, srcMesh.positions, srcMesh.indices, camera, width, height);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  if (!suppressGizmos) {
    const selectedDefs = new Set(selection.deformerIds);
    const highlightDefs = new Set(selection.highlightedIds);
    const deformerList = Object.values(scene.deformers);
    for (let i = 0; i < deformerList.length; i++) {
      const def = deformerList[i]!;
      if (def.kind !== 'warp' || !def.visible) continue;
      const isSelected = selectedDefs.has(def.id);
      const isHighlight = highlightDefs.has(def.id);
      if (!isSelected && !isHighlight && !(view.warpCage && !state.playing)) continue;
      drawWarpCage(
        ctx,
        def,
        camera,
        width,
        height,
        isSelected,
        isHighlight,
        selection.latticeIndices[def.id] ?? [],
      );
    }
  }

  if (!suppressGizmos) {
    for (const def of Object.values(scene.deformers)) {
      if (def.kind !== 'rotation' || !def.visible) continue;
      const isSelected = selection.deformerIds.includes(def.id);
      const isHighlight = selection.highlightedIds.includes(def.id);
      if (!isSelected && !isHighlight && !view.rotationArm) continue;
      drawRotationArm(ctx, def, camera, width, height, isSelected, isHighlight);
    }
  }

  if (!suppressGizmos && state.independentBox) {
    drawIndependentBox(ctx, state);
  }

  if (state.lassoPoints.length > 1) {
    drawLasso(ctx, state.lassoPoints, camera, width, height);
  }

  if (!suppressGizmos && (state.tool === 'deformPath' || selection.meshIds.length > 0)) {
    drawDeformPaths(ctx, state);
  }

  if (state.cursorWorld && state.brushRadius > 0) {
    drawBrushCursorIfNeeded(ctx, state);
  }

  if (view.annotations) {
    drawAnnotations(ctx, state.annotations, state.activeAnnotationStroke, state.activeAnnotationRect, camera, width, height);
  }
}

function drawGrid(ctx: CanvasRenderingContext2D, state: OverlayRuntimeState): void {
  const { camera, width, height } = state;
  const stepWorld = camera.zoom < 0.2 ? 500 : camera.zoom < 0.5 ? 250 : 100;
  const minX = camera.x - width / (2 * camera.zoom);
  const maxX = camera.x + width / (2 * camera.zoom);
  const minY = camera.y - height / (2 * camera.zoom);
  const maxY = camera.y + height / (2 * camera.zoom);

  ctx.save();
  ctx.strokeStyle = state.view.backdrop === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = Math.floor(minX / stepWorld) * stepWorld; x <= maxX; x += stepWorld) {
    const [sx] = worldToScreen(x, 0, camera, width, height);
    const px = Math.round(sx) + 0.5;
    ctx.moveTo(px, 0);
    ctx.lineTo(px, height);
  }
  for (let y = Math.floor(minY / stepWorld) * stepWorld; y <= maxY; y += stepWorld) {
    const [, sy] = worldToScreen(0, y, camera, width, height);
    const py = Math.round(sy) + 0.5;
    ctx.moveTo(0, py);
    ctx.lineTo(width, py);
  }
  ctx.stroke();
  ctx.restore();
}

function drawCanvasBounds(
  ctx: CanvasRenderingContext2D,
  project: Live2dProject,
  camera: Camera,
  width: number,
  height: number,
): void {
  const [x0, y0] = worldToScreen(0, 0, camera, width, height);
  const [x1, y1] = worldToScreen(project.canvas.width, project.canvas.height, camera, width, height);
  ctx.save();
  ctx.strokeStyle = 'rgba(100, 116, 139, 0.45)';
  ctx.setLineDash([5, 5]);
  ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  ctx.restore();
}

function drawOriginCross(
  ctx: CanvasRenderingContext2D,
  project: Live2dProject,
  camera: Camera,
  width: number,
  height: number,
): void {
  const [ox, oy] = worldToScreen(project.canvas.originX, project.canvas.originY, camera, width, height);
  ctx.save();
  ctx.strokeStyle = 'rgba(2, 132, 199, 0.72)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(ox - 12, oy);
  ctx.lineTo(ox + 12, oy);
  ctx.moveTo(ox, oy - 12);
  ctx.lineTo(ox, oy + 12);
  ctx.stroke();
  ctx.restore();
}

function appendMeshWirePath(
  ctx: CanvasRenderingContext2D,
  positions: readonly number[],
  indices: readonly number[],
  camera: Camera,
  width: number,
  height: number,
): void {
  const z = camera.zoom;
  const hw = width * 0.5;
  const hh = height * 0.5;
  const cx = camera.x;
  const cy = camera.y;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]! * 2;
    const b = indices[i + 1]! * 2;
    const c = indices[i + 2]! * 2;
    const ax = ((positions[a] ?? 0) - cx) * z + hw;
    const ay = ((positions[a + 1] ?? 0) - cy) * z + hh;
    const bx = ((positions[b] ?? 0) - cx) * z + hw;
    const by = ((positions[b + 1] ?? 0) - cy) * z + hh;
    const px = ((positions[c] ?? 0) - cx) * z + hw;
    const py = ((positions[c + 1] ?? 0) - cy) * z + hh;
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.lineTo(px, py);
    ctx.closePath();
  }
}

function drawMeshWireframe(
  ctx: CanvasRenderingContext2D,
  positions: readonly number[],
  indices: readonly number[],
  camera: Camera,
  width: number,
  height: number,
  isSelected: boolean,
  isHighlight: boolean,
): void {
  if (indices.length === 0) return;
  ctx.save();
  ctx.strokeStyle = isSelected
    ? 'rgba(2, 132, 199, 0.92)'
    : isHighlight
      ? 'rgba(234, 88, 12, 0.8)'
      : 'rgba(2, 132, 199, 0.28)';
  ctx.lineWidth = isSelected ? 1.1 : 0.75;
  ctx.beginPath();
  appendMeshWirePath(ctx, positions, indices, camera, width, height);
  ctx.stroke();
  ctx.restore();
}

function drawMeshVertices(
  ctx: CanvasRenderingContext2D,
  _meshId: string,
  positions: readonly number[],
  selectedVerts: number[],
  camera: Camera,
  width: number,
  height: number,
): void {
  const selSet = new Set(selectedVerts);
  const count = Math.floor(positions.length / 2);
  const z = camera.zoom;
  const hw = width * 0.5;
  const hh = height * 0.5;
  const cx = camera.x;
  const cy = camera.y;
  ctx.save();
  for (let i = 0; i < count; i++) {
    const sx = ((positions[i * 2] ?? 0) - cx) * z + hw;
    const sy = ((positions[i * 2 + 1] ?? 0) - cy) * z + hh;
    const active = selSet.has(i);
    ctx.fillStyle = active ? COLOR_ORANGE : COLOR_CYAN;
    ctx.beginPath();
    ctx.arc(sx, sy, active ? 4 : 2.3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawWarpCage(
  ctx: CanvasRenderingContext2D,
  def: EvaluatedDeformer,
  camera: Camera,
  width: number,
  height: number,
  isSelected: boolean,
  isHighlight: boolean,
  selectedIndices: number[],
): void {
  const lattice = def.worldLattice;
  if (!lattice) return;
  const rows = def.rows;
  const cols = def.columns;
  const stride = cols + 1;
  const z = camera.zoom;
  const hw = width * 0.5;
  const hh = height * 0.5;
  const cx = camera.x;
  const cy = camera.y;

  ctx.save();
  ctx.strokeStyle = isSelected ? COLOR_PURPLE : isHighlight ? COLOR_ORANGE : 'rgba(124, 58, 237, 0.36)';
  ctx.lineWidth = isSelected ? 1.5 : 0.85;
  ctx.beginPath();
  if (!isSelected && !isHighlight) {
    // 未选中变形器静止态仅绘外框四边，避免数十层内部网格糊满画布。
    const i00 = 0;
    const i10 = cols * 2;
    const i01 = rows * stride * 2;
    const i11 = (rows * stride + cols) * 2;
    ctx.moveTo(((lattice[i00] ?? 0) - cx) * z + hw, ((lattice[i00 + 1] ?? 0) - cy) * z + hh);
    ctx.lineTo(((lattice[i10] ?? 0) - cx) * z + hw, ((lattice[i10 + 1] ?? 0) - cy) * z + hh);
    ctx.lineTo(((lattice[i11] ?? 0) - cx) * z + hw, ((lattice[i11 + 1] ?? 0) - cy) * z + hh);
    ctx.lineTo(((lattice[i01] ?? 0) - cx) * z + hw, ((lattice[i01 + 1] ?? 0) - cy) * z + hh);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
    return;
  }
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const idx = (r * stride + c) * 2;
      const sx = ((lattice[idx] ?? 0) - cx) * z + hw;
      const sy = ((lattice[idx + 1] ?? 0) - cy) * z + hh;
      if (c < cols) {
        const right = (r * stride + c + 1) * 2;
        ctx.moveTo(sx, sy);
        ctx.lineTo(((lattice[right] ?? 0) - cx) * z + hw, ((lattice[right + 1] ?? 0) - cy) * z + hh);
      }
      if (r < rows) {
        const down = ((r + 1) * stride + c) * 2;
        ctx.moveTo(sx, sy);
        ctx.lineTo(((lattice[down] ?? 0) - cx) * z + hw, ((lattice[down + 1] ?? 0) - cy) * z + hh);
      }
    }
  }
  ctx.stroke();

  if (isSelected) {
    const selSet = new Set(selectedIndices);
    const total = (rows + 1) * stride;
    for (let i = 0; i < total; i++) {
      const sx = ((lattice[i * 2] ?? 0) - cx) * z + hw;
      const sy = ((lattice[i * 2 + 1] ?? 0) - cy) * z + hh;
      const active = selSet.has(i);
      ctx.fillStyle = active ? COLOR_ORANGE : COLOR_PURPLE;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(sx, sy, active ? 5 : 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawRotationArm(
  ctx: CanvasRenderingContext2D,
  def: EvaluatedDeformer,
  camera: Camera,
  width: number,
  height: number,
  isSelected: boolean,
  isHighlight: boolean,
): void {
  const handles = computeRotationHandles(def, camera, width, height, isSelected);
  if (!handles) return;
  const [ox, oy] = handles.pivotScreen;
  const [ex, ey] = handles.tipScreen;

  ctx.save();
  ctx.strokeStyle = isSelected ? COLOR_CYAN : isHighlight ? COLOR_ORANGE : 'rgba(2, 132, 199, 0.6)';
  ctx.lineWidth = isSelected ? 2.2 : 1.2;
  ctx.beginPath();
  ctx.moveTo(ox, oy);
  ctx.lineTo(ex, ey);
  ctx.stroke();

  ctx.fillStyle = isSelected ? COLOR_ORANGE : COLOR_CYAN;
  ctx.beginPath();
  ctx.arc(ox, oy, isSelected ? 5.5 : 3.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = COLOR_CYAN;
  ctx.beginPath();
  ctx.arc(ex, ey, isSelected ? 4.5 : 2.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** 独立绿色变换框（按 X 切换），提供 8 缩放手柄与顶部旋转柄。 */
function drawIndependentBox(ctx: CanvasRenderingContext2D, state: OverlayRuntimeState): void {
  const box = computeSelectionBox(state.scene, state.selection, state.camera, state.width, state.height);
  if (!box) return;
  const { x0, y0, x1, y1, handles } = box;

  ctx.save();
  ctx.strokeStyle = COLOR_GREEN_BOX;
  ctx.lineWidth = 1.6;
  ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);

  // 顶部旋转柄连线与圆点
  ctx.beginPath();
  ctx.moveTo(handles.n[0], handles.n[1]);
  ctx.lineTo(handles.rotate[0], handles.rotate[1]);
  ctx.stroke();

  ctx.fillStyle = COLOR_GREEN_BOX;
  const scaleKeys = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
  for (const key of scaleKeys) {
    const [hx, hy] = handles[key];
    ctx.fillRect(hx - 4, hy - 4, 8, 8);
  }
  ctx.beginPath();
  ctx.arc(handles.rotate[0], handles.rotate[1], 4.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawDeformPaths(ctx: CanvasRenderingContext2D, state: OverlayRuntimeState): void {
  const { project, scene, camera, width, height, selection, tool } = state;
  const selectedSet = new Set(selection.meshIds);
  const paths = project.authoring.paths.filter((p) => {
    const sm = scene.meshes[p.mesh];
    if (!sm?.visible) return false;
    return tool === 'deformPath' || selectedSet.has(p.mesh);
  });
  ctx.save();
  for (const path of paths) {
    const pos = scene.meshes[path.mesh]?.positions;
    if (!pos) continue;
    const pts: [number, number][] = path.points.map((pt) => [
      pt.wa * (pos[pt.a * 2] ?? 0) + pt.wb * (pos[pt.b * 2] ?? 0) + pt.wc * (pos[pt.c * 2] ?? 0),
      pt.wa * (pos[pt.a * 2 + 1] ?? 0) + pt.wb * (pos[pt.b * 2 + 1] ?? 0) + pt.wc * (pos[pt.c * 2 + 1] ?? 0),
    ]);
    if (pts.length < 2) continue;
    ctx.strokeStyle = COLOR_ORANGE;
    ctx.lineWidth = 2;
    ctx.beginPath();
    pts.forEach((p, idx) => {
      const [sx, sy] = worldToScreen(p[0], p[1], camera, width, height);
      if (idx === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    });
    if (path.closed) ctx.closePath();
    ctx.stroke();
    pts.forEach((p, idx) => {
      const [sx, sy] = worldToScreen(p[0], p[1], camera, width, height);
      ctx.fillStyle = idx === 0 ? '#059669' : '#fff';
      ctx.strokeStyle = COLOR_ORANGE;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(sx, sy, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });
  }
  const draft = state.deformPathDraft ?? [];
  if (draft.length > 0) {
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = COLOR_ORANGE;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    draft.forEach((p, idx) => {
      const [sx, sy] = worldToScreen(p[0], p[1], camera, width, height);
      if (idx === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    });
    if (state.cursorWorld) {
      const [sx, sy] = worldToScreen(state.cursorWorld[0], state.cursorWorld[1], camera, width, height);
      ctx.lineTo(sx, sy);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function drawLasso(
  ctx: CanvasRenderingContext2D,
  points: [number, number][],
  camera: Camera,
  width: number,
  height: number,
): void {
  ctx.save();
  ctx.strokeStyle = COLOR_CYAN;
  ctx.fillStyle = 'rgba(2, 132, 199, 0.14)';
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  for (let i = 0; i < points.length; i++) {
    const [sx, sy] = worldToScreen(points[i]![0], points[i]![1], camera, width, height);
    if (i === 0) ctx.moveTo(sx, sy);
    else ctx.lineTo(sx, sy);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function drawBrushCursorIfNeeded(ctx: CanvasRenderingContext2D, state: OverlayRuntimeState): void {
  const [wx, wy] = state.cursorWorld!;
  const [sx, sy] = worldToScreen(wx, wy, state.camera, state.width, state.height);
  const r = state.brushRadius * state.camera.zoom;
  ctx.save();
  ctx.strokeStyle = 'rgba(2, 132, 199, 0.88)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(sx, sy, Math.max(4, r), 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawAnnotations(
  ctx: CanvasRenderingContext2D,
  annotations: CanvasAnnotation[],
  activeStroke: number[],
  activeRect: { x: number; y: number; w: number; h: number } | null,
  camera: Camera,
  width: number,
  height: number,
): void {
  ctx.save();
  ctx.strokeStyle = COLOR_RED;
  ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
  ctx.lineWidth = 2;

  for (const ann of annotations) {
    if (ann.kind === 'rect' && ann.width !== undefined && ann.height !== undefined) {
      const [x0, y0] = worldToScreen(ann.x, ann.y, camera, width, height);
      const [x1, y1] = worldToScreen(ann.x + ann.width, ann.y + ann.height, camera, width, height);
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
      if (ann.text) {
        ctx.fillStyle = COLOR_RED;
        ctx.font = '11px sans-serif';
        ctx.fillText(ann.text, x0 + 4, y0 - 4);
        ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
      }
    } else if (ann.kind === 'pin') {
      const [sx, sy] = worldToScreen(ann.x, ann.y, camera, width, height);
      ctx.beginPath();
      ctx.arc(sx, sy, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (ann.kind === 'stroke' && ann.points && ann.points.length >= 4) {
      ctx.beginPath();
      for (let i = 0; i + 1 < ann.points.length; i += 2) {
        const [sx, sy] = worldToScreen(ann.points[i]!, ann.points[i + 1]!, camera, width, height);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.stroke();
    }
  }

  if (activeRect) {
    const [x0, y0] = worldToScreen(activeRect.x, activeRect.y, camera, width, height);
    const [x1, y1] = worldToScreen(activeRect.x + activeRect.w, activeRect.y + activeRect.h, camera, width, height);
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  }
  if (activeStroke.length >= 4) {
    ctx.beginPath();
    for (let i = 0; i + 1 < activeStroke.length; i += 2) {
      const [sx, sy] = worldToScreen(activeStroke[i]!, activeStroke[i + 1]!, camera, width, height);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.stroke();
  }
  ctx.restore();
}

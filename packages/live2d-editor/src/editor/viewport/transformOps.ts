import { parentLocalToWorld, worldToParentLocal, type EvaluatedDeformer, type EvaluatedScene } from '../../core/eval';
import { nearestGridCoordinate } from '../../store/actions/keyform';
import type { Live2dProject, RotationDeformer } from '../../core/model';
import { docStore } from '../../store/doc';
import { getScene, worldToScreen } from '../../store/scene';
import type { Camera, Selection } from '../../store/types';

export type BoxHandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'rotate';

export interface SelectionBoxBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  centerX: number;
  centerY: number;
  width: number;
  height: number;
}

export interface SelectionBoxOverlay {
  bounds: SelectionBoxBounds;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  handles: Record<BoxHandleId, [number, number]>;
}

export interface RotationHandleCoords {
  pivotScreen: [number, number];
  tipScreen: [number, number];
  armLength: number;
}

export interface PivotSnapshot {
  x: number;
  y: number;
  angle: number;
  scale: number;
}

/** 判定二维点是否落在单个三角形内（兼容顺/逆时针绕序，容忍浮点边界误差）。 */
export function pointInTriangle(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const cross = (x1: number, y1: number, x2: number, y2: number, x: number, y: number) =>
    (x2 - x1) * (y - y1) - (y2 - y1) * (x - x1);
  const d1 = cross(ax, ay, bx, by, px, py);
  const d2 = cross(bx, by, cx, cy, px, py);
  const d3 = cross(cx, cy, ax, ay, px, py);
  const eps = 1e-6;
  const hasNeg = d1 < -eps || d2 < -eps || d3 < -eps;
  const hasPos = d1 > eps || d2 > eps || d3 > eps;
  return !(hasNeg && hasPos);
}

/** 判定世界点是否命中网格真实三角形（先 AABB 快速拒绝；无三角形索引时回退包围盒）。 */
export function hitMeshTriangles(
  positions: readonly number[],
  indices: readonly number[],
  wx: number,
  wy: number,
): boolean {
  if (positions.length < 4) return false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < positions.length; i += 2) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (wx < minX || wx > maxX || wy < minY || wy > maxY) return false;
  if (indices.length < 3) return true;

  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]! * 2;
    const b = indices[i + 1]! * 2;
    const c = indices[i + 2]! * 2;
    if (a + 1 >= positions.length || b + 1 >= positions.length || c + 1 >= positions.length) continue;
    if (
      pointInTriangle(
        wx,
        wy,
        positions[a]!,
        positions[a + 1]!,
        positions[b]!,
        positions[b + 1]!,
        positions[c]!,
        positions[c + 1]!,
      )
    ) {
      return true;
    }
  }
  return false;
}

/** 检查网格本身及其任意祖先部件是否处于锁定（selectable=false）状态。 */
export function isMeshSelectable(project: Live2dProject, meshId: string): boolean {
  const mesh = project.meshes.find((item) => item.id === meshId);
  if (!mesh || mesh.selectable === false) return false;

  const partMap = new Map(project.parts.map((p) => [p.id, p]));
  const parentMap = new Map<string, string>();
  let ownerPartId: string | null = null;
  for (const part of project.parts) {
    for (const child of part.children) {
      if (child.kind === 'part') parentMap.set(child.id, part.id);
      else if (child.kind === 'mesh' && child.id === meshId) ownerPartId = part.id;
    }
  }

  let cursor = ownerPartId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const part = partMap.get(cursor);
    if (!part) break;
    if (part.selectable === false) return false;
    cursor = parentMap.get(cursor) ?? null;
  }
  return true;
}

/** 计算旋转变形器枢轴与旋转臂尖端屏幕坐标，供绘制与命中复用同一公式。 */
export function computeRotationHandles(
  def: EvaluatedDeformer,
  camera: Camera,
  width: number,
  height: number,
  isSelected: boolean,
): RotationHandleCoords | null {
  if (!def.worldPivot) return null;
  const [px, py] = def.worldPivot;
  const [ox, oy] = worldToScreen(px, py, camera, width, height);
  const rad = ((def.angle - 90) * Math.PI) / 180;
  const armLength = (isSelected ? 78 : 54) * Math.max(0.5, def.scale);
  return {
    pivotScreen: [ox, oy],
    tipScreen: [ox + Math.cos(rad) * armLength, oy + Math.sin(rad) * armLength],
    armLength,
  };
}

/** 计算当前选区在世界空间下的包围盒及独立绿框 8 缩放手柄与顶部旋转柄屏幕坐标。 */
export function computeSelectionBox(
  scene: EvaluatedScene,
  selection: Selection,
  camera: Camera,
  width: number,
  height: number,
): SelectionBoxOverlay | null {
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

  for (const id of selection.meshIds) {
    const mesh = scene.meshes[id];
    if (!mesh) continue;
    const picked = selection.vertices[id];
    if (picked && picked.length > 0) {
      for (const vIdx of picked) {
        if (vIdx * 2 + 1 < mesh.positions.length) grow(mesh.positions[vIdx * 2]!, mesh.positions[vIdx * 2 + 1]!);
      }
    } else {
      for (let i = 0; i + 1 < mesh.positions.length; i += 2) grow(mesh.positions[i]!, mesh.positions[i + 1]!);
    }
  }
  for (const id of selection.deformerIds) {
    const def = scene.deformers[id];
    if (!def?.worldLattice) continue;
    const picked = selection.latticeIndices[id];
    if (picked && picked.length > 0) {
      for (const pIdx of picked) {
        if (pIdx * 2 + 1 < def.worldLattice.length) {
          grow(def.worldLattice[pIdx * 2]!, def.worldLattice[pIdx * 2 + 1]!);
        }
      }
    } else {
      for (let i = 0; i + 1 < def.worldLattice.length; i += 2) {
        grow(def.worldLattice[i]!, def.worldLattice[i + 1]!);
      }
    }
  }

  if (!Number.isFinite(minX)) return null;
  const pad = 6;
  const [sx0, sy0] = worldToScreen(minX, minY, camera, width, height);
  const [sx1, sy1] = worldToScreen(maxX, maxY, camera, width, height);
  const x0 = sx0 - pad;
  const y0 = sy0 - pad;
  const x1 = sx1 + pad;
  const y1 = sy1 + pad;
  const mx = (x0 + x1) * 0.5;
  const my = (y0 + y1) * 0.5;

  return {
    bounds: {
      minX,
      minY,
      maxX,
      maxY,
      centerX: (minX + maxX) * 0.5,
      centerY: (minY + maxY) * 0.5,
      width: Math.max(1e-3, maxX - minX),
      height: Math.max(1e-3, maxY - minY),
    },
    x0,
    y0,
    x1,
    y1,
    handles: {
      nw: [x0, y0],
      n: [mx, y0],
      ne: [x1, y0],
      e: [x1, my],
      se: [x1, y1],
      s: [mx, y1],
      sw: [x0, y1],
      w: [x0, my],
      rotate: [mx, y0 - 24],
    },
  };
}

function getOrCreatePivotCell(def: RotationDeformer, paramValues: Record<string, number>, project: Live2dProject) {
  if (!def.pivot) {
    def.pivot = { axes: [], cells: [{ coordinate: [], form: { x: 0, y: 0, angle: 0, scale: 1 } }] };
  }
  const coord = def.pivot.axes.length === 0 ? [] : nearestGridCoordinate(def.pivot, paramValues, project);
  const key = coord.join(',');
  let cell = def.pivot.cells.find((c) => c.coordinate.join(',') === key);
  if (!cell) {
    const base = def.pivot.cells[0]?.form ?? { x: 0, y: 0, angle: 0, scale: 1 };
    cell = { coordinate: [...coord], form: { ...base } };
    def.pivot.cells.push(cell);
  }
  return cell;
}

/** 将旋转变形器角度增量写入当前参数对应的活动关键格。 */
export function applyRotationDelta(
  deformerId: string,
  deltaDeg: number,
  paramValues: Record<string, number>,
): void {
  if (!Number.isFinite(deltaDeg) || Math.abs(deltaDeg) < 1e-6) return;
  docStore.update('旋转变形器调角', (draft) => {
    const def = draft.deformers.find((d) => d.id === deformerId);
    if (!def || def.kind !== 'rotation') return;
    const cell = getOrCreatePivotCell(def, paramValues, draft);
    cell.form.angle += deltaDeg;
  });
}

/** 将旋转变形器枢轴局部偏移写入当前参数对应的活动关键格。 */
export function applyRotationPivotDelta(
  deformerId: string,
  dxLocal: number,
  dyLocal: number,
  paramValues: Record<string, number>,
): void {
  if (!Number.isFinite(dxLocal) || !Number.isFinite(dyLocal)) return;
  docStore.update('移动旋转枢轴', (draft) => {
    const def = draft.deformers.find((d) => d.id === deformerId);
    if (!def || def.kind !== 'rotation') return;
    const cell = getOrCreatePivotCell(def, paramValues, draft);
    cell.form.x += dxLocal;
    cell.form.y += dyLocal;
  });
}

/** 围绕世界原点对选中网格顶点 / 弯曲控制点 / 旋转枢轴执行缩放或旋转变换（单次 undo patch）。 */
export function applyBoxScaleOrRotate(
  selection: Selection,
  originW: [number, number],
  scaleX: number,
  scaleY: number,
  angleRad: number,
  paramValues: Record<string, number>,
  label: string,
): void {
  const project = docStore.get();
  const scene = getScene();
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const xf = (wx: number, wy: number): [number, number] => {
    const dx = (wx - originW[0]) * scaleX;
    const dy = (wy - originW[1]) * scaleY;
    return [originW[0] + dx * cos - dy * sin, originW[1] + dx * sin + dy * cos];
  };

  docStore.update(label, (draft) => {
    for (const meshId of selection.meshIds) {
      const mesh = draft.meshes.find((m) => m.id === meshId);
      const evalMesh = scene.meshes[meshId];
      if (!mesh?.geometry || !evalMesh) continue;
      const count = mesh.geometry.positions.length;
      if (!mesh.offsets) {
        mesh.offsets = { axes: [], cells: [{ coordinate: [], form: { deltas: new Array<number>(count).fill(0) } }] };
      }
      const coord = mesh.offsets.axes.length === 0 ? [] : nearestGridCoordinate(mesh.offsets, paramValues, draft);
      const key = coord.join(',');
      let cell = mesh.offsets.cells.find((c) => c.coordinate.join(',') === key);
      if (!cell) {
        cell = { coordinate: [...coord], form: { deltas: new Array<number>(count).fill(0) } };
        mesh.offsets.cells.push(cell);
      }
      while (cell.form.deltas.length < count) cell.form.deltas.push(0);
      const picked = selection.vertices[meshId];
      const indices =
        picked && picked.length > 0 ? picked : Array.from({ length: Math.floor(count / 2) }, (_, i) => i);
      for (const vIdx of indices) {
        const ix = vIdx * 2;
        if (ix + 1 >= evalMesh.positions.length) continue;
        const wx = evalMesh.positions[ix]!;
        const wy = evalMesh.positions[ix + 1]!;
        const [nwx, nwy] = xf(wx, wy);
        const [plx, ply] = worldToParentLocal(project, scene, mesh.parent, wx, wy);
        const [nlx, nly] = worldToParentLocal(project, scene, mesh.parent, nwx, nwy);
        cell.form.deltas[ix] = (cell.form.deltas[ix] ?? 0) + (nlx - plx);
        cell.form.deltas[ix + 1] = (cell.form.deltas[ix + 1] ?? 0) + (nly - ply);
      }
    }

    for (const defId of selection.deformerIds) {
      const def = draft.deformers.find((d) => d.id === defId);
      const evalDef = scene.deformers[defId];
      if (!def || !evalDef) continue;
      if (def.kind === 'warp' && def.lattice && evalDef.worldLattice) {
        const coord = def.lattice.axes.length === 0 ? [] : nearestGridCoordinate(def.lattice, paramValues, draft);
        const key = coord.join(',');
        let cell = def.lattice.cells.find((c) => c.coordinate.join(',') === key);
        if (!cell) {
          const base = def.lattice.cells[0]?.form.points ?? [];
          cell = { coordinate: [...coord], form: { points: [...base] } };
          def.lattice.cells.push(cell);
        }
        const total = Math.floor(evalDef.worldLattice.length / 2);
        const picked = selection.latticeIndices[defId];
        const indices = picked && picked.length > 0 ? picked : Array.from({ length: total }, (_, i) => i);
        for (const pIdx of indices) {
          const ix = pIdx * 2;
          if (ix + 1 >= evalDef.worldLattice.length) continue;
          const wx = evalDef.worldLattice[ix]!;
          const wy = evalDef.worldLattice[ix + 1]!;
          const [nwx, nwy] = xf(wx, wy);
          const [plx, ply] = worldToParentLocal(project, scene, def.parent, wx, wy);
          const [nlx, nly] = worldToParentLocal(project, scene, def.parent, nwx, nwy);
          cell.form.points[ix] = (cell.form.points[ix] ?? 0) + (nlx - plx);
          cell.form.points[ix + 1] = (cell.form.points[ix + 1] ?? 0) + (nly - ply);
        }
      } else if (def.kind === 'rotation' && evalDef.worldPivot) {
        const cell = getOrCreatePivotCell(def, paramValues, draft);
        const [wx, wy] = evalDef.worldPivot;
        const [nwx, nwy] = xf(wx, wy);
        const [plx, ply] = worldToParentLocal(project, scene, def.parent, wx, wy);
        const [nlx, nly] = worldToParentLocal(project, scene, def.parent, nwx, nwy);
        cell.form.x += nlx - plx;
        cell.form.y += nly - ply;
        if (Math.abs(angleRad) > 1e-6) cell.form.angle += (angleRad * 180) / Math.PI;
      }
    }
  });
}

/** 将选中网格顶点、弯曲控制点或旋转枢轴按世界像素位移微调（方向键 1px / Shift 10px 与绿框平移共用）。 */
export function nudgeSelection(
  selection: Selection,
  dxWorld: number,
  dyWorld: number,
  paramValues: Record<string, number>,
  label = '微调选区位置',
): boolean {
  if (!Number.isFinite(dxWorld) || !Number.isFinite(dyWorld)) return false;
  if (Math.abs(dxWorld) < 1e-6 && Math.abs(dyWorld) < 1e-6) return false;
  if (selection.meshIds.length === 0 && selection.deformerIds.length === 0) return false;

  const project = docStore.get();
  const scene = getScene();

  docStore.update(label, (draft) => {
    for (const meshId of selection.meshIds) {
      const mesh = draft.meshes.find((m) => m.id === meshId);
      const evalMesh = scene.meshes[meshId];
      if (!mesh?.geometry || !evalMesh) continue;
      const count = mesh.geometry.positions.length;
      if (!mesh.offsets) {
        mesh.offsets = { axes: [], cells: [{ coordinate: [], form: { deltas: new Array<number>(count).fill(0) } }] };
      }
      const coord = mesh.offsets.axes.length === 0 ? [] : nearestGridCoordinate(mesh.offsets, paramValues, draft);
      const key = coord.join(',');
      let cell = mesh.offsets.cells.find((c) => c.coordinate.join(',') === key);
      if (!cell) {
        cell = { coordinate: [...coord], form: { deltas: new Array<number>(count).fill(0) } };
        mesh.offsets.cells.push(cell);
      }
      while (cell.form.deltas.length < count) cell.form.deltas.push(0);
      const picked = selection.vertices[meshId];
      const indices =
        picked && picked.length > 0 ? picked : Array.from({ length: Math.floor(count / 2) }, (_, i) => i);
      for (const vIdx of indices) {
        const ix = vIdx * 2;
        if (ix + 1 >= evalMesh.positions.length) continue;
        const wx = evalMesh.positions[ix]!;
        const wy = evalMesh.positions[ix + 1]!;
        const [plx, ply] = worldToParentLocal(project, scene, mesh.parent, wx, wy);
        const [nlx, nly] = worldToParentLocal(project, scene, mesh.parent, wx + dxWorld, wy + dyWorld);
        cell.form.deltas[ix] = (cell.form.deltas[ix] ?? 0) + (nlx - plx);
        cell.form.deltas[ix + 1] = (cell.form.deltas[ix + 1] ?? 0) + (nly - ply);
      }
    }

    for (const defId of selection.deformerIds) {
      const def = draft.deformers.find((d) => d.id === defId);
      const evalDef = scene.deformers[defId];
      if (!def || !evalDef) continue;
      if (def.kind === 'warp' && def.lattice && evalDef.worldLattice) {
        const coord = def.lattice.axes.length === 0 ? [] : nearestGridCoordinate(def.lattice, paramValues, draft);
        const key = coord.join(',');
        let cell = def.lattice.cells.find((c) => c.coordinate.join(',') === key);
        if (!cell) {
          const base = def.lattice.cells[0]?.form.points ?? [];
          cell = { coordinate: [...coord], form: { points: [...base] } };
          def.lattice.cells.push(cell);
        }
        const total = Math.floor(evalDef.worldLattice.length / 2);
        const picked = selection.latticeIndices[defId];
        const indices = picked && picked.length > 0 ? picked : Array.from({ length: total }, (_, i) => i);
        for (const pIdx of indices) {
          const ix = pIdx * 2;
          if (ix + 1 >= evalDef.worldLattice.length) continue;
          const wx = evalDef.worldLattice[ix]!;
          const wy = evalDef.worldLattice[ix + 1]!;
          const [plx, ply] = worldToParentLocal(project, scene, def.parent, wx, wy);
          const [nlx, nly] = worldToParentLocal(project, scene, def.parent, wx + dxWorld, wy + dyWorld);
          cell.form.points[ix] = (cell.form.points[ix] ?? 0) + (nlx - plx);
          cell.form.points[ix + 1] = (cell.form.points[ix + 1] ?? 0) + (nly - ply);
        }
      } else if (def.kind === 'rotation' && evalDef.worldPivot) {
        const cell = getOrCreatePivotCell(def, paramValues, draft);
        const [wx, wy] = evalDef.worldPivot;
        const [plx, ply] = worldToParentLocal(project, scene, def.parent, wx, wy);
        const [nlx, nly] = worldToParentLocal(project, scene, def.parent, wx + dxWorld, wy + dyWorld);
        cell.form.x += nlx - plx;
        cell.form.y += nly - ply;
      }
    }
  });
  return true;
}

/** 保持引用完整性导出，供外部在世界/局部坐标系间换算。 */
export { parentLocalToWorld };

/**
 * 视口工具专用的交互处理器：笔刷/套索多对象（网格顶点 + Warp 控制点）选区与两点胶水缝合。
 * 从 controller.ts 拆分以控制单文件体积与职责清晰。
 */

import { createGlueBetweenMeshes } from '../../store/actions/mesh';
import { docStore } from '../../store/doc';
import { getScene } from '../../store/scene';
import { patchSelection, toast, uiStore } from '../../store/ui';
import { hitMeshTriangles, isMeshSelectable } from './transformOps';

/** 射线奇偶法判断点是否在多边形内。 */
export function pointInPolygon(x: number, y: number, poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]![0];
    const yi = poly[i]![1];
    const xj = poly[j]![0];
    const yj = poly[j]![1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function mergeIndexSet(prev: readonly number[], hits: readonly number[], add: boolean, sub: boolean): number[] {
  const next = new Set(add || sub ? prev : []);
  if (sub) hits.forEach((idx) => next.delete(idx));
  else hits.forEach((idx) => next.add(idx));
  return [...next];
}

/** 笔刷选择：同时支持当前选中的 ArtMesh 顶点与 WarpDeformer 格点。 */
export function applyBrushSelection(wx: number, wy: number, radius: number, add: boolean, sub: boolean): boolean {
  const ui = uiStore.get();
  const scene = getScene();
  const rSq = radius * radius;
  const nextVerts = { ...ui.selection.vertices };
  const nextLattice = { ...ui.selection.latticeIndices };
  let touched = false;

  for (const meshId of ui.selection.meshIds) {
    const mesh = scene.meshes[meshId];
    if (!mesh) continue;
    const hits: number[] = [];
    for (let i = 0; i + 1 < mesh.positions.length; i += 2) {
      const dx = mesh.positions[i]! - wx;
      const dy = mesh.positions[i + 1]! - wy;
      if (dx * dx + dy * dy <= rSq) hits.push(i / 2);
    }
    if (hits.length > 0 || (!add && !sub)) {
      nextVerts[meshId] = mergeIndexSet(nextVerts[meshId] ?? [], hits, add, sub);
      touched = true;
    }
  }

  for (const defId of ui.selection.deformerIds) {
    const def = scene.deformers[defId];
    if (!def?.worldLattice) continue;
    const hits: number[] = [];
    for (let i = 0; i + 1 < def.worldLattice.length; i += 2) {
      const dx = def.worldLattice[i]! - wx;
      const dy = def.worldLattice[i + 1]! - wy;
      if (dx * dx + dy * dy <= rSq) hits.push(i / 2);
    }
    if (hits.length > 0 || (!add && !sub)) {
      nextLattice[defId] = mergeIndexSet(nextLattice[defId] ?? [], hits, add, sub);
      touched = true;
    }
  }

  if (touched) {
    patchSelection({ vertices: nextVerts, latticeIndices: nextLattice });
  }
  return touched;
}

/** 套索选择：有选中对象时框选其顶点/Warp 格点（支持 Shift 加选 / Alt 减选），否则框选网格本身。 */
export function applyLassoSelection(poly: [number, number][], add: boolean, sub: boolean): void {
  const ui = uiStore.get();
  const project = docStore.get();
  const scene = getScene();

  if (ui.selection.meshIds.length === 0 && ui.selection.deformerIds.length === 0) {
    const hitMeshIds: string[] = [];
    for (const mesh of scene.orderedMeshes) {
      if (!mesh.visible || !isMeshSelectable(project, mesh.id)) continue;
      for (let i = 0; i + 1 < mesh.positions.length; i += 2) {
        if (pointInPolygon(mesh.positions[i]!, mesh.positions[i + 1]!, poly)) {
          hitMeshIds.push(mesh.id);
          break;
        }
      }
    }
    patchSelection({ meshIds: hitMeshIds, deformerIds: [], partIds: [], glueId: null });
    return;
  }

  const nextVerts = { ...ui.selection.vertices };
  for (const meshId of ui.selection.meshIds) {
    const mesh = scene.meshes[meshId];
    if (!mesh) continue;
    const hits: number[] = [];
    for (let i = 0; i + 1 < mesh.positions.length; i += 2) {
      if (pointInPolygon(mesh.positions[i]!, mesh.positions[i + 1]!, poly)) hits.push(i / 2);
    }
    nextVerts[meshId] = mergeIndexSet(nextVerts[meshId] ?? [], hits, add, sub);
  }

  const nextLattice = { ...ui.selection.latticeIndices };
  for (const defId of ui.selection.deformerIds) {
    const def = scene.deformers[defId];
    if (!def?.worldLattice) continue;
    const hits: number[] = [];
    for (let i = 0; i + 1 < def.worldLattice.length; i += 2) {
      if (pointInPolygon(def.worldLattice[i]!, def.worldLattice[i + 1]!, poly)) hits.push(i / 2);
    }
    nextLattice[defId] = mergeIndexSet(nextLattice[defId] ?? [], hits, add, sub);
  }

  patchSelection({ vertices: nextVerts, latticeIndices: nextLattice });
}

/** 命中当前世界坐标最顶层的可见且可选网格 ID。 */
export function hitTopMeshAtWorld(wx: number, wy: number): string | null {
  const project = docStore.get();
  const scene = getScene();
  for (let i = scene.orderedMeshes.length - 1; i >= 0; i--) {
    const mesh = scene.orderedMeshes[i]!;
    if (!mesh.visible || !isMeshSelectable(project, mesh.id)) continue;
    if (hitMeshTriangles(mesh.positions, mesh.indices, wx, wy)) return mesh.id;
  }
  return null;
}

/** 胶水两点点击缝合状态机：第 1 次选起点网格，第 2 次选相邻网格创建接缝绑定。 */
export function handleGlueCanvasClick(
  wx: number,
  wy: number,
  glueSourceMeshId: string | null,
  setGlueSource: (id: string | null) => void,
): void {
  const hitId = hitTopMeshAtWorld(wx, wy);
  if (!hitId) {
    if (glueSourceMeshId) {
      setGlueSource(null);
      toast('已取消胶水起点选择');
    }
    return;
  }
  const project = docStore.get();
  const meshName = project.meshes.find((m) => m.id === hitId)?.name || hitId;
  if (!glueSourceMeshId) {
    setGlueSource(hitId);
    patchSelection({ meshIds: [hitId], deformerIds: [], partIds: [], glueId: null });
    toast(`已选起点网格「${meshName}」，再点击相邻网格创建胶水绑定`);
    return;
  }
  if (hitId === glueSourceMeshId) {
    setGlueSource(null);
    toast('已取消胶水起点选择');
    return;
  }
  const gid = createGlueBetweenMeshes(glueSourceMeshId, hitId, 24);
  setGlueSource(null);
  if (gid) {
    patchSelection({ meshIds: [glueSourceMeshId, hitId], deformerIds: [], partIds: [], glueId: gid });
    toast(`已创建胶水绑定 ${gid}`);
  } else {
    toast('两网格无距离 ≤ 24px 的接缝顶点，未能创建胶水绑定', 'warn');
  }
}

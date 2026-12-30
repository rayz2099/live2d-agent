import { evaluateProject, worldToParentLocal } from '../../core/eval';
import { RGB_BLACK, RGB_WHITE, createSingleGrid } from '../../core/model';
import type { Deformer, LatticePoints, Live2dProject, Pivot, RotationDeformer, WarpDeformer } from '../../core/model';
import { warpTransformPoint } from '../../core/warp';
import {
  reparentDeformerPreserveWorld,
  reparentMeshPreserveWorld,
} from '../../core/worldRigBuilder';
import { docStore } from '../doc';

function nextDeformerId(project: Live2dProject, prefix: string): string {
  const existing = new Set(project.deformers.map((item) => item.id));
  if (!existing.has(prefix)) return prefix;
  let seq = 1;
  while (existing.has(`${prefix}_${seq}`)) seq++;
  return `${prefix}_${seq}`;
}

/** 构造规则矩形网格控制点（行数 rows × 列数 columns）。 */
export function buildIdentityLattice(
  rows: number,
  columns: number,
  minX: number,
  minY: number,
  width: number,
  height: number,
): number[] {
  const pts: number[] = [];
  for (let r = 0; r <= rows; r++) {
    const v = r / rows;
    for (let c = 0; c <= columns; c++) {
      const u = c / columns;
      pts.push(minX + u * width, minY + v * height);
    }
  }
  return pts;
}

/** 按原晶格曲面对任意目标行列数重采样，避免修改 Warp 细分后引发长度越界崩溃。 */
export function resampleWarpLattice(
  points: readonly number[],
  oldRows: number,
  oldCols: number,
  newRows: number,
  newCols: number,
  bilinear: boolean,
): number[] {
  const out: number[] = [];
  for (let r = 0; r <= newRows; r++) {
    const v = r / newRows;
    for (let c = 0; c <= newCols; c++) {
      const u = c / newCols;
      const [px, py] = warpTransformPoint(u, v, points, oldRows, oldCols, bilinear);
      out.push(px, py);
    }
  }
  return out;
}

function measureSelectionWorldBounds(
  project: Live2dProject,
  meshIds: string[],
  deformerIds: string[],
): { x: number; y: number; width: number; height: number } | null {
  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const id of meshIds) {
    const pos = rest.meshes[id]?.positions;
    if (!pos) continue;
    for (let i = 0; i + 1 < pos.length; i += 2) expand(pos[i]!, pos[i + 1]!);
  }
  for (const id of deformerIds) {
    const d = rest.deformers[id];
    if (!d) continue;
    if (d.worldLattice) {
      for (let i = 0; i + 1 < d.worldLattice.length; i += 2) expand(d.worldLattice[i]!, d.worldLattice[i + 1]!);
    } else if (d.worldPivot) {
      expand(d.worldPivot[0], d.worldPivot[1]);
    }
  }
  if (!Number.isFinite(minX)) return null;
  const w = Math.max(20, maxX - minX);
  const h = Math.max(20, maxY - minY);
  const padX = w * 0.05;
  const padY = h * 0.05;
  return { x: minX - padX, y: minY - padY, width: w + padX * 2, height: h + padY * 2 };
}

/**
 * 为选中对象创建父级 Warp 变形器并保持全部子节点静止世界坐标零漂移。
 * 若显式传入 parentId 则在该父空间内贴合子包围盒创建；省略则自动取共享父级。
 */
export function createParentWarp(
  childMeshIds: string[],
  childDeformerIds: string[],
  bounds?: { x: number; y: number; width: number; height: number },
  name = 'WarpDeformer',
  opts?: { parent?: string | null; rows?: number; columns?: number; bilinear?: boolean; preserveWorld?: boolean },
): string {
  let createdId = '';
  docStore.update('创建父级弯曲变形器', (draft) => {
    const id = nextDeformerId(draft, 'Warp');
    createdId = id;
    const rows = Math.max(1, Math.floor(opts?.rows ?? 3));
    const columns = Math.max(1, Math.floor(opts?.columns ?? 3));
    const parentId = opts && 'parent' in opts ? (opts.parent ?? null) : resolveSharedParent(draft, childMeshIds, childDeformerIds);
    const rest = evaluateProject(draft, draft.restPose, { skipGlues: true, bypassCache: true });
    // 空选区且未指定 bounds 时直接贴合画布全幅像素坐标，避免 [-200..200] 压缩父空间扭曲子级枢轴。
    const worldBox = bounds ?? measureSelectionWorldBounds(draft, childMeshIds, childDeformerIds) ?? {
      x: 0,
      y: 0,
      width: Math.max(1, draft.canvas.width),
      height: Math.max(1, draft.canvas.height),
    };
    const latticePts: number[] = [];
    for (let r = 0; r <= rows; r++) {
      const v = r / rows;
      for (let c = 0; c <= columns; c++) {
        const u = c / columns;
        const wx = worldBox.x + u * worldBox.width;
        const wy = worldBox.y + v * worldBox.height;
        const [lx, ly] = opts?.preserveWorld === false
          ? [wx, wy]
          : worldToParentLocal(draft, rest, parentId, wx, wy);
        latticePts.push(lx, ly);
      }
    }
    const warp: WarpDeformer = {
      kind: 'warp',
      id,
      name,
      parent: parentId,
      part: null,
      channels: {},
      opacity: 1,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
      selectable: true,
      visible: true,
      enabled: true,
      rows,
      columns,
      bilinear: opts?.bilinear ?? true,
      lattice: createSingleGrid<LatticePoints>({ points: latticePts }),
      shapes: [],
    };
    draft.deformers.push(warp);
    if (opts?.preserveWorld === false) {
      attachChildrenToDeformer(draft, id, childMeshIds, childDeformerIds);
    } else {
      for (const mid of childMeshIds) {
        if (draft.meshes.some((m) => m.id === mid)) reparentMeshPreserveWorld(draft, mid, id);
      }
      for (const did of childDeformerIds) {
        if (did !== id && draft.deformers.some((d) => d.id === did)) reparentDeformerPreserveWorld(draft, did, id);
      }
    }
  });
  return createdId;
}

/** 为选中对象创建父级 Rotation 旋转变形器，默认按世界坐标保形挂载全部子节点。 */
export function createParentRotation(
  childMeshIds: string[],
  childDeformerIds: string[],
  pivot?: { x: number; y: number },
  name = 'RotationDeformer',
  opts?: { parent?: string | null; preserveWorld?: boolean },
): string {
  let createdId = '';
  docStore.update('创建父级旋转变形器', (draft) => {
    const id = nextDeformerId(draft, 'Rotation');
    createdId = id;
    const parentId = opts && 'parent' in opts ? (opts.parent ?? null) : resolveSharedParent(draft, childMeshIds, childDeformerIds);
    const rest = evaluateProject(draft, draft.restPose, { skipGlues: true, bypassCache: true });
    const worldBox = measureSelectionWorldBounds(draft, childMeshIds, childDeformerIds);
    const worldOrigin = pivot ?? (worldBox ? { x: worldBox.x + worldBox.width / 2, y: worldBox.y + worldBox.height / 2 } : { x: 0, y: 0 });
    const [lx, ly] = opts?.preserveWorld === false
      ? [worldOrigin.x, worldOrigin.y]
      : worldToParentLocal(draft, rest, parentId, worldOrigin.x, worldOrigin.y);
    const rot: RotationDeformer = {
      kind: 'rotation',
      id,
      name,
      parent: parentId,
      part: null,
      channels: {},
      opacity: 1,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
      selectable: true,
      visible: true,
      enabled: true,
      baseAngle: 0,
      pivot: createSingleGrid<Pivot>({ x: lx, y: ly, angle: 0, scale: 1 }),
      flipX: false,
      flipY: false,
      shapes: [],
      handleLength: 140,
    };
    draft.deformers.push(rot);
    if (opts?.preserveWorld === false) {
      attachChildrenToDeformer(draft, id, childMeshIds, childDeformerIds);
    } else {
      for (const mid of childMeshIds) {
        if (draft.meshes.some((m) => m.id === mid)) reparentMeshPreserveWorld(draft, mid, id);
      }
      for (const did of childDeformerIds) {
        if (did !== id && draft.deformers.some((d) => d.id === did)) reparentDeformerPreserveWorld(draft, did, id);
      }
    }
  });
  return createdId;
}

function resolveSharedParent(
  project: Live2dProject,
  meshIds: string[],
  deformerIds: string[],
): string | null {
  const parents = new Set<string | null>();
  for (const id of meshIds) {
    const mesh = project.meshes.find((item) => item.id === id);
    if (mesh) parents.add(mesh.parent);
  }
  for (const id of deformerIds) {
    const def = project.deformers.find((item) => item.id === id);
    if (def) parents.add(def.parent);
  }
  if (parents.size === 1) return [...parents][0] ?? null;
  return null;
}

function attachChildrenToDeformer(
  project: Live2dProject,
  parentId: string,
  meshIds: string[],
  deformerIds: string[],
): void {
  const meshSet = new Set(meshIds);
  for (const mesh of project.meshes) {
    if (meshSet.has(mesh.id)) mesh.parent = parentId;
  }
  const defSet = new Set(deformerIds);
  for (const def of project.deformers) {
    if (def.id !== parentId && defSet.has(def.id)) def.parent = parentId;
  }
}

/** 更新变形器通用属性；修改 parent 时默认保持静止世界姿态零漂移。 */
export function updateDeformer(
  deformerId: string,
  patch: Partial<Pick<Deformer, 'name' | 'parent' | 'part' | 'opacity' | 'multiply' | 'screen' | 'visible' | 'selectable' | 'enabled'>>,
  opts?: { preserveWorld?: boolean },
): void {
  docStore.update('更新变形器属性', (draft) => {
    const def = draft.deformers.find((item) => item.id === deformerId);
    if (!def) return;
    if (patch.parent && createsCycle(draft, deformerId, patch.parent)) return;
    const { parent, ...restPatch } = patch;
    Object.assign(def, restPatch);
    if (parent !== undefined && parent !== def.parent) {
      if (opts?.preserveWorld === false) {
        def.parent = parent;
      } else {
        reparentDeformerPreserveWorld(draft, deformerId, parent);
      }
    }
  });
}

/** 更新 Warp 变形器专用属性；修改细分行列时同步重采样 lattice 与 BlendShape，避免控制点长度失配崩溃。 */
export function updateWarpProps(
  deformerId: string,
  patch: Partial<Pick<WarpDeformer, 'rows' | 'columns' | 'bilinear'>>,
): void {
  docStore.update('更新弯曲变形器参数', (draft) => {
    const def = draft.deformers.find((item) => item.id === deformerId);
    if (!def || def.kind !== 'warp') return;
    const oldRows = def.rows;
    const oldCols = def.columns;
    const nextRows = patch.rows !== undefined ? Math.max(1, Math.floor(patch.rows)) : oldRows;
    const nextCols = patch.columns !== undefined ? Math.max(1, Math.floor(patch.columns)) : oldCols;
    if (nextRows !== oldRows || nextCols !== oldCols) {
      const bilinear = patch.bilinear ?? def.bilinear;
      const expectedOld = (oldRows + 1) * (oldCols + 1) * 2;
      if (def.lattice) {
        for (const cell of def.lattice.cells) {
          if (cell.form.points.length >= expectedOld) {
            cell.form.points = resampleWarpLattice(cell.form.points, oldRows, oldCols, nextRows, nextCols, bilinear);
          }
        }
      }
      for (const binding of def.shapes) {
        for (const shape of binding.shapes) {
          if (shape && shape.points.length >= expectedOld) {
            shape.points = resampleWarpLattice(shape.points, oldRows, oldCols, nextRows, nextCols, bilinear);
          }
        }
      }
      // 重采样后的普通晶格已不再与旧 Bezier 编辑控点一一对应，显式清空避免脏数据。
      def.bezierPoints = null;
      def.bezierRows = undefined;
      def.bezierCols = undefined;
    }
    def.rows = nextRows;
    def.columns = nextCols;
    if (patch.bilinear !== undefined) def.bilinear = patch.bilinear;
  });
}

/** 更新 Rotation 变形器专用属性（基准角、翻转、手柄长度）。 */
export function updateRotationProps(
  deformerId: string,
  patch: Partial<Pick<RotationDeformer, 'baseAngle' | 'flipX' | 'flipY' | 'handleLength'>>,
): void {
  docStore.update('更新旋转变形器参数', (draft) => {
    const def = draft.deformers.find((item) => item.id === deformerId);
    if (!def || def.kind !== 'rotation') return;
    Object.assign(def, patch);
  });
}

/** 修改变形器 ID 并级联同步所有子级 parent 引用。 */
export function renameDeformerId(oldId: string, nextId: string): boolean {
  if (!nextId || oldId === nextId) return false;
  let renamed = false;
  docStore.update('重命名变形器 ID', (draft) => {
    if (draft.deformers.some((item) => item.id === nextId)) return;
    const target = draft.deformers.find((item) => item.id === oldId);
    if (!target) return;
    target.id = nextId;
    for (const def of draft.deformers) {
      if (def.parent === oldId) def.parent = nextId;
    }
    for (const mesh of draft.meshes) {
      if (mesh.parent === oldId) mesh.parent = nextId;
    }
    renamed = true;
  });
  return renamed;
}

/** 检测将 nodeId 挂到 candidateParentId 下是否形成环。 */
export function createsCycle(project: Live2dProject, nodeId: string, candidateParentId: string): boolean {
  let cursor: string | null = candidateParentId;
  const visited = new Set<string>();
  while (cursor) {
    if (cursor === nodeId) return true;
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    const parent = project.deformers.find((item) => item.id === cursor);
    cursor = parent ? parent.parent : null;
  }
  return false;
}

/** 删除变形器并把直接子级上挂到其原父级，避免节点孤立。 */
export function deleteDeformer(deformerId: string): void {
  docStore.update('删除变形器', (draft) => {
    const idx = draft.deformers.findIndex((item) => item.id === deformerId);
    if (idx < 0) return;
    const removed = draft.deformers[idx]!;
    draft.deformers.splice(idx, 1);
    for (const def of draft.deformers) {
      if (def.parent === deformerId) def.parent = removed.parent;
    }
    for (const mesh of draft.meshes) {
      if (mesh.parent === deformerId) mesh.parent = removed.parent;
    }
  });
}

/** 获取指定对象的直接父变形器 ID。 */
export function getParentDeformerId(project: Live2dProject, meshIds: string[], deformerIds: string[]): string | null {
  for (const id of meshIds) {
    const mesh = project.meshes.find((item) => item.id === id);
    if (mesh?.parent) return mesh.parent;
  }
  for (const id of deformerIds) {
    const def = project.deformers.find((item) => item.id === id);
    if (def?.parent) return def.parent;
  }
  return null;
}

/** 获取选中变形器的全部直接子级（meshIds 与 deformerIds）。 */
export function getDirectChildrenOfDeformers(
  project: Live2dProject,
  deformerIds: string[],
): { meshIds: string[]; deformerIds: string[] } {
  const parentSet = new Set(deformerIds);
  return {
    meshIds: project.meshes.filter((mesh) => mesh.parent !== null && parentSet.has(mesh.parent)).map((m) => m.id),
    deformerIds: project.deformers
      .filter((def) => def.parent !== null && parentSet.has(def.parent))
      .map((d) => d.id),
  };
}

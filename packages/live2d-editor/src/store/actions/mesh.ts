import { evaluateProject } from '../../core/eval';
import type { ArtMesh, Glue, Live2dProject } from '../../core/model';
import { reparentMeshPreserveWorld } from '../../core/worldRigBuilder';
import { docStore } from '../doc';

/** 更新 ArtMesh 基础属性；修改 parent 时默认保持静止世界坐标零漂移。 */
export function updateMesh(
  meshId: string,
  patch: Partial<
    Pick<
      ArtMesh,
      | 'name'
      | 'parent'
      | 'blend'
      | 'alphaBlend'
      | 'maskedBy'
      | 'invertMask'
      | 'drawOrder'
      | 'opacity'
      | 'multiply'
      | 'screen'
      | 'culling'
      | 'visible'
      | 'selectable'
      | 'userData'
    >
  >,
  opts?: { preserveWorld?: boolean },
): void {
  docStore.update('更新网格属性', (draft) => {
    const mesh = draft.meshes.find((item) => item.id === meshId);
    if (!mesh) return;
    const { parent, ...restPatch } = patch;
    Object.assign(mesh, restPatch);
    if (parent !== undefined && parent !== mesh.parent) {
      if (opts?.preserveWorld === false) {
        mesh.parent = parent;
      } else {
        reparentMeshPreserveWorld(draft, meshId, parent);
      }
    }
  });
}

/** 修改 ArtMesh ID 并级联更新蒙版引用、Glue 引用与渲染树节点。 */
export function renameMeshId(oldId: string, nextId: string): boolean {
  if (!nextId || oldId === nextId) return false;
  let renamed = false;
  docStore.update('重命名网格 ID', (draft) => {
    if (draft.meshes.some((item) => item.id === nextId)) return;
    const target = draft.meshes.find((item) => item.id === oldId);
    if (!target) return;
    target.id = nextId;
    for (const mesh of draft.meshes) {
      mesh.maskedBy = mesh.maskedBy.map((id) => (id === oldId ? nextId : id));
    }
    for (const part of draft.parts) {
      part.children.forEach((child) => {
        if (child.kind === 'mesh' && child.id === oldId) child.id = nextId;
      });
      part.composite.maskedBy = part.composite.maskedBy.map((id) => (id === oldId ? nextId : id));
    }
    draft.rootChildren.forEach((child) => {
      if (child.kind === 'mesh' && child.id === oldId) child.id = nextId;
    });
    for (const glue of draft.glues) {
      if (glue.meshA === oldId) glue.meshA = nextId;
      if (glue.meshB === oldId) glue.meshB = nextId;
    }
    for (const path of draft.authoring.paths) {
      if (path.mesh === oldId) path.mesh = nextId;
    }
    replaceRenderMeshId(draft.renderRoot, oldId, nextId);
    renamed = true;
  });
  return renamed;
}

function replaceRenderMeshId(node: Live2dProject['renderRoot'], oldId: string, nextId: string): void {
  for (const child of node.children) {
    if (child.kind === 'mesh') {
      if (child.id === oldId) child.id = nextId;
    } else {
      replaceRenderMeshId(child, oldId, nextId);
    }
  }
}

function removeRenderMeshId(node: Live2dProject['renderRoot'], meshId: string): void {
  node.children = node.children.filter((child) => !(child.kind === 'mesh' && child.id === meshId));
  for (const child of node.children) {
    if (child.kind === 'group') removeRenderMeshId(child, meshId);
  }
}

/** 删除指定 ArtMesh 并同步清理部件、渲染树、胶水、蒙版与纹理绑定引用（可撤销）。 */
export function deleteMesh(meshId: string): boolean {
  let deleted = false;
  docStore.update('删除网格', (draft) => {
    const idx = draft.meshes.findIndex((item) => item.id === meshId);
    if (idx < 0) return;
    draft.meshes.splice(idx, 1);
    draft.rootChildren = draft.rootChildren.filter((c) => !(c.kind === 'mesh' && c.id === meshId));
    for (const part of draft.parts) {
      part.children = part.children.filter((c) => !(c.kind === 'mesh' && c.id === meshId));
      if (part.composite.maskedBy.includes(meshId)) {
        part.composite.maskedBy = part.composite.maskedBy.filter((id) => id !== meshId);
      }
    }
    for (const mesh of draft.meshes) {
      if (mesh.maskedBy.includes(meshId)) {
        mesh.maskedBy = mesh.maskedBy.filter((id) => id !== meshId);
      }
    }
    draft.glues = draft.glues.filter((g) => g.meshA !== meshId && g.meshB !== meshId);
    draft.authoring.paths = draft.authoring.paths.filter((p) => p.mesh !== meshId);
    delete draft.textures.bindings[meshId];
    removeRenderMeshId(draft.renderRoot, meshId);
    deleted = true;
  });
  return deleted;
}

/** 更新某个网格当前格点（或无参数默认格点）的顶点增量偏移。 */
export function translateMeshVertices(
  meshId: string,
  vertexIndices: number[],
  dx: number,
  dy: number,
  cellCoordinate: number[] = [],
): void {
  docStore.update('移动网格顶点', (draft) => {
    const mesh = draft.meshes.find((item) => item.id === meshId);
    if (!mesh || !mesh.geometry) return;
    const count = mesh.geometry.positions.length;
    if (!mesh.offsets) {
      mesh.offsets = {
        axes: [],
        cells: [{ coordinate: [], form: { deltas: new Array<number>(count).fill(0) } }],
      };
    }
    const targetCoord = mesh.offsets.axes.length === 0 ? [] : cellCoordinate;
    let cell = mesh.offsets.cells.find((item) => sameCoord(item.coordinate, targetCoord));
    if (!cell) {
      cell = { coordinate: [...targetCoord], form: { deltas: new Array<number>(count).fill(0) } };
      mesh.offsets.cells.push(cell);
    }
    while (cell.form.deltas.length < count) cell.form.deltas.push(0);
    for (const vIdx of vertexIndices) {
      const ix = vIdx * 2;
      if (ix + 1 >= cell.form.deltas.length) continue;
      cell.form.deltas[ix] = (cell.form.deltas[ix] ?? 0) + dx;
      cell.form.deltas[ix + 1] = (cell.form.deltas[ix + 1] ?? 0) + dy;
    }
  });
}

/** 切换网格绑定某条参数（在 offsets 网格上新增该参数轴）。 */
export function updateGlueIntensity(glueId: string, intensity: number): void {
  docStore.update('调整胶水权重', (draft) => {
    const glue = draft.glues.find((item) => item.id === glueId);
    if (!glue) return;
    glue.intensity = Math.max(0, Math.min(1, intensity));
  });
}

/** 创建两个 ArtMesh 之间的 Glue 接缝绑定（先求值 Rest 世界坐标再配对，支持跨变形器缝合）。 */
export function createGlueBetweenMeshes(meshAId: string, meshBId: string, maxDistance = 12): string | null {
  let createdId: string | null = null;
  docStore.update('创建胶水绑定', (draft) => {
    const meshA = draft.meshes.find((item) => item.id === meshAId);
    const meshB = draft.meshes.find((item) => item.id === meshBId);
    if (!meshA?.geometry || !meshB?.geometry) return;
    const rest = evaluateProject(draft, draft.restPose, { skipGlues: true, bypassCache: true });
    const posA = rest.meshes[meshAId]?.positions ?? meshA.geometry.positions;
    const posB = rest.meshes[meshBId]?.positions ?? meshB.geometry.positions;
    const pairs: Glue['pairs'] = [];
    const maxSq = maxDistance * maxDistance;
    const lenA = Math.floor(posA.length / 2);
    const lenB = Math.floor(posB.length / 2);
    for (let a = 0; a < lenA; a++) {
      const ax = posA[a * 2] ?? 0;
      const ay = posA[a * 2 + 1] ?? 0;
      let bestB = -1;
      let bestSq = maxSq;
      for (let b = 0; b < lenB; b++) {
        const dx = (posB[b * 2] ?? 0) - ax;
        const dy = (posB[b * 2 + 1] ?? 0) - ay;
        const distSq = dx * dx + dy * dy;
        if (distSq <= bestSq) {
          bestSq = distSq;
          bestB = b;
        }
      }
      if (bestB >= 0) pairs.push({ a, b: bestB, weightA: 0.5, weightB: 0.5 });
    }
    if (pairs.length === 0) return;
    let seq = draft.glues.length + 1;
    const existingIds = new Set(draft.glues.map((g) => g.id));
    while (existingIds.has(`Glue_${seq}`)) seq++;
    const id = `Glue_${seq}`;
    createdId = id;
    draft.glues.push({ id, meshA: meshAId, meshB: meshBId, pairs, channels: {}, intensity: 1 });
  });
  return createdId;
}

function sameCoord(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

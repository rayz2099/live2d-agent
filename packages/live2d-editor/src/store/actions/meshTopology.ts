/**
 * 网格编辑（Ctrl+E）顶点增删与胶水删除操作。
 *
 * 插入顶点时在命中三角形内做 1->3 剖分并按重心插值同步 UV、offsets 与 BlendShape 增量，
 * 避免重剖分破坏既有凹轮廓、胶水配对与 DeformPath 绑定；删除顶点后用 Delaunator 重剖分并
 * 按原三角形覆盖域裁剪，保持凹边界干净。
 */

import Delaunator from 'delaunator';
import { evaluateProject, worldToParentLocal } from '../../core/eval';
import type { ArtMesh } from '../../core/model';
import { docStore } from '../doc';
import { toast } from '../ui';

function triArea2(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function barycentricCoords(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): [number, number, number] | null {
  const denom = triArea2(ax, ay, bx, by, cx, cy);
  if (Math.abs(denom) < 1e-8) return null;
  const w0 = triArea2(px, py, bx, by, cx, cy) / denom;
  const w1 = triArea2(ax, ay, px, py, cx, cy) / denom;
  const w2 = 1 - w0 - w1;
  return [w0, w1, w2];
}

function pointInTri(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  eps = -1e-4,
): [number, number, number] | null {
  const w = barycentricCoords(px, py, ax, ay, bx, by, cx, cy);
  if (!w) return null;
  if (w[0] >= eps && w[1] >= eps && w[2] >= eps) return w;
  return null;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function appendInterpolatedDeltas(
  mesh: ArtMesh,
  i0: number,
  i1: number,
  i2: number,
  w0: number,
  w1: number,
  w2: number,
): void {
  const interp = (arr: number[]) => {
    const dx = w0 * (arr[i0 * 2] ?? 0) + w1 * (arr[i1 * 2] ?? 0) + w2 * (arr[i2 * 2] ?? 0);
    const dy = w0 * (arr[i0 * 2 + 1] ?? 0) + w1 * (arr[i1 * 2 + 1] ?? 0) + w2 * (arr[i2 * 2 + 1] ?? 0);
    arr.push(dx, dy);
  };
  if (mesh.offsets) {
    for (const cell of mesh.offsets.cells) interp(cell.form.deltas);
  }
  for (const bind of mesh.shapes) {
    for (const shape of bind.shapes) {
      if (shape) interp(shape.deltas);
    }
  }
}

function appendZeroDeltas(mesh: ArtMesh): void {
  if (mesh.offsets) {
    for (const cell of mesh.offsets.cells) cell.form.deltas.push(0, 0);
  }
  for (const bind of mesh.shapes) {
    for (const shape of bind.shapes) {
      if (shape) shape.deltas.push(0, 0);
    }
  }
}

function pointToSegDistSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-10) return (px - ax) ** 2 + (py - ay) ** 2;
  const t = clamp01(((px - ax) * vx + (py - ay) * vy) / lenSq);
  const cx = ax + vx * t;
  const cy = ay + vy * t;
  return (px - cx) ** 2 + (py - cy) ** 2;
}

const EDGE_EPS = 1e-3;
const MIN_TRI_AREA2 = 1e-4;

/** 在指定世界坐标处向 ArtMesh 插入顶点（内部 1->3 剖分，边界/共享边 1->2 拆分，外部吸附最近朝外边界边）。 */
export function insertMeshVertexAtWorld(
  meshId: string,
  worldX: number,
  worldY: number,
  paramValues: Record<string, number>,
): number | null {
  let createdIdx: number | null = null;
  docStore.update('添加网格顶点', (draft) => {
    const mesh = draft.meshes.find((item) => item.id === meshId);
    const geom = mesh?.geometry;
    if (!mesh || !geom || geom.indices.length < 3) return;
    const scene = evaluateProject(draft, paramValues, { skipGlues: true, bypassCache: true });
    const worldPos = scene.meshes[meshId]?.positions;
    if (!worldPos) return;

    const pos = geom.positions;
    const uvs = geom.uvs;
    const indices = geom.indices;
    const newIdx = Math.floor(pos.length / 2);

    // 1) 命中现有三角形内部或边上：严格区分顶点/边/内部，杜绝插入零面积三角形。
    for (let t = 0; t + 2 < indices.length; t += 3) {
      const i0 = indices[t]!;
      const i1 = indices[t + 1]!;
      const i2 = indices[t + 2]!;
      const w = pointInTri(
        worldX,
        worldY,
        worldPos[i0 * 2]!,
        worldPos[i0 * 2 + 1]!,
        worldPos[i1 * 2]!,
        worldPos[i1 * 2 + 1]!,
        worldPos[i2 * 2]!,
        worldPos[i2 * 2 + 1]!,
      );
      if (!w) continue;

      const nearZero: number[] = [];
      if (w[0] <= EDGE_EPS) nearZero.push(0);
      if (w[1] <= EDGE_EPS) nearZero.push(1);
      if (w[2] <= EDGE_EPS) nearZero.push(2);

      // 命中既有顶点附近时拒绝重复插点。
      if (nearZero.length >= 2) return;

      // 命中三角形边：同步拆分共享该边的 1~2 个三角形，保持 winding 且不产生零面积面与 T 型接缝。
      if (nearZero.length === 1) {
        const zeroSlot = nearZero[0]!;
        const [u, v, opp, wuRaw, wvRaw] =
          zeroSlot === 0
            ? [i1, i2, i0, w[1], w[2]]
            : zeroSlot === 1
              ? [i2, i0, i1, w[2], w[0]]
              : [i0, i1, i2, w[0], w[1]];
        const sum = wuRaw + wvRaw;
        if (sum <= 1e-8) return;
        const wu = wuRaw / sum;
        const wv = wvRaw / sum;
        const wx = wu * worldPos[u * 2]! + wv * worldPos[v * 2]!;
        const wy = wu * worldPos[u * 2 + 1]! + wv * worldPos[v * 2 + 1]!;

        const matches: Array<{ st: number; a: number; b: number; c: number }> = [];
        for (let st = 0; st + 2 < indices.length; st += 3) {
          const k0 = indices[st]!;
          const k1 = indices[st + 1]!;
          const k2 = indices[st + 2]!;
          let a = -1;
          let b = -1;
          let c = -1;
          if ((k0 === u && k1 === v) || (k0 === v && k1 === u)) {
            a = k0;
            b = k1;
            c = k2;
          } else if ((k1 === u && k2 === v) || (k1 === v && k2 === u)) {
            a = k1;
            b = k2;
            c = k0;
          } else if ((k2 === u && k0 === v) || (k2 === v && k0 === u)) {
            a = k2;
            b = k0;
            c = k1;
          }
          if (a < 0) continue;
          const areaA = Math.abs(triArea2(worldPos[a * 2]!, worldPos[a * 2 + 1]!, wx, wy, worldPos[c * 2]!, worldPos[c * 2 + 1]!));
          const areaB = Math.abs(triArea2(wx, wy, worldPos[b * 2]!, worldPos[b * 2 + 1]!, worldPos[c * 2]!, worldPos[c * 2 + 1]!));
          if (areaA <= MIN_TRI_AREA2 || areaB <= MIN_TRI_AREA2) return;
          matches.push({ st, a, b, c });
        }
        if (matches.length === 0) return;

        pos.push(
          wu * pos[u * 2]! + wv * pos[v * 2]!,
          wu * pos[u * 2 + 1]! + wv * pos[v * 2 + 1]!,
        );
        uvs.push(
          clamp01(wu * uvs[u * 2]! + wv * uvs[v * 2]!),
          clamp01(wu * uvs[u * 2 + 1]! + wv * uvs[v * 2 + 1]!),
        );
        appendInterpolatedDeltas(mesh, u, v, opp, wu, wv, 0);
        for (let m = matches.length - 1; m >= 0; m--) {
          const hit = matches[m]!;
          indices.splice(hit.st, 3, hit.a, newIdx, hit.c, newIdx, hit.b, hit.c);
        }
        createdIdx = newIdx;
        return;
      }

      // 严格位于三角形内部：验证 3 个子三角形面积均有效后再做 1->3 拆分。
      const wx = w[0] * worldPos[i0 * 2]! + w[1] * worldPos[i1 * 2]! + w[2] * worldPos[i2 * 2]!;
      const wy = w[0] * worldPos[i0 * 2 + 1]! + w[1] * worldPos[i1 * 2 + 1]! + w[2] * worldPos[i2 * 2 + 1]!;
      const a0 = Math.abs(triArea2(worldPos[i0 * 2]!, worldPos[i0 * 2 + 1]!, worldPos[i1 * 2]!, worldPos[i1 * 2 + 1]!, wx, wy));
      const a1 = Math.abs(triArea2(worldPos[i1 * 2]!, worldPos[i1 * 2 + 1]!, worldPos[i2 * 2]!, worldPos[i2 * 2 + 1]!, wx, wy));
      const a2 = Math.abs(triArea2(worldPos[i2 * 2]!, worldPos[i2 * 2 + 1]!, worldPos[i0 * 2]!, worldPos[i0 * 2 + 1]!, wx, wy));
      if (a0 <= MIN_TRI_AREA2 || a1 <= MIN_TRI_AREA2 || a2 <= MIN_TRI_AREA2) return;

      pos.push(
        w[0] * pos[i0 * 2]! + w[1] * pos[i1 * 2]! + w[2] * pos[i2 * 2]!,
        w[0] * pos[i0 * 2 + 1]! + w[1] * pos[i1 * 2 + 1]! + w[2] * pos[i2 * 2 + 1]!,
      );
      uvs.push(
        clamp01(w[0] * uvs[i0 * 2]! + w[1] * uvs[i1 * 2]! + w[2] * uvs[i2 * 2]!),
        clamp01(w[0] * uvs[i0 * 2 + 1]! + w[1] * uvs[i1 * 2 + 1]! + w[2] * uvs[i2 * 2 + 1]!),
      );
      appendInterpolatedDeltas(mesh, i0, i1, i2, w[0], w[1], w[2]);
      indices.splice(t, 3, i0, i1, newIdx, i1, i2, newIdx, i2, i0, newIdx);
      createdIdx = newIdx;
      return;
    }

    // 2) 位于现有三角形外：寻找最近且外法线朝向点击点的边界边并外延三角形。
    type EdgeRec = { a: number; b: number; opp: number; count: number; winding: number };
    const edgeMap = new Map<string, EdgeRec>();
    const addEdge = (a: number, b: number, opp: number, winding: number) => {
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const key = `${lo}:${hi}`;
      const existing = edgeMap.get(key);
      if (existing) existing.count += 1;
      else edgeMap.set(key, { a, b, opp, count: 1, winding });
    };
    for (let t = 0; t + 2 < indices.length; t += 3) {
      const i0 = indices[t]!;
      const i1 = indices[t + 1]!;
      const i2 = indices[t + 2]!;
      const area = triArea2(
        worldPos[i0 * 2]!,
        worldPos[i0 * 2 + 1]!,
        worldPos[i1 * 2]!,
        worldPos[i1 * 2 + 1]!,
        worldPos[i2 * 2]!,
        worldPos[i2 * 2 + 1]!,
      );
      if (Math.abs(area) < 1e-8) continue;
      const sign = area > 0 ? 1 : -1;
      addEdge(i0, i1, i2, sign);
      addEdge(i1, i2, i0, sign);
      addEdge(i2, i0, i1, sign);
    }

    let bestEdge: EdgeRec | null = null;
    let bestDistSq = Infinity;
    for (const rec of edgeMap.values()) {
      if (rec.count !== 1) continue;
      const ax = worldPos[rec.a * 2]!;
      const ay = worldPos[rec.a * 2 + 1]!;
      const bx = worldPos[rec.b * 2]!;
      const by = worldPos[rec.b * 2 + 1]!;
      const extArea = triArea2(ax, ay, worldX, worldY, bx, by);
      // 外侧新三角形 (a, newIdx, b) 与原三角形共享边方向相反，须与原 winding 同号才是朝外展开。
      if (extArea * rec.winding <= 1e-4) continue;
      const dSq = pointToSegDistSq(worldX, worldY, ax, ay, bx, by);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestEdge = rec;
      }
    }
    if (!bestEdge) return;

    const wExt = barycentricCoords(
      worldX,
      worldY,
      worldPos[bestEdge.a * 2]!,
      worldPos[bestEdge.a * 2 + 1]!,
      worldPos[bestEdge.b * 2]!,
      worldPos[bestEdge.b * 2 + 1]!,
      worldPos[bestEdge.opp * 2]!,
      worldPos[bestEdge.opp * 2 + 1]!,
    );
    if (!wExt) return;
    const localPt = worldToParentLocal(draft, scene, mesh.parent, worldX, worldY);
    pos.push(localPt[0], localPt[1]);
    uvs.push(
      clamp01(wExt[0] * uvs[bestEdge.a * 2]! + wExt[1] * uvs[bestEdge.b * 2]! + wExt[2] * uvs[bestEdge.opp * 2]!),
      clamp01(wExt[0] * uvs[bestEdge.a * 2 + 1]! + wExt[1] * uvs[bestEdge.b * 2 + 1]! + wExt[2] * uvs[bestEdge.opp * 2 + 1]!),
    );
    appendZeroDeltas(mesh);
    indices.push(bestEdge.a, newIdx, bestEdge.b);
    createdIdx = newIdx;
  });
  return createdIdx;
}

function remapDeltaArray(src: number[], oldToNew: number[], nextCount: number): number[] {
  const next = new Array<number>(nextCount * 2).fill(0);
  for (let i = 0; i < oldToNew.length; i++) {
    const ni = oldToNew[i]!;
    if (ni < 0) continue;
    next[ni * 2] = src[i * 2] ?? 0;
    next[ni * 2 + 1] = src[i * 2 + 1] ?? 0;
  }
  return next;
}

/** 删除指定 ArtMesh 顶点并使用 Delaunator 按原三角形覆盖域重新剖分（单步可撤销）。 */
export function deleteMeshVertices(meshId: string, vertIndices: number[]): boolean {
  let deleted = false;
  let tooFew = false;
  let invalidTopo = false;
  docStore.update('删除网格顶点', (draft) => {
    const mesh = draft.meshes.find((item) => item.id === meshId);
    const geom = mesh?.geometry;
    if (!mesh || !geom) return;
    const vCount = Math.floor(geom.positions.length / 2);
    const dropSet = new Set(vertIndices.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < vCount));
    if (dropSet.size === 0) return;
    const nextCount = vCount - dropSet.size;
    if (nextCount < 3) {
      tooFew = true;
      return;
    }

    // 保存原三角形坐标，用于过滤 Delaunator 跨凹口生成的外部多余三角形。
    const origTris: Array<[number, number, number, number, number, number]> = [];
    for (let t = 0; t + 2 < geom.indices.length; t += 3) {
      const a = geom.indices[t]!;
      const b = geom.indices[t + 1]!;
      const c = geom.indices[t + 2]!;
      origTris.push([
        geom.positions[a * 2]!,
        geom.positions[a * 2 + 1]!,
        geom.positions[b * 2]!,
        geom.positions[b * 2 + 1]!,
        geom.positions[c * 2]!,
        geom.positions[c * 2 + 1]!,
      ]);
    }

    const oldToNew = new Array<number>(vCount).fill(-1);
    const nextPos: number[] = [];
    const nextUvs: number[] = [];
    let cursor = 0;
    for (let i = 0; i < vCount; i++) {
      if (dropSet.has(i)) continue;
      oldToNew[i] = cursor++;
      nextPos.push(geom.positions[i * 2]!, geom.positions[i * 2 + 1]!);
      nextUvs.push(geom.uvs[i * 2]!, geom.uvs[i * 2 + 1]!);
    }

    const del = new Delaunator(nextPos);
    const kept: number[] = [];
    for (let t = 0; t + 2 < del.triangles.length; t += 3) {
      const i0 = del.triangles[t]!;
      const i1 = del.triangles[t + 1]!;
      const i2 = del.triangles[t + 2]!;
      const x0 = nextPos[i0 * 2]!;
      const y0 = nextPos[i0 * 2 + 1]!;
      const x1 = nextPos[i1 * 2]!;
      const y1 = nextPos[i1 * 2 + 1]!;
      const x2 = nextPos[i2 * 2]!;
      const y2 = nextPos[i2 * 2 + 1]!;
      if (Math.abs(triArea2(x0, y0, x1, y1, x2, y2)) < 1e-6) continue;
      const cx = (x0 + x1 + x2) / 3;
      const cy = (y0 + y1 + y2) / 3;
      if (origTris.some((tr) => pointInTri(cx, cy, tr[0], tr[1], tr[2], tr[3], tr[4], tr[5], -1e-3))) {
        kept.push(i0, i1, i2);
      }
    }
    // 严禁在覆盖域过滤失败时回退到未验证的凸包三角形，避免在凹口/孤立顶点外生成假面。
    if (kept.length < 3) {
      invalidTopo = true;
      return;
    }

    geom.positions = nextPos;
    geom.uvs = nextUvs;
    geom.indices = kept;
    if (mesh.offsets) {
      for (const cell of mesh.offsets.cells) {
        cell.form.deltas = remapDeltaArray(cell.form.deltas, oldToNew, nextCount);
      }
    }
    for (const bind of mesh.shapes) {
      for (const shape of bind.shapes) {
        if (shape) shape.deltas = remapDeltaArray(shape.deltas, oldToNew, nextCount);
      }
    }

    // 同步清理或重映射引用该网格的胶水顶点对与变形路径重心点。
    for (const glue of draft.glues) {
      if (glue.meshA !== meshId && glue.meshB !== meshId) continue;
      glue.pairs = glue.pairs
        .map((pair) => {
          const na = glue.meshA === meshId ? oldToNew[pair.a]! : pair.a;
          const nb = glue.meshB === meshId ? oldToNew[pair.b]! : pair.b;
          return na >= 0 && nb >= 0 ? { ...pair, a: na, b: nb } : null;
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);
    }
    draft.glues = draft.glues.filter((g) => g.pairs.length > 0);

    draft.authoring.paths = draft.authoring.paths
      .map((path) => {
        if (path.mesh !== meshId) return path;
        const points = path.points
          .map((pt) => {
            const na = oldToNew[pt.a]!;
            const nb = oldToNew[pt.b]!;
            const nc = oldToNew[pt.c]!;
            return na >= 0 && nb >= 0 && nc >= 0 ? { ...pt, a: na, b: nb, c: nc } : null;
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);
        return { ...path, points };
      })
      .filter((path) => path.points.length >= 2);
    deleted = true;
  });
  if (tooFew) toast('网格至少需要保留 3 个顶点', 'warn');
  else if (invalidTopo) toast('删除这些顶点后无法保留有效网格面', 'warn');
  return deleted;
}

/** 删除指定胶水绑定（可撤销）。 */
export function deleteGlue(glueId: string): boolean {
  let removed = false;
  docStore.update('删除胶水绑定', (draft) => {
    const idx = draft.glues.findIndex((g) => g.id === glueId);
    if (idx < 0) return;
    draft.glues.splice(idx, 1);
    removed = true;
  });
  return removed;
}

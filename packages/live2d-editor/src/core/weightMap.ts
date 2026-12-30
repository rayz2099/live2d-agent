/**
 * 网格拓扑测地局部权重图（VertexGroup）与重心表面附着 / 形变传递（Surface Attach / Shape Transfer）。
 *
 * - 全部权重持久化在已有 `project.authoring.vertexGroups` 字段中，零新 IR。
 * - 形变传递产物为标准 Cubism 5.3 MeshOffsets / BlendBinding<MeshShape>，导出零损耗。
 */

import { clonePlain, defaultPoseOf, evalFlipAndStretch, type CurvatureDiagnostics } from './curvatureRig';
import { upsertBlendShape } from './curvatureSway';
import { evaluateProject, worldToParentLocal } from './eval';
import type { ArtMesh, KeyGrid, Live2dProject, MeshOffsets, VertexGroup } from './model';

export type WeightFalloff = 'smooth' | 'gaussian' | 'linear' | 'sharp';
export type WeightMapMode = 'geodesic' | 'path' | 'radial' | 'rect' | 'polygon';

export interface WeightPinSpec {
  vertexIndex?: number;
  x?: number;
  y?: number;
  radius?: number;
}

export interface CreateWeightMapSpec {
  mesh: string;
  name: string;
  mode?: WeightMapMode;
  /** 种子点：顶点索引或世界坐标 `[x, y]`（geodesic / radial 模式）。 */
  seeds?: ReadonlyArray<number | [number, number]>;
  /** 锁死区域：顶点索引或 `{ x, y, radius }`。 */
  pins?: ReadonlyArray<number | WeightPinSpec>;
  /** path 模式引用 DeformPath ID 或世界折线点。 */
  pathId?: string;
  polyline?: ReadonlyArray<[number, number]>;
  /** rect 模式世界矩形。 */
  rect?: { x: number; y: number; width: number; height: number };
  /** polygon 模式世界多边形顶点。 */
  polygon?: ReadonlyArray<[number, number]>;
  radius?: number;
  falloff?: WeightFalloff;
  invert?: boolean;
  normalize?: boolean;
}

export interface SurfaceTransferSpec {
  sourceMeshId: string;
  targetMeshId: string;
  mode?: 'barycentric' | 'nearest_tri';
  transferOffsets?: boolean;
  transferBlendShapes?: boolean;
  /** 仅传递指定参数 ID（省略时传递全部）。 */
  parameterIds?: readonly string[];
  preserveOffset?: boolean;
  /** 目标网格已存在 offsets 时是否允许覆盖，默认 false（保留既有 offsets 并记录 warning）。 */
  replaceOffsets?: boolean;
  /** 跟随源三角形局部切线旋转比例 [0, 1]，默认 1。 */
  followRotation?: number;
  /** 跟随源三角形局部尺度变化比例 [0, 1]，默认 0.8。 */
  followScale?: number;
  /** 传递强度 [0, 1]，默认 1（可局部缩放以抑制高光过度位移）。 */
  strength?: number;
  /** 可选正数像素阈值：距源网格表面超过该距离的目标顶点按 smoothstep 衰减至 0。 */
  maxAttachDistance?: number;
  /** 可选正数像素上限：单顶点最大传递位移钳制。 */
  maxShiftPx?: number;
  /** 可选：仅向目标网格指定权重组区域传递形变。 */
  weightMapName?: string;
}

export interface SurfaceTransferResult {
  sourceMeshId: string;
  targetMeshId: string;
  transferredBlendShapes: number;
  transferredOffsetCells: number;
  maxWorldShiftPx: number;
  sourceMaxShiftPx: number;
  insideCount: number;
  outsideCount: number;
  insideCoveragePct: number;
  meanOutDistPx: number;
  maxOutDistPx: number;
  attachmentErrorPx: number;
  warnings: string[];
  diagnostics: CurvatureDiagnostics;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function applyFalloff(dist: number, radius: number, kind: WeightFalloff): number {
  if (radius <= 1e-6 || dist >= radius) return 0;
  const u = clamp01(dist / radius);
  switch (kind) {
    case 'linear':
      return 1 - u;
    case 'sharp':
      return Math.pow(1 - u, 3);
    case 'gaussian':
      return Math.exp(-3.5 * u * u);
    case 'smooth':
    default:
      return 1 - u * u * (3 - 2 * u);
  }
}

class MinHeap {
  private readonly items: Array<{ v: number; d: number }> = [];
  get size(): number {
    return this.items.length;
  }
  push(v: number, d: number): void {
    this.items.push({ v, d });
    let i = this.items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.items[p]!.d <= this.items[i]!.d) break;
      const tmp = this.items[p]!;
      this.items[p] = this.items[i]!;
      this.items[i] = tmp;
      i = p;
    }
  }
  pop(): { v: number; d: number } | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0]!;
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      let i = 0;
      while (true) {
        const l = i * 2 + 1;
        const r = i * 2 + 2;
        let smallest = i;
        if (l < this.items.length && this.items[l]!.d < this.items[smallest]!.d) smallest = l;
        if (r < this.items.length && this.items[r]!.d < this.items[smallest]!.d) smallest = r;
        if (smallest === i) break;
        const tmp = this.items[i]!;
        this.items[i] = this.items[smallest]!;
        this.items[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

function buildAdjacency(vCount: number, indices: readonly number[]): Array<Array<{ to: number; w: number }>> {
  const adj: Array<Map<number, number>> = Array.from({ length: vCount }, () => new Map());
  const addEdge = (a: number, b: number) => {
    if (a < 0 || b < 0 || a >= vCount || b >= vCount || a === b) return;
    adj[a]!.set(b, 0);
    adj[b]!.set(a, 0);
  };
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    addEdge(a, b);
    addEdge(b, c);
    addEdge(c, a);
  }
  return adj.map((m) => [...m.keys()].map((to) => ({ to, w: 0 })));
}

/**
 * 在三角网拓扑图上运行最小堆 Dijkstra 计算测地距离。
 * 空间距离很近但拓扑不连通的相邻发束会保持 Infinity，从根源杜绝跨束误拉扯。
 */
export function computeGeodesicDistances(
  positions: Float32Array | readonly number[],
  indices: readonly number[],
  seedVertices: readonly number[],
): Float32Array {
  const vCount = Math.floor(positions.length / 2);
  const dist = new Float32Array(vCount);
  dist.fill(Infinity);
  if (vCount === 0 || seedVertices.length === 0) return dist;

  const adj = buildAdjacency(vCount, indices);
  for (let u = 0; u < vCount; u++) {
    const ux = positions[u * 2]!;
    const uy = positions[u * 2 + 1]!;
    for (const edge of adj[u]!) {
      edge.w = Math.hypot(positions[edge.to * 2]! - ux, positions[edge.to * 2 + 1]! - uy);
    }
  }

  const heap = new MinHeap();
  for (const s of seedVertices) {
    if (s >= 0 && s < vCount && dist[s]! > 0) {
      dist[s] = 0;
      heap.push(s, 0);
    }
  }

  while (heap.size > 0) {
    const cur = heap.pop()!;
    if (cur.d > dist[cur.v]!) continue;
    for (const edge of adj[cur.v]!) {
      const nd = cur.d + edge.w;
      if (nd < dist[edge.to]!) {
        dist[edge.to] = nd;
        heap.push(edge.to, nd);
      }
    }
  }
  return dist;
}

function findNearestVertex(positions: Float32Array | readonly number[], x: number, y: number): number {
  const vCount = Math.floor(positions.length / 2);
  let best = 0;
  let bestD2 = Infinity;
  for (let i = 0; i < vCount; i++) {
    const dx = positions[i * 2]! - x;
    const dy = positions[i * 2 + 1]! - y;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      best = i;
    }
  }
  return best;
}

function distToPolyline(px: number, py: number, pts: readonly [number, number][]): number {
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) return Math.hypot(px - pts[0]![0], py - pts[0]![1]);
  let best = Infinity;
  for (let i = 0; i + 1 < pts.length; i++) {
    const ax = pts[i]![0];
    const ay = pts[i]![1];
    const bx = pts[i + 1]![0];
    const by = pts[i + 1]![1];
    const vx = bx - ax;
    const vy = by - ay;
    const l2 = vx * vx + vy * vy;
    const t = l2 < 1e-10 ? 0 : clamp01(((px - ax) * vx + (py - ay) * vy) / l2);
    const d = Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
    if (d < best) best = d;
  }
  return best;
}

function pointInPolygon(px: number, py: number, poly: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]![0];
    const yi = poly[i]![1];
    const xj = poly[j]![0];
    const yj = poly[j]![1];
    const hit = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / Math.max(1e-12, yj - yi || 1e-12) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function meshWorldSpan(pos: Float32Array | readonly number[]): number {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < pos.length; i += 2) {
    const x = pos[i]!;
    const y = pos[i + 1]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return Number.isFinite(minX) ? Math.max(1, Math.hypot(maxX - minX, maxY - minY)) : 1;
}

/** 创建或覆盖指定 ArtMesh 的持久化顶点权重图。 */
export function createWeightMap(project: Live2dProject, spec: CreateWeightMapSpec): VertexGroup {
  const mesh = project.meshes.find((m) => m.id === spec.mesh);
  if (!mesh || !mesh.geometry) throw new Error(`createWeightMap 未找到有效 ArtMesh：${spec.mesh}`);
  const cleanName = spec.name.trim();
  if (!cleanName) throw new Error('createWeightMap 缺少非空 name');

  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const pos = rest.meshes[mesh.id]?.positions;
  if (!pos || pos.length < 2) throw new Error(`网格 ${mesh.id} 缺少有效世界顶点`);
  const vCount = Math.floor(pos.length / 2);
  const mode: WeightMapMode = spec.mode ?? 'geodesic';
  const falloff: WeightFalloff = spec.falloff ?? 'smooth';
  const span = meshWorldSpan(pos);
  const radius = spec.radius !== undefined && spec.radius > 0 ? spec.radius : Math.max(16, span * 0.45);
  const weights = new Array<number>(vCount).fill(0);

  if (mode === 'geodesic' || mode === 'radial') {
    const seeds = (spec.seeds ?? []).map((s) =>
      typeof s === 'number' ? Math.max(0, Math.min(vCount - 1, Math.round(s))) : findNearestVertex(pos, s[0], s[1]),
    );
    if (seeds.length === 0) throw new Error(`createWeightMap(mode="${mode}") 至少需要 1 个 seeds 种子点`);
    if (mode === 'geodesic') {
      const dists = computeGeodesicDistances(pos, mesh.geometry.indices, seeds);
      for (let i = 0; i < vCount; i++) {
        weights[i] = Number.isFinite(dists[i]!) ? applyFalloff(dists[i]!, radius, falloff) : 0;
      }
    } else {
      const seedPts = (spec.seeds ?? []).map((s): [number, number] =>
        typeof s === 'number'
          ? [pos[Math.max(0, Math.min(vCount - 1, Math.round(s))) * 2]!, pos[Math.max(0, Math.min(vCount - 1, Math.round(s))) * 2 + 1]!]
          : s,
      );
      for (let i = 0; i < vCount; i++) {
        let bestD = Infinity;
        const x = pos[i * 2]!;
        const y = pos[i * 2 + 1]!;
        for (const [sx, sy] of seedPts) {
          const d = Math.hypot(x - sx, y - sy);
          if (d < bestD) bestD = d;
        }
        weights[i] = applyFalloff(bestD, radius, falloff);
      }
    }
  } else if (mode === 'path') {
    let polyline: [number, number][] = spec.polyline ? spec.polyline.map(([x, y]) => [x, y]) : [];
    if (spec.pathId) {
      const path = project.authoring.paths.find((p) => p.id === spec.pathId);
      if (!path) throw new Error(`createWeightMap 未找到 DeformPath：${spec.pathId}`);
      const pPos = rest.meshes[path.mesh]?.positions ?? pos;
      polyline = path.points.map((pt) => [
        pt.wa * (pPos[pt.a * 2] ?? 0) + pt.wb * (pPos[pt.b * 2] ?? 0) + pt.wc * (pPos[pt.c * 2] ?? 0),
        pt.wa * (pPos[pt.a * 2 + 1] ?? 0) + pt.wb * (pPos[pt.b * 2 + 1] ?? 0) + pt.wc * (pPos[pt.c * 2 + 1] ?? 0),
      ]);
    }
    if (polyline.length < 2) throw new Error('createWeightMap(mode="path") 需要 pathId 或 >=2 个折线点 polyline');
    for (let i = 0; i < vCount; i++) {
      const d = distToPolyline(pos[i * 2]!, pos[i * 2 + 1]!, polyline);
      weights[i] = applyFalloff(d, radius, falloff);
    }
  } else if (mode === 'rect') {
    if (!spec.rect) throw new Error('createWeightMap(mode="rect") 缺少 rect');
    const { x: rx, y: ry, width: rw, height: rh } = spec.rect;
    for (let i = 0; i < vCount; i++) {
      const x = pos[i * 2]!;
      const y = pos[i * 2 + 1]!;
      weights[i] = x >= rx && x <= rx + rw && y >= ry && y <= ry + rh ? 1 : 0;
    }
  } else if (mode === 'polygon') {
    if (!spec.polygon || spec.polygon.length < 3) {
      throw new Error('createWeightMap(mode="polygon") 需要至少 3 个多边形顶点');
    }
    for (let i = 0; i < vCount; i++) {
      weights[i] = pointInPolygon(pos[i * 2]!, pos[i * 2 + 1]!, spec.polygon) ? 1 : 0;
    }
  }

  if (spec.invert) {
    for (let i = 0; i < vCount; i++) weights[i] = 1 - weights[i]!;
  }
  for (const pin of spec.pins ?? []) {
    if (typeof pin === 'number') {
      if (pin >= 0 && pin < vCount) weights[Math.round(pin)] = 0;
      continue;
    }
    if (pin.vertexIndex !== undefined) {
      const idx = Math.round(pin.vertexIndex);
      if (idx >= 0 && idx < vCount) weights[idx] = 0;
      continue;
    }
    if (pin.x !== undefined && pin.y !== undefined) {
      const pr = pin.radius !== undefined && pin.radius > 0 ? pin.radius : Math.max(12, span * 0.14);
      for (let i = 0; i < vCount; i++) {
        const pd = Math.hypot(pos[i * 2]! - pin.x, pos[i * 2 + 1]! - pin.y);
        weights[i] = weights[i]! * (1 - applyFalloff(pd, pr, 'smooth'));
      }
    }
  }
  if (spec.normalize) {
    let maxW = 0;
    for (let i = 0; i < vCount; i++) if (weights[i]! > maxW) maxW = weights[i]!;
    if (maxW > 1e-6) {
      for (let i = 0; i < vCount; i++) weights[i] = weights[i]! / maxW;
    }
  }
  for (let i = 0; i < vCount; i++) weights[i] = Math.round(clamp01(weights[i]!) * 10000) / 10000;

  const group: VertexGroup = { name: cleanName, mesh: mesh.id, kind: mode, weights };
  const idx = project.authoring.vertexGroups.findIndex((g) => g.mesh === mesh.id && g.name === cleanName);
  if (idx >= 0) project.authoring.vertexGroups[idx] = group;
  else project.authoring.vertexGroups.push(group);
  return group;
}

/** 沿网格一环邻域对权重图执行拉普拉斯平滑。 */
export function smoothWeightMap(
  project: Live2dProject,
  meshId: string,
  name: string,
  iterations = 2,
  factor = 0.5,
): VertexGroup {
  const mesh = project.meshes.find((m) => m.id === meshId);
  if (!mesh || !mesh.geometry) throw new Error(`smoothWeightMap 未找到有效 ArtMesh：${meshId}`);
  const group = project.authoring.vertexGroups.find((g) => g.mesh === meshId && g.name === name);
  if (!group) throw new Error(`网格 ${meshId} 未找到权重组 "${name}"`);
  const vCount = Math.floor(mesh.geometry.positions.length / 2);
  const adj = buildAdjacency(vCount, mesh.geometry.indices);
  const alpha = clamp01(factor);
  const iters = Math.max(1, Math.min(20, Math.round(iterations)));
  let cur = group.weights.slice(0, vCount);
  while (cur.length < vCount) cur.push(0);

  for (let it = 0; it < iters; it++) {
    const next = cur.slice();
    for (let i = 0; i < vCount; i++) {
      const nbrs = adj[i]!;
      if (nbrs.length === 0) continue;
      let sum = 0;
      for (const e of nbrs) sum += cur[e.to] ?? 0;
      const avg = sum / nbrs.length;
      next[i] = clamp01((cur[i] ?? 0) * (1 - alpha) + avg * alpha);
    }
    cur = next;
  }
  group.weights = cur.map((w) => Math.round(w * 10000) / 10000);
  return group;
}

/** 按网格中心 X（或指定 axisX）镜像复制权重图。 */
export function mirrorWeightMap(
  project: Live2dProject,
  meshId: string,
  sourceName: string,
  targetName: string,
  axisX?: number,
): VertexGroup {
  const mesh = project.meshes.find((m) => m.id === meshId);
  if (!mesh || !mesh.geometry) throw new Error(`mirrorWeightMap 未找到有效 ArtMesh：${meshId}`);
  const src = project.authoring.vertexGroups.find((g) => g.mesh === meshId && g.name === sourceName);
  if (!src) throw new Error(`网格 ${meshId} 未找到源权重组 "${sourceName}"`);
  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const pos = rest.meshes[meshId]!.positions;
  const vCount = Math.floor(pos.length / 2);
  let cx = axisX;
  if (cx === undefined) {
    let minX = Infinity;
    let maxX = -Infinity;
    for (let i = 0; i < vCount; i++) {
      const x = pos[i * 2]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
    cx = (minX + maxX) * 0.5;
  }
  const mirrored = new Array<number>(vCount).fill(0);
  for (let i = 0; i < vCount; i++) {
    const mx = 2 * cx - pos[i * 2]!;
    const my = pos[i * 2 + 1]!;
    const nearest = findNearestVertex(pos, mx, my);
    mirrored[i] = src.weights[nearest] ?? 0;
  }
  const out: VertexGroup = { name: targetName.trim(), mesh: meshId, kind: src.kind, weights: mirrored };
  const idx = project.authoring.vertexGroups.findIndex((g) => g.mesh === meshId && g.name === out.name);
  if (idx >= 0) project.authoring.vertexGroups[idx] = out;
  else project.authoring.vertexGroups.push(out);
  return out;
}

export function deleteWeightMap(project: Live2dProject, meshId: string, name: string): boolean {
  const before = project.authoring.vertexGroups.length;
  project.authoring.vertexGroups = project.authoring.vertexGroups.filter((g) => !(g.mesh === meshId && g.name === name));
  return project.authoring.vertexGroups.length < before;
}

export function listWeightMaps(project: Live2dProject, meshId?: string) {
  return project.authoring.vertexGroups
    .filter((g) => !meshId || g.mesh === meshId)
    .map((g) => {
      let nonZeroCount = 0;
      let maxWeight = 0;
      for (const w of g.weights) {
        if (w > 1e-4) nonZeroCount++;
        if (w > maxWeight) maxWeight = w;
      }
      return { name: g.name, mesh: g.mesh, kind: g.kind, vertexCount: g.weights.length, nonZeroCount, maxWeight };
    });
}

/** 在 Auto Mesh / Remesh 重构拓扑后，利用重心坐标把旧顶点权重无损迁移到新顶点。 */
export function migrateVertexGroupsAfterRemesh(
  project: Live2dProject,
  meshId: string,
  samples: ReadonlyArray<{ a: number; b: number; c: number; u: number; v: number; w: number }>,
): number {
  let count = 0;
  for (const group of project.authoring.vertexGroups) {
    if (group.mesh !== meshId) continue;
    const oldW = group.weights;
    group.weights = samples.map((s) => {
      const val = (oldW[s.a] ?? 0) * s.u + (oldW[s.b] ?? 0) * s.v + (oldW[s.c] ?? 0) * s.w;
      return Math.round(clamp01(val) * 10000) / 10000;
    });
    count++;
  }
  return count;
}

interface TriBinding {
  a: number;
  b: number;
  c: number;
  u: number;
  v: number;
  w: number;
  localT: number;
  localN: number;
  baseLen: number;
  inside: boolean;
  restDistPx: number;
}

function pointToSegT(px: number, py: number, ax: number, ay: number, bx: number, by: number): [number, number] {
  const vx = bx - ax;
  const vy = by - ay;
  const l2 = vx * vx + vy * vy;
  const t = l2 < 1e-10 ? 0 : clamp01(((px - ax) * vx + (py - ay) * vy) / l2);
  return [t, (px - (ax + vx * t)) ** 2 + (py - (ay + vy * t)) ** 2];
}

function buildSurfaceBindings(
  srcPos: Float32Array | readonly number[],
  srcIdx: readonly number[],
  dstPos: Float32Array | readonly number[],
  preserveOffset: boolean,
  mode: 'barycentric' | 'nearest_tri' = 'barycentric',
): TriBinding[] {
  const vCount = Math.floor(dstPos.length / 2);
  const out: TriBinding[] = new Array(vCount);
  for (let vi = 0; vi < vCount; vi++) {
    const px = dstPos[vi * 2]!;
    const py = dstPos[vi * 2 + 1]!;
    let chosen: { a: number; b: number; c: number; u: number; v: number; w: number } = { a: 0, b: 0, c: 0, u: 1, v: 0, w: 0 };
    let bestD2 = Infinity;
    let inside = false;
    let bestSurfaceD2 = Infinity;
    for (let t = 0; t + 2 < srcIdx.length; t += 3) {
      const a = srcIdx[t]!;
      const b = srcIdx[t + 1]!;
      const c = srcIdx[t + 2]!;
      const ax = srcPos[a * 2]!;
      const ay = srcPos[a * 2 + 1]!;
      const bx = srcPos[b * 2]!;
      const by = srcPos[b * 2 + 1]!;
      const cx = srcPos[c * 2]!;
      const cy = srcPos[c * 2 + 1]!;
      if (mode === 'nearest_tri') {
        const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
        if (Math.abs(den) > 1e-10) {
          const iu = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / den;
          const iv = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / den;
          const iw = 1 - iu - iv;
          if (iu >= -1e-4 && iv >= -1e-4 && iw >= -1e-4) {
            // 命中包含三角形时必须同步绑定到该三角形，防止质心更近的邻近三角形劫持形变。
            chosen = { a, b, c, u: Math.max(0, iu), v: Math.max(0, iv), w: Math.max(0, iw) };
            inside = true;
            bestSurfaceD2 = 0;
            break;
          }
        }
        const mx = (ax + bx + cx) / 3;
        const my = (ay + by + cy) / 3;
        const cd2 = (px - mx) * (px - mx) + (py - my) * (py - my);
        if (cd2 < bestD2) {
          bestD2 = cd2;
          if (Math.abs(den) > 1e-10) {
            const rawU = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / den;
            const rawV = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / den;
            const cu = Math.max(0, rawU);
            const cv = Math.max(0, rawV);
            const cw = Math.max(0, 1 - rawU - rawV);
            const sum = cu + cv + cw;
            chosen = sum > 1e-10 ? { a, b, c, u: cu / sum, v: cv / sum, w: cw / sum } : { a, b, c, u: 1 / 3, v: 1 / 3, w: 1 / 3 };
          } else {
            chosen = { a, b, c, u: 1 / 3, v: 1 / 3, w: 1 / 3 };
          }
        }
        bestSurfaceD2 = Math.min(
          bestSurfaceD2,
          pointToSegT(px, py, ax, ay, bx, by)[1],
          pointToSegT(px, py, bx, by, cx, cy)[1],
          pointToSegT(px, py, cx, cy, ax, ay)[1],
        );
        continue;
      }
      const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(den) > 1e-10) {
        const u = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / den;
        const v = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / den;
        const w = 1 - u - v;
        if (u >= -1e-4 && v >= -1e-4 && w >= -1e-4) {
          chosen = { a, b, c, u: Math.max(0, u), v: Math.max(0, v), w: Math.max(0, w) };
          bestD2 = 0;
          inside = true;
          bestSurfaceD2 = 0;
          break;
        }
      }
      const eAB = pointToSegT(px, py, ax, ay, bx, by);
      if (eAB[1] < bestD2) {
        bestD2 = eAB[1];
        chosen = { a, b, c, u: 1 - eAB[0], v: eAB[0], w: 0 };
      }
      const eBC = pointToSegT(px, py, bx, by, cx, cy);
      if (eBC[1] < bestD2) {
        bestD2 = eBC[1];
        chosen = { a, b, c, u: 0, v: 1 - eBC[0], w: eBC[0] };
      }
      const eCA = pointToSegT(px, py, cx, cy, ax, ay);
      if (eCA[1] < bestD2) {
        bestD2 = eCA[1];
        chosen = { a, b, c, u: eCA[0], v: 0, w: 1 - eCA[0] };
      }
      bestSurfaceD2 = bestD2;
    }
    const ax = srcPos[chosen.a * 2]!;
    const ay = srcPos[chosen.a * 2 + 1]!;
    const bx = srcPos[chosen.b * 2]!;
    const by = srcPos[chosen.b * 2 + 1]!;
    const cx = srcPos[chosen.c * 2]!;
    const cy = srcPos[chosen.c * 2 + 1]!;
    const anchorX = ax * chosen.u + bx * chosen.v + cx * chosen.w;
    const anchorY = ay * chosen.u + by * chosen.v + cy * chosen.w;
    const ex = bx - ax;
    const ey = by - ay;
    const baseLen = Math.hypot(ex, ey) || 1;
    const tx = ex / baseLen;
    const ty = ey / baseLen;
    const nx = -ty;
    const ny = tx;
    const rx = preserveOffset ? px - anchorX : 0;
    const ry = preserveOffset ? py - anchorY : 0;
    out[vi] = {
      ...chosen,
      localT: rx * tx + ry * ty,
      localN: rx * nx + ry * ny,
      baseLen,
      inside,
      restDistPx: inside ? 0 : Math.sqrt(Math.max(0, bestSurfaceD2)),
    };
  }
  return out;
}

function mapBoundVertex(
  srcCur: Float32Array | readonly number[],
  srcRest: Float32Array | readonly number[],
  b: TriBinding,
  followRot: number,
  followScale: number,
): [number, number] {
  const ax = srcCur[b.a * 2]!;
  const ay = srcCur[b.a * 2 + 1]!;
  const bx = srcCur[b.b * 2]!;
  const by = srcCur[b.b * 2 + 1]!;
  const cx = srcCur[b.c * 2]!;
  const cy = srcCur[b.c * 2 + 1]!;
  const anchorX = ax * b.u + bx * b.v + cx * b.w;
  const anchorY = ay * b.u + by * b.v + cy * b.w;

  const rEx = srcRest[b.b * 2]! - srcRest[b.a * 2]!;
  const rEy = srcRest[b.b * 2 + 1]! - srcRest[b.a * 2 + 1]!;
  const rLen = Math.hypot(rEx, rEy) || 1;
  const rTx = rEx / rLen;
  const rTy = rEy / rLen;

  const cEx = bx - ax;
  const cEy = by - ay;
  const cLen = Math.hypot(cEx, cEy) || rLen;
  const cTx = cEx / cLen;
  const cTy = cEy / cLen;

  const dAngle = Math.atan2(rTx * cTy - rTy * cTx, rTx * cTx + rTy * cTy) * followRot;
  const cosD = Math.cos(dAngle);
  const sinD = Math.sin(dAngle);
  const fTx = rTx * cosD - rTy * sinD;
  const fTy = rTx * sinD + rTy * cosD;
  const fNx = -fTy;
  const fNy = fTx;
  const sRatio = 1 + (Math.max(0.25, Math.min(4, cLen / b.baseLen)) - 1) * followScale;
  return [
    anchorX + (b.localT * fTx + b.localN * fNx) * sRatio,
    anchorY + (b.localT * fTy + b.localN * fNy) * sRatio,
  ];
}

/**
 * 表面附着 / 形变传递：将源网格（如左侧发/头纱）的 offsets 与 BlendShape 经重心+局部标架无损烘烤到目标网格（如高光/小花）。
 */
export function transferSurfaceDeformation(project: Live2dProject, spec: SurfaceTransferSpec): SurfaceTransferResult {
  const src: ArtMesh | undefined = project.meshes.find((m) => m.id === spec.sourceMeshId);
  const dst: ArtMesh | undefined = project.meshes.find((m) => m.id === spec.targetMeshId);
  if (!src || !src.geometry || src.geometry.indices.length < 3) {
    throw new Error(`surface transfer 未找到有效源网格：${spec.sourceMeshId}`);
  }
  if (!dst || !dst.geometry) {
    throw new Error(`surface transfer 未找到有效目标网格：${spec.targetMeshId}`);
  }
  if (src.id === dst.id) throw new Error('sourceMeshId 与 targetMeshId 不能相同');

  let dstWeights: number[] | null = null;
  if (spec.weightMapName) {
    const g = project.authoring.vertexGroups.find((vg) => vg.mesh === dst.id && vg.name === spec.weightMapName);
    if (!g) throw new Error(`目标网格 ${dst.id} 未找到权重组 "${spec.weightMapName}"`);
    dstWeights = g.weights;
  }

  const preserveOffset = spec.preserveOffset !== false;
  const followRot = clamp01(spec.followRotation ?? 1);
  const followScale = clamp01(spec.followScale ?? 0.8);
  const strength = clamp01(spec.strength ?? 1);
  const maxAttachDist = spec.maxAttachDistance !== undefined && spec.maxAttachDistance > 0 ? spec.maxAttachDistance : null;
  const maxShiftCap = spec.maxShiftPx !== undefined && spec.maxShiftPx > 0 ? spec.maxShiftPx : null;
  const allowSet = spec.parameterIds && spec.parameterIds.length > 0 ? new Set(spec.parameterIds) : null;
  const warnings: string[] = [];

  const defPose = defaultPoseOf(project);
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const restScene = evaluateProject(project, defPose, { skipGlues: true, bypassCache: true });
  const srcRestWorld = restScene.meshes[src.id]!.positions;
  const dstRestWorld = restScene.meshes[dst.id]!.positions;
  const bindings = buildSurfaceBindings(srcRestWorld, src.geometry.indices, dstRestWorld, preserveOffset, spec.mode ?? 'barycentric');
  const vCount = bindings.length;

  let insideCount = 0;
  let outsideCount = 0;
  let outDistSum = 0;
  let maxOutDistPx = 0;
  for (const b of bindings) {
    if (b.inside) insideCount++;
    else {
      outsideCount++;
      outDistSum += b.restDistPx;
      if (b.restDistPx > maxOutDistPx) maxOutDistPx = b.restDistPx;
    }
  }
  const insideCoveragePct = vCount > 0 ? Math.round((insideCount / vCount) * 10000) / 100 : 0;
  const meanOutDistPx = outsideCount > 0 ? Math.round((outDistSum / outsideCount) * 100) / 100 : 0;
  if (insideCoveragePct < 30) {
    warnings.push(
      `目标网格仅有 ${insideCoveragePct}% (${insideCount}/${vCount}) 顶点落于源网格三角形内（最远距源表面 ${Math.round(maxOutDistPx * 10) / 10}px），请确认是否选对宿主网格或配置 maxAttachDistance/strength`,
    );
  }

  let transferredBlendShapes = 0;
  let transferredOffsetCells = 0;
  let maxWorldShiftPx = 0;
  let sourceMaxShiftPx = 0;
  let attachmentErrorPx = 0;

  const evalDstNewLocal = (pose: Record<string, number>): { local: number[]; world: number[] } => {
    const poseScene = evaluateProject(project, pose, { skipGlues: true, bypassCache: true });
    const srcCurWorld = poseScene.meshes[src.id]!.positions;
    const dstWorldAtBase = poseScene.meshes[dst.id]!.positions;
    for (let sv = 0; sv + 1 < srcCurWorld.length; sv += 2) {
      const sd = Math.hypot(srcCurWorld[sv]! - srcRestWorld[sv]!, srcCurWorld[sv + 1]! - srcRestWorld[sv + 1]!);
      if (sd > sourceMaxShiftPx) sourceMaxShiftPx = sd;
    }
    const world = new Array<number>(vCount * 2);
    const local = new Array<number>(vCount * 2);
    for (let v = 0; v < vCount; v++) {
      const b = bindings[v]!;
      let w = (dstWeights ? clamp01(dstWeights[v] ?? 0) : 1) * strength;
      if (maxAttachDist !== null && b.restDistPx > 0) {
        w *= applyFalloff(b.restDistPx, maxAttachDist, 'smooth');
      }
      const [tx, ty] = mapBoundVertex(srcCurWorld, srcRestWorld, b, followRot, followScale);
      const bx = preserveOffset ? dstWorldAtBase[v * 2]! : b.u * srcRestWorld[b.a * 2]! + b.v * srcRestWorld[b.b * 2]! + b.w * srcRestWorld[b.c * 2]!;
      const by = preserveOffset ? dstWorldAtBase[v * 2 + 1]! : b.u * srcRestWorld[b.a * 2 + 1]! + b.v * srcRestWorld[b.b * 2 + 1]! + b.w * srcRestWorld[b.c * 2 + 1]!;
      let dx = (tx - bx) * w;
      let dy = (ty - by) * w;
      if (maxShiftCap !== null) {
        const mag = Math.hypot(dx, dy);
        if (mag > maxShiftCap) {
          dx = (dx / mag) * maxShiftCap;
          dy = (dy / mag) * maxShiftCap;
        }
      }
      const wx = bx + dx;
      const wy = by + dy;
      world[v * 2] = wx;
      world[v * 2 + 1] = wy;
      const shift = Math.hypot(wx - dstRestWorld[v * 2]!, wy - dstRestWorld[v * 2 + 1]!);
      if (shift > maxWorldShiftPx) maxWorldShiftPx = shift;
      const attachErr = Math.hypot(wx - tx, wy - ty);
      if (attachErr > attachmentErrorPx) attachmentErrorPx = attachErr;
      const [lx, ly] = worldToParentLocal(project, poseScene, dst.parent, wx, wy);
      local[v * 2] = lx;
      local[v * 2 + 1] = ly;
    }
    return { local, world };
  };

  // 先冻结原始目标网格（剥离 Immer Draft Proxy），防止前一步写入的 BlendShape 污染后续关键格的 parentOnly 世界反算。
  const origDstOffsets = clonePlain(dst.offsets);
  const origDstShapes = clonePlain(dst.shapes);
  const dstRefBasePos = dst.geometry.positions;
  const savedTargetSamples: Array<{ kind: 'shape'; param: string; key: number; deltas: number[] }> = [];
  let nextOffsetGrid: KeyGrid<MeshOffsets> | null = null;

  const hasExistingOffsets = Boolean(
    origDstOffsets &&
      (origDstOffsets.axes.length > 0 || origDstOffsets.cells.some((c) => c.form.deltas.some((d) => Math.abs(d) > 1e-6))),
  );
  if (spec.transferOffsets !== false && src.offsets && src.offsets.axes.length > 0) {
    const srcAxes = src.offsets.axes;
    const allAllowed = !allowSet || srcAxes.every((a) => allowSet.has(a.parameter));
    if (hasExistingOffsets && spec.replaceOffsets !== true) {
      warnings.push(`目标网格 ${dst.id} 已存在 offsets，默认保留未覆盖（如需替换请显式传 replaceOffsets: true）`);
    } else if (!allAllowed) {
      warnings.push(`源网格 ${src.id} offsets 轴未全部包含在 parameterIds 过滤列表中，已跳过 offsets 传递`);
    } else {
      const prevOffs = dst.offsets;
      const prevShapes = dst.shapes;
      dst.offsets = null;
      dst.shapes = [];
      const cells: KeyGrid<MeshOffsets>['cells'] = [];
      for (const cell of src.offsets.cells) {
        const pose = { ...defPose };
        srcAxes.forEach((ax, i) => {
          pose[ax.parameter] = ax.keys[cell.coordinate[i]!]!;
        });
        const { local } = evalDstNewLocal(pose);
        const deltas = local.map((v, idx) => v - dstRefBasePos[idx]!);
        cells.push({ coordinate: [...cell.coordinate], form: { deltas } });
        transferredOffsetCells++;
      }
      nextOffsetGrid = { axes: clonePlain(srcAxes), cells };
      dst.offsets = prevOffs;
      dst.shapes = prevShapes;
    }
  }

  if (spec.transferBlendShapes !== false && src.shapes.length > 0) {
    // 仅清空 dst.shapes 并保留 dst.offsets，确保 dstWeights < 1 时底姿准确且不与 eval.ts 的 baseDstOffsets 相抵消错位。
    const prevShapes = dst.shapes;
    dst.shapes = [];
    for (const binding of src.shapes) {
      if (allowSet && !allowSet.has(binding.parameter)) continue;
      for (let i = 0; i < binding.keys.length; i++) {
        const shape = binding.shapes[i];
        const keyVal = binding.keys[i]!;
        if (!shape) continue;
        const pDef = paramMap.get(binding.parameter);
        if (!pDef || Math.abs(keyVal - pDef.default) < 1e-6) continue;
        const pose = { ...defPose, [binding.parameter]: keyVal };
        const { local } = evalDstNewLocal(pose);
        const deltas = local.map((v, idx) => v - dstRefBasePos[idx]!);
        savedTargetSamples.push({ kind: 'shape', param: binding.parameter, key: keyVal, deltas });
      }
    }
    dst.shapes = prevShapes;
  }

  dst.offsets = nextOffsetGrid ?? origDstOffsets;
  dst.shapes = origDstShapes;
  for (const s of savedTargetSamples) {
    upsertBlendShape(project, 'mesh', dst.id, s.param, s.key, { deltas: s.deltas }, { createParam: false });
    transferredBlendShapes++;
  }

  const lastWorld = savedTargetSamples.length > 0
    ? evaluateProject(project, { ...defPose, [savedTargetSamples[0]!.param]: savedTargetSamples[0]!.key }, { skipGlues: true, bypassCache: true }).meshes[dst.id]!.positions
    : dstRestWorld;
  const check = evalFlipAndStretch(dstRestWorld, lastWorld, dst.geometry.indices);
  return {
    sourceMeshId: src.id,
    targetMeshId: dst.id,
    transferredBlendShapes,
    transferredOffsetCells,
    maxWorldShiftPx: Math.round(maxWorldShiftPx * 100) / 100,
    sourceMaxShiftPx: Math.round(sourceMaxShiftPx * 100) / 100,
    insideCount,
    outsideCount,
    insideCoveragePct,
    meanOutDistPx,
    maxOutDistPx: Math.round(maxOutDistPx * 100) / 100,
    attachmentErrorPx: Math.round(attachmentErrorPx * 100) / 100,
    warnings,
    diagnostics: { ...check, affectedVertices: vCount, maxWorldShiftPx: Math.round(maxWorldShiftPx * 100) / 100 },
  };
}

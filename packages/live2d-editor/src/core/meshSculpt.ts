/**
 * 精细网格雕刻与保长保厚 PBD 约束求解器（纯 TS，兼容浏览器/服务端/单测）。
 *
 * 将所有专业雕刻操作（推拉/旋转/膨胀/收缩/平滑/放松/弯曲/扭转/错切/收束/保体积/保长度/恢复/校直/波浪）
 * 统一经由 PBD 边长 + 有向面积约束投影与反翻面校验，结果烘焙为标准 ArtMesh offsets 或 BlendShape，零 Cubism 导出损耗。
 */

import {
  clamp,
  clonePlain,
  defaultPoseOf,
  ensureGridCell,
  falloffWeight,
  inferSuspensionAxisDeg,
  type CurvatureDiagnostics,
  type SculptPin,
  type SoftFalloff,
} from './curvatureRig';
import { upsertBlendShape } from './curvatureSway';
import { evaluateProject, worldToParentLocal } from './eval';
import { evalMeshOffsets } from './evalState';
import type { ArtMesh, Live2dProject, MeshOffsets } from './model';

export const SCULPT_OPERATORS = [
  'move_brush',
  'rotate_brush',
  'inflate',
  'pinch',
  'smooth',
  'relax',
  'bend',
  'twist',
  'shear',
  'taper',
  'preserve_volume',
  'preserve_length',
  'restore',
  'straighten',
  'ripple',
] as const;

export type SculptOperator = (typeof SCULPT_OPERATORS)[number];

export interface ConstraintSolveOptions {
  /** 边长保持强度 [0, 1]，0 关闭，1 强约束。 */
  preserveLength?: number;
  /** 三角形有向面积/厚度保持强度 [0, 1]。 */
  preserveThickness?: number;
  /** 反翻面保护：当三角形有向面积反号或塌陷时沿法向推回正面积。 */
  preventFlip?: boolean;
  /** PBD 迭代次数（1..40，默认 12）。 */
  iterations?: number;
  /** 可选逐顶点固定权重 [0, 1]，1 表示完全锁死不可动。 */
  pinWeights?: readonly number[];
  /** 可选邻域放松权重 [0, 1]，用于缓解局部尖刺。 */
  relaxWeight?: number;
}

export interface MeshSculptKeyformTarget {
  targetParams?: Record<string, number>;
  blendShapeParam?: string;
  blendShapeKey?: number;
  /** 缩放当前雕刻幅度的系数（例如左/右对称或渐进键）。 */
  scale?: number;
}

export interface MeshSculptSpec {
  mesh: string;
  action: SculptOperator;
  targetParams?: Record<string, number>;
  blendShapeParam?: string;
  blendShapeKey?: number;
  /** 批量写入多个关键形或 BlendShape 槽位。 */
  keyforms?: MeshSculptKeyformTarget[];
  /** 仅当显式为 true 时才允许直接修改静态基础网格（geometry.positions）。 */
  editStatic?: boolean;
  referencePose?: Record<string, number>;
  weightMap?: string;
  pins?: ReadonlyArray<number | SculptPin>;
  pinRoot?: boolean;
  center?: [number, number];
  radius?: number;
  falloff?: SoftFalloff;
  /** move_brush 位移向量 [dx, dy]（像素）。 */
  delta?: [number, number];
  from?: [number, number];
  to?: [number, number];
  /** rotate_brush / bend / twist 角度（度）。 */
  angle?: number;
  /** inflate / pinch / smooth / relax / restore / straighten / ripple 通用强度或幅度。 */
  strength?: number;
  amount?: number;
  amplitude?: number;
  frequency?: number;
  phase?: number;
  taperRatio?: number;
  shearRatio?: number;
  axisAngleDeg?: number;
  iterations?: number;
  preserveLength?: number;
  preserveThickness?: number;
  preventFlip?: boolean;
}

export interface MeshSculptResult extends CurvatureDiagnostics {
  meshId: string;
  action: SculptOperator;
  areaDriftPct: number;
  appliedScale: number;
  constraintIterations: number;
  targetMode: 'keygrid' | 'blendshape' | 'static' | 'multi';
  writtenKeys: number;
  warnings: string[];
}

interface EdgeConstraint {
  a: number;
  b: number;
  restLen: number;
}

interface TriRest {
  a: number;
  b: number;
  c: number;
  restArea2: number;
}

function buildEdges(indices: readonly number[], restPos: readonly number[]): EdgeConstraint[] {
  const seen = new Set<string>();
  const edges: EdgeConstraint[] = [];
  const push = (u: number, v: number) => {
    const a = u < v ? u : v;
    const b = u < v ? v : u;
    const key = `${a}:${b}`;
    if (seen.has(key)) return;
    seen.add(key);
    const len = Math.hypot(restPos[b * 2]! - restPos[a * 2]!, restPos[b * 2 + 1]! - restPos[a * 2 + 1]!);
    if (len > 1e-4) edges.push({ a, b, restLen: len });
  };
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i]!;
    const i1 = indices[i + 1]!;
    const i2 = indices[i + 2]!;
    push(i0, i1);
    push(i1, i2);
    push(i2, i0);
  }
  return edges;
}

function computeAreaEps(restPos: readonly number[]): number {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < restPos.length; i += 2) {
    const x = restPos[i]!;
    const y = restPos[i + 1]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const spanSq = Number.isFinite(minX) ? (maxX - minX) ** 2 + (maxY - minY) ** 2 : 1;
  return Math.max(1e-6, spanSq * 1e-8);
}

function buildTris(indices: readonly number[], restPos: readonly number[], areaEps = computeAreaEps(restPos)): TriRest[] {
  const tris: TriRest[] = [];
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    const ax = restPos[a * 2]!;
    const ay = restPos[a * 2 + 1]!;
    const area2 =
      (restPos[b * 2]! - ax) * (restPos[c * 2 + 1]! - ay) -
      (restPos[b * 2 + 1]! - ay) * (restPos[c * 2]! - ax);
    // 使用相对面积阈值避免薄发丝/小尺度网格三角形被固定像素阈值静默跳过。
    if (Math.abs(area2) > areaEps) tris.push({ a, b, c, restArea2: area2 });
  }
  return tris;
}

/** 严格翻转/拉伸/退化统计：不跳过小面积三角形，确保 preventFlip 真正保护薄发束。 */
function evalStrictFlipAndStretch(
  restPos: readonly number[],
  curPos: readonly number[],
  indices: readonly number[],
  areaEps: number,
): { flippedTriangles: number; degenerateTriangles: number; maxEdgeStretch: number } {
  let flips = 0;
  let degenerate = 0;
  let maxStretch = 1;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]! * 2;
    const b = indices[i + 1]! * 2;
    const c = indices[i + 2]! * 2;
    const ra =
      (restPos[b]! - restPos[a]!) * (restPos[c + 1]! - restPos[a + 1]!) -
      (restPos[b + 1]! - restPos[a + 1]!) * (restPos[c]! - restPos[a]!);
    if (Math.abs(ra) <= areaEps) {
      degenerate++;
      continue;
    }
    const ca =
      (curPos[b]! - curPos[a]!) * (curPos[c + 1]! - curPos[a + 1]!) -
      (curPos[b + 1]! - curPos[a + 1]!) * (curPos[c]! - curPos[a]!);
    if (ca * ra <= 0) flips++;
    const pairs: [number, number][] = [[a, b], [b, c], [c, a]];
    for (const [p, q] of pairs) {
      const rl = Math.hypot(restPos[q]! - restPos[p]!, restPos[q + 1]! - restPos[p + 1]!);
      if (rl < 1e-4) continue;
      const cl = Math.hypot(curPos[q]! - curPos[p]!, curPos[q + 1]! - curPos[p + 1]!);
      const ratio = cl / rl;
      if (ratio > maxStretch) maxStretch = ratio;
    }
  }
  return {
    flippedTriangles: flips,
    degenerateTriangles: degenerate,
    maxEdgeStretch: Math.round(maxStretch * 1000) / 1000,
  };
}

function buildNeighbors(vCount: number, indices: readonly number[]): number[][] {
  const sets = Array.from({ length: vCount }, () => new Set<number>());
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    if (a < vCount && b < vCount && c < vCount) {
      sets[a]!.add(b).add(c);
      sets[b]!.add(a).add(c);
      sets[c]!.add(a).add(b);
    }
  }
  return sets.map((s) => [...s]);
}

function totalAbsArea(pos: readonly number[], tris: readonly TriRest[]): number {
  let sum = 0;
  for (const t of tris) {
    const ax = pos[t.a * 2]!;
    const ay = pos[t.a * 2 + 1]!;
    sum += Math.abs(
      (pos[t.b * 2]! - ax) * (pos[t.c * 2 + 1]! - ay) -
        (pos[t.b * 2 + 1]! - ay) * (pos[t.c * 2]! - ax),
    );
  }
  return sum;
}

/**
 * 对二维三角网世界坐标执行 PBD 边长 + 有向面积 + 反翻面投影求解。
 * 通过约束迭代把拉伸/压扁能量摊回周围未锁死顶点，避免头发像橡胶一样拉长或折叠自交。
 */
export function projectLengthAndAreaConstraints(
  restWorld: readonly number[],
  curWorld: readonly number[],
  indices: readonly number[],
  opts?: ConstraintSolveOptions,
): number[] {
  const vCount = Math.floor(curWorld.length / 2);
  const out = curWorld.slice();
  const lenK = clamp(opts?.preserveLength ?? 0.85, 0, 1);
  const areaK = clamp(opts?.preserveThickness ?? 0.7, 0, 1);
  const preventFlip = opts?.preventFlip !== false;
  const iters = Math.max(1, Math.min(40, Math.round(opts?.iterations ?? 12)));
  const relaxW = clamp(opts?.relaxWeight ?? 0, 0, 0.5);

  if (lenK <= 1e-4 && areaK <= 1e-4 && !preventFlip && relaxW <= 1e-4) return out;

  const invMass = new Array<number>(vCount);
  for (let v = 0; v < vCount; v++) {
    const p = clamp(opts?.pinWeights?.[v] ?? 0, 0, 1);
    invMass[v] = p >= 0.999 ? 0 : 1 - p;
  }

  const edges = lenK > 1e-4 ? buildEdges(indices, restWorld) : [];
  const tris = areaK > 1e-4 || preventFlip ? buildTris(indices, restWorld) : [];
  const neighbors = relaxW > 1e-4 ? buildNeighbors(vCount, indices) : [];

  for (let it = 0; it < iters; it++) {
    if (lenK > 1e-4) {
      for (const e of edges) {
        const wa = invMass[e.a]!;
        const wb = invMass[e.b]!;
        const wSum = wa + wb;
        if (wSum <= 1e-8) continue;
        const dx = out[e.b * 2]! - out[e.a * 2]!;
        const dy = out[e.b * 2 + 1]! - out[e.a * 2 + 1]!;
        const d = Math.hypot(dx, dy);
        if (d < 1e-6) continue;
        const err = ((d - e.restLen) / d) * lenK;
        const ca = (wa / wSum) * err;
        const cb = (wb / wSum) * err;
        out[e.a * 2] = out[e.a * 2]! + dx * ca;
        out[e.a * 2 + 1] = out[e.a * 2 + 1]! + dy * ca;
        out[e.b * 2] = out[e.b * 2]! - dx * cb;
        out[e.b * 2 + 1] = out[e.b * 2 + 1]! - dy * cb;
      }
    }

    if (areaK > 1e-4 || preventFlip) {
      for (const t of tris) {
        const wa = invMass[t.a]!;
        const wb = invMass[t.b]!;
        const wc = invMass[t.c]!;
        if (wa + wb + wc <= 1e-8) continue;
        const ax = out[t.a * 2]!;
        const ay = out[t.a * 2 + 1]!;
        const bx = out[t.b * 2]!;
        const by = out[t.b * 2 + 1]!;
        const cx = out[t.c * 2]!;
        const cy = out[t.c * 2 + 1]!;
        const curArea2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        const flipped = curArea2 * t.restArea2 <= 0 || Math.abs(curArea2) < Math.abs(t.restArea2) * 0.15;
        if (!flipped && areaK <= 1e-4) continue;
        const k = flipped && preventFlip ? Math.max(areaK, 0.92) : areaK;
        const target = flipped && preventFlip ? t.restArea2 * 0.45 + curArea2 * 0 : t.restArea2;
        const C = curArea2 - target;
        // 2D 有向面积对三顶点坐标的解析梯度。
        const gax = by - cy;
        const gay = cx - bx;
        const gbx = cy - ay;
        const gby = ax - cx;
        const gcx = ay - by;
        const gcy = bx - ax;
        const denom =
          wa * (gax * gax + gay * gay) +
          wb * (gbx * gbx + gby * gby) +
          wc * (gcx * gcx + gcy * gcy);
        if (denom <= 1e-6) continue;
        const lambda = -(k * C) / denom;
        out[t.a * 2] = ax + lambda * wa * gax;
        out[t.a * 2 + 1] = ay + lambda * wa * gay;
        out[t.b * 2] = bx + lambda * wb * gbx;
        out[t.b * 2 + 1] = by + lambda * wb * gby;
        out[t.c * 2] = cx + lambda * wc * gcx;
        out[t.c * 2 + 1] = cy + lambda * wc * gcy;
      }
    }

    if (relaxW > 1e-4) {
      const snap = out.slice();
      for (let v = 0; v < vCount; v++) {
        const mv = invMass[v]!;
        if (mv <= 1e-8) continue;
        const nb = neighbors[v]!;
        if (nb.length === 0) continue;
        let sx = 0;
        let sy = 0;
        for (const u of nb) {
          sx += snap[u * 2]!;
          sy += snap[u * 2 + 1]!;
        }
        const ax = sx / nb.length;
        const ay = sy / nb.length;
        const w = relaxW * mv;
        out[v * 2] = snap[v * 2]! + (ax - snap[v * 2]!) * w;
        out[v * 2 + 1] = snap[v * 2 + 1]! + (ay - snap[v * 2 + 1]!) * w;
      }
    }
  }
  return out;
}

function buildVertexWeights(
  project: Live2dProject,
  mesh: ArtMesh,
  refWorld: readonly number[],
  spec: MeshSculptSpec,
  axis: { ax: number; ay: number; nx: number; ny: number; minS: number; len: number },
): { influence: number[]; pinWeights: number[]; pbdPins: number[] } {
  const vCount = Math.floor(refWorld.length / 2);
  let wm: number[] | null = null;
  if (spec.weightMap) {
    const group = project.authoring.vertexGroups.find((g) => g.mesh === mesh.id && g.name === spec.weightMap);
    if (!group) throw new Error(`网格 ${mesh.id} 未找到权重组 "${spec.weightMap}"`);
    if (group.weights.length !== vCount) {
      throw new Error(`权重组 "${spec.weightMap}" 顶点数 (${group.weights.length}) 与网格 (${vCount}) 不匹配`);
    }
    wm = group.weights;
  }

  const falloff: SoftFalloff = spec.falloff ?? 'smooth';
  const useBrush = spec.center !== undefined && spec.radius !== undefined && spec.radius > 0;
  const cx = spec.center?.[0] ?? 0;
  const cy = spec.center?.[1] ?? 0;
  const r = spec.radius ?? 0;

  const pinWeights = new Array<number>(vCount).fill(0);
  if (spec.pins) {
    for (const p of spec.pins) {
      if (typeof p === 'number') {
        if (p >= 0 && p < vCount) pinWeights[p] = 1;
      } else if (p && Number.isFinite(p.x) && Number.isFinite(p.y) && p.radius > 0) {
        for (let v = 0; v < vCount; v++) {
          const d = Math.hypot(refWorld[v * 2]! - p.x, refWorld[v * 2 + 1]! - p.y);
          const pw = falloffWeight(d, p.radius, 'smooth');
          if (pw > pinWeights[v]!) pinWeights[v] = pw;
        }
      }
    }
  }
  if (spec.pinRoot) {
    for (let v = 0; v < vCount; v++) {
      const s = refWorld[v * 2]! * axis.ax + refWorld[v * 2 + 1]! * axis.ay;
      const u = clamp((s - axis.minS) / axis.len, 0, 1);
      if (u < 0.08) pinWeights[v] = 1;
      else if (u < 0.18) {
        const pw = 1 - (u - 0.08) / 0.1;
        if (pw > pinWeights[v]!) pinWeights[v] = pw;
      }
    }
  }

  const influence = new Array<number>(vCount).fill(1);
  // 若指定 weightMap，将 1 - weightMap 纳入 PBD 锁死权重，防止零权重顶点被约束拉伸穿透边界。
  const pbdPins = new Array<number>(vCount);
  for (let v = 0; v < vCount; v++) {
    const mw = wm ? clamp(wm[v]!, 0, 1) : 1;
    let w = mw;
    if (useBrush) {
      const d = Math.hypot(refWorld[v * 2]! - cx, refWorld[v * 2 + 1]! - cy);
      w *= falloffWeight(d, r, falloff);
    }
    influence[v] = w * (1 - pinWeights[v]!);
    pbdPins[v] = wm ? Math.max(pinWeights[v]!, 1 - mw) : pinWeights[v]!;
  }
  return { influence, pinWeights, pbdPins };
}

function computeAxisFrame(world: readonly number[], axisAngleDeg?: number) {
  const deg = axisAngleDeg ?? inferSuspensionAxisDeg(world);
  const rad = (deg * Math.PI) / 180;
  const ax = Math.sin(rad);
  const ay = Math.cos(rad);
  const nx = Math.cos(rad);
  const ny = -Math.sin(rad);
  const vCount = Math.floor(world.length / 2);
  let minS = Infinity;
  let maxS = -Infinity;
  let sumT = 0;
  let cx = 0;
  let cy = 0;
  for (let v = 0; v < vCount; v++) {
    const x = world[v * 2]!;
    const y = world[v * 2 + 1]!;
    cx += x;
    cy += y;
    const s = x * ax + y * ay;
    const t = x * nx + y * ny;
    if (s < minS) minS = s;
    if (s > maxS) maxS = s;
    sumT += t;
  }
  const len = Math.max(1, maxS - minS);
  const meanT = vCount > 0 ? sumT / vCount : 0;
  return {
    deg,
    ax,
    ay,
    nx,
    ny,
    minS,
    maxS,
    len,
    meanT,
    cx: vCount > 0 ? cx / vCount : 0,
    cy: vCount > 0 ? cy / vCount : 0,
  };
}

function deformRawWorld(
  action: SculptOperator,
  baseWorld: readonly number[],
  restWorld: readonly number[],
  indices: readonly number[],
  spec: MeshSculptSpec,
  axis: ReturnType<typeof computeAxisFrame>,
  influence: readonly number[],
  scaleFactor: number,
): number[] {
  const vCount = Math.floor(baseWorld.length / 2);
  const out = baseWorld.slice();
  const cx = spec.center?.[0] ?? axis.cx;
  const cy = spec.center?.[1] ?? axis.cy;
  const rawStrength = (spec.strength ?? 0.35) * scaleFactor;
  const strength = clamp(Math.abs(rawStrength), 0, 2) * (rawStrength < 0 ? -1 : 1);

  switch (action) {
    case 'move_brush': {
      const dx = (spec.delta ? spec.delta[0] : spec.from && spec.to ? spec.to[0] - spec.from[0] : 0) * scaleFactor;
      const dy = (spec.delta ? spec.delta[1] : spec.from && spec.to ? spec.to[1] - spec.from[1] : 0) * scaleFactor;
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new Error('move_brush delta/from/to 必须是有限数字');
      for (let v = 0; v < vCount; v++) {
        const w = influence[v]!;
        out[v * 2] = baseWorld[v * 2]! + dx * w;
        out[v * 2 + 1] = baseWorld[v * 2 + 1]! + dy * w;
      }
      return out;
    }
    case 'rotate_brush': {
      const rad = (((spec.angle ?? 15) * scaleFactor) * Math.PI) / 180;
      for (let v = 0; v < vCount; v++) {
        const w = influence[v]!;
        if (w <= 1e-6) continue;
        const a = rad * w;
        const c = Math.cos(a);
        const s = Math.sin(a);
        const rx = baseWorld[v * 2]! - cx;
        const ry = baseWorld[v * 2 + 1]! - cy;
        out[v * 2] = cx + rx * c - ry * s;
        out[v * 2 + 1] = cy + rx * s + ry * c;
      }
      return out;
    }
    case 'inflate':
    case 'pinch': {
      const sign = action === 'inflate' ? 1 : -1;
      const amt = spec.amount !== undefined ? spec.amount * scaleFactor : null;
      const effR = spec.radius && spec.radius > 0 ? spec.radius : axis.len * 0.5;
      for (let v = 0; v < vCount; v++) {
        const w = influence[v]!;
        if (w <= 1e-6) continue;
        const rx = baseWorld[v * 2]! - cx;
        const ry = baseWorld[v * 2 + 1]! - cy;
        const d = Math.hypot(rx, ry);
        if (d < 1e-4) continue;
        const step =
          amt !== null
            ? sign * amt * w
            : sign * d * clamp(Math.abs(strength), 0, 0.8) * w * (action === 'inflate' ? Math.min(1.5, effR / Math.max(8, d)) : 1);
        const clampedStep = action === 'pinch' ? Math.max(-d * 0.72, step) : step;
        out[v * 2] = baseWorld[v * 2]! + (rx / d) * clampedStep;
        out[v * 2 + 1] = baseWorld[v * 2 + 1]! + (ry / d) * clampedStep;
      }
      return out;
    }
    case 'smooth':
    case 'relax': {
      const nb = buildNeighbors(vCount, indices);
      const iters = Math.max(1, Math.min(20, Math.round(spec.iterations ?? 4)));
      const k = clamp(Math.abs(strength), 0.05, 0.85);
      for (let it = 0; it < iters; it++) {
        const snap = out.slice();
        for (let v = 0; v < vCount; v++) {
          const w = influence[v]! * k;
          if (w <= 1e-6 || nb[v]!.length === 0) continue;
          let sx = 0;
          let sy = 0;
          for (const u of nb[v]!) {
            sx += snap[u * 2]!;
            sy += snap[u * 2 + 1]!;
          }
          out[v * 2] = snap[v * 2]! + (sx / nb[v]!.length - snap[v * 2]!) * w;
          out[v * 2 + 1] = snap[v * 2 + 1]! + (sy / nb[v]!.length - snap[v * 2 + 1]!) * w;
        }
      }
      return out;
    }
    case 'bend': {
      const totalRad = (((spec.angle ?? 18) * scaleFactor) * Math.PI) / 180;
      const rootX = axis.ax * axis.minS + axis.nx * axis.meanT;
      const rootY = axis.ay * axis.minS + axis.ny * axis.meanT;
      for (let v = 0; v < vCount; v++) {
        const w = influence[v]!;
        if (w <= 1e-6) continue;
        const x = baseWorld[v * 2]!;
        const y = baseWorld[v * 2 + 1]!;
        const s = x * axis.ax + y * axis.ay - axis.minS;
        const t = x * axis.nx + y * axis.ny - axis.meanT;
        const u = clamp(s / axis.len, 0, 1);
        const theta = totalRad * u;
        let bx: number;
        let by: number;
        if (Math.abs(totalRad) < 1e-4) {
          bx = x;
          by = y;
        } else {
          // 恒弧长圆弧映射：中心线弧长 s 保持不变，横截面按法向半径 t 偏移。
          const R = axis.len / totalRad;
          const radCur = R - t;
          const newS = radCur * Math.sin(theta);
          const newT = R - radCur * Math.cos(theta);
          bx = rootX + newS * axis.ax + newT * axis.nx;
          by = rootY + newS * axis.ay + newT * axis.ny;
        }
        out[v * 2] = x + (bx - x) * w;
        out[v * 2 + 1] = y + (by - y) * w;
      }
      return out;
    }
    case 'twist': {
      const totalRad = (((spec.angle ?? 20) * scaleFactor) * Math.PI) / 180;
      for (let v = 0; v < vCount; v++) {
        const w = influence[v]!;
        if (w <= 1e-6) continue;
        const x = baseWorld[v * 2]!;
        const y = baseWorld[v * 2 + 1]!;
        const u = clamp((x * axis.ax + y * axis.ay - axis.minS) / axis.len, 0, 1);
        const a = totalRad * u * w;
        const c = Math.cos(a);
        const s = Math.sin(a);
        const anchorX = axis.ax * (x * axis.ax + y * axis.ay) + axis.nx * axis.meanT;
        const anchorY = axis.ay * (x * axis.ax + y * axis.ay) + axis.ny * axis.meanT;
        const rx = x - anchorX;
        const ry = y - anchorY;
        out[v * 2] = anchorX + rx * c - ry * s;
        out[v * 2 + 1] = anchorY + rx * s + ry * c;
      }
      return out;
    }
    case 'shear': {
      const shearAmt = (spec.amount !== undefined ? spec.amount : (spec.shearRatio ?? 0.18) * axis.len) * scaleFactor;
      for (let v = 0; v < vCount; v++) {
        const w = influence[v]!;
        const u = clamp((baseWorld[v * 2]! * axis.ax + baseWorld[v * 2 + 1]! * axis.ay - axis.minS) / axis.len, 0, 1);
        const shift = shearAmt * u * w;
        out[v * 2] = baseWorld[v * 2]! + axis.nx * shift;
        out[v * 2 + 1] = baseWorld[v * 2 + 1]! + axis.ny * shift;
      }
      return out;
    }
    case 'taper': {
      const ratio = (spec.taperRatio ?? -0.25) * scaleFactor;
      for (let v = 0; v < vCount; v++) {
        const w = influence[v]!;
        const x = baseWorld[v * 2]!;
        const y = baseWorld[v * 2 + 1]!;
        const s = x * axis.ax + y * axis.ay;
        const t = x * axis.nx + y * axis.ny - axis.meanT;
        const u = clamp((s - axis.minS) / axis.len, 0, 1);
        const factor = Math.max(0.25, 1 + ratio * u * w);
        const newT = axis.meanT + t * factor;
        out[v * 2] = s * axis.ax + newT * axis.nx;
        out[v * 2 + 1] = s * axis.ay + newT * axis.ny;
      }
      return out;
    }
    case 'restore': {
      const k = clamp(Math.abs(spec.strength ?? 1) * Math.abs(scaleFactor), 0, 1);
      for (let v = 0; v < vCount; v++) {
        const w = influence[v]! * k;
        out[v * 2] = baseWorld[v * 2]! + (restWorld[v * 2]! - baseWorld[v * 2]!) * w;
        out[v * 2 + 1] = baseWorld[v * 2 + 1]! + (restWorld[v * 2 + 1]! - baseWorld[v * 2 + 1]!) * w;
      }
      return out;
    }
    case 'straighten': {
      const k = clamp(Math.abs(spec.strength ?? 0.7) * Math.abs(scaleFactor), 0, 1);
      const bins = 8;
      const sliceMeanT = new Array<number>(bins).fill(axis.meanT);
      const counts = new Array<number>(bins).fill(0);
      const sums = new Array<number>(bins).fill(0);
      for (let v = 0; v < vCount; v++) {
        const s = baseWorld[v * 2]! * axis.ax + baseWorld[v * 2 + 1]! * axis.ay;
        const t = baseWorld[v * 2]! * axis.nx + baseWorld[v * 2 + 1]! * axis.ny;
        const b = Math.min(bins - 1, Math.floor(clamp((s - axis.minS) / axis.len, 0, 0.9999) * bins));
        sums[b]! += t;
        counts[b]!++;
      }
      for (let b = 0; b < bins; b++) {
        if (counts[b]! > 0) sliceMeanT[b] = sums[b]! / counts[b]!;
      }
      const rootT = sliceMeanT[0]!;
      const tipT = sliceMeanT[bins - 1]!;
      for (let v = 0; v < vCount; v++) {
        const w = influence[v]! * k;
        const x = baseWorld[v * 2]!;
        const y = baseWorld[v * 2 + 1]!;
        const s = x * axis.ax + y * axis.ay;
        const u = clamp((s - axis.minS) / axis.len, 0, 1);
        const b = Math.min(bins - 1, Math.floor(u * bins));
        const targetT = rootT + (tipT - rootT) * u;
        const shift = (targetT - sliceMeanT[b]!) * w;
        out[v * 2] = x + axis.nx * shift;
        out[v * 2 + 1] = y + axis.ny * shift;
      }
      return out;
    }
    case 'ripple': {
      const amp = (spec.amplitude ?? axis.len * 0.04) * scaleFactor;
      const freq = Math.max(0.25, spec.frequency ?? 1.5);
      const phase = spec.phase ?? 0;
      for (let v = 0; v < vCount; v++) {
        const w = influence[v]!;
        const s = baseWorld[v * 2]! * axis.ax + baseWorld[v * 2 + 1]! * axis.ay;
        const u = clamp((s - axis.minS) / axis.len, 0, 1);
        const env = spec.pinRoot === false ? 1 : Math.min(1, u / 0.18);
        const shift = amp * env * Math.sin(u * Math.PI * 2 * freq + phase) * w;
        out[v * 2] = baseWorld[v * 2]! + axis.nx * shift;
        out[v * 2 + 1] = baseWorld[v * 2 + 1]! + axis.ny * shift;
      }
      return out;
    }
    case 'preserve_volume':
    case 'preserve_length':
      // 纯约束投影动作，实际形变在后续 PBD 阶段执行。
      return out;
  }
}

/** 对 ArtMesh 执行精细雕刻、PBD 保长保厚约束与反翻面校验，并写回标准关键形 / BlendShape。 */
export function applyMeshSculpt(project: Live2dProject, spec: MeshSculptSpec): MeshSculptResult {
  if (!SCULPT_OPERATORS.includes(spec.action)) {
    throw new Error(`未知雕刻动作 "${String(spec.action)}"，支持：${SCULPT_OPERATORS.join(', ')}`);
  }
  const mesh = project.meshes.find((m) => m.id === spec.mesh);
  if (!mesh || !mesh.geometry || mesh.geometry.indices.length < 3) {
    throw new Error(`未找到有效 ArtMesh: ${spec.mesh}`);
  }

  const hasMulti = Array.isArray(spec.keyforms) && spec.keyforms.length > 0;
  const hasSingleTargetParams = spec.targetParams !== undefined && Object.keys(spec.targetParams).length > 0;
  const hasSingleBlend = Boolean(spec.blendShapeParam);
  const hasSingleTarget = hasSingleTargetParams || hasSingleBlend;
  if (!hasMulti && !hasSingleTarget && spec.editStatic !== true) {
    throw new Error(
      `网格雕刻拒绝静默修改静态基础网格（${mesh.id}）：请提供 targetParams、blendShapeParam 或 keyforms；确需修改基础网格请显式传 editStatic: true`,
    );
  }
  if (spec.editStatic === true && (hasMulti || hasSingleTarget)) {
    throw new Error('editStatic: true 与 targetParams / blendShapeParam / keyforms 互斥');
  }
  if (!hasMulti && hasSingleTargetParams && hasSingleBlend) {
    throw new Error('targetParams 与 blendShapeParam 互斥，请仅指定其中一种写入槽位');
  }

  const targets: MeshSculptKeyformTarget[] = hasMulti
    ? spec.keyforms!
    : spec.editStatic
      ? [{ scale: 1 }]
      : [
          {
            targetParams: spec.targetParams,
            blendShapeParam: spec.blendShapeParam,
            blendShapeKey: spec.blendShapeKey,
            scale: 1,
          },
        ];

  // 逐项校验每个 keyform 目标槽位，防止 keyforms: [{ scale: 1 }] 绕过保护覆写默认 offsets。
  if (!spec.editStatic) {
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i]!;
      const hasTP = Boolean(t.targetParams && Object.keys(t.targetParams).length > 0);
      const hasBS = Boolean(t.blendShapeParam);
      if (!hasTP && !hasBS) {
        throw new Error(`keyforms[${i}] 缺少目标槽位：必须提供 targetParams 或 blendShapeParam`);
      }
      if (hasTP && hasBS) {
        throw new Error(`keyforms[${i}] 同时提供了 targetParams 与 blendShapeParam，二者互斥`);
      }
    }
  }

  const restPose = project.restPose;
  const restScene = evaluateProject(project, restPose, { skipGlues: true, bypassCache: true });
  const restWorld = restScene.meshes[mesh.id]?.positions;
  if (!restWorld || restWorld.length < 6) throw new Error(`网格 ${mesh.id} 无法求值静止世界坐标`);
  const indices = mesh.geometry.indices;
  const areaEps = computeAreaEps(restWorld);
  const tris = buildTris(indices, restWorld, areaEps);
  const restTotalArea = totalAbsArea(restWorld, tris);

  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const baseLen = mesh.geometry.positions.length;
  const vCount = Math.floor(baseLen / 2);
  const defPose = defaultPoseOf(project);
  const baseOffsDefaults = evalMeshOffsets(mesh.offsets, baseLen, defPose, paramMap);
  const warnings: string[] = [];

  let worstFlip = 0;
  let worstStretch = 1;
  let totalAffected = 0;
  let maxShift = 0;
  let maxAreaDrift = 0;
  let minAppliedScale = 1;
  const iters = Math.max(1, Math.min(40, Math.round(spec.iterations ?? 12)));
  const preventFlip = spec.preventFlip !== false;

  const isRestore = spec.action === 'restore';
  const defaultLenK =
    spec.action === 'preserve_length' ? 1 : spec.action === 'preserve_volume' ? 0.25 : isRestore ? 0 : 0.85;
  const defaultAreaK =
    spec.action === 'preserve_volume' ? 1 : spec.action === 'preserve_length' ? 0.2 : isRestore ? 0 : 0.7;
  const preserveLength = clamp(spec.preserveLength ?? defaultLenK, 0, 1);
  const preserveThickness = clamp(spec.preserveThickness ?? defaultAreaK, 0, 1);

  for (const tgt of targets) {
    const scaleFactor = tgt.scale ?? 1;
    if (!Number.isFinite(scaleFactor)) throw new Error('keyforms[].scale 必须是有限数字');
    const refPose = spec.referencePose ?? (spec.editStatic ? restPose : { ...restPose, ...(tgt.targetParams ?? {}) });
    const beforeScene = evaluateProject(project, refPose, { skipGlues: true, bypassCache: true });
    const beforeWorld = beforeScene.meshes[mesh.id]!.positions.slice();
    const axis = computeAxisFrame(restWorld, spec.axisAngleDeg);
    const { influence, pbdPins } = buildVertexWeights(project, mesh, beforeWorld, spec, axis);

    const runWithScale = (sc: number): number[] => {
      const raw = deformRawWorld(spec.action, beforeWorld, restWorld, indices, spec, axis, influence, sc);
      return projectLengthAndAreaConstraints(restWorld, raw, indices, {
        preserveLength,
        preserveThickness,
        preventFlip,
        iterations: iters,
        pinWeights: pbdPins,
        relaxWeight: spec.action === 'relax' ? 0.22 : 0,
      });
    };

    let finalWorld = runWithScale(scaleFactor);
    // 统一以静止姿态 restWorld 作为严格翻面与拉伸基准，覆盖薄发丝小三角形。
    let check = evalStrictFlipAndStretch(restWorld, finalWorld, indices, areaEps);
    if (check.degenerateTriangles > 0) {
      const dMsg = `检测到 ${check.degenerateTriangles} 个静止退化三角形`;
      if (!warnings.includes(dMsg)) warnings.push(dMsg);
    }
    let appliedScale = 1;
    if (preventFlip && check.flippedTriangles > 0 && spec.action !== 'restore') {
      // 反翻面二分回退：显式缩小雕刻幅度并在返回值记录 appliedScale 与 warning。
      let lo = 0;
      let hi = 1;
      let bestWorld = beforeWorld.slice();
      for (let step = 0; step < 6; step++) {
        const mid = (lo + hi) * 0.5;
        const cand = runWithScale(scaleFactor * mid);
        const cCheck = evalStrictFlipAndStretch(restWorld, cand, indices, areaEps);
        if (cCheck.flippedTriangles === 0) {
          lo = mid;
          bestWorld = cand;
          check = cCheck;
        } else {
          hi = mid;
        }
      }
      finalWorld = bestWorld;
      appliedScale = Math.round(lo * 1000) / 1000;
      warnings.push(`检测到三角形翻面，已自动收敛幅度至 ${appliedScale}× 以保持无翻面`);
    }

    let tgtAffected = 0;
    let tgtMaxShift = 0;
    for (let v = 0; v < vCount; v++) {
      const sh = Math.hypot(finalWorld[v * 2]! - beforeWorld[v * 2]!, finalWorld[v * 2 + 1]! - beforeWorld[v * 2 + 1]!);
      if (sh > 0.05) tgtAffected++;
      if (sh > tgtMaxShift) tgtMaxShift = sh;
    }
    const afterArea = totalAbsArea(finalWorld, tris);
    const areaDriftPct = restTotalArea > 1e-4 ? Math.round(((afterArea - restTotalArea) / restTotalArea) * 10000) / 100 : 0;

    if (check.flippedTriangles > worstFlip) worstFlip = check.flippedTriangles;
    if (check.maxEdgeStretch > worstStretch) worstStretch = check.maxEdgeStretch;
    if (tgtAffected > totalAffected) totalAffected = tgtAffected;
    if (tgtMaxShift > maxShift) maxShift = tgtMaxShift;
    if (Math.abs(areaDriftPct) > Math.abs(maxAreaDrift)) maxAreaDrift = areaDriftPct;
    if (appliedScale < minAppliedScale) minAppliedScale = appliedScale;

    if (spec.editStatic) {
      const origDeltas = evalMeshOffsets(mesh.offsets, baseLen, restPose, paramMap);
      const nextBasePos = new Array<number>(baseLen);
      for (let v = 0; v < vCount; v++) {
        const [nlx, nly] = worldToParentLocal(project, beforeScene, mesh.parent, finalWorld[v * 2]!, finalWorld[v * 2 + 1]!);
        nextBasePos[v * 2] = nlx - origDeltas[v * 2]!;
        nextBasePos[v * 2 + 1] = nly - origDeltas[v * 2 + 1]!;
      }
      mesh.geometry.positions = nextBasePos;
      warnings.push('已显式修改静态基础网格 geometry.positions');
    } else if (tgt.blendShapeParam) {
      const shapeDeltas = new Array<number>(baseLen);
      for (let v = 0; v < vCount; v++) {
        const [rlx, rly] = worldToParentLocal(project, beforeScene, mesh.parent, beforeWorld[v * 2]!, beforeWorld[v * 2 + 1]!);
        const [nlx, nly] = worldToParentLocal(project, beforeScene, mesh.parent, finalWorld[v * 2]!, finalWorld[v * 2 + 1]!);
        shapeDeltas[v * 2] = baseOffsDefaults[v * 2]! + (nlx - rlx);
        shapeDeltas[v * 2 + 1] = baseOffsDefaults[v * 2 + 1]! + (nly - rly);
      }
      upsertBlendShape(project, 'mesh', mesh.id, tgt.blendShapeParam, tgt.blendShapeKey ?? 1, { deltas: shapeDeltas });
    } else {
      const origDeltas = evalMeshOffsets(mesh.offsets, baseLen, refPose, paramMap);
      const nextDeltas = new Array<number>(baseLen);
      for (let v = 0; v < vCount; v++) {
        const [rlx, rly] = worldToParentLocal(project, beforeScene, mesh.parent, beforeWorld[v * 2]!, beforeWorld[v * 2 + 1]!);
        const [nlx, nly] = worldToParentLocal(project, beforeScene, mesh.parent, finalWorld[v * 2]!, finalWorld[v * 2 + 1]!);
        nextDeltas[v * 2] = origDeltas[v * 2]! + (nlx - rlx);
        nextDeltas[v * 2 + 1] = origDeltas[v * 2 + 1]! + (nly - rly);
      }
      if (!mesh.offsets) {
        mesh.offsets = { axes: [], cells: [{ coordinate: [], form: { deltas: new Array<number>(baseLen).fill(0) } }] };
      }
      const cell = ensureGridCell<MeshOffsets>(
        project,
        mesh.offsets,
        tgt.targetParams ?? {},
        (f) => ({ deltas: clonePlain(f.deltas) }),
        { deltas: new Array<number>(baseLen).fill(0) },
        `ArtMesh ${mesh.id}`,
      );
      cell.form.deltas = nextDeltas;
    }
  }

  return {
    meshId: mesh.id,
    action: spec.action,
    flippedTriangles: worstFlip,
    maxEdgeStretch: worstStretch,
    affectedVertices: totalAffected,
    maxWorldShiftPx: Math.round(maxShift * 100) / 100,
    areaDriftPct: maxAreaDrift,
    appliedScale: minAppliedScale,
    constraintIterations: iters,
    targetMode: spec.editStatic ? 'static' : hasMulti ? 'multi' : spec.blendShapeParam ? 'blendshape' : 'keygrid',
    writtenKeys: targets.length,
    warnings,
  };
}

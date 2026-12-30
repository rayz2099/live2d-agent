/**
 * 关节中心检测、保形旋转枢轴重定位（Rest 零漂移）、关节连续性检查与智能 Glue 缝合工具（纯 TS）。
 *
 * 所有产物均为标准 RotationDeformer 枢轴与 Glue 顶点对，导出 Cubism 5.3 零损耗。
 */

import { clamp, evalFlipAndStretch, measureWorldBounds } from './curvatureRig';
import { evaluateProject, parentLocalToWorld, worldToParentLocal } from './eval';
import { evalMeshOffsets } from './evalState';
import { applyGlues } from './glue';
import type { Glue, GluePair, Live2dProject, RotationDeformer } from './model';
import { evaluateClip } from './motion';

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function getBoundaryVertices(vCount: number, indices: readonly number[]): { boundary: number[]; adj: number[][] } {
  const edgeCounts = new Map<string, { a: number; b: number; count: number }>();
  const adjSets = Array.from({ length: vCount }, () => new Set<number>());
  const record = (u: number, v: number) => {
    const a = u < v ? u : v;
    const b = u < v ? v : u;
    const k = `${a}:${b}`;
    const prev = edgeCounts.get(k);
    if (prev) prev.count++;
    else edgeCounts.set(k, { a, b, count: 1 });
  };
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i]!;
    const i1 = indices[i + 1]!;
    const i2 = indices[i + 2]!;
    if (i0 >= vCount || i1 >= vCount || i2 >= vCount) continue;
    record(i0, i1);
    record(i1, i2);
    record(i2, i0);
  }
  const boundarySet = new Set<number>();
  for (const e of edgeCounts.values()) {
    if (e.count === 1) {
      boundarySet.add(e.a);
      boundarySet.add(e.b);
      adjSets[e.a]!.add(e.b);
      adjSets[e.b]!.add(e.a);
    }
  }
  return {
    boundary: [...boundarySet].sort((a, b) => a - b),
    adj: adjSets.map((s) => [...s]),
  };
}

function collectSubtreeMeshIds(project: Live2dProject, rootDeformerId: string): string[] {
  const owned = new Set<string>([rootDeformerId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of project.deformers) {
      if (d.parent && owned.has(d.parent) && !owned.has(d.id)) {
        owned.add(d.id);
        grew = true;
      }
    }
  }
  return project.meshes.filter((m) => m.parent && owned.has(m.parent)).map((m) => m.id);
}

/** 依据上下段网格的最近边界/重叠区估算推荐关节中心世界坐标。 */
export function detectJointCenter(
  project: Live2dProject,
  upperMeshId: string,
  lowerMeshId: string,
  opts?: { maxDistance?: number; topK?: number },
): {
  upperMeshId: string;
  lowerMeshId: string;
  pivot: [number, number];
  overlapCount: number;
  recommendedRadius: number;
  minPairDistPx: number;
  nearestDeformer: { id: string; name: string; distancePx: number } | null;
} {
  const upper = project.meshes.find((m) => m.id === upperMeshId);
  const lower = project.meshes.find((m) => m.id === lowerMeshId);
  if (!upper?.geometry || !lower?.geometry) {
    throw new Error(`detectJointCenter 未找到有效网格：${upperMeshId} / ${lowerMeshId}`);
  }
  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const upPos = rest.meshes[upperMeshId]?.positions;
  const loPos = rest.meshes[lowerMeshId]?.positions;
  if (!upPos || !loPos) throw new Error('无法求值上下网格静止世界坐标');

  const maxDist = opts?.maxDistance ?? 24;
  const topK = Math.max(4, Math.min(64, Math.round(opts?.topK ?? 20)));
  const uCount = Math.floor(upPos.length / 2);
  const lCount = Math.floor(loPos.length / 2);

  const pairs: Array<{ dist: number; mx: number; my: number }> = [];
  for (let i = 0; i < uCount; i++) {
    const ux = upPos[i * 2]!;
    const uy = upPos[i * 2 + 1]!;
    for (let j = 0; j < lCount; j++) {
      const lx = loPos[j * 2]!;
      const ly = loPos[j * 2 + 1]!;
      const dist = Math.hypot(lx - ux, ly - uy);
      pairs.push({ dist, mx: (ux + lx) * 0.5, my: (uy + ly) * 0.5 });
    }
  }
  pairs.sort((a, b) => a.dist - b.dist);
  const inRange = pairs.filter((p) => p.dist <= maxDist);
  const used = inRange.length >= 2 ? inRange.slice(0, topK) : pairs.slice(0, Math.min(topK, pairs.length));
  if (used.length === 0) throw new Error('上下网格没有可用于估算关节的顶点');

  let wSum = 0;
  let sx = 0;
  let sy = 0;
  let spread = 0;
  for (const p of used) {
    const w = 1 / Math.max(1, p.dist + 1);
    sx += p.mx * w;
    sy += p.my * w;
    wSum += w;
  }
  const px = sx / wSum;
  const py = sy / wSum;
  for (const p of used) {
    const d = Math.hypot(p.mx - px, p.my - py);
    if (d > spread) spread = d;
  }

  let nearest: { id: string; name: string; distancePx: number } | null = null;
  for (const d of project.deformers) {
    if (d.kind !== 'rotation') continue;
    const wp = rest.deformers[d.id]?.worldPivot;
    if (!wp) continue;
    const dist = Math.hypot(wp[0] - px, wp[1] - py);
    if (!nearest || dist < nearest.distancePx) {
      nearest = { id: d.id, name: d.name, distancePx: round2(dist) };
    }
  }

  return {
    upperMeshId,
    lowerMeshId,
    pivot: [round2(px), round2(py)],
    overlapCount: inRange.length,
    recommendedRadius: round2(Math.max(8, spread * 1.15)),
    minPairDistPx: round2(pairs[0]!.dist),
    nearestDeformer: nearest,
  };
}

/**
 * 将 RotationDeformer 静止枢轴重定位到指定世界坐标，同时补偿全部直接子节点局部坐标，
 * 确保 Rest 姿态的画布视觉位置零漂移（< 0.1px）。
 */
export function fitRotationPivot(
  project: Live2dProject,
  deformerId: string,
  opts: {
    pivot?: [number, number];
    upperMeshId?: string;
    lowerMeshId?: string;
    maxDistance?: number;
    zeroTranslation?: boolean;
  },
): {
  deformerId: string;
  oldPivotWorld: [number, number];
  newPivotWorld: [number, number];
  compensatedChildren: number;
  restDriftMaxPx: number;
} {
  const rot = project.deformers.find((d): d is RotationDeformer => d.id === deformerId && d.kind === 'rotation');
  if (!rot) throw new Error(`fitRotationPivot 未找到 RotationDeformer: ${deformerId}`);

  let targetWorld: [number, number];
  if (opts.pivot) {
    if (!Number.isFinite(opts.pivot[0]) || !Number.isFinite(opts.pivot[1])) {
      throw new Error('fitRotationPivot.pivot 必须是有限数字 [x, y]');
    }
    targetWorld = [opts.pivot[0], opts.pivot[1]];
  } else if (opts.upperMeshId && opts.lowerMeshId) {
    targetWorld = detectJointCenter(project, opts.upperMeshId, opts.lowerMeshId, { maxDistance: opts.maxDistance }).pivot;
  } else {
    throw new Error('fitRotationPivot 需要提供 pivot 或 upperMeshId + lowerMeshId');
  }

  const restPose = project.restPose;
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const oldScene = evaluateProject(project, restPose, { skipGlues: true, bypassCache: true });
  const oldPivotWorld = oldScene.deformers[rot.id]?.worldPivot;
  if (!oldPivotWorld) throw new Error(`RotationDeformer ${rot.id} 缺少有效 worldPivot`);

  const [newLx, newLy] = worldToParentLocal(project, oldScene, rot.parent, targetWorld[0], targetWorld[1]);

  if (!rot.pivot || rot.pivot.cells.length === 0) {
    rot.pivot = { axes: [], cells: [{ coordinate: [], form: { x: newLx, y: newLy, angle: 0, scale: 1 } }] };
  } else {
    // 默认仅叠加统一的 Rest 位移量以保留多关键格之间的相对枢轴平移；仅在显式 zeroTranslation=true 时才归零。
    const [curLx, curLy] = worldToParentLocal(project, oldScene, rot.parent, oldPivotWorld[0], oldPivotWorld[1]);
    const shiftX = newLx - curLx;
    const shiftY = newLy - curLy;
    for (const c of rot.pivot.cells) {
      if (opts.zeroTranslation === true) {
        c.form.x = newLx;
        c.form.y = newLy;
      } else {
        c.form.x += shiftX;
        c.form.y += shiftY;
      }
    }
    // 同步平移 Pivot BlendShape 中的绝对坐标，防止混合形引入额外枢轴漂移。
    if (opts.zeroTranslation !== true && (Math.abs(shiftX) > 1e-9 || Math.abs(shiftY) > 1e-9)) {
      for (const bind of rot.shapes) {
        for (const s of bind.shapes) {
          if (!s) continue;
          s.x += shiftX;
          s.y += shiftY;
        }
      }
    }
  }

  const newScene = evaluateProject(project, restPose, { skipGlues: true, bypassCache: true });
  const mapPoint = (lx: number, ly: number): [number, number] => {
    const [wx, wy] = parentLocalToWorld(project, oldScene, rot.id, lx, ly);
    return worldToParentLocal(project, newScene, rot.id, wx, wy);
  };
  const mapDelta = (baseX: number, baseY: number, dx: number, dy: number): [number, number] => {
    const [bx, by] = mapPoint(baseX, baseY);
    const [px, py] = mapPoint(baseX + dx, baseY + dy);
    return [px - bx, py - by];
  };

  let compensatedChildren = 0;
  for (const m of project.meshes) {
    if (m.parent !== rot.id || !m.geometry) continue;
    const oldPos = m.geometry.positions;
    const len = oldPos.length;
    const vCount = Math.floor(len / 2);
    const newPos = new Array<number>(len);
    for (let v = 0; v < vCount; v++) {
      const [nx, ny] = mapPoint(oldPos[v * 2]!, oldPos[v * 2 + 1]!);
      newPos[v * 2] = nx;
      newPos[v * 2 + 1] = ny;
    }
    if (m.offsets) {
      for (const cell of m.offsets.cells) {
        const nextD = new Array<number>(len);
        for (let v = 0; v < vCount; v++) {
          const [ddx, ddy] = mapDelta(oldPos[v * 2]!, oldPos[v * 2 + 1]!, cell.form.deltas[v * 2] ?? 0, cell.form.deltas[v * 2 + 1] ?? 0);
          nextD[v * 2] = ddx;
          nextD[v * 2 + 1] = ddy;
        }
        cell.form.deltas = nextD;
      }
    }
    if (m.shapes.length > 0) {
      const baseOff = evalMeshOffsets(m.offsets, len, restPose, paramMap);
      for (const bind of m.shapes) {
        for (const s of bind.shapes) {
          if (!s) continue;
          const nextD = new Array<number>(len);
          for (let v = 0; v < vCount; v++) {
            const [ddx, ddy] = mapDelta(oldPos[v * 2]!, oldPos[v * 2 + 1]!, s.deltas[v * 2] ?? baseOff[v * 2] ?? 0, s.deltas[v * 2 + 1] ?? baseOff[v * 2 + 1] ?? 0);
            nextD[v * 2] = ddx;
            nextD[v * 2 + 1] = ddy;
          }
          s.deltas = nextD;
        }
      }
    }
    m.geometry.positions = newPos;
    compensatedChildren++;
  }

  for (const d of project.deformers) {
    if (d.parent !== rot.id) continue;
    if (d.kind === 'warp') {
      const remapPts = (pts: number[]) => {
        for (let i = 0; i + 1 < pts.length; i += 2) {
          const [nx, ny] = mapPoint(pts[i]!, pts[i + 1]!);
          pts[i] = nx;
          pts[i + 1] = ny;
        }
      };
      if (d.lattice) for (const c of d.lattice.cells) remapPts(c.form.points);
      if (d.bezierPoints) for (const c of d.bezierPoints.cells) remapPts(c.form.points);
      for (const b of d.shapes) for (const s of b.shapes) if (s) remapPts(s.points);
    } else {
      if (d.pivot) {
        for (const c of d.pivot.cells) {
          const [nx, ny] = mapPoint(c.form.x, c.form.y);
          c.form.x = nx;
          c.form.y = ny;
        }
      }
      for (const b of d.shapes) {
        for (const s of b.shapes) {
          if (!s) continue;
          const [nx, ny] = mapPoint(s.x, s.y);
          s.x = nx;
          s.y = ny;
        }
      }
    }
    compensatedChildren++;
  }

  const verifyScene = evaluateProject(project, restPose, { skipGlues: true, bypassCache: true });
  let restDriftMaxPx = 0;
  for (const mid of collectSubtreeMeshIds(project, rot.id)) {
    const a = oldScene.meshes[mid]?.positions;
    const b = verifyScene.meshes[mid]?.positions;
    if (!a || !b) continue;
    for (let v = 0; v + 1 < a.length; v += 2) {
      const d = Math.hypot(b[v]! - a[v]!, b[v + 1]! - a[v + 1]!);
      if (d > restDriftMaxPx) restDriftMaxPx = d;
    }
  }
  const finalPivot = verifyScene.deformers[rot.id]?.worldPivot ?? targetWorld;
  return {
    deformerId: rot.id,
    oldPivotWorld: [round2(oldPivotWorld[0]), round2(oldPivotWorld[1])],
    newPivotWorld: [round2(finalPivot[0]), round2(finalPivot[1])],
    compensatedChildren,
    restDriftMaxPx: Math.round(restDriftMaxPx * 10000) / 10000,
  };
}

/** 审计旋转关节在极值姿态下的枢轴漂移、上下段接缝拉裂、翻转与边拉伸。 */
export function inspectJointContinuity(
  project: Live2dProject,
  deformerId: string,
  opts?: { upperMeshId?: string; lowerMeshId?: string; poses?: Record<string, number>[] },
): {
  deformerId: string;
  maxPivotDriftPx: number;
  maxSeamGapPx: number;
  maxSeamGapPct: number;
  maxEdgeStretch: number;
  flippedTriangles: number;
  testedPoses: number;
  pass: boolean;
  issues: string[];
} {
  const rot = project.deformers.find((d): d is RotationDeformer => d.id === deformerId && d.kind === 'rotation');
  if (!rot) throw new Error(`inspectJointContinuity 未找到 RotationDeformer: ${deformerId}`);

  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const restPivot = rest.deformers[rot.id]?.worldPivot;
  if (!restPivot) throw new Error(`RotationDeformer ${rot.id} 缺少 worldPivot`);

  const poses: Record<string, number>[] = opts?.poses && opts.poses.length > 0 ? opts.poses : [];
  if (poses.length === 0) {
    const axes = rot.pivot?.axes ?? [];
    for (const ax of axes) {
      for (const k of ax.keys) poses.push({ ...project.restPose, [ax.parameter]: k });
    }
    if (poses.length === 0) poses.push({ ...project.restPose });
  }

  // 静止时若传入上下网格，记录最近边界顶点对用于跨姿态测缝隙变化。
  const seamAnchorPairs: Array<{ a: number; b: number; restDist: number }> = [];
  let diag = 100;
  if (opts?.upperMeshId && opts?.lowerMeshId) {
    const detected = detectSeamPairs(project, opts.upperMeshId, opts.lowerMeshId, { maxDistance: 36, maxPairs: 32 });
    const upRest = rest.meshes[opts.upperMeshId]?.positions;
    const loRest = rest.meshes[opts.lowerMeshId]?.positions;
    if (upRest && loRest) {
      diag = Math.max(measureWorldBounds(upRest).span, measureWorldBounds(loRest).span);
      for (const p of detected.pairs) {
        const d = Math.hypot(loRest[p.b * 2]! - upRest[p.a * 2]!, loRest[p.b * 2 + 1]! - upRest[p.a * 2 + 1]!);
        seamAnchorPairs.push({ a: p.a, b: p.b, restDist: d });
      }
    }
  }

  const childMeshIds = collectSubtreeMeshIds(project, rot.id);
  let maxPivotDriftPx = 0;
  let maxSeamGapPx = 0;
  let maxStretch = 1;
  let flipped = 0;

  for (const pose of poses) {
    const sc = evaluateProject(project, pose, { skipGlues: true, bypassCache: true });
    const wp = sc.deformers[rot.id]?.worldPivot;
    if (wp) {
      const drift = Math.hypot(wp[0] - restPivot[0], wp[1] - restPivot[1]);
      if (drift > maxPivotDriftPx) maxPivotDriftPx = drift;
    }
    for (const mid of childMeshIds) {
      const m = project.meshes.find((x) => x.id === mid);
      const rPos = rest.meshes[mid]?.positions;
      const cPos = sc.meshes[mid]?.positions;
      if (!m?.geometry || !rPos || !cPos) continue;
      const check = evalFlipAndStretch(rPos, cPos, m.geometry.indices);
      if (check.flippedTriangles > flipped) flipped = check.flippedTriangles;
      if (check.maxEdgeStretch > maxStretch) maxStretch = check.maxEdgeStretch;
    }
    if (opts?.upperMeshId && opts?.lowerMeshId && seamAnchorPairs.length > 0) {
      const upCur = sc.meshes[opts.upperMeshId]?.positions;
      const loCur = sc.meshes[opts.lowerMeshId]?.positions;
      if (upCur && loCur) {
        for (const p of seamAnchorPairs) {
          const curDist = Math.hypot(loCur[p.b * 2]! - upCur[p.a * 2]!, loCur[p.b * 2 + 1]! - upCur[p.a * 2 + 1]!);
          const tear = Math.max(0, curDist - p.restDist);
          if (tear > maxSeamGapPx) maxSeamGapPx = tear;
        }
      }
    }
  }

  const maxSeamGapPct = round2((maxSeamGapPx / Math.max(1, diag)) * 100);
  const issues: string[] = [];
  if (maxPivotDriftPx > 2) issues.push(`枢轴在极端姿态下平移漂移 ${round2(maxPivotDriftPx)}px`);
  if (maxSeamGapPct > 3.5) issues.push(`关节接缝撕裂 ${maxSeamGapPct}%（超过 3.5% 门禁）`);
  if (flipped > 0) issues.push(`子网格出现 ${flipped} 个翻转三角形`);
  if (maxStretch > 1.8) issues.push(`子网格边拉伸 ${maxStretch}×（超过 1.80× 门禁）`);

  return {
    deformerId: rot.id,
    maxPivotDriftPx: round2(maxPivotDriftPx),
    maxSeamGapPx: round2(maxSeamGapPx),
    maxSeamGapPct,
    maxEdgeStretch: round2(maxStretch),
    flippedTriangles: flipped,
    testedPoses: poses.length,
    pass: issues.length === 0,
    issues,
  };
}

/** 仅在两网格真实边界顶点（所属三角形数=1 的边）上检测最近接缝顶点对。 */
export function detectSeamPairs(
  project: Live2dProject,
  meshAId: string,
  meshBId: string,
  opts?: { maxDistance?: number; maxPairs?: number; biasA?: number },
): {
  pairs: GluePair[];
  meanDistPx: number;
  maxDistPx: number;
  boundaryCountA: number;
  boundaryCountB: number;
} {
  const mA = project.meshes.find((m) => m.id === meshAId);
  const mB = project.meshes.find((m) => m.id === meshBId);
  if (!mA?.geometry || !mB?.geometry) throw new Error(`detectSeamPairs 未找到有效网格：${meshAId} / ${meshBId}`);
  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const posA = rest.meshes[meshAId]?.positions;
  const posB = rest.meshes[meshBId]?.positions;
  if (!posA || !posB) throw new Error('无法求值网格静止世界坐标');

  const bA = getBoundaryVertices(Math.floor(posA.length / 2), mA.geometry.indices).boundary;
  const bB = getBoundaryVertices(Math.floor(posB.length / 2), mB.geometry.indices).boundary;
  const maxDist = opts?.maxDistance ?? 16;
  const maxPairs = Math.max(1, Math.min(256, Math.round(opts?.maxPairs ?? 64)));
  const biasA = clamp(opts?.biasA ?? 0.5, 0, 1);

  const candidates: Array<{ a: number; b: number; dist: number }> = [];
  for (const a of bA) {
    const ax = posA[a * 2]!;
    const ay = posA[a * 2 + 1]!;
    for (const b of bB) {
      const d = Math.hypot(posB[b * 2]! - ax, posB[b * 2 + 1]! - ay);
      if (d <= maxDist) candidates.push({ a, b, dist: d });
    }
  }
  candidates.sort((x, y) => x.dist - y.dist);

  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const pairs: GluePair[] = [];
  let sumDist = 0;
  let maxDistFound = 0;
  for (const c of candidates) {
    if (usedA.has(c.a) || usedB.has(c.b)) continue;
    usedA.add(c.a);
    usedB.add(c.b);
    const falloff = clamp(1 - (c.dist / Math.max(1e-4, maxDist)) * 0.45, 0.2, 1);
    pairs.push({
      a: c.a,
      b: c.b,
      weightA: round2(biasA * falloff),
      weightB: round2((1 - biasA) * falloff),
    });
    sumDist += c.dist;
    if (c.dist > maxDistFound) maxDistFound = c.dist;
    if (pairs.length >= maxPairs) break;
  }

  return {
    pairs,
    meanDistPx: pairs.length > 0 ? round2(sumDist / pairs.length) : 0,
    maxDistPx: round2(maxDistFound),
    boundaryCountA: bA.length,
    boundaryCountB: bB.length,
  };
}

/** 自动检测边界接缝并创建/更新标准 Glue 绑定。 */
export function autoCreateGlue(
  project: Live2dProject,
  meshAId: string,
  meshBId: string,
  opts?: { id?: string; maxDistance?: number; maxPairs?: number; biasA?: number; intensity?: number },
): { glueId: string; pairCount: number; meanDistPx: number; maxDistPx: number } {
  const seam = detectSeamPairs(project, meshAId, meshBId, opts);
  if (seam.pairs.length === 0) {
    throw new Error(`autoCreateGlue 在 ${meshAId} <-> ${meshBId}（阈值 ${opts?.maxDistance ?? 16}px）内未检测到边界配对`);
  }
  const glueId = opts?.id?.trim() || `Glue_${meshAId}_${meshBId}`;
  const glue: Glue = {
    id: glueId,
    meshA: meshAId,
    meshB: meshBId,
    pairs: seam.pairs,
    channels: {},
    intensity: clamp(opts?.intensity ?? 1, 0, 1),
  };
  const existingIdx = project.glues.findIndex((g) => g.id === glueId);
  if (existingIdx >= 0) project.glues[existingIdx] = glue;
  else project.glues.push(glue);
  return {
    glueId,
    pairCount: seam.pairs.length,
    meanDistPx: seam.meanDistPx,
    maxDistPx: seam.maxDistPx,
  };
}

/** 沿双侧（meshA + meshB）边界拓扑邻接对 Glue 的 weightA/weightB 执行平滑，兼容非 1:1 重复配对。 */
export function smoothGlueWeights(
  project: Live2dProject,
  glueId: string,
  opts?: { iterations?: number; factor?: number },
): { glueId: string; pairCount: number; iterations: number } {
  const glue = project.glues.find((g) => g.id === glueId);
  if (!glue) throw new Error(`未找到 Glue: ${glueId}`);
  const mA = project.meshes.find((m) => m.id === glue.meshA);
  const mB = project.meshes.find((m) => m.id === glue.meshB);
  if (!mA?.geometry) throw new Error(`Glue ${glueId} 源网格 ${glue.meshA} 缺失`);
  if (!mB?.geometry) throw new Error(`Glue ${glueId} 目标网格 ${glue.meshB} 缺失`);

  const adjA = getBoundaryVertices(Math.floor(mA.geometry.positions.length / 2), mA.geometry.indices).adj;
  const adjB = getBoundaryVertices(Math.floor(mB.geometry.positions.length / 2), mB.geometry.indices).adj;
  const pairsByA = new Map<number, number[]>();
  const pairsByB = new Map<number, number[]>();
  for (let i = 0; i < glue.pairs.length; i++) {
    const p = glue.pairs[i]!;
    const listA = pairsByA.get(p.a) ?? [];
    listA.push(i);
    pairsByA.set(p.a, listA);
    const listB = pairsByB.get(p.b) ?? [];
    listB.push(i);
    pairsByB.set(p.b, listB);
  }
  const iters = Math.max(1, Math.min(10, Math.round(opts?.iterations ?? 3)));
  const factor = clamp(opts?.factor ?? 0.5, 0.05, 0.9);

  for (let it = 0; it < iters; it++) {
    const nextW = glue.pairs.map((p, idx) => {
      const nbIndices = new Set<number>();
      for (const sameA of pairsByA.get(p.a) ?? []) if (sameA !== idx) nbIndices.add(sameA);
      for (const sameB of pairsByB.get(p.b) ?? []) if (sameB !== idx) nbIndices.add(sameB);
      for (const ua of adjA[p.a] ?? []) {
        for (const pi of pairsByA.get(ua) ?? []) if (pi !== idx) nbIndices.add(pi);
      }
      for (const ub of adjB[p.b] ?? []) {
        for (const pi of pairsByB.get(ub) ?? []) if (pi !== idx) nbIndices.add(pi);
      }
      if (nbIndices.size === 0) return { a: p.weightA, b: p.weightB };
      let sumA = 0;
      let sumB = 0;
      for (const ni of nbIndices) {
        sumA += glue.pairs[ni]!.weightA;
        sumB += glue.pairs[ni]!.weightB;
      }
      const avgA = sumA / nbIndices.size;
      const avgB = sumB / nbIndices.size;
      let wa = clamp(p.weightA + (avgA - p.weightA) * factor, 0, 1);
      let wb = clamp(p.weightB + (avgB - p.weightB) * factor, 0, 1);
      const sum = wa + wb;
      if (sum > 1) {
        wa /= sum;
        wb /= sum;
      }
      return { a: round2(wa), b: round2(wb) };
    });
    for (let i = 0; i < glue.pairs.length; i++) {
      glue.pairs[i]!.weightA = nextW[i]!.a;
      glue.pairs[i]!.weightB = nextW[i]!.b;
    }
  }
  return { glueId, pairCount: glue.pairs.length, iterations: iters };
}

/** 评估 Glue 在极值姿态或动画片段下的缝隙收缩、拉扯距离与是否引发翻转。 */
export function previewGlueStress(
  project: Live2dProject,
  glueId: string,
  opts?: { clipId?: string; poses?: Record<string, number>[]; samples?: number },
): {
  glueId: string;
  meshA: string;
  meshB: string;
  pairCount: number;
  worstGapBeforePx: number;
  worstGapAfterPx: number;
  maxPullShiftPx: number;
  flippedTrianglesAfter: number;
  maxEdgeStretchAfter: number;
} {
  const glue = project.glues.find((g) => g.id === glueId);
  if (!glue) throw new Error(`未找到 Glue: ${glueId}`);
  const mA = project.meshes.find((m) => m.id === glue.meshA);
  const mB = project.meshes.find((m) => m.id === glue.meshB);
  if (!mA?.geometry || !mB?.geometry) throw new Error(`Glue ${glueId} 引用网格缺失`);

  const poses: Record<string, number>[] = [];
  if (opts?.poses && opts.poses.length > 0) {
    poses.push(...opts.poses);
  } else if (opts?.clipId) {
    const clip = project.clips.find((c) => c.id === opts.clipId || c.name === opts.clipId);
    if (!clip) throw new Error(`未找到片段: ${opts.clipId}`);
    const n = Math.max(4, Math.min(24, Math.round(opts.samples ?? 9)));
    for (let i = 0; i < n; i++) {
      const t = (i / (n - 1)) * clip.duration;
      poses.push(evaluateClip(clip, t, { ...project.restPose }, 1, { roles: project.parameterRoles }).parameters);
    }
  } else {
    poses.push({ ...project.restPose });
    for (const p of project.parameters) {
      if (Math.abs(p.max - p.min) > 1e-4) {
        poses.push({ ...project.restPose, [p.id]: p.min });
        poses.push({ ...project.restPose, [p.id]: p.max });
      }
    }
  }

  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const rA = rest.meshes[glue.meshA]!.positions;
  const rB = rest.meshes[glue.meshB]!.positions;
  let worstBefore = 0;
  let worstAfter = 0;
  let maxPull = 0;
  let flipped = 0;
  let maxStretch = 1;

  for (const pose of poses) {
    const sc = evaluateProject(project, pose, { skipGlues: true, bypassCache: true });
    const preA = sc.meshes[glue.meshA]!.positions;
    const preB = sc.meshes[glue.meshB]!.positions;
    const postA = preA.slice();
    const postB = preB.slice();
    applyGlues([glue], { [glue.meshA]: postA, [glue.meshB]: postB });

    for (const pair of glue.pairs) {
      const dBefore = Math.hypot(preB[pair.b * 2]! - preA[pair.a * 2]!, preB[pair.b * 2 + 1]! - preA[pair.a * 2 + 1]!);
      const dAfter = Math.hypot(postB[pair.b * 2]! - postA[pair.a * 2]!, postB[pair.b * 2 + 1]! - postA[pair.a * 2 + 1]!);
      const pullA = Math.hypot(postA[pair.a * 2]! - preA[pair.a * 2]!, postA[pair.a * 2 + 1]! - preA[pair.a * 2 + 1]!);
      const pullB = Math.hypot(postB[pair.b * 2]! - preB[pair.b * 2]!, postB[pair.b * 2 + 1]! - preB[pair.b * 2 + 1]!);
      if (dBefore > worstBefore) worstBefore = dBefore;
      if (dAfter > worstAfter) worstAfter = dAfter;
      if (pullA > maxPull) maxPull = pullA;
      if (pullB > maxPull) maxPull = pullB;
    }

    const chkA = evalFlipAndStretch(rA, postA, mA.geometry.indices);
    const chkB = evalFlipAndStretch(rB, postB, mB.geometry.indices);
    flipped = Math.max(flipped, chkA.flippedTriangles + chkB.flippedTriangles);
    maxStretch = Math.max(maxStretch, chkA.maxEdgeStretch, chkB.maxEdgeStretch);
  }

  return {
    glueId,
    meshA: glue.meshA,
    meshB: glue.meshB,
    pairCount: glue.pairs.length,
    worstGapBeforePx: round2(worstBefore),
    worstGapAfterPx: round2(worstAfter),
    maxPullShiftPx: round2(maxPull),
    flippedTrianglesAfter: flipped,
    maxEdgeStretchAfter: round2(maxStretch),
  };
}

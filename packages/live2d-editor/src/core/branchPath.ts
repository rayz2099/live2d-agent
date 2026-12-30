/**
 * 多段曲线与分支 DeformPath 建模引擎（纯 TS）。
 *
 * 对齐 .cmo3 CControllerExtension 原生能力并扩展分支拓扑、段刚度、弧长/横截面保持、多网格共享与延迟跟随链：
 * - 分支与控制点结构持久化在 project.authoring.paths；
 * - 烘焙产物全部为标准 ArtMesh offsets / BlendShape / Physics3 摆链，导出 Cubism 5.3 零丢失。
 */

import {
  bindDeformPathPoints,
  clamp,
  clonePlain,
  defaultPoseOf,
  ensureGridCell,
  evalFlipAndStretch,
  evaluateDeformPathWorld,
  inferSuspensionAxisDeg,
  measureWorldBounds,
  type CurvatureDiagnostics,
} from './curvatureRig';
import { upsertBlendShape } from './curvatureSway';
import {
  extractAutoCenterline,
  type DeformPathControlPoint,
} from './deformPathProfile';
import { evaluateProject, worldToParentLocal } from './eval';
import { evalMeshOffsets } from './evalState';
import { projectLengthAndAreaConstraints } from './meshSculpt';
import type { DeformPath, Live2dProject, MeshOffsets, PhysicsGroup } from './model';

export interface BranchPathControlSpec extends DeformPathControlPoint {
  /** 可选局部曲率增益（0 表示直线，正负放大/反向弯曲）。 */
  curvature?: number;
  /** 可选局部段刚度覆盖 [0, 1]（越大越难弯）。 */
  stiffness?: number;
}

export interface BranchPathSummary {
  id: string;
  mesh: string;
  parentPathId: string | null;
  attachT: number | null;
  rootLocked: boolean;
  pointCount: number;
  totalArcLength: number;
  segmentLengths: number[];
  segmentStiffness: number[];
  curvatures: number[];
  boundMeshes: string[];
  childPathIds: string[];
  worldPoints: [number, number][];
}

export interface ExtractBranchesResult {
  trunk: BranchPathSummary;
  branches: BranchPathSummary[];
  totalPaths: number;
  warnings: string[];
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function polylineArcLength(pts: readonly [number, number][]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  }
  return total;
}

function assertPathIdsFree(project: Live2dProject, ids: readonly string[], ignoreIds: ReadonlySet<string>): void {
  const existing = new Set(project.authoring.paths.filter((p) => !ignoreIds.has(p.id)).map((p) => p.id));
  for (const id of ids) {
    if (existing.has(id)) {
      throw new Error(`DeformPath ID "${id}" 已存在，请更换 ID 或先删除已有路径`);
    }
  }
}

function summarizePath(project: Live2dProject, path: DeformPath, pose?: Record<string, number>): BranchPathSummary {
  const pts = evaluateDeformPathWorld(project, path, pose ?? project.restPose);
  const segLens: number[] = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
    segLens.push(round2(l));
    total += l;
  }
  const curvatures: number[] = [];
  for (let i = 1; i + 1 < pts.length; i++) {
    const v1x = pts[i]![0] - pts[i - 1]![0];
    const v1y = pts[i]![1] - pts[i - 1]![1];
    const v2x = pts[i + 1]![0] - pts[i]![0];
    const v2y = pts[i + 1]![1] - pts[i]![1];
    const l1 = Math.hypot(v1x, v1y) || 1;
    const l2 = Math.hypot(v2x, v2y) || 1;
    const cross = (v1x * v2y - v1y * v2x) / (l1 * l2);
    const dot = clamp((v1x * v2x + v1y * v2y) / (l1 * l2), -1, 1);
    const ang = Math.atan2(cross, dot);
    curvatures.push(Math.round((ang / Math.max(1, (l1 + l2) * 0.5)) * 10000) / 10000);
  }
  const children = project.authoring.paths.filter((p) => p.parentPathId === path.id).map((p) => p.id);
  const segCount = Math.max(0, path.points.length - 1);
  return {
    id: path.id,
    mesh: path.mesh,
    parentPathId: path.parentPathId ?? null,
    attachT: path.attachT ?? null,
    rootLocked: path.rootLocked !== false,
    pointCount: path.points.length,
    totalArcLength: round2(total),
    segmentLengths: segLens,
    segmentStiffness: path.segmentStiffness ? [...path.segmentStiffness] : new Array<number>(segCount).fill(0),
    curvatures,
    boundMeshes: path.boundMeshes && path.boundMeshes.length > 0 ? [...path.boundMeshes] : [path.mesh],
    childPathIds: children,
    worldPoints: pts.map(([x, y]) => [round2(x), round2(y)]),
  };
}

/** 只读检查单条 DeformPath 的世界控制点、弧长、曲率与父子挂载拓扑。 */
export function previewDeformPath(project: Live2dProject, pathId: string, pose?: Record<string, number>): BranchPathSummary {
  const path = project.authoring.paths.find((p) => p.id === pathId);
  if (!path) throw new Error(`未找到 DeformPath: ${pathId}`);
  return summarizePath(project, path, pose);
}

/** 沿网格主轴切片聚类识别主干与分叉发束，生成带 parentPathId 的树形 DeformPath。 */
export function extractBranchPaths(
  project: Live2dProject,
  meshId: string,
  opts?: {
    controlPointCount?: number;
    maxBranches?: number;
    axisAngleDeg?: number;
    pathPrefix?: string;
    gapRatio?: number;
    width?: number;
    hardness?: number;
  },
): ExtractBranchesResult {
  const mesh = project.meshes.find((m) => m.id === meshId);
  if (!mesh || !mesh.geometry || mesh.geometry.indices.length < 3) {
    throw new Error(`extractBranchPaths 未找到有效网格：${meshId}`);
  }
  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const pos = rest.meshes[meshId]?.positions;
  if (!pos || pos.length < 6) throw new Error(`网格 ${meshId} 缺少有效世界顶点`);

  const count = Math.max(3, Math.min(12, Math.round(opts?.controlPointCount ?? 6)));
  const maxBranches = Math.max(0, Math.min(8, Math.round(opts?.maxBranches ?? 4)));
  const axisDeg = opts?.axisAngleDeg ?? inferSuspensionAxisDeg(pos);
  const rad = (axisDeg * Math.PI) / 180;
  const ax = Math.sin(rad);
  const ay = Math.cos(rad);
  const nx = Math.cos(rad);
  const ny = -Math.sin(rad);

  const trunkId = opts?.pathPrefix ? `${opts.pathPrefix}_Trunk` : undefined;
  if (trunkId) assertPathIdsFree(project, [trunkId], new Set());
  const trunkRes = extractAutoCenterline(project, meshId, {
    controlPointCount: count,
    axisAngleDeg: axisDeg,
    pathId: trunkId,
    width: opts?.width,
    hardness: opts?.hardness ?? 45,
  });
  trunkRes.path.parentPathId = null;
  trunkRes.path.attachT = 0;
  trunkRes.path.rootLocked = true;
  trunkRes.path.boundMeshes = [meshId];

  const vCount = Math.floor(pos.length / 2);
  let minS = Infinity;
  let maxS = -Infinity;
  let minT = Infinity;
  let maxT = -Infinity;
  const pts: Array<{ s: number; t: number; x: number; y: number }> = [];
  for (let v = 0; v < vCount; v++) {
    const x = pos[v * 2]!;
    const y = pos[v * 2 + 1]!;
    const s = x * ax + y * ay;
    const t = x * nx + y * ny;
    if (s < minS) minS = s;
    if (s > maxS) maxS = s;
    if (t < minT) minT = t;
    if (t > maxT) maxT = t;
    pts.push({ s, t, x, y });
  }
  const lenS = Math.max(1, maxS - minS);
  const spanT = Math.max(1, maxT - minT);
  const gapThresh = Math.max(8, spanT * clamp(opts?.gapRatio ?? 0.14, 0.06, 0.45));

  interface SliceCluster {
    slice: number;
    tMean: number;
    xMean: number;
    yMean: number;
    count: number;
  }

  const sliceClusters: SliceCluster[][] = [];
  for (let k = 0; k < count; k++) {
    const frac = k / (count - 1);
    const targetS = minS + lenS * frac;
    const halfBand = lenS / Math.max(2, (count - 1) * 1.1);
    const band = pts.filter((p) => Math.abs(p.s - targetS) <= halfBand).sort((a, b) => a.t - b.t);
    const clusters: SliceCluster[] = [];
    let cur: typeof band = [];
    const flush = () => {
      if (cur.length < 2) return;
      let st = 0;
      let sx = 0;
      let sy = 0;
      for (const p of cur) {
        st += p.t;
        sx += p.x;
        sy += p.y;
      }
      clusters.push({
        slice: k,
        tMean: st / cur.length,
        xMean: sx / cur.length,
        yMean: sy / cur.length,
        count: cur.length,
      });
    };
    for (const p of band) {
      if (cur.length === 0 || p.t - cur[cur.length - 1]!.t <= gapThresh) cur.push(p);
      else {
        flush();
        cur = [p];
      }
    }
    flush();
    sliceClusters.push(clusters);
  }

  interface Track {
    points: SliceCluster[];
    startSlice: number;
  }
  const activeTracks: Track[] = [];
  const finishedTracks: Track[] = [];
  for (let k = 0; k < count; k++) {
    const clusters = sliceClusters[k]!;
    const usedTrack = new Set<Track>();
    for (const cl of clusters) {
      let best: Track | null = null;
      let bestDist = gapThresh * 1.6;
      for (const tr of activeTracks) {
        if (usedTrack.has(tr)) continue;
        const last = tr.points[tr.points.length - 1]!;
        const d = Math.abs(cl.tMean - last.tMean);
        if (d < bestDist) {
          bestDist = d;
          best = tr;
        }
      }
      if (best) {
        best.points.push(cl);
        usedTrack.add(best);
      } else {
        const created: Track = { points: [cl], startSlice: k };
        activeTracks.push(created);
        usedTrack.add(created);
      }
    }
    for (let i = activeTracks.length - 1; i >= 0; i--) {
      const tr = activeTracks[i]!;
      if (!usedTrack.has(tr)) {
        finishedTracks.push(tr);
        activeTracks.splice(i, 1);
      }
    }
  }
  finishedTracks.push(...activeTracks);

  // 仅保留至少跨 2 个切片的显著子分支；若切片仅识别出单束，则退回主干左右侧翼说明（不伪造假分支）。
  const trunkMeanT = pts.reduce((acc, p) => acc + p.t, 0) / Math.max(1, pts.length);
  const branchCandidates = finishedTracks
    .filter((tr) => tr.points.length >= 2)
    .sort((a, b) => b.points.length - a.points.length || Math.abs(b.points[0]!.tMean - trunkMeanT) - Math.abs(a.points[0]!.tMean - trunkMeanT));

  const branches: BranchPathSummary[] = [];
  const warnings: string[] = [];
  const bounds = measureWorldBounds(pos);
  const branchWidth = Math.max(14, (opts?.width ?? bounds.span * 0.25) * 0.65);

  if (branchCandidates.length > 1 && maxBranches > 0) {
    const selected = branchCandidates.slice(0, maxBranches);
    const branchIds = selected.map((_, bi) => `${opts?.pathPrefix || `Path_${meshId}`}_Branch_${bi + 1}`);
    assertPathIdsFree(project, branchIds, new Set());
    for (let bi = 0; bi < selected.length; bi++) {
      const tr = selected[bi]!;
      const worldPts: [number, number][] = tr.points.map((p) => [p.xMean, p.yMean]);
      const attachT = round2(tr.startSlice / Math.max(1, count - 1));
      const bId = branchIds[bi]!;
      const bp = bindDeformPathPoints(project, meshId, worldPts, {
        id: bId,
        width: branchWidth,
        hardness: opts?.hardness ?? 35,
        closed: false,
      });
      bp.parentPathId = trunkRes.path.id;
      bp.attachT = attachT;
      bp.rootLocked = true;
      bp.boundMeshes = [meshId];
      branches.push(summarizePath(project, bp));
    }
  } else {
    warnings.push('网格横向切片未检测到明显拓扑分叉，仅创建主干路径（如需左右分区可缩小 gapRatio 或手动添加路径）');
  }

  return {
    trunk: summarizePath(project, trunkRes.path),
    branches,
    totalPaths: 1 + branches.length,
    warnings,
  };
}

/** 精确编辑 DeformPath 的控制点（重新绑定到静止网格三角形重心坐标）或路径属性。 */
export function editPathControlPoints(
  project: Live2dProject,
  pathId: string,
  spec: {
    worldPoints?: ReadonlyArray<[number, number]>;
    edits?: ReadonlyArray<{ index: number; x: number; y: number; corner?: boolean }>;
    width?: number;
    hardness?: number;
    closed?: boolean;
    editLevel?: number;
    rootLocked?: boolean;
    segmentStiffness?: readonly number[];
  },
): BranchPathSummary {
  const path = project.authoring.paths.find((p) => p.id === pathId);
  if (!path) throw new Error(`未找到 DeformPath: ${pathId}`);
  const currentPts = evaluateDeformPathWorld(project, path, project.restPose);
  let nextPts: [number, number][];
  let corners = path.points.map((p) => p.corner === true);

  if (spec.worldPoints) {
    if (spec.worldPoints.length < 2) throw new Error('worldPoints 至少需要 2 个控制点');
    nextPts = spec.worldPoints.map(([x, y]) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('worldPoints 坐标必须是有限数字');
      return [x, y];
    });
    corners = new Array<boolean>(nextPts.length).fill(false);
  } else {
    nextPts = currentPts.map(([x, y]) => [x, y]);
    if (spec.edits) {
      for (const e of spec.edits) {
        if (!Number.isInteger(e.index) || e.index < 0 || e.index >= nextPts.length) {
          throw new Error(`控制点下标越界: ${String(e.index)}（合法 0..${nextPts.length - 1}）`);
        }
        if (!Number.isFinite(e.x) || !Number.isFinite(e.y)) throw new Error('控制点坐标必须是有限数字');
        nextPts[e.index] = [e.x, e.y];
        if (typeof e.corner === 'boolean') corners[e.index] = e.corner;
      }
    }
  }

  const prevMeta = {
    parentPathId: path.parentPathId ?? null,
    attachT: path.attachT,
    rootLocked: spec.rootLocked ?? path.rootLocked ?? true,
    segmentStiffness: spec.segmentStiffness ? [...spec.segmentStiffness] : path.segmentStiffness,
    boundMeshes: path.boundMeshes,
  };
  const rebound = bindDeformPathPoints(project, path.mesh, nextPts, {
    id: path.id,
    width: spec.width ?? path.width,
    hardness: spec.hardness ?? path.hardness,
    closed: spec.closed ?? path.closed,
    editLevel: spec.editLevel ?? path.editLevel,
  });
  for (let i = 0; i < rebound.points.length; i++) rebound.points[i]!.corner = corners[i] === true;
  rebound.parentPathId = prevMeta.parentPathId;
  rebound.attachT = prevMeta.attachT;
  rebound.rootLocked = prevMeta.rootLocked;
  if (prevMeta.segmentStiffness) {
    const segCount = rebound.points.length - 1;
    if (prevMeta.segmentStiffness.length !== segCount) {
      throw new Error(`segmentStiffness 长度 (${prevMeta.segmentStiffness.length}) 必须等于段数 (${segCount})`);
    }
    rebound.segmentStiffness = prevMeta.segmentStiffness.map((v) => clamp(v, 0, 1));
  }
  rebound.boundMeshes = prevMeta.boundMeshes;
  return summarizePath(project, rebound);
}

/** 将一条 DeformPath 在指定控制点下标或归一化位置 t 处拆分为两条串联路径。 */
export function splitDeformPath(
  project: Live2dProject,
  pathId: string,
  opts: { index?: number; t?: number; ids?: [string, string] },
): { first: BranchPathSummary; second: BranchPathSummary } {
  const path = project.authoring.paths.find((p) => p.id === pathId);
  if (!path) throw new Error(`未找到 DeformPath: ${pathId}`);
  const pts = evaluateDeformPathWorld(project, path, project.restPose);
  if (pts.length < 3) throw new Error(`路径 ${pathId} 控制点不足 3 个，无法拆分`);

  let splitIdx: number;
  if (opts.index !== undefined) {
    if (!Number.isInteger(opts.index) || opts.index <= 0 || opts.index >= pts.length - 1) {
      throw new Error(`split index 必须在 1..${pts.length - 2} 之间（收到 ${String(opts.index)}）`);
    }
    splitIdx = opts.index;
  } else if (opts.t !== undefined && Number.isFinite(opts.t) && opts.t > 0 && opts.t < 1) {
    splitIdx = clamp(Math.round(opts.t * (pts.length - 1)), 1, pts.length - 2);
  } else {
    throw new Error('split_path 需要提供合法的 index 或 t ∈ (0, 1)');
  }

  const ptsA = pts.slice(0, splitIdx + 1);
  const ptsB = pts.slice(splitIdx);
  const idA = opts.ids?.[0] ?? `${path.id}_a`;
  const idB = opts.ids?.[1] ?? `${path.id}_b`;
  if (idA === idB) throw new Error(`split_path 两个目标 ID 不能相同：${idA}`);
  assertPathIdsFree(project, [idA, idB], new Set([pathId]));
  const meshId = path.mesh;
  const parentId = path.parentPathId ?? null;
  const attachT = path.attachT;
  const boundMeshes = path.boundMeshes;
  const width = path.width;
  const hardness = path.hardness;
  const rootLocked = path.rootLocked;
  const oldStiff = path.segmentStiffness;

  project.authoring.paths = project.authoring.paths.filter((p) => p.id !== pathId);
  const pa = bindDeformPathPoints(project, meshId, ptsA, { id: idA, width, hardness, closed: false });
  pa.parentPathId = parentId;
  pa.attachT = attachT;
  pa.rootLocked = rootLocked;
  pa.boundMeshes = boundMeshes ? [...boundMeshes] : [meshId];
  if (oldStiff && oldStiff.length === pts.length - 1) pa.segmentStiffness = oldStiff.slice(0, splitIdx);

  const pb = bindDeformPathPoints(project, meshId, ptsB, { id: idB, width, hardness, closed: false });
  pb.parentPathId = pa.id;
  pb.attachT = 1;
  pb.rootLocked = true;
  pb.boundMeshes = boundMeshes ? [...boundMeshes] : [meshId];
  if (oldStiff && oldStiff.length === pts.length - 1) pb.segmentStiffness = oldStiff.slice(splitIdx);

  // 按真实弧长比例重挂子分支 attachT，避免非均匀段长时分支漂移。
  const lenA = polylineArcLength(ptsA);
  const lenB = polylineArcLength(ptsB);
  const splitArcT = lenA / Math.max(1e-4, lenA + lenB);
  for (const child of project.authoring.paths) {
    if (child.parentPathId !== pathId || child.id === pa.id || child.id === pb.id) continue;
    const oldT = clamp(child.attachT ?? 0, 0, 1);
    if (oldT <= splitArcT) {
      child.parentPathId = pa.id;
      child.attachT = round2(clamp(oldT / Math.max(1e-4, splitArcT), 0, 1));
    } else {
      child.parentPathId = pb.id;
      child.attachT = round2(clamp((oldT - splitArcT) / Math.max(1e-4, 1 - splitArcT), 0, 1));
    }
  }

  return { first: summarizePath(project, pa), second: summarizePath(project, pb) };
}

/** 合并同网格的两条 DeformPath（自动去重 2px 内首尾重合控制点）。 */
export function joinDeformPaths(
  project: Live2dProject,
  pathIdA: string,
  pathIdB: string,
  newId?: string,
): BranchPathSummary {
  if (pathIdA === pathIdB) {
    throw new Error(`join_path 不能合并同一条路径：${pathIdA}`);
  }
  const pa = project.authoring.paths.find((p) => p.id === pathIdA);
  const pb = project.authoring.paths.find((p) => p.id === pathIdB);
  if (!pa) throw new Error(`未找到 DeformPath: ${pathIdA}`);
  if (!pb) throw new Error(`未找到 DeformPath: ${pathIdB}`);
  if (pa.mesh !== pb.mesh) {
    throw new Error(`join_path 仅支持同一网格的路径（${pa.mesh} vs ${pb.mesh}）`);
  }
  const ptsA = evaluateDeformPathWorld(project, pa, project.restPose);
  const ptsB = evaluateDeformPathWorld(project, pb, project.restPose);
  const tailA = ptsA[ptsA.length - 1]!;
  const headB = ptsB[0]!;
  const skipHead = Math.hypot(tailA[0] - headB[0], tailA[1] - headB[1]) <= 2 ? 1 : 0;
  const merged = [...ptsA, ...ptsB.slice(skipHead)];

  const id = newId?.trim() || `${pa.id}_joined`;
  assertPathIdsFree(project, [id], new Set([pathIdA, pathIdB]));
  const width = Math.max(pa.width, pb.width);
  const hardness = (pa.hardness + pb.hardness) * 0.5;
  const boundMeshes = [...new Set([...(pa.boundMeshes ?? [pa.mesh]), ...(pb.boundMeshes ?? [pb.mesh])])];
  const lenA = polylineArcLength(ptsA);
  const lenB = polylineArcLength(ptsB);
  const bridgeLen = skipHead === 0 ? Math.hypot(headB[0] - tailA[0], headB[1] - tailA[1]) : 0;
  const totalLen = Math.max(1e-4, lenA + bridgeLen + lenB);
  const mergedStiff =
    pa.segmentStiffness || pb.segmentStiffness
      ? [
          ...(pa.segmentStiffness ?? new Array<number>(Math.max(0, ptsA.length - 1)).fill(0)),
          ...(skipHead === 0 ? [0] : []),
          ...(pb.segmentStiffness ?? new Array<number>(Math.max(0, ptsB.length - 1)).fill(0)),
        ]
      : undefined;
  project.authoring.paths = project.authoring.paths.filter((p) => p.id !== pathIdA && p.id !== pathIdB);
  const pNew = bindDeformPathPoints(project, pa.mesh, merged, { id, width, hardness, closed: false });
  pNew.parentPathId = pa.parentPathId ?? null;
  pNew.attachT = pa.attachT;
  pNew.rootLocked = pa.rootLocked ?? true;
  pNew.boundMeshes = boundMeshes;
  if (mergedStiff && mergedStiff.length === merged.length - 1) pNew.segmentStiffness = mergedStiff;
  // 按真实弧长重映射原本挂载于 A/B 的子分支 attachT，防止悬空或挂错位置。
  for (const child of project.authoring.paths) {
    if (child.id === pNew.id) continue;
    const oldT = clamp(child.attachT ?? 0, 0, 1);
    if (child.parentPathId === pathIdA) {
      child.parentPathId = pNew.id;
      child.attachT = round2(clamp((oldT * lenA) / totalLen, 0, 1));
    } else if (child.parentPathId === pathIdB) {
      child.parentPathId = pNew.id;
      child.attachT = round2(clamp((lenA + bridgeLen + oldT * lenB) / totalLen, 0, 1));
    }
  }
  return summarizePath(project, pNew);
}

/** 删除路径：默认将直接子分支提升为根路径，cascade=true 时级联删除全部后代分支。 */
export function deleteDeformPath(
  project: Live2dProject,
  pathId: string,
  opts?: { cascade?: boolean },
): { pathId: string; removed: boolean; deletedIds: string[]; promotedChildIds: string[] } {
  if (!project.authoring.paths.some((p) => p.id === pathId)) {
    return { pathId, removed: false, deletedIds: [], promotedChildIds: [] };
  }
  if (opts?.cascade) {
    const toDelete = new Set<string>([pathId]);
    const queue = [pathId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const p of project.authoring.paths) {
        if (p.parentPathId === cur && !toDelete.has(p.id)) {
          toDelete.add(p.id);
          queue.push(p.id);
        }
      }
    }
    project.authoring.paths = project.authoring.paths.filter((p) => !toDelete.has(p.id));
    return { pathId, removed: true, deletedIds: [...toDelete], promotedChildIds: [] };
  }
  const promotedChildIds: string[] = [];
  project.authoring.paths = project.authoring.paths.filter((p) => p.id !== pathId);
  for (const p of project.authoring.paths) {
    if (p.parentPathId === pathId) {
      p.parentPathId = null;
      p.attachT = undefined;
      promotedChildIds.push(p.id);
    }
  }
  return { pathId, removed: true, deletedIds: [pathId], promotedChildIds };
}

/** 将 DeformPath 关联到多个网格（烘焙关键形时逐网格写入标准 offsets/BlendShape）。 */
export function bindPathToMeshes(
  project: Live2dProject,
  pathId: string,
  meshIds: readonly string[],
): { path: BranchPathSummary; cubismNote: string | null } {
  const path = project.authoring.paths.find((p) => p.id === pathId);
  if (!path) throw new Error(`未找到 DeformPath: ${pathId}`);
  const merged = [...new Set([path.mesh, ...meshIds])];
  for (const id of merged) {
    if (!project.meshes.some((m) => m.id === id)) {
      throw new Error(`未找到目标网格: ${id}`);
    }
  }
  path.boundMeshes = merged;
  return {
    path: summarizePath(project, path),
    cubismNote:
      merged.length > 1
        ? 'Cubism .cmo3 原生每条 DeformPath 仅绑定单网格；多网格关联将在 bake_keyforms 时分别烘焙为各网格的标准 offsets/BlendShape'
        : null,
  };
}

/** 配置路径根部锁死与逐段刚度。 */
export function setPathProperties(
  project: Live2dProject,
  pathId: string,
  props: {
    rootLocked?: boolean;
    segmentStiffness?: readonly number[];
    width?: number;
    hardness?: number;
    parentPathId?: string | null;
    attachT?: number;
  },
): BranchPathSummary {
  const path = project.authoring.paths.find((p) => p.id === pathId);
  if (!path) throw new Error(`未找到 DeformPath: ${pathId}`);
  if (props.rootLocked !== undefined) path.rootLocked = props.rootLocked;
  if (props.width !== undefined) path.width = Math.max(4, props.width);
  if (props.hardness !== undefined) path.hardness = clamp(props.hardness, 0, 100);
  if (props.parentPathId !== undefined) {
    if (props.parentPathId !== null && !project.authoring.paths.some((p) => p.id === props.parentPathId)) {
      throw new Error(`父路径不存在: ${props.parentPathId}`);
    }
    path.parentPathId = props.parentPathId;
  }
  if (props.attachT !== undefined) path.attachT = clamp(props.attachT, 0, 1);
  if (props.segmentStiffness !== undefined) {
    const segCount = Math.max(0, path.points.length - 1);
    if (props.segmentStiffness.length !== segCount) {
      throw new Error(`segmentStiffness 长度 (${props.segmentStiffness.length}) 必须等于段数 (${segCount})`);
    }
    path.segmentStiffness = props.segmentStiffness.map((v) => clamp(v, 0, 1));
  }
  return summarizePath(project, path);
}

function interpControls(controls: readonly BranchPathControlSpec[], t: number) {
  const sorted = [...controls].sort((a, b) => a.t - b.t);
  if (t <= sorted[0]!.t) return sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  if (t >= last.t) return last;
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (t < a.t || t > b.t) continue;
    const u = clamp((t - a.t) / Math.max(1e-6, b.t - a.t), 0, 1);
    const s = u * u * (3 - 2 * u);
    const lerp = (x = 0, y = 0) => x + (y - x) * s;
    return {
      t,
      normalOffset: lerp(a.normalOffset, b.normalOffset),
      tangentOffset: lerp(a.tangentOffset, b.tangentOffset),
      twist: lerp(a.twist, b.twist),
      curvature: lerp(a.curvature, b.curvature),
      stiffness: lerp(a.stiffness, b.stiffness),
    };
  }
  return last;
}

/**
 * 依据控制点与段刚度重塑路径并烘焙至所有绑定网格（支持弧长保持、横截面保厚与权重图隔离）。
 */
export function shapeAndBakeBranchPath(
  project: Live2dProject,
  pathId: string,
  spec: {
    controls: readonly BranchPathControlSpec[];
    targetParams?: Record<string, number>;
    blendShapeParam?: string;
    blendShapeKey?: number;
    preserveArcLength?: boolean;
    preserveCrossSection?: boolean;
    weightMapName?: string;
    falloffWidth?: number;
  },
): { pathId: string; bakedMeshes: string[]; diagnostics: CurvatureDiagnostics; warnings: string[] } {
  if (!spec.controls || spec.controls.length === 0) {
    throw new Error('shapeAndBakeBranchPath 至少需要 1 个 controls 控制点');
  }
  const hasTargetParams = Boolean(spec.targetParams && Object.keys(spec.targetParams).length > 0);
  if (!spec.blendShapeParam && !hasTargetParams) {
    throw new Error('shapeAndBakeBranchPath 拒绝静默覆盖 Rest 姿态：请提供 blendShapeParam 或非空 targetParams');
  }
  const path = project.authoring.paths.find((p) => p.id === pathId);
  if (!path) throw new Error(`未找到 DeformPath: ${pathId}`);
  const origCtrl = evaluateDeformPathWorld(project, path, project.restPose);
  if (origCtrl.length < 2) throw new Error(`路径 ${pathId} 控制点不足`);

  const rootLocked = path.rootLocked !== false;
  const segStiff = path.segmentStiffness ?? new Array<number>(origCtrl.length - 1).fill(0);

  // 构建目标控制曲线（支持段刚度缩放弯曲幅度与曲率增益）。
  const tgtCtrl: [number, number][] = origCtrl.map((pt, i) => {
    const prev = origCtrl[Math.max(0, i - 1)]!;
    const next = origCtrl[Math.min(origCtrl.length - 1, i + 1)]!;
    let tx = next[0] - prev[0];
    let ty = next[1] - prev[1];
    const tLen = Math.hypot(tx, ty) || 1;
    tx /= tLen;
    ty /= tLen;
    const nx = -ty;
    const ny = tx;
    const t = i / (origCtrl.length - 1);
    const ctrl = interpControls(spec.controls, t);
    const localStiff = ctrl.stiffness ?? (i > 0 ? segStiff[i - 1] ?? 0 : 0);
    const flex = 1 - clamp(localStiff, 0, 0.95);
    const pin = rootLocked && i === 0 ? 0 : 1;
    const curvBoost = (ctrl.curvature ?? 0) * Math.sin(t * Math.PI) * 18;
    const normShift = ((ctrl.normalOffset ?? 0) + curvBoost) * flex * pin;
    const tanShift = (ctrl.tangentOffset ?? 0) * flex * pin;
    return [pt[0] + nx * normShift + tx * tanShift, pt[1] + ny * normShift + ty * tanShift];
  });

  if (spec.preserveArcLength !== false) {
    for (let i = 1; i < tgtCtrl.length; i++) {
      const restLen = Math.hypot(origCtrl[i]![0] - origCtrl[i - 1]![0], origCtrl[i]![1] - origCtrl[i - 1]![1]);
      if (restLen < 1e-4) continue;
      const dx = tgtCtrl[i]![0] - tgtCtrl[i - 1]![0];
      const dy = tgtCtrl[i]![1] - tgtCtrl[i - 1]![1];
      const curLen = Math.hypot(dx, dy);
      if (curLen > restLen * 1.01) {
        const s = restLen / curLen;
        tgtCtrl[i] = [tgtCtrl[i - 1]![0] + dx * s, tgtCtrl[i - 1]![1] + dy * s];
      }
    }
  }

  const targetMeshes = path.boundMeshes && path.boundMeshes.length > 0 ? path.boundMeshes : [path.mesh];
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const defPose = defaultPoseOf(project);
  const restScene = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const width = Math.max(8, spec.falloffWidth ?? path.width);
  const hardness = clamp(path.hardness / 100, 0, 1);
  const innerR = width * hardness;

  let totalAffected = 0;
  let maxShift = 0;
  let worstFlip = 0;
  let worstStretch = 1;
  const warnings: string[] = [];

  for (const meshId of targetMeshes) {
    const mesh = project.meshes.find((m) => m.id === meshId);
    if (!mesh || !mesh.geometry) {
      warnings.push(`跳过缺失网格 ${meshId}`);
      continue;
    }
    const beforeWorld = restScene.meshes[meshId]?.positions;
    if (!beforeWorld) continue;
    let weights: number[] | null = null;
    if (spec.weightMapName && meshId === path.mesh) {
      const grp = project.authoring.vertexGroups.find((g) => g.mesh === meshId && g.name === spec.weightMapName);
      if (!grp) throw new Error(`网格 ${meshId} 未找到权重组 "${spec.weightMapName}"`);
      weights = grp.weights;
    }

    const vCount = Math.floor(beforeWorld.length / 2);
    const deformed = beforeWorld.slice();
    const pinWeights = new Array<number>(vCount).fill(0);

    for (let v = 0; v < vCount; v++) {
      const vx = beforeWorld[v * 2]!;
      const vy = beforeWorld[v * 2 + 1]!;
      // 投影到最近脊线段，计算参数 t 与局部法向/切向标架。
      let bestSeg = 0;
      let bestU = 0;
      let bestD2 = Infinity;
      for (let i = 0; i + 1 < origCtrl.length; i++) {
        const ax = origCtrl[i]![0];
        const ay = origCtrl[i]![1];
        const bx = origCtrl[i + 1]![0];
        const by = origCtrl[i + 1]![1];
        const ex = bx - ax;
        const ey = by - ay;
        const l2 = ex * ex + ey * ey;
        const u = l2 < 1e-8 ? 0 : clamp(((vx - ax) * ex + (vy - ay) * ey) / l2, 0, 1);
        const px = ax + ex * u;
        const py = ay + ey * u;
        const d2 = (vx - px) * (vx - px) + (vy - py) * (vy - py);
        if (d2 < bestD2) {
          bestD2 = d2;
          bestSeg = i;
          bestU = u;
        }
      }
      const dist = Math.sqrt(bestD2);
      const tNorm = (bestSeg + bestU) / (origCtrl.length - 1);
      const wRad =
        dist <= innerR
          ? 1
          : dist >= width
            ? 0
            : 1 - Math.pow((dist - innerR) / Math.max(1e-4, width - innerR), 2) * (3 - 2 * ((dist - innerR) / Math.max(1e-4, width - innerR)));
      const wPin = rootLocked ? Math.min(1, tNorm / 0.16) : 1;
      if (rootLocked && tNorm < 0.08) pinWeights[v] = 1;
      const w = wRad * wPin * (weights ? clamp(weights[v] ?? 0, 0, 1) : 1);
      if (w <= 1e-4) continue;

      const o0 = origCtrl[bestSeg]!;
      const o1 = origCtrl[bestSeg + 1]!;
      const n0 = tgtCtrl[bestSeg]!;
      const n1 = tgtCtrl[bestSeg + 1]!;
      const ox = o0[0] + (o1[0] - o0[0]) * bestU;
      const oy = o0[1] + (o1[1] - o0[1]) * bestU;
      const tx = n0[0] + (n1[0] - n0[0]) * bestU;
      const ty = n0[1] + (n1[1] - n0[1]) * bestU;

      const oLen = Math.hypot(o1[0] - o0[0], o1[1] - o0[1]) || 1;
      const nLen = Math.hypot(n1[0] - n0[0], n1[1] - n0[1]) || 1;
      const otx = (o1[0] - o0[0]) / oLen;
      const oty = (o1[1] - o0[1]) / oLen;
      const ntx = (n1[0] - n0[0]) / nLen;
      const nty = (n1[1] - n0[1]) / nLen;

      const rx = vx - ox;
      const ry = vy - oy;
      const localT = rx * otx + ry * oty;
      const localN = rx * -oty + ry * otx;
      let mx = tx + localT * ntx + localN * -nty;
      let my = ty + localT * nty + localN * ntx;

      const twistDeg = interpControls(spec.controls, tNorm).twist ?? 0;
      if (Math.abs(twistDeg) > 1e-4) {
        const rad = (twistDeg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const dx = mx - tx;
        const dy = my - ty;
        mx = tx + dx * c - dy * s;
        my = ty + dx * s + dy * c;
      }
      deformed[v * 2] = vx + (mx - vx) * w;
      deformed[v * 2 + 1] = vy + (my - vy) * w;
    }

    const finalWorld =
      spec.preserveCrossSection === false
        ? deformed
        : projectLengthAndAreaConstraints(beforeWorld, deformed, mesh.geometry.indices, {
            preserveLength: spec.preserveArcLength === false ? 0.25 : 0.85,
            preserveThickness: 0.78,
            preventFlip: true,
            iterations: 10,
            pinWeights,
          });

    for (let v = 0; v < vCount; v++) {
      const sh = Math.hypot(finalWorld[v * 2]! - beforeWorld[v * 2]!, finalWorld[v * 2 + 1]! - beforeWorld[v * 2 + 1]!);
      if (sh > 0.05) totalAffected++;
      if (sh > maxShift) maxShift = sh;
    }
    const check = evalFlipAndStretch(beforeWorld, finalWorld, mesh.geometry.indices);
    if (check.flippedTriangles > worstFlip) worstFlip = check.flippedTriangles;
    if (check.maxEdgeStretch > worstStretch) worstStretch = check.maxEdgeStretch;

    const baseLen = mesh.geometry.positions.length;
    if (spec.blendShapeParam) {
      const baseOffsDefaults = evalMeshOffsets(mesh.offsets, baseLen, defPose, paramMap);
      const shapeDeltas = new Array<number>(baseLen);
      for (let v = 0; v < vCount; v++) {
        const [rlx, rly] = worldToParentLocal(project, restScene, mesh.parent, beforeWorld[v * 2]!, beforeWorld[v * 2 + 1]!);
        const [nlx, nly] = worldToParentLocal(project, restScene, mesh.parent, finalWorld[v * 2]!, finalWorld[v * 2 + 1]!);
        shapeDeltas[v * 2] = baseOffsDefaults[v * 2]! + (nlx - rlx);
        shapeDeltas[v * 2 + 1] = baseOffsDefaults[v * 2 + 1]! + (nly - rly);
      }
      upsertBlendShape(project, 'mesh', meshId, spec.blendShapeParam, spec.blendShapeKey ?? 1, { deltas: shapeDeltas });
    } else {
      const origDeltas = evalMeshOffsets(mesh.offsets, baseLen, project.restPose, paramMap);
      const nextDeltas = new Array<number>(baseLen);
      for (let v = 0; v < vCount; v++) {
        const [rlx, rly] = worldToParentLocal(project, restScene, mesh.parent, beforeWorld[v * 2]!, beforeWorld[v * 2 + 1]!);
        const [nlx, nly] = worldToParentLocal(project, restScene, mesh.parent, finalWorld[v * 2]!, finalWorld[v * 2 + 1]!);
        nextDeltas[v * 2] = origDeltas[v * 2]! + (nlx - rlx);
        nextDeltas[v * 2 + 1] = origDeltas[v * 2 + 1]! + (nly - rly);
      }
      if (!mesh.offsets) {
        mesh.offsets = { axes: [], cells: [{ coordinate: [], form: { deltas: new Array<number>(baseLen).fill(0) } }] };
      }
      const cell = ensureGridCell<MeshOffsets>(
        project,
        mesh.offsets,
        spec.targetParams ?? {},
        (f) => ({ deltas: clonePlain(f.deltas) }),
        { deltas: new Array<number>(baseLen).fill(0) },
        `ArtMesh ${meshId}`,
      );
      cell.form.deltas = nextDeltas;
    }
  }

  return {
    pathId,
    bakedMeshes: targetMeshes,
    diagnostics: {
      flippedTriangles: worstFlip,
      maxEdgeStretch: worstStretch,
      affectedVertices: totalAffected,
      maxWorldShiftPx: round2(maxShift),
    },
    warnings,
  };
}

/** 沿 DeformPath 生成 2~3 段延迟跟随 BlendShape 参数及可选 Physics3 摆链。 */
export function createPathFollowChain(
  project: Live2dProject,
  pathId: string,
  opts?: {
    segments?: 2 | 3;
    parameterPrefix?: string;
    amplitudePx?: number;
    reboundRatio?: number;
    createPhysics?: boolean;
    inputParameter?: string;
    physicsName?: string;
  },
): { parameterIds: string[]; physicsGroupId: string | null; diagnostics: CurvatureDiagnostics } {
  const path = project.authoring.paths.find((p) => p.id === pathId);
  if (!path) throw new Error(`未找到 DeformPath: ${pathId}`);
  let physicsInputParam: string | null = null;
  if (opts?.createPhysics) {
    physicsInputParam = opts.inputParameter?.trim() || 'ParamAngleX';
    if (!project.parameters.some((p) => p.id === physicsInputParam)) {
      throw new Error(`create_follow_chain 物理输入参数不存在：${physicsInputParam}（请显式传入存在的 inputParameter）`);
    }
  }
  const segments = opts?.segments === 3 ? 3 : 2;
  const prefix = opts?.parameterPrefix?.trim() || `ParamPath_${pathId.replace(/[^A-Za-z0-9_]/g, '_')}`;
  const amp = Math.max(4, opts?.amplitudePx ?? 24);
  const rebound = opts?.reboundRatio ?? 0.35;

  const paramIds: string[] = [];
  let worstFlip = 0;
  let worstStretch = 1;
  let maxShift = 0;
  let totalAffected = 0;

  for (let s = 1; s <= segments; s++) {
    const pid = `${prefix}_${s}`;
    const startT = (s - 1) / segments;
    const midT = (s - 0.35) / segments;
    const endT = s / segments;
    const scale = 0.55 + (s / segments) * 0.65;
    const controls: BranchPathControlSpec[] = [
      { t: 0, normalOffset: 0 },
      { t: startT, normalOffset: 0 },
      { t: midT, normalOffset: amp * scale * 0.85 },
      { t: endT, normalOffset: amp * scale },
      ...(endT < 0.99 ? [{ t: 1, normalOffset: amp * scale * (1 - rebound) }] : []),
    ];
    for (const key of [-1, 1]) {
      const signed = controls.map((c) => ({ ...c, normalOffset: (c.normalOffset ?? 0) * key }));
      const res = shapeAndBakeBranchPath(project, pathId, {
        controls: signed,
        blendShapeParam: pid,
        blendShapeKey: key,
        preserveArcLength: true,
        preserveCrossSection: true,
      });
      if (res.diagnostics.flippedTriangles > worstFlip) worstFlip = res.diagnostics.flippedTriangles;
      if (res.diagnostics.maxEdgeStretch > worstStretch) worstStretch = res.diagnostics.maxEdgeStretch;
      if (res.diagnostics.maxWorldShiftPx > maxShift) maxShift = res.diagnostics.maxWorldShiftPx;
      if (res.diagnostics.affectedVertices > totalAffected) totalAffected = res.diagnostics.affectedVertices;
    }
    paramIds.push(pid);
  }

  let physicsGroupId: string | null = null;
  if (opts?.createPhysics && physicsInputParam) {
    const gid = `Phys_${prefix}`;
    const group: PhysicsGroup = {
      id: gid,
      name: opts.physicsName ?? `${pathId} 延迟摆链`,
      inputs: [{ parameter: physicsInputParam, weight: 60, source: 'X', reflect: false }],
      outputs: paramIds.map((pid, i) => ({
        parameter: pid,
        vertex: i + 1,
        scale: 1,
        weight: 85,
        source: 'ANGLE',
        reflect: false,
      })),
      segments: paramIds.map((_, i) => ({
        length: 14 + i * 4,
        mobility: Math.max(0.55, 0.9 - i * 0.1),
        delay: Math.min(0.95, 0.65 + i * 0.1),
        acceleration: 1.1 + i * 0.25,
      })),
      normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -10, angleDefault: 0, angleMax: 10 },
    };
    project.physics.groups = project.physics.groups.filter((g) => g.id !== gid);
    project.physics.groups.push(group);
    physicsGroupId = gid;
  }

  return {
    parameterIds: paramIds,
    physicsGroupId,
    diagnostics: {
      flippedTriangles: worstFlip,
      maxEdgeStretch: worstStretch,
      affectedVertices: totalAffected,
      maxWorldShiftPx: round2(maxShift),
    },
  };
}

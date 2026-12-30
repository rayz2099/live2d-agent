/**
 * A/B 检查点对比三联图（Old | New | Red-Blue Diff）与确定性多参数压力测试网格（纯 TS + WebGL2）。
 */

import { roiToCameraView } from '../core/camera';
import { evaluateProject } from '../core/eval';
import type { EvaluatedScene } from '../core/eval';
import type { Live2dProject } from '../core/model';
import { evaluateClip } from '../core/motion';
import { computeProcrustesNonRigidPct } from '../core/procrustesAudit';
import {
  captureLive2dFrame,
  capturePoseGridSheet,
  computeSceneMetrics,
  type PoseSpec,
  type SceneMetrics,
} from './capture';
import type { CameraView, RGBA, TextureSource } from './gl';

export type StressMode = 'random' | 'extremes' | 'corners';

export interface AbComparisonOptions {
  target?: string;
  roi?: { x: number; y: number; width: number; height: number };
  padding?: number;
  clipId?: string;
  time?: number;
  params?: Record<string, number>;
  width?: number;
  height?: number;
  background?: 'dark' | 'light';
  showMeshOverlay?: boolean;
  showDeformerOverlay?: boolean;
}

export interface AbComparisonResult {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  roi: { x: number; y: number; width: number; height: number };
  metrics: {
    targetMissingInBefore: boolean;
    diffPixelPct: number | null;
    meanPixelDelta: number | null;
    maxPixelDelta: number | null;
    nonRigidBeforePct: number | null;
    nonRigidAfterPct: number | null;
    nonRigidDeltaPct: number | null;
    maxEdgeStretchBefore: number | null;
    maxEdgeStretchAfter: number;
    flippedBefore: number | null;
    flippedAfter: number;
    maxVertexDeltaPx: number;
    meanVertexDeltaPx: number;
  };
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function collectMatchingMeshIds(project: Live2dProject, target?: string): string[] {
  if (!target) return project.meshes.filter((m) => m.visible).map((m) => m.id);
  const direct = project.meshes.filter((m) => m.id === target || m.name === target).map((m) => m.id);
  if (direct.length > 0) return direct;
  const def = project.deformers.find((d) => d.id === target || d.name === target);
  if (def) {
    const owned = new Set<string>([def.id]);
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
  return [];
}

function computeUnionRoi(
  beforeProj: Live2dProject,
  afterProj: Live2dProject,
  beforeScene: EvaluatedScene,
  afterScene: EvaluatedScene,
  opts: AbComparisonOptions,
): { x: number; y: number; width: number; height: number } {
  if (opts.roi) return opts.roi;
  const pad = Math.max(0, opts.padding ?? 48);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (sc: EvaluatedScene, ids: string[]) => {
    for (const mid of ids) {
      const p = sc.meshes[mid]?.positions;
      if (!p) continue;
      for (let i = 0; i + 1 < p.length; i += 2) {
        const x = p[i]!;
        const y = p[i + 1]!;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  };
  expand(beforeScene, collectMatchingMeshIds(beforeProj, opts.target));
  expand(afterScene, collectMatchingMeshIds(afterProj, opts.target));
  if (!Number.isFinite(minX)) {
    return { x: 0, y: 0, width: afterProj.canvas.width, height: afterProj.canvas.height };
  }
  return {
    x: minX - pad,
    y: minY - pad,
    width: Math.max(16, maxX - minX + pad * 2),
    height: Math.max(16, maxY - minY + pad * 2),
  };
}

/** 渲染 Old | New | Red-Blue Diff 三联对比图并计算像素与几何差分指标。 */
export function captureAbComparisonSheet(
  beforeProject: Live2dProject,
  afterProject: Live2dProject,
  textureSource: TextureSource,
  opts: AbComparisonOptions = {},
): AbComparisonResult {
  const cellW = Math.max(160, Math.min(1024, Math.round(opts.width ?? 420)));
  const cellH = Math.max(160, Math.min(1024, Math.round(opts.height ?? 420)));

  const resolvePose = (proj: Live2dProject): Record<string, number> => {
    if (opts.clipId) {
      const clip = proj.clips.find((c) => c.id === opts.clipId || c.name === opts.clipId);
      if (clip) {
        return {
          ...evaluateClip(clip, opts.time ?? 0, { ...proj.restPose }, 1, { roles: proj.parameterRoles }).parameters,
          ...(opts.params ?? {}),
        };
      }
    }
    return { ...proj.restPose, ...(opts.params ?? {}) };
  };

  const beforePose = resolvePose(beforeProject);
  const afterPose = resolvePose(afterProject);
  const beforeRest = evaluateProject(beforeProject, beforeProject.restPose);
  const afterRest = evaluateProject(afterProject, afterProject.restPose);
  const beforeScene = evaluateProject(beforeProject, beforePose);
  const afterScene = evaluateProject(afterProject, afterPose);

  const roi = computeUnionRoi(beforeProject, afterProject, beforeScene, afterScene, opts);
  const cam: CameraView = roiToCameraView(roi, cellW, cellH, 'contain');
  const clear: RGBA = opts.background === 'light' ? [0.95, 0.95, 0.96, 1] : [0.106, 0.106, 0.106, 1];

  const beforeIds = opts.target ? collectMatchingMeshIds(beforeProject, opts.target) : null;
  const afterIds = opts.target ? collectMatchingMeshIds(afterProject, opts.target) : null;
  const targetMissingInBefore = Boolean(beforeIds && beforeIds.length === 0);

  const newCap = captureLive2dFrame(afterProject, textureSource, {
    width: cellW,
    height: cellH,
    params: afterPose,
    camera: cam,
    clear,
    showMeshOverlay: opts.showMeshOverlay,
    showDeformerOverlay: opts.showDeformerOverlay,
    ...(afterIds ? { isolateMeshIds: new Set(afterIds) } : {}),
  });

  const makeNoticeCanvas = (msg: string): HTMLCanvasElement => {
    const c = document.createElement('canvas');
    c.width = cellW;
    c.height = cellH;
    const cctx = c.getContext('2d')!;
    cctx.fillStyle = opts.background === 'light' ? '#f3f4f6' : '#1b1b1b';
    cctx.fillRect(0, 0, cellW, cellH);
    cctx.fillStyle = '#a1a1aa';
    cctx.font = '12px monospace';
    cctx.fillText(msg, 12, Math.round(cellH * 0.5));
    return c;
  };

  let oldCanvas: HTMLCanvasElement;
  let oldMetrics: SceneMetrics | null = null;
  let diffCanvas: HTMLCanvasElement;
  let diffPixelPct: number | null = null;
  let meanPixelDelta: number | null = null;
  let maxPixelDelta: number | null = null;

  if (targetMissingInBefore) {
    // 旧检查点不存在该目标时严禁渲染完整旧工程充数，显式置空并抑制像素 Diff。
    oldCanvas = makeNoticeCanvas('TARGET MISSING IN OLD');
    diffCanvas = makeNoticeCanvas('DIFF N/A (no old target)');
  } else {
    const oldCap = captureLive2dFrame(beforeProject, textureSource, {
      width: cellW,
      height: cellH,
      params: beforePose,
      camera: cam,
      clear,
      showMeshOverlay: opts.showMeshOverlay,
      showDeformerOverlay: opts.showDeformerOverlay,
      ...(beforeIds ? { isolateMeshIds: new Set(beforeIds) } : {}),
    });
    oldCanvas = oldCap.canvas;
    oldMetrics = oldCap.metrics;

    // 生成红蓝差异热力图：红=新增/变亮，蓝=消失/变暗，底图弱化为灰度保留空间参照。
    const oldCtx = oldCap.canvas.getContext('2d')!;
    const newCtx = newCap.canvas.getContext('2d')!;
    const oldData = oldCtx.getImageData(0, 0, cellW, cellH).data;
    const newData = newCtx.getImageData(0, 0, cellW, cellH).data;
    diffCanvas = document.createElement('canvas');
    diffCanvas.width = cellW;
    diffCanvas.height = cellH;
    const diffCtx = diffCanvas.getContext('2d')!;
    const diffImg = diffCtx.createImageData(cellW, cellH);
    const outPx = diffImg.data;

    let diffPixels = 0;
    let deltaSum = 0;
    let maxD = 0;
    const totalPx = cellW * cellH;
    for (let i = 0; i < oldData.length; i += 4) {
      const dr = newData[i]! - oldData[i]!;
      const dg = newData[i + 1]! - oldData[i + 1]!;
      const db = newData[i + 2]! - oldData[i + 2]!;
      const da = newData[i + 3]! - oldData[i + 3]!;
      const mag = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db), Math.abs(da));
      deltaSum += mag;
      if (mag > maxD) maxD = mag;
      if (mag > 6) diffPixels++;
      const lum = (newData[i]! * 0.299 + newData[i + 1]! * 0.587 + newData[i + 2]! * 0.114) * 0.28;
      const gain = Math.min(255, mag * 3.5);
      const signed = (dr + dg + db) / 3 + da * 0.5;
      if (mag <= 6) {
        outPx[i] = lum;
        outPx[i + 1] = lum;
        outPx[i + 2] = lum;
      } else if (signed >= 0) {
        outPx[i] = Math.min(255, lum + gain);
        outPx[i + 1] = lum * 0.35;
        outPx[i + 2] = lum * 0.35;
      } else {
        outPx[i] = lum * 0.35;
        outPx[i + 1] = lum * 0.45;
        outPx[i + 2] = Math.min(255, lum + gain);
      }
      outPx[i + 3] = 255;
    }
    diffCtx.putImageData(diffImg, 0, 0);
    diffPixelPct = round2((diffPixels / Math.max(1, totalPx)) * 100);
    meanPixelDelta = round2(deltaSum / Math.max(1, totalPx));
    maxPixelDelta = Math.round(maxD);
  }

  const sheet = document.createElement('canvas');
  sheet.width = cellW * 3;
  sheet.height = cellH;
  const ctx = sheet.getContext('2d')!;
  ctx.drawImage(oldCanvas, 0, 0);
  ctx.drawImage(newCap.canvas, cellW, 0);
  ctx.drawImage(diffCanvas, cellW * 2, 0);

  const labels = ['OLD', 'NEW', 'DIFF (Red:+ / Blue:-)'];
  for (let i = 0; i < 3; i++) {
    const ox = i * cellW;
    ctx.strokeStyle = '#52525b';
    ctx.lineWidth = 1;
    ctx.strokeRect(ox + 0.5, 0.5, cellW - 1, cellH - 1);
    ctx.fillStyle = 'rgba(0,0,0,0.7)';
    ctx.fillRect(ox + 6, 6, Math.min(cellW - 12, 196), 20);
    ctx.fillStyle = '#f4f4f5';
    ctx.font = '11px monospace';
    ctx.fillText(labels[i]!, ox + 12, 20);
  }

  // 计算几何顶点差分与可选目标去刚体曲率差值。
  let maxVertexDeltaPx = 0;
  let vDeltaSum = 0;
  let vDeltaCount = 0;
  const matchIds = collectMatchingMeshIds(afterProject, opts.target);
  for (const mid of matchIds) {
    const bPos = beforeScene.meshes[mid]?.positions;
    const aPos = afterScene.meshes[mid]?.positions;
    if (!bPos || !aPos || bPos.length !== aPos.length) continue;
    for (let v = 0; v + 1 < aPos.length; v += 2) {
      const d = Math.hypot(aPos[v]! - bPos[v]!, aPos[v + 1]! - bPos[v + 1]!);
      if (d > maxVertexDeltaPx) maxVertexDeltaPx = d;
      vDeltaSum += d;
      vDeltaCount++;
    }
  }
  const primaryId = opts.target ? matchIds[0] : undefined;
  const nrBefore = primaryId && beforeRest.meshes[primaryId] && beforeScene.meshes[primaryId]
    ? computeProcrustesNonRigidPct(beforeRest.meshes[primaryId]!.positions, beforeScene.meshes[primaryId]!.positions)
    : null;
  const nrAfter = primaryId && afterRest.meshes[primaryId] && afterScene.meshes[primaryId]
    ? computeProcrustesNonRigidPct(afterRest.meshes[primaryId]!.positions, afterScene.meshes[primaryId]!.positions)
    : null;

  return {
    canvas: sheet,
    width: sheet.width,
    height: sheet.height,
    roi: {
      x: round2(roi.x),
      y: round2(roi.y),
      width: round2(roi.width),
      height: round2(roi.height),
    },
    metrics: {
      targetMissingInBefore,
      diffPixelPct,
      meanPixelDelta,
      maxPixelDelta,
      nonRigidBeforePct: nrBefore,
      nonRigidAfterPct: nrAfter,
      nonRigidDeltaPct: nrBefore !== null && nrAfter !== null ? round2(nrAfter - nrBefore) : null,
      maxEdgeStretchBefore: oldMetrics ? round2(oldMetrics.maxEdgeStretch) : null,
      maxEdgeStretchAfter: round2(newCap.metrics.maxEdgeStretch),
      flippedBefore: oldMetrics ? oldMetrics.flippedTriangles : null,
      flippedAfter: newCap.metrics.flippedTriangles,
      maxVertexDeltaPx: round2(maxVertexDeltaPx),
      meanVertexDeltaPx: vDeltaCount > 0 ? round2(vDeltaSum / vDeltaCount) : 0,
    },
  };
}

export interface StressPoseCandidate {
  label: string;
  params: Record<string, number>;
  changedParams: Record<string, number>;
  metrics: SceneMetrics;
  severityScore: number;
}

/** 用确定性 Mulberry32 PRNG 采样多参数极限/随机姿态，按翻面/退化/拉伸排序返回最差 9 个。 */
export function generateStressPoses(
  project: Live2dProject,
  opts: { stressMode?: StressMode; parameterIds?: readonly string[]; seed?: number; count?: number } = {},
): {
  stressMode: StressMode;
  seed: number;
  testedCount: number;
  worstPoses: StressPoseCandidate[];
} {
  const stressMode = (opts.stressMode ?? 'random') as string;
  if (stressMode !== 'random' && stressMode !== 'extremes' && stressMode !== 'corners') {
    throw new Error(`stressMode 非法：仅支持 random/extremes/corners（收到 "${stressMode}"）`);
  }
  const seed = opts.seed ?? 42;
  if (typeof seed !== 'number' || !Number.isInteger(seed)) {
    throw new Error(`generateStressPoses.seed 必须是有限整数（收到 ${String(opts.seed)}）`);
  }
  const count = opts.count ?? 24;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 9 || count > 64) {
    throw new Error(`generateStressPoses.count 必须是 9..64 的整数（收到 ${String(opts.count)}）`);
  }
  const rng = mulberry32(seed);

  let activeParams = project.parameters.filter((p) => Math.abs(p.max - p.min) > 1e-4);
  if (opts.parameterIds !== undefined) {
    if (!Array.isArray(opts.parameterIds) || opts.parameterIds.length === 0) {
      throw new Error('generateStressPoses.parameterIds 必须是非空字符串数组');
    }
    const pMap = new Map(project.parameters.map((p) => [p.id, p]));
    const unknown = opts.parameterIds.filter((id) => !pMap.has(id));
    if (unknown.length > 0) {
      throw new Error(`generateStressPoses.parameterIds 包含未知参数：${unknown.join(', ')}`);
    }
    const chosen = [...new Set(opts.parameterIds)].map((id) => pMap.get(id)!);
    const fixed = chosen.filter((p) => Math.abs(p.max - p.min) <= 1e-4).map((p) => p.id);
    if (fixed.length > 0) {
      throw new Error(`generateStressPoses.parameterIds 包含无活动范围的常量参数：${fixed.join(', ')}`);
    }
    activeParams = chosen;
  }
  if (activeParams.length === 0) {
    throw new Error('generateStressPoses 未找到有效可变参数');
  }

  const samples: Record<string, number>[] = [];
  if (stressMode === 'corners') {
    const patterns = count;
    for (let i = 0; i < patterns; i++) {
      const ov: Record<string, number> = {};
      for (let pi = 0; pi < activeParams.length; pi++) {
        const p = activeParams[pi]!;
        const pickMax = i < 2 ? (i === 0 ? pi % 2 === 0 : pi % 2 === 1) : ((i >> (pi % 8)) & 1) === 1 || rng() > 0.5;
        ov[p.id] = pickMax ? p.max : p.min;
      }
      samples.push(ov);
    }
  } else if (stressMode === 'extremes') {
    for (let i = 0; i < count; i++) {
      const ov: Record<string, number> = {};
      for (const p of activeParams) {
        const r = rng();
        ov[p.id] = r < 0.4 ? p.min : r < 0.8 ? p.max : p.default;
      }
      samples.push(ov);
    }
  } else {
    for (let i = 0; i < count; i++) {
      const ov: Record<string, number> = {};
      for (const p of activeParams) {
        const lo = Math.min(p.min, p.max);
        const hi = Math.max(p.min, p.max);
        ov[p.id] = round2(lo + (hi - lo) * rng());
      }
      samples.push(ov);
    }
  }

  const restScene = evaluateProject(project, project.restPose);
  const scored: StressPoseCandidate[] = samples.map((ov, idx) => {
    const full = { ...project.restPose, ...ov };
    const scene = evaluateProject(project, full);
    const metrics = computeSceneMetrics(scene, restScene);
    const severityScore =
      metrics.flippedTriangles * 1000 + metrics.degenerateTriangles * 100 + metrics.maxEdgeStretch * 10;
    return {
      label: `#${idx + 1} (${stressMode})`,
      params: full,
      changedParams: ov,
      metrics,
      severityScore: round2(severityScore),
    };
  });

  scored.sort((a, b) => b.severityScore - a.severityScore);
  return {
    stressMode,
    seed,
    testedCount: scored.length,
    worstPoses: scored.slice(0, 9),
  };
}

/** 渲染确定性多参数压力测试最差 9 姿态的 3×3 检视矩阵。 */
export function captureStressPoseGrid(
  project: Live2dProject,
  textureSource: TextureSource,
  opts: {
    stressMode?: StressMode;
    parameterIds?: readonly string[];
    seed?: number;
    count?: number;
    tileSize?: number;
    showMeshOverlay?: boolean;
    showDeformerOverlay?: boolean;
  } = {},
) {
  const tileSize = opts.tileSize ?? 320;
  if (typeof tileSize !== 'number' || !Number.isInteger(tileSize) || tileSize < 160 || tileSize > 640) {
    throw new Error(`captureStressPoseGrid.tileSize 必须是 160..640 的整数（收到 ${String(opts.tileSize)}）`);
  }
  const stress = generateStressPoses(project, opts);
  const poses: PoseSpec[] = stress.worstPoses.map((p) => ({ label: p.label, params: p.params }));
  const sheet = capturePoseGridSheet(project, textureSource, {
    cellWidth: tileSize,
    cellHeight: tileSize,
    cols: 3,
    poses,
    showMeshOverlay: opts.showMeshOverlay,
    showDeformerOverlay: opts.showDeformerOverlay,
  });
  return {
    ...sheet,
    stressMode: stress.stressMode,
    seed: stress.seed,
    testedCount: stress.testedCount,
    worstPoses: stress.worstPoses.map((p) => ({
      label: p.label,
      severityScore: p.severityScore,
      changedParams: p.changedParams,
      metrics: p.metrics,
    })),
  };
}

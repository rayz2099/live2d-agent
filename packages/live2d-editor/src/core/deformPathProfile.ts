/**
 * DeformPath 自动中轴提取与参数化轮廓塑形（从 curvatureRig.ts 拆分以保持单文件 <= 1000 行）。
 *
 * - extractAutoCenterline：沿悬垂主轴切片求质心，自动生成贴合网格中轴的 DeformPath。
 * - shapeMeshByDeformPathProfile：按 t∈[0,1] 的法向/切向/扭转控制点重塑脊线，支持局部权重与弧长保持。
 */

import {
  bendMeshByDeformPath,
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
import { evaluateProject, worldToParentLocal } from './eval';
import { evalMeshOffsets } from './evalState';
import { upsertBlendShape } from './curvatureSway';
import type { DeformPath, Live2dProject, MeshOffsets } from './model';

export interface DeformPathControlPoint {
  /** 沿脊线的归一化位置 [0, 1]，0 为根部、1 为末梢。 */
  t: number;
  /** 法向偏移像素（正值向右/外侧）。 */
  normalOffset?: number;
  /** 切向偏移像素（正值沿脊线向末梢）。 */
  tangentOffset?: number;
  /** 局部扭转角度（度，围绕控制点旋转法向宽度）。 */
  twist?: number;
}

export interface DeformPathShapeSpec {
  controls: readonly DeformPathControlPoint[];
  targetParams?: Record<string, number>;
  referencePose?: Record<string, number>;
  blendShapeParam?: string;
  blendShapeKey?: number;
  pinRoot?: boolean;
  preserveLength?: boolean;
  falloffWidth?: number;
  /** 可选：乘以该网格的局部顶点权重组（如测地权重图），实现单网格多分支独立塑形。 */
  weightMapName?: string;
}

function interpolateControl(
  controls: readonly DeformPathControlPoint[],
  t: number,
): { normal: number; tangent: number; twist: number } {
  if (controls.length === 0) return { normal: 0, tangent: 0, twist: 0 };
  const sorted = [...controls].sort((a, b) => a.t - b.t);
  if (t <= sorted[0]!.t) {
    return {
      normal: sorted[0]!.normalOffset ?? 0,
      tangent: sorted[0]!.tangentOffset ?? 0,
      twist: sorted[0]!.twist ?? 0,
    };
  }
  const last = sorted[sorted.length - 1]!;
  if (t >= last.t) {
    return {
      normal: last.normalOffset ?? 0,
      tangent: last.tangentOffset ?? 0,
      twist: last.twist ?? 0,
    };
  }
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (t < a.t || t > b.t) continue;
    const span = Math.max(1e-6, b.t - a.t);
    const u = clamp((t - a.t) / span, 0, 1);
    // Smoothstep 插值避免控制点折角，自然衔接发腹弧度与末梢回弹。
    const s = u * u * (3 - 2 * u);
    return {
      normal: (a.normalOffset ?? 0) + ((b.normalOffset ?? 0) - (a.normalOffset ?? 0)) * s,
      tangent: (a.tangentOffset ?? 0) + ((b.tangentOffset ?? 0) - (a.tangentOffset ?? 0)) * s,
      twist: (a.twist ?? 0) + ((b.twist ?? 0) - (a.twist ?? 0)) * s,
    };
  }
  return { normal: 0, tangent: 0, twist: 0 };
}

/** 沿网格主轴切片提取精确中轴折线，自动创建并绑定 DeformPath。 */
export function extractAutoCenterline(
  project: Live2dProject,
  meshId: string,
  opts?: {
    controlPointCount?: number;
    axisAngleDeg?: number;
    pathId?: string;
    width?: number;
    hardness?: number;
  },
): { path: DeformPath; worldPoints: [number, number][]; axisAngleDeg: number; span: number } {
  const mesh = project.meshes.find((m) => m.id === meshId);
  if (!mesh || !mesh.geometry || mesh.geometry.indices.length < 3) {
    throw new Error(`extractAutoCenterline 未找到有效网格：${meshId}`);
  }
  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const pos = rest.meshes[meshId]?.positions;
  if (!pos || pos.length < 6) throw new Error(`网格 ${meshId} 缺少有效世界顶点`);

  const count = Math.max(2, Math.min(16, Math.round(opts?.controlPointCount ?? 6)));
  const axisDeg = opts?.axisAngleDeg ?? inferSuspensionAxisDeg(pos);
  const rad = (axisDeg * Math.PI) / 180;
  const ax = Math.sin(rad);
  const ay = Math.cos(rad);
  const nx = Math.cos(rad);
  const ny = -Math.sin(rad);

  const vCount = Math.floor(pos.length / 2);
  let minS = Infinity;
  let maxS = -Infinity;
  const samples: Array<{ s: number; t: number; x: number; y: number }> = [];
  for (let i = 0; i < vCount; i++) {
    const x = pos[i * 2]!;
    const y = pos[i * 2 + 1]!;
    const s = x * ax + y * ay;
    const t = x * nx + y * ny;
    if (s < minS) minS = s;
    if (s > maxS) maxS = s;
    samples.push({ s, t, x, y });
  }
  const len = Math.max(1, maxS - minS);
  const bounds = measureWorldBounds(pos);

  const worldPoints: [number, number][] = [];
  let lastT = samples.reduce((acc, p) => acc + p.t, 0) / Math.max(1, samples.length);
  for (let k = 0; k < count; k++) {
    const frac = k / (count - 1);
    const targetS = minS + len * frac;
    const halfBand = len / Math.max(2, (count - 1) * 1.15);
    let sumX = 0;
    let sumY = 0;
    let sumT = 0;
    let hit = 0;
    for (const pt of samples) {
      if (Math.abs(pt.s - targetS) <= halfBand) {
        sumX += pt.x;
        sumY += pt.y;
        sumT += pt.t;
        hit++;
      }
    }
    if (hit > 0) {
      lastT = sumT / hit;
      worldPoints.push([sumX / hit, sumY / hit]);
    } else {
      worldPoints.push([targetS * ax + lastT * nx, targetS * ay + lastT * ny]);
    }
  }

  const width = opts?.width ?? Math.max(24, bounds.span * 0.48);
  const path = bindDeformPathPoints(project, meshId, worldPoints, {
    id: opts?.pathId,
    width,
    hardness: opts?.hardness ?? 40,
    closed: false,
  });
  return {
    path,
    worldPoints: worldPoints.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100]),
    axisAngleDeg: Math.round(axisDeg * 10) / 10,
    span: Math.round(bounds.span * 10) / 10,
  };
}

/**
 * 按参数化轮廓控制点（t, normalOffset, tangentOffset, twist）重塑 DeformPath 绑定网格。
 * 当指定 weightMapName 时，形变增量按测地权重图调制，避免误动相邻发束。
 */
export function shapeMeshByDeformPathProfile(
  project: Live2dProject,
  pathId: string,
  spec: DeformPathShapeSpec,
): CurvatureDiagnostics {
  if (!spec.controls || spec.controls.length === 0) {
    throw new Error('deform_path_shape 至少需要 1 个 controls 控制点');
  }
  const path = project.authoring.paths.find((p) => p.id === pathId);
  if (!path) throw new Error(`未找到 DeformPath: ${pathId}`);
  const mesh = project.meshes.find((m) => m.id === path.mesh);
  if (!mesh || !mesh.geometry) throw new Error(`未找到路径所属网格: ${path.mesh}`);

  const refPose = spec.referencePose ?? project.restPose;
  const origCtrl = evaluateDeformPathWorld(project, path, refPose);
  if (origCtrl.length < 2) throw new Error(`DeformPath ${pathId} 控制点不足`);

  // 基于相邻切向构建每个控制点的局部正交标架，按 t∈[0,1] 施加法向/切向偏移。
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
    const t = origCtrl.length > 1 ? i / (origCtrl.length - 1) : 0;
    const ctrl = interpolateControl(spec.controls, t);
    const pinScale = spec.pinRoot === false ? 1 : t === 0 ? 0 : 1;
    return [
      pt[0] + (nx * ctrl.normal + tx * ctrl.tangent) * pinScale,
      pt[1] + (ny * ctrl.normal + ty * ctrl.tangent) * pinScale,
    ];
  });

  // 弧长保持：按原折线总长度约束变形后的各段，避免大偏移把发束拉长成橡皮筋。
  if (spec.preserveLength !== false && tgtCtrl.length >= 2) {
    const origSegLens: number[] = [];
    for (let i = 1; i < origCtrl.length; i++) {
      origSegLens.push(Math.hypot(origCtrl[i]![0] - origCtrl[i - 1]![0], origCtrl[i]![1] - origCtrl[i - 1]![1]));
    }
    for (let i = 1; i < tgtCtrl.length; i++) {
      const targetLen = origSegLens[i - 1]!;
      if (targetLen < 1e-4) continue;
      const dx = tgtCtrl[i]![0] - tgtCtrl[i - 1]![0];
      const dy = tgtCtrl[i]![1] - tgtCtrl[i - 1]![1];
      const curLen = Math.hypot(dx, dy);
      if (curLen > targetLen * 1.02) {
        const s = targetLen / curLen;
        tgtCtrl[i] = [tgtCtrl[i - 1]![0] + dx * s, tgtCtrl[i - 1]![1] + dy * s];
      }
    }
  }

  let weights: number[] | null = null;
  if (spec.weightMapName) {
    const group = project.authoring.vertexGroups.find((g) => g.mesh === mesh.id && g.name === spec.weightMapName);
    if (!group) throw new Error(`网格 ${mesh.id} 未找到权重组 "${spec.weightMapName}"`);
    weights = group.weights;
  }

  const hasTwist = spec.controls.some((c) => Math.abs(c.twist ?? 0) > 1e-4);
  if (!weights && !hasTwist) {
    return bendMeshByDeformPath(project, pathId, tgtCtrl, {
      targetParams: spec.targetParams,
      referencePose: refPose,
      blendShapeParam: spec.blendShapeParam,
      blendShapeKey: spec.blendShapeKey,
      pinRoot: spec.pinRoot,
      falloffWidth: spec.falloffWidth,
    });
  }

  // 带权重调制或扭转时，先在克隆网格上求值弯后世界增量，再乘以局部权重写回目标关键形。
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const baseLen = mesh.geometry.positions.length;
  const vCount = Math.floor(baseLen / 2);
  const beforeScene = evaluateProject(project, refPose, { skipGlues: true, bypassCache: true });
  const beforeWorld = beforeScene.meshes[mesh.id]!.positions.slice();
  const prevOffsets = clonePlain(mesh.offsets);
  const prevShapes = clonePlain(mesh.shapes);
  const defPose = defaultPoseOf(project);
  const baseOffsDefaults = evalMeshOffsets(prevOffsets, baseLen, defPose, paramMap);
  const origDeltas = evalMeshOffsets(prevOffsets, baseLen, refPose, paramMap);

  // 临时写入未加权弯曲结果以采样目标局部偏移。
  const tempKey = spec.blendShapeParam ? { blendShapeParam: '__TmpShape__', blendShapeKey: 1 } : { targetParams: spec.targetParams };
  const tmpProject = clonePlain(project);
  bendMeshByDeformPath(tmpProject, pathId, tgtCtrl, {
    ...tempKey,
    referencePose: refPose,
    pinRoot: spec.pinRoot,
    falloffWidth: spec.falloffWidth,
  });
  const tmpEvalPose = spec.blendShapeParam ? { ...refPose, __TmpShape__: 1 } : { ...refPose, ...(spec.targetParams ?? {}) };
  const afterScene = evaluateProject(tmpProject, tmpEvalPose, { skipGlues: true, bypassCache: true });
  const afterWorld = afterScene.meshes[mesh.id]!.positions;

  const finalWorld = new Array<number>(baseLen);
  for (let v = 0; v < vCount; v++) {
    const w = weights ? clamp(weights[v] ?? 0, 0, 1) : 1;
    let nx = beforeWorld[v * 2]! + (afterWorld[v * 2]! - beforeWorld[v * 2]!) * w;
    let ny = beforeWorld[v * 2 + 1]! + (afterWorld[v * 2 + 1]! - beforeWorld[v * 2 + 1]!) * w;
    if (hasTwist && w > 1e-4) {
      // 按最近脊线控制点施加绕控制点的微幅平面扭转模拟丝绸/长卷发翻卷。
      let bestI = 0;
      let bestD2 = Infinity;
      for (let ci = 0; ci < tgtCtrl.length; ci++) {
        const dx = nx - tgtCtrl[ci]![0];
        const dy = ny - tgtCtrl[ci]![1];
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestI = ci;
        }
      }
      const tNorm = tgtCtrl.length > 1 ? bestI / (tgtCtrl.length - 1) : 0;
      const deg = interpolateControl(spec.controls, tNorm).twist * w;
      if (Math.abs(deg) > 1e-4) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const cx = tgtCtrl[bestI]![0];
        const cy = tgtCtrl[bestI]![1];
        const rx = nx - cx;
        const ry = ny - cy;
        nx = cx + rx * c - ry * s;
        ny = cy + rx * s + ry * c;
      }
    }
    finalWorld[v * 2] = nx;
    finalWorld[v * 2 + 1] = ny;
  }

  const refLocal = new Array<number>(baseLen);
  const newLocal = new Array<number>(baseLen);
  for (let v = 0; v < vCount; v++) {
    const [rlx, rly] = worldToParentLocal(project, beforeScene, mesh.parent, beforeWorld[v * 2]!, beforeWorld[v * 2 + 1]!);
    const [nlx, nly] = worldToParentLocal(project, beforeScene, mesh.parent, finalWorld[v * 2]!, finalWorld[v * 2 + 1]!);
    refLocal[v * 2] = rlx;
    refLocal[v * 2 + 1] = rly;
    newLocal[v * 2] = nlx;
    newLocal[v * 2 + 1] = nly;
  }

  if (spec.blendShapeParam) {
    const shapeDeltas = baseOffsDefaults.map((bo, idx) => bo + (newLocal[idx]! - refLocal[idx]!));
    mesh.shapes = prevShapes;
    upsertBlendShape(project, 'mesh', mesh.id, spec.blendShapeParam, spec.blendShapeKey ?? 1, { deltas: shapeDeltas });
  } else {
    mesh.offsets = prevOffsets;
    const deltas = origDeltas.map((od, idx) => od + (newLocal[idx]! - refLocal[idx]!));
    if (!mesh.offsets) mesh.offsets = { axes: [], cells: [{ coordinate: [], form: { deltas: new Array<number>(baseLen).fill(0) } }] };
    const cell = ensureGridCell<MeshOffsets>(
      project,
      mesh.offsets,
      spec.targetParams ?? {},
      (f) => ({ deltas: [...f.deltas] }),
      { deltas: new Array<number>(baseLen).fill(0) },
      `ArtMesh ${mesh.id}`,
    );
    cell.form.deltas = deltas;
  }

  let maxShift = 0;
  let affected = 0;
  for (let v = 0; v < vCount; v++) {
    const sh = Math.hypot(finalWorld[v * 2]! - beforeWorld[v * 2]!, finalWorld[v * 2 + 1]! - beforeWorld[v * 2 + 1]!);
    if (sh > 0.05) affected++;
    if (sh > maxShift) maxShift = sh;
  }
  const check = evalFlipAndStretch(beforeWorld, finalWorld, mesh.geometry.indices);
  return {
    flippedTriangles: check.flippedTriangles,
    maxEdgeStretch: check.maxEdgeStretch,
    affectedVertices: affected,
    maxWorldShiftPx: Math.round(maxShift * 100) / 100,
  };
}

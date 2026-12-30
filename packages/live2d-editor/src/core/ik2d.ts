/**
 * 2D 双骨解析 IK 求解、关键形写入与时间线烘焙引擎。
 *
 * 严格遵循 rotation.ts 的帧合成语义（parent.flipY 与 scale < 0 补转 180°，局部角度 Δθ 等同世界 Δθ）：
 * - 求解阶段在世界空间使用余弦定理计算大臂/小臂解析角，并可选锁定末端世界朝向（keepEndWorldAngle）；
 * - 每次求解后均经由临时克隆的 evaluateProject FK 前向校验，回报精确 residualPx 与 reached；
 * - 关键形写入严格要求 targetParams 与 blendShapeParam 二选一，禁止静默覆盖 Rest 单元。
 */

import { clonePlain, defaultPoseOf } from './curvatureRig';
import { upsertBlendShape } from './curvatureSway';
import { evaluateProject, parentLocalToWorld } from './eval';
import { evalPivotGrid } from './evalState';
import { applyBlendBindings, normalizeParameterValue } from './keyform';
import type { Curve, CurveSegment, Live2dProject, Pivot, RotationDeformer } from './model';

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;
const MAX_BAKE_FPS = 60;
const MAX_BAKE_SAMPLES = 1800;

export type IkBendDirection = 'auto' | 'cw' | 'ccw';

export interface IkLimits {
  rootMinDeg?: number;
  rootMaxDeg?: number;
  midMinDeg?: number;
  midMaxDeg?: number;
  endMinDeg?: number;
  endMaxDeg?: number;
}

export interface SolveTwoBoneIkSpec {
  rootId: string;
  midId: string;
  endId?: string;
  /** 若未提供第三段 RotationDeformer endId，可使用 mid 局部末端偏移坐标 [x, y]。 */
  endLocal?: [number, number];
  target: [number, number];
  bendDirection?: IkBendDirection;
  limits?: IkLimits;
  keepEndWorldAngle?: boolean;
  pose?: Record<string, number>;
}

export interface TwoBoneIkSolution {
  rootId: string;
  midId: string;
  endId: string | null;
  targetWorld: [number, number];
  achievedWorld: [number, number];
  lengths: [number, number];
  distanceToTarget: number;
  reached: boolean;
  residualPx: number;
  bendSign: 1 | -1;
  flipParity: { rootFlipX: boolean; rootFlipY: boolean; midFlipX: boolean; midFlipY: boolean; rootScale: number };
  baseAngles: { root: number; mid: number; end: number | null };
  solvedAngles: { root: number; mid: number; end: number | null };
  deltasDeg: { root: number; mid: number; end: number | null };
  clampedByLimits: boolean;
  warnings: string[];
}

export interface ApplyTwoBoneIkSpec extends SolveTwoBoneIkSpec {
  targetParams?: Record<string, number>;
  blendShapeParam?: string;
  blendShapeKey?: number;
}

export interface BakeTwoBoneIkSpec {
  clipId: string;
  rootId: string;
  midId: string;
  endId?: string;
  endLocal?: [number, number];
  keyframes: Array<{ time: number; x: number; y: number }>;
  bendDirection?: IkBendDirection;
  limits?: IkLimits;
  keepEndWorldAngle?: boolean;
  rootParam?: string;
  midParam?: string;
  endParam?: string;
  fps?: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 将角度差折叠到 (-180, 180] 以避免 ±180° 接缝跳变。 */
function normalizeDeltaDeg(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d <= -180) d += 360;
  return d;
}

function requireRotation(project: Live2dProject, id: string, role: string): RotationDeformer {
  const d = project.deformers.find((x): x is RotationDeformer => x.id === id && x.kind === 'rotation');
  if (!d) throw new Error(`IK ${role} 未找到 RotationDeformer: ${id}`);
  return d;
}

function isDescendantDeformer(project: Live2dProject, childId: string, ancestorId: string): boolean {
  const map = new Map(project.deformers.map((d) => [d.id, d]));
  let cur = map.get(childId)?.parent ?? null;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    if (cur === ancestorId) return true;
    seen.add(cur);
    cur = map.get(cur)?.parent ?? null;
  }
  return false;
}

function applyOptionalLimit(val: number, min: number | undefined, max: number | undefined): { value: number; clamped: boolean } {
  let out = val;
  let clamped = false;
  if (min !== undefined) {
    if (!Number.isFinite(min)) throw new Error('IK 角度下限必须是有限数字');
    if (out < min) {
      out = min;
      clamped = true;
    }
  }
  if (max !== undefined) {
    if (!Number.isFinite(max)) throw new Error('IK 角度上限必须是有限数字');
    if (out > max) {
      out = max;
      clamped = true;
    }
  }
  if (min !== undefined && max !== undefined && min > max) {
    throw new Error(`IK 角度限制无效: min (${min}) > max (${max})`);
  }
  return { value: out, clamped };
}

function resolveEndWorld(
  project: Live2dProject,
  scene: ReturnType<typeof evaluateProject>,
  mid: RotationDeformer,
  end: RotationDeformer | null,
  endLocal: [number, number] | undefined,
): [number, number] {
  if (end) {
    const wp = scene.deformers[end.id]?.worldPivot;
    if (!wp) throw new Error(`IK 末端 ${end.id} 缺少 worldPivot`);
    return wp;
  }
  if (!endLocal || !Number.isFinite(endLocal[0]) || !Number.isFinite(endLocal[1])) {
    throw new Error('IK 需要提供 endId（RotationDeformer）或有限坐标 endLocal: [x, y]');
  }
  return parentLocalToWorld(project, scene, mid.id, endLocal[0], endLocal[1]);
}

function buildTempFkProject(
  project: Live2dProject,
  basePose: Record<string, number>,
  root: RotationDeformer,
  mid: RotationDeformer,
  end: RotationDeformer | null,
  rootAngle: number,
  midAngle: number,
  endAngle: number | null,
): Live2dProject {
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const clone = clonePlain(project);
  // 用当前 basePose 求值出的真实 pivot 作为临时静态姿态，确保多轴/BlendShape 场景下验证一致。
  const freeze = (src: RotationDeformer, targetAngle: number) => {
    const dst = clone.deformers.find((d): d is RotationDeformer => d.id === src.id && d.kind === 'rotation')!;
    const p: Pivot = evalPivotGrid(src.pivot, basePose, paramMap);
    p.angle = targetAngle;
    dst.pivot = { axes: [], cells: [{ coordinate: [], form: p }] };
    dst.shapes = [];
  };
  freeze(root, rootAngle);
  freeze(mid, midAngle);
  if (end && endAngle !== null) freeze(end, endAngle);
  return clone;
}

/** 求解 2D 双骨解析 IK 并使用临时克隆 FK 校验末端残差。 */
export function solveTwoBoneIk2d(project: Live2dProject, spec: SolveTwoBoneIkSpec): TwoBoneIkSolution {
  if (!Array.isArray(spec.target) || spec.target.length !== 2 || !Number.isFinite(spec.target[0]) || !Number.isFinite(spec.target[1])) {
    throw new Error('IK target 必须是有限坐标 [x, y]');
  }
  const root = requireRotation(project, spec.rootId, 'root');
  const mid = requireRotation(project, spec.midId, 'mid');
  if (root.id === mid.id) throw new Error('IK rootId 与 midId 不能相同');
  if (!isDescendantDeformer(project, mid.id, root.id)) {
    throw new Error(`IK mid "${mid.id}" 必须是 root "${root.id}" 的后代变形器`);
  }
  const end = spec.endId ? requireRotation(project, spec.endId, 'end') : null;
  if (end && !isDescendantDeformer(project, end.id, mid.id)) {
    throw new Error(`IK end "${end.id}" 必须是 mid "${mid.id}" 的后代变形器`);
  }
  const hasEndLimit = spec.limits?.endMinDeg !== undefined || spec.limits?.endMaxDeg !== undefined;
  if (hasEndLimit && (!spec.keepEndWorldAngle || !end)) {
    throw new Error('IK limits.endMinDeg/endMaxDeg 仅在同时提供 endId 且 keepEndWorldAngle=true 时生效');
  }

  const basePose = spec.pose ? { ...project.restPose, ...spec.pose } : { ...project.restPose };
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const scene = evaluateProject(project, basePose, { skipGlues: true, bypassCache: true });
  const p0 = scene.deformers[root.id]?.worldPivot;
  const p1 = scene.deformers[mid.id]?.worldPivot;
  if (!p0 || !p1) throw new Error('IK 关节缺少有效 worldPivot');
  const p2 = resolveEndWorld(project, scene, mid, end, spec.endLocal);

  const l1 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
  const l2 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  if (l1 < 1e-4 || l2 < 1e-4) {
    throw new Error(`IK 骨长过短（L1=${l1.toFixed(4)}, L2=${l2.toFixed(4)}），无法求解`);
  }

  const tx = spec.target[0];
  const ty = spec.target[1];
  const dist = Math.hypot(tx - p0[0], ty - p0[1]);
  const minReach = Math.abs(l1 - l2);
  const maxReach = l1 + l2;
  const reached = dist >= minReach - 1e-3 && dist <= maxReach + 1e-3;
  const clampedDist = clamp(dist, minReach + 1e-4, maxReach - 1e-4);

  const baseDir = dist > 1e-6 ? Math.atan2(ty - p0[1], tx - p0[0]) : Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
  const cosAlpha = clamp((l1 * l1 + clampedDist * clampedDist - l2 * l2) / (2 * l1 * clampedDist), -1, 1);
  const alpha = Math.acos(cosAlpha);

  const bendDir = spec.bendDirection ?? 'auto';
  let bendSign: 1 | -1;
  if (bendDir === 'ccw') bendSign = 1;
  else if (bendDir === 'cw') bendSign = -1;
  else {
    const cross = (p1[0] - p0[0]) * (p2[1] - p1[1]) - (p1[1] - p0[1]) * (p2[0] - p1[0]);
    bendSign = cross >= 0 ? -1 : 1;
  }

  const baseRootPivot = evalPivotGrid(root.pivot, basePose, paramMap);
  const baseMidPivot = evalPivotGrid(mid.pivot, basePose, paramMap);
  const baseEndPivot = end ? evalPivotGrid(end.pivot, basePose, paramMap) : null;

  const curP1Dir = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
  const desiredP1Dir = baseDir + bendSign * alpha;
  const rawDeltaRoot = normalizeDeltaDeg((desiredP1Dir - curP1Dir) * RAD_TO_DEG);
  const limRoot = applyOptionalLimit(baseRootPivot.angle + rawDeltaRoot, spec.limits?.rootMinDeg, spec.limits?.rootMaxDeg);
  const solvedRootAngle = limRoot.value;
  const appliedDeltaRoot = solvedRootAngle - baseRootPivot.angle;

  // 若 root 受角度限位截断，重新按实际 p1 位置朝目标解算 mid，尽可能减小残差。
  const rootDeltaRad = appliedDeltaRoot * DEG_TO_RAD;
  const cosR = Math.cos(rootDeltaRad);
  const sinR = Math.sin(rootDeltaRad);
  const r1x = p1[0] - p0[0];
  const r1y = p1[1] - p0[1];
  const newP1x = p0[0] + r1x * cosR - r1y * sinR;
  const newP1y = p0[1] + r1x * sinR + r1y * cosR;
  const curP2DirAfterRoot = Math.atan2(p2[1] - p1[1], p2[0] - p1[0]) + rootDeltaRad;
  const desiredP2Dir = Math.atan2(ty - newP1y, tx - newP1x);
  const rawDeltaMid = normalizeDeltaDeg((desiredP2Dir - curP2DirAfterRoot) * RAD_TO_DEG);
  const limMid = applyOptionalLimit(baseMidPivot.angle + rawDeltaMid, spec.limits?.midMinDeg, spec.limits?.midMaxDeg);
  const solvedMidAngle = limMid.value;
  const appliedDeltaMid = solvedMidAngle - baseMidPivot.angle;

  let solvedEndAngle: number | null = baseEndPivot ? baseEndPivot.angle : null;
  let appliedDeltaEnd: number | null = baseEndPivot ? 0 : null;
  let endClamped = false;
  if (end && baseEndPivot) {
    if (spec.keepEndWorldAngle) {
      const targetEnd = baseEndPivot.angle - appliedDeltaRoot - appliedDeltaMid;
      const limEnd = applyOptionalLimit(targetEnd, spec.limits?.endMinDeg, spec.limits?.endMaxDeg);
      solvedEndAngle = limEnd.value;
      endClamped = limEnd.clamped;
    }
    appliedDeltaEnd = solvedEndAngle! - baseEndPivot.angle;
  }

  const fkProj = buildTempFkProject(project, basePose, root, mid, end, solvedRootAngle, solvedMidAngle, solvedEndAngle);
  const fkScene = evaluateProject(fkProj, basePose, { skipGlues: true, bypassCache: true });
  const achievedWorld = resolveEndWorld(fkProj, fkScene, mid, end, spec.endLocal);
  const residualPx = Math.hypot(achievedWorld[0] - tx, achievedWorld[1] - ty);
  const warnings: string[] = [];
  if (!reached) warnings.push(`目标距根部 ${dist.toFixed(1)}px 超出可达环带 [${minReach.toFixed(1)}, ${maxReach.toFixed(1)}]px`);
  if (limRoot.clamped || limMid.clamped || endClamped) warnings.push('IK 角度已被关节 limits 截断');
  if (reached && !limRoot.clamped && !limMid.clamped && residualPx > 1) {
    warnings.push(`FK 复核残差为 ${residualPx.toFixed(2)}px（可能存在中间非刚性 Warp 或 BlendShape 干扰）`);
  }

  return {
    rootId: root.id,
    midId: mid.id,
    endId: end?.id ?? null,
    targetWorld: [tx, ty],
    achievedWorld: [achievedWorld[0], achievedWorld[1]],
    lengths: [Math.round(l1 * 1000) / 1000, Math.round(l2 * 1000) / 1000],
    distanceToTarget: Math.round(dist * 1000) / 1000,
    reached,
    residualPx: Math.round(residualPx * 10000) / 10000,
    bendSign,
    flipParity: {
      rootFlipX: root.flipX,
      rootFlipY: root.flipY,
      midFlipX: mid.flipX,
      midFlipY: mid.flipY,
      rootScale: scene.deformers[root.id]!.scale,
    },
    baseAngles: { root: baseRootPivot.angle, mid: baseMidPivot.angle, end: baseEndPivot?.angle ?? null },
    solvedAngles: { root: solvedRootAngle, mid: solvedMidAngle, end: solvedEndAngle },
    deltasDeg: { root: appliedDeltaRoot, mid: appliedDeltaMid, end: appliedDeltaEnd },
    clampedByLimits: limRoot.clamped || limMid.clamped || endClamped,
    warnings,
  };
}

function writeExactPivotAngleCell(
  project: Live2dProject,
  rot: RotationDeformer,
  targetParams: Record<string, number>,
  angle: number,
  basePose: Record<string, number>,
): void {
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  if (!rot.pivot || rot.pivot.axes.length === 0) {
    throw new Error(`RotationDeformer "${rot.id}" 未绑定任何参数轴，禁止覆盖静态 Rest pivot`);
  }
  const bound = new Set(rot.pivot.axes.map((a) => a.parameter));
  const matchedKeys = Object.keys(targetParams).filter((k) => bound.has(k));
  if (matchedKeys.length === 0) {
    throw new Error(
      `RotationDeformer "${rot.id}" 未命中任何 targetParams 参数（其绑定轴: ${[...bound].join(', ')}）`,
    );
  }
  const coord: number[] = [];
  for (const ax of rot.pivot.axes) {
    const val = matchedKeys.includes(ax.parameter)
      ? targetParams[ax.parameter]!
      : (basePose[ax.parameter] ?? paramMap.get(ax.parameter)?.default ?? 0);
    const exactIdx = ax.keys.findIndex((k) => Math.abs(k - val) <= 1e-3);
    if (exactIdx < 0) {
      throw new Error(`RotationDeformer "${rot.id}" 参数 "${ax.parameter}" 不存在关键点 ${val}（现有: [${ax.keys.join(', ')}]）`);
    }
    coord.push(exactIdx);
  }
  const hit = rot.pivot.cells.find((c) => c.coordinate.length === coord.length && c.coordinate.every((v, i) => v === coord[i]));
  if (hit) {
    hit.form.angle = angle;
    return;
  }
  const basePivot = evalPivotGrid(rot.pivot, basePose, paramMap);
  rot.pivot.cells.push({ coordinate: coord, form: { ...basePivot, angle } });
}

/**
 * 求解 2D 双骨 IK 并写入目标 KeyGrid 或 BlendShape 槽位。
 * 必须且只能指定 targetParams 与 blendShapeParam 其中之一，防止静默覆写静止姿态。
 */
export function applyTwoBoneIkToKeyform(
  project: Live2dProject,
  spec: ApplyTwoBoneIkSpec,
): { solution: TwoBoneIkSolution; targetMode: 'keygrid' | 'blendshape'; writtenDeformers: string[] } {
  const hasGrid = spec.targetParams !== undefined && Object.keys(spec.targetParams).length > 0;
  const hasBlend = typeof spec.blendShapeParam === 'string' && spec.blendShapeParam.trim().length > 0;
  if (hasGrid === hasBlend) {
    throw new Error('apply_ik 必须且只能指定 targetParams 或 blendShapeParam 其中之一');
  }
  const solution = solveTwoBoneIk2d(project, spec);
  const basePose = spec.pose ? { ...project.restPose, ...spec.pose } : { ...project.restPose };
  const targetEntries: Array<{ id: string; angle: number }> = [
    { id: solution.rootId, angle: solution.solvedAngles.root },
    { id: solution.midId, angle: solution.solvedAngles.mid },
  ];
  if (solution.endId && spec.keepEndWorldAngle && solution.solvedAngles.end !== null) {
    targetEntries.push({ id: solution.endId, angle: solution.solvedAngles.end });
  }

  if (hasGrid) {
    const paramIds = new Set(project.parameters.map((p) => p.id));
    const chainBoundParams = new Set<string>();
    for (const entry of targetEntries) {
      const rot = requireRotation(project, entry.id, 'target');
      for (const ax of rot.pivot?.axes ?? []) chainBoundParams.add(ax.parameter);
    }
    for (const [k, v] of Object.entries(spec.targetParams!)) {
      if (!paramIds.has(k)) throw new Error(`apply_ik targetParams 引用了不存在的参数 "${k}"`);
      if (!Number.isFinite(v)) throw new Error(`apply_ik targetParams["${k}"] 必须是有限数字`);
      if (!chainBoundParams.has(k)) {
        throw new Error(`apply_ik targetParams["${k}"] 未绑定在目标关节链的任意变形器上`);
      }
    }
  }

  const writtenDeformers: string[] = [];
  for (const entry of targetEntries) {
    const rot = requireRotation(project, entry.id, 'target');
    if (hasBlend) {
      upsertBlendShape(project, 'rotation', rot.id, spec.blendShapeParam!.trim(), spec.blendShapeKey ?? 1, { angle: entry.angle });
    } else {
      writeExactPivotAngleCell(project, rot, spec.targetParams!, entry.angle, basePose);
    }
    writtenDeformers.push(rot.id);
  }
  return { solution, targetMode: hasBlend ? 'blendshape' : 'keygrid', writtenDeformers };
}

interface AngleSample {
  paramValue: number;
  angle: number;
}

function build1dAngleTable(project: Live2dProject, rot: RotationDeformer, explicitParam?: string): { paramId: string; table: AngleSample[] } {
  const axes = rot.pivot?.axes ?? [];
  const candidateParams = [...new Set([...axes.map((a) => a.parameter), ...rot.shapes.map((s) => s.parameter)])];
  const paramId = explicitParam?.trim() || (candidateParams.length === 1 ? candidateParams[0]! : '');
  if (!paramId) {
    throw new Error(`RotationDeformer "${rot.id}" 未能推断唯一 1D 参数轴（候选数 ${candidateParams.length}），请显式传入参数名`);
  }
  const param = project.parameters.find((p) => p.id === paramId);
  if (!param) throw new Error(`未找到参数 "${paramId}"`);
  const axis = axes.find((a) => a.parameter === paramId);
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const blendKeys = rot.shapes.filter((b) => b.parameter === paramId).flatMap((b) => b.keys);
  // 取 Pivot 轴与同参数 BlendShape 关键值的并集，避免漏采 BlendShape 独有拐点。
  const rawVals = [...(axis ? axis.keys : []), ...blendKeys];
  if (rawVals.length < 2) rawVals.push(param.min, param.default, param.max);
  const sampleVals = [...new Set(rawVals)].sort((a, b) => a - b);
  const defaultPose = defaultPoseOf(project);
  const baseAngleAtDefault = evalPivotGrid(rot.pivot, defaultPose, paramMap).angle;
  const table: AngleSample[] = sampleVals.map((pv) => {
    const pose = { ...project.restPose, [paramId]: pv };
    let angle = evalPivotGrid(rot.pivot, pose, paramMap).angle;
    if (rot.shapes.length > 0) {
      // 复用核心 applyBlendBindings 权重求值，保证与 evaluateProject 逐点一致。
      const active = applyBlendBindings(rot.shapes, pose, paramMap);
      for (const { shape, weight } of active) {
        angle += (shape.angle - baseAngleAtDefault) * weight;
      }
    }
    return { paramValue: pv, angle };
  });
  if (table.length < 2) throw new Error(`RotationDeformer "${rot.id}" 参数 "${paramId}" 采样点不足 2 个`);
  return { paramId, table };
}

function invertAngleTable(table: readonly AngleSample[], targetAngle: number, prevParam: number | null): { value: number; clamped: boolean } {
  let bestVal: number | null = null;
  let bestJump = Infinity;
  for (let i = 0; i + 1 < table.length; i++) {
    const a = table[i]!;
    const b = table[i + 1]!;
    const lo = Math.min(a.angle, b.angle);
    const hi = Math.max(a.angle, b.angle);
    if (targetAngle < lo - 1e-6 || targetAngle > hi + 1e-6) continue;
    const span = b.angle - a.angle;
    const u = Math.abs(span) < 1e-6 ? 0.5 : clamp((targetAngle - a.angle) / span, 0, 1);
    const v = a.paramValue + (b.paramValue - a.paramValue) * u;
    const jump = prevParam === null ? 0 : Math.abs(v - prevParam);
    if (jump < bestJump) {
      bestJump = jump;
      bestVal = v;
    }
  }
  if (bestVal !== null) return { value: bestVal, clamped: false };
  // 超出表范围时取最近端点并显式计入 clampedSamples。
  let nearest = table[0]!;
  let minDist = Math.abs(targetAngle - nearest.angle);
  for (let i = 1; i < table.length; i++) {
    const d = Math.abs(targetAngle - table[i]!.angle);
    if (d < minDist) {
      minDist = d;
      nearest = table[i]!;
    }
  }
  return { value: nearest.paramValue, clamped: true };
}

function lerpTarget(kfs: ReadonlyArray<{ time: number; x: number; y: number }>, t: number): [number, number] {
  if (t <= kfs[0]!.time) return [kfs[0]!.x, kfs[0]!.y];
  for (let i = 0; i + 1 < kfs.length; i++) {
    const a = kfs[i]!;
    const b = kfs[i + 1]!;
    if (t <= b.time) {
      const span = b.time - a.time;
      const u = span > 0 ? (t - a.time) / span : 0;
      return [a.x + (b.x - a.x) * u, a.y + (b.y - a.y) * u];
    }
  }
  const last = kfs[kfs.length - 1]!;
  return [last.x, last.y];
}

function buildLinearCurve(parameter: string, samples: ReadonlyArray<{ time: number; value: number }>): Curve {
  const segments: CurveSegment[] = [];
  for (let i = 1; i < samples.length; i++) {
    segments.push({ kind: 'linear', time: samples[i]!.time, value: samples[i]!.value });
  }
  return {
    parameter,
    startTime: samples[0]!.time,
    startValue: samples[0]!.value,
    segments,
    fadeIn: null,
    fadeOut: null,
  };
}

/** 按目标轨迹 keyframes 将双骨 IK 逆解并分段线性烘焙至动作片段曲线。 */
export function bakeTwoBoneIkToClip(
  project: Live2dProject,
  spec: BakeTwoBoneIkSpec,
): {
  clipId: string;
  replacedParams: string[];
  sampleCount: number;
  startTime: number;
  endTime: number;
  maxResidualPx: number;
  clampedSamples: number;
  warnings: string[];
} {
  const clip = project.clips.find((c) => c.id === spec.clipId || c.name === spec.clipId);
  if (!clip) throw new Error(`未找到动作片段: ${spec.clipId}`);
  if (!Array.isArray(spec.keyframes) || spec.keyframes.length < 2) {
    throw new Error('bake_ik_clip 至少需要 2 个目标 keyframes');
  }
  const sorted = [...spec.keyframes]
    .map((k, i) => {
      if (!Number.isFinite(k.time) || !Number.isFinite(k.x) || !Number.isFinite(k.y)) {
        throw new Error(`keyframes[${i}] 必须包含有限数值 time/x/y`);
      }
      return { time: k.time, x: k.x, y: k.y };
    })
    .sort((a, b) => a.time - b.time);
  const startTime = sorted[0]!.time;
  const endTime = sorted[sorted.length - 1]!.time;
  if (endTime <= startTime) throw new Error('bake_ik_clip keyframes 时间跨度必须大于 0');
  if (!clip.loop && (startTime < -1e-6 || endTime > clip.duration + 1e-6)) {
    throw new Error(`bake_ik_clip 时间范围 [${startTime}, ${endTime}] 超出非循环片段时长 [0, ${clip.duration}]`);
  }

  const fps = spec.fps ?? clip.fps ?? 30;
  if (!Number.isFinite(fps) || fps <= 0 || fps > MAX_BAKE_FPS) {
    throw new Error(`bake_ik_clip fps 必须在 (0, ${MAX_BAKE_FPS}] 范围内`);
  }
  const sampleCount = Math.min(MAX_BAKE_SAMPLES, Math.max(2, Math.ceil((endTime - startTime) * fps) + 1));

  const root = requireRotation(project, spec.rootId, 'root');
  const mid = requireRotation(project, spec.midId, 'mid');
  const end = spec.endId && spec.keepEndWorldAngle ? requireRotation(project, spec.endId, 'end') : null;

  const rootMap = build1dAngleTable(project, root, spec.rootParam);
  const midMap = build1dAngleTable(project, mid, spec.midParam);
  const endMap = end ? build1dAngleTable(project, end, spec.endParam) : null;
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));

  const rootSamples: Array<{ time: number; value: number }> = [];
  const midSamples: Array<{ time: number; value: number }> = [];
  const endSamples: Array<{ time: number; value: number }> = [];
  let prevR: number | null = null;
  let prevM: number | null = null;
  let prevE: number | null = null;
  let maxResidualPx = 0;
  let clampedSamples = 0;

  for (let i = 0; i < sampleCount; i++) {
    const t = i === sampleCount - 1 ? endTime : startTime + ((endTime - startTime) * i) / (sampleCount - 1);
    const target = lerpTarget(sorted, t);
    const sol = solveTwoBoneIk2d(project, {
      rootId: spec.rootId,
      midId: spec.midId,
      endId: spec.endId,
      endLocal: spec.endLocal,
      target,
      bendDirection: spec.bendDirection,
      limits: spec.limits,
      keepEndWorldAngle: spec.keepEndWorldAngle,
    });
    if (sol.residualPx > maxResidualPx) maxResidualPx = sol.residualPx;

    const rInv = invertAngleTable(rootMap.table, sol.solvedAngles.root, prevR);
    const mInv = invertAngleTable(midMap.table, sol.solvedAngles.mid, prevM);
    if (rInv.clamped) clampedSamples++;
    if (mInv.clamped) clampedSamples++;
    const rVal = normalizeParameterValue(paramMap.get(rootMap.paramId)!, rInv.value);
    const mVal = normalizeParameterValue(paramMap.get(midMap.paramId)!, mInv.value);
    rootSamples.push({ time: t, value: rVal });
    midSamples.push({ time: t, value: mVal });
    prevR = rVal;
    prevM = mVal;

    if (endMap && sol.solvedAngles.end !== null) {
      const eInv = invertAngleTable(endMap.table, sol.solvedAngles.end, prevE);
      if (eInv.clamped) clampedSamples++;
      const eVal = normalizeParameterValue(paramMap.get(endMap.paramId)!, eInv.value);
      endSamples.push({ time: t, value: eVal });
      prevE = eVal;
    }
  }

  const replacedParams = [rootMap.paramId, midMap.paramId, ...(endMap ? [endMap.paramId] : [])];
  if (new Set(replacedParams).size !== replacedParams.length) {
    throw new Error(`bake_ik_clip 关节映射到重复参数: [${replacedParams.join(', ')}]，请为不同关节指定独立参数`);
  }
  const replaceSet = new Set(replacedParams);
  clip.curves = clip.curves.filter((c) => !replaceSet.has(c.parameter));
  clip.curves.push(buildLinearCurve(rootMap.paramId, rootSamples));
  clip.curves.push(buildLinearCurve(midMap.paramId, midSamples));
  if (endMap && endSamples.length > 0) clip.curves.push(buildLinearCurve(endMap.paramId, endSamples));

  const warnings: string[] = [];
  if (clampedSamples > 0) {
    warnings.push(`共 ${clampedSamples} 个采样超出关节参数角度表范围，已钳制到端点`);
  }
  return {
    clipId: clip.id,
    replacedParams,
    sampleCount,
    startTime,
    endTime,
    maxResidualPx: Math.round(maxResidualPx * 10000) / 10000,
    clampedSamples,
    warnings,
  };
}

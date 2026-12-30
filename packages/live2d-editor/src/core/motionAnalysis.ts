/**
 * 连续动画动力学分析与贝塞尔曲线检查/局部平滑引擎（纯 TS，浏览器/服务端通用）。
 *
 * 解决 AI 仅看单帧截图难以发现抽搐、速度顿挫（如 10.27s）、刚体跟随与循环跳变的问题。
 */

import { inferSuspensionAxisDeg } from './curvatureRig';
import {
  collectCurveKeyframes,
  computeBezierSegmentExtrema,
  editCurveSegmentHandles,
  fitRestrictedBezierSegments,
  readFullClipCurve,
  sampleCurveDerivatives,
  segmentEndSlope,
  segmentStartSlope,
  smoothClipCurve,
  solveNaturalCubicSlopes,
  splitSegmentAtTime,
  type CurveHandleEdit,
  type EditCurveHandlesOptions,
  type FullCurveSegmentRecord,
  type SmoothCurveOptions,
} from './curveEdit';
import { evaluateProject } from './eval';
import type { Clip, Live2dProject } from './model';
import { evaluateClip, evaluateCurve, isClipBezierRestricted } from './motion';
import { PhysicsEngine } from './physics';
import { classifyMeshMotionRole, computeProcrustesNonRigidPct, type MotionRole } from './procrustesAudit';

export {
  computeBezierSegmentExtrema,
  editCurveSegmentHandles,
  fitRestrictedBezierSegments,
  readFullClipCurve,
  segmentEndSlope,
  segmentStartSlope,
  smoothClipCurve,
  solveNaturalCubicSlopes,
  splitSegmentAtTime,
  type CurveHandleEdit,
  type EditCurveHandlesOptions,
  type FullCurveSegmentRecord,
  type SmoothCurveOptions,
};

export interface MotionIssue {
  time: number;
  timeRange?: [number, number];
  mesh: string;
  meshId: string;
  type: 'velocity_discontinuity' | 'rigid_following' | 'loop_discontinuity' | 'flipped_triangle' | 'root_drift';
  severity: 'high' | 'medium' | 'low';
  detail: string;
}

export interface MotionTargetSummary {
  meshId: string;
  name: string;
  role: MotionRole;
  maxDispPx: number;
  maxVelocityPxS: number;
  maxAccelPxS2: number;
  maxJerkPxS3: number;
  rootDriftPx: number;
  maxNonRigidPct: number;
  maxArcLengthChangePct: number;
  flippedFrames: number;
  discontinuityCount: number;
}

export interface AnalyzeMotionOptions {
  clipId?: string;
  startTime?: number;
  endTime?: number;
  fps?: number;
  targets?: readonly string[];
  includePhysics?: boolean;
}

export interface AnalyzeMotionReport {
  clipId: string;
  clipName: string;
  range: [number, number];
  fps: number;
  frameCount: number;
  issues: MotionIssue[];
  perTarget: MotionTargetSummary[];
  summary: {
    analyzedTargets: number;
    highIssues: number;
    mediumIssues: number;
    totalDiscontinuities: number;
    loopBreaks: number;
  };
}

export interface InspectCurveOptions {
  clipId?: string;
  parameterId: string;
  startTime?: number;
  endTime?: number;
  sampleRate?: number;
  /** 为 true 时附带完整 segments 与贝塞尔控制柄列表。 */
  includeSegments?: boolean;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function median(arr: readonly number[]): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function findClip(project: Live2dProject, clipId?: string): Clip {
  const clip = clipId
    ? project.clips.find((c) => c.id === clipId || c.name === clipId)
    : project.clips[0];
  if (!clip) throw new Error(clipId ? `未找到动作片段：${clipId}` : '当前工程无可用动作片段');
  return clip;
}

function centroidOf(pos: Float32Array | readonly number[]): [number, number] {
  const n = Math.floor(pos.length / 2);
  if (n === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += pos[i * 2]!;
    sy += pos[i * 2 + 1]!;
  }
  return [sx / n, sy / n];
}

function computeRootIndices(restPos: Float32Array | readonly number[]): number[] {
  const n = Math.floor(restPos.length / 2);
  if (n === 0) return [];
  const axisDeg = inferSuspensionAxisDeg(restPos);
  const rad = (axisDeg * Math.PI) / 180;
  const ax = Math.sin(rad);
  const ay = Math.cos(rad);
  const proj: Array<{ i: number; s: number }> = [];
  let minS = Infinity;
  let maxS = -Infinity;
  for (let i = 0; i < n; i++) {
    const s = restPos[i * 2]! * ax + restPos[i * 2 + 1]! * ay;
    if (s < minS) minS = s;
    if (s > maxS) maxS = s;
    proj.push({ i, s });
  }
  const cutoff = minS + (maxS - minS) * 0.12;
  return proj.filter((p) => p.s <= cutoff).map((p) => p.i);
}

function countFlips(rest: Float32Array | readonly number[], cur: Float32Array | readonly number[], idx: readonly number[]): number {
  let flips = 0;
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const a = idx[i]! * 2;
    const b = idx[i + 1]! * 2;
    const c = idx[i + 2]! * 2;
    const ra = (rest[b]! - rest[a]!) * (rest[c + 1]! - rest[a + 1]!) - (rest[b + 1]! - rest[a + 1]!) * (rest[c]! - rest[a]!);
    if (Math.abs(ra) < 0.5) continue;
    const ca = (cur[b]! - cur[a]!) * (cur[c + 1]! - cur[a + 1]!) - (cur[b + 1]! - cur[a + 1]!) * (cur[c]! - cur[a]!);
    if (ca * ra < 0 && Math.abs(ca) > 2.0 && Math.abs(ca) / Math.abs(ra) > 0.02) flips++;
  }
  return flips;
}

function measureSpineSpan(pos: Float32Array | readonly number[], ax: number, ay: number): number {
  const n = Math.floor(pos.length / 2);
  let minS = Infinity;
  let maxS = -Infinity;
  for (let i = 0; i < n; i++) {
    const s = pos[i * 2]! * ax + pos[i * 2 + 1]! * ay;
    if (s < minS) minS = s;
    if (s > maxS) maxS = s;
  }
  return Math.max(1, maxS - minS);
}

/**
 * 连续采样动作片段（含可选 Physics3），定位速度突变、刚体木板跟随、根部漂移、翻转与循环断点。
 */
export function analyzeClipMotion(project: Live2dProject, opts: AnalyzeMotionOptions = {}): AnalyzeMotionReport {
  const clip = findClip(project, opts.clipId);
  const start = Math.max(0, Math.min(clip.duration, opts.startTime ?? 0));
  const end = Math.max(start, Math.min(clip.duration, opts.endTime ?? clip.duration));
  const fps = Math.max(10, Math.min(60, Math.round(opts.fps ?? 30)));
  const rawFrames = Math.max(2, Math.floor((end - start) * fps) + 1);
  const frameCount = Math.min(600, rawFrames);
  const dt = frameCount > 1 ? (end - start) / (frameCount - 1) : 1 / fps;

  const restScene = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const canvasSpan = Math.max(1, Math.max(project.canvas.width, project.canvas.height));
  const visibleMeshes = project.meshes.filter((m) => m.visible && m.geometry && m.geometry.indices.length >= 3);

  let selected = visibleMeshes;
  if (opts.targets && opts.targets.length > 0) {
    const filter = new Set(opts.targets);
    selected = project.meshes.filter((m) => (filter.has(m.id) || filter.has(m.name)) && m.geometry && m.geometry.indices.length >= 3);
  } else {
    selected = visibleMeshes
      .filter((m) => classifyMeshMotionRole(m.name) === 'flexible')
      .slice(0, 24);
    if (selected.length === 0) selected = visibleMeshes.slice(0, 16);
  }

  const baseParams: Record<string, number> = {};
  for (const p of project.parameters) baseParams[p.id] = project.restPose[p.id] ?? p.default;

  const includePhysics = opts.includePhysics !== false && project.physics.groups.length > 0;
  const phys = includePhysics ? new PhysicsEngine(project.physics, project.parameters) : null;
  if (phys) {
    const p0 = evaluateClip(clip, start, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
    phys.stabilization(p0);
  }

  const meta = selected.map((m) => {
    const restPos = restScene.meshes[m.id]?.positions ?? m.geometry!.positions;
    const axisDeg = inferSuspensionAxisDeg(restPos);
    const rad = (axisDeg * Math.PI) / 180;
    const ax = Math.sin(rad);
    const ay = Math.cos(rad);
    return {
      mesh: m,
      role: classifyMeshMotionRole(m.name),
      restPos,
      restSpan: measureSpineSpan(restPos, ax, ay),
      ax,
      ay,
      rootIdx: computeRootIndices(restPos),
      centroids: [] as Array<[number, number]>,
      maxDispPx: 0,
      rootDriftPx: 0,
      maxNonRigidPct: 0,
      maxArcLenPct: 0,
      flippedFrames: 0,
      firstFlipTime: null as number | null,
    };
  });

  const times: number[] = [];
  for (let fi = 0; fi < frameCount; fi++) {
    const t = start + dt * fi;
    times.push(t);
    const frameParams = evaluateClip(clip, t, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
    if (phys && fi > 0) phys.evaluate(frameParams, dt);
    const scene = evaluateProject(project, frameParams, { skipGlues: false, bypassCache: false });

    for (const tm of meta) {
      const curPos = scene.meshes[tm.mesh.id]?.positions;
      if (!curPos || curPos.length !== tm.restPos.length) {
        tm.centroids.push(tm.centroids[tm.centroids.length - 1] ?? [0, 0]);
        continue;
      }
      tm.centroids.push(centroidOf(curPos));
      const vCount = Math.floor(curPos.length / 2);
      for (let v = 0; v < vCount; v++) {
        const d = Math.hypot(curPos[v * 2]! - tm.restPos[v * 2]!, curPos[v * 2 + 1]! - tm.restPos[v * 2 + 1]!);
        if (d > tm.maxDispPx) tm.maxDispPx = d;
      }
      for (const ri of tm.rootIdx) {
        const d = Math.hypot(curPos[ri * 2]! - tm.restPos[ri * 2]!, curPos[ri * 2 + 1]! - tm.restPos[ri * 2 + 1]!);
        if (d > tm.rootDriftPx) tm.rootDriftPx = d;
      }
      const nr = computeProcrustesNonRigidPct(tm.restPos, curPos);
      if (nr > tm.maxNonRigidPct) tm.maxNonRigidPct = nr;
      const curSpan = measureSpineSpan(curPos, tm.ax, tm.ay);
      const arcPct = (Math.abs(curSpan - tm.restSpan) / tm.restSpan) * 100;
      if (arcPct > tm.maxArcLenPct) tm.maxArcLenPct = arcPct;
      if (countFlips(tm.restPos, curPos, tm.mesh.geometry!.indices) > 0) {
        tm.flippedFrames++;
        if (tm.firstFlipTime === null) tm.firstFlipTime = t;
      }
    }
  }

  const issues: MotionIssue[] = [];
  const perTarget: MotionTargetSummary[] = [];
  let totalDiscontinuities = 0;
  let loopBreaks = 0;
  const fullLoopCovered = clip.loop && start <= 1e-3 && Math.abs(end - clip.duration) <= 1e-2;

  for (const tm of meta) {
    const vels: Array<[number, number]> = [];
    const speeds: number[] = [];
    for (let i = 1; i < tm.centroids.length; i++) {
      const vx = (tm.centroids[i]![0] - tm.centroids[i - 1]![0]) / dt;
      const vy = (tm.centroids[i]![1] - tm.centroids[i - 1]![1]) / dt;
      vels.push([vx, vy]);
      speeds.push(Math.hypot(vx, vy));
    }
    const accels: number[] = [];
    for (let i = 1; i < vels.length; i++) {
      accels.push(Math.hypot(vels[i]![0] - vels[i - 1]![0], vels[i]![1] - vels[i - 1]![1]) / dt);
    }
    const jerks: number[] = [];
    for (let i = 1; i < accels.length; i++) {
      jerks.push(Math.abs(accels[i]! - accels[i - 1]!) / dt);
    }
    const maxVel = speeds.length ? Math.max(...speeds) : 0;
    const maxAcc = accels.length ? Math.max(...accels) : 0;
    const maxJerk = jerks.length ? Math.max(...jerks) : 0;
    const medAcc = median(accels);
    const accThreshold = Math.max(80, medAcc * 5.0);
    let lastDiscTime = -999;
    let discCount = 0;
    for (let i = 0; i < accels.length; i++) {
      if (accels[i]! > accThreshold && maxVel > 15) {
        const hitT = times[i + 1]!;
        if (hitT - lastDiscTime >= 0.12) {
          discCount++;
          totalDiscontinuities++;
          lastDiscTime = hitT;
          if (discCount <= 3) {
            issues.push({
              time: round2(hitT),
              mesh: tm.mesh.name,
              meshId: tm.mesh.id,
              type: 'velocity_discontinuity',
              severity: accels[i]! > accThreshold * 2 ? 'high' : 'medium',
              detail: `加速度突变 ${round2(accels[i]!)} px/s²（中位数 ${round2(medAcc)} px/s²）`,
            });
          }
        }
      }
    }

    if (tm.flippedFrames > 0 && tm.firstFlipTime !== null) {
      issues.push({
        time: round2(tm.firstFlipTime),
        mesh: tm.mesh.name,
        meshId: tm.mesh.id,
        type: 'flipped_triangle',
        severity: 'high',
        detail: `共 ${tm.flippedFrames} 帧出现三角形面积反折`,
      });
    }

    const dispPct = (tm.maxDispPx / canvasSpan) * 100;
    if (tm.role === 'flexible' && dispPct >= 2.0 && tm.maxNonRigidPct < 0.35) {
      issues.push({
        time: round2(start),
        timeRange: [round2(start), round2(end)],
        mesh: tm.mesh.name,
        meshId: tm.mesh.id,
        type: 'rigid_following',
        severity: 'medium',
        detail: `位移 ${round2(dispPct)}% 但去刚体内部曲率仅 ${round2(tm.maxNonRigidPct)}%`,
      });
    }

    if (fullLoopCovered && tm.centroids.length >= 3 && vels.length >= 2) {
      const pGap = Math.hypot(
        tm.centroids[tm.centroids.length - 1]![0] - tm.centroids[0]![0],
        tm.centroids[tm.centroids.length - 1]![1] - tm.centroids[0]![1],
      );
      const vGap = Math.hypot(vels[vels.length - 1]![0] - vels[0]![0], vels[vels.length - 1]![1] - vels[0]![1]);
      if (pGap > Math.max(4, canvasSpan * 0.004) || vGap > Math.max(60, maxVel * 0.5)) {
        loopBreaks++;
        issues.push({
          time: round2(end),
          mesh: tm.mesh.name,
          meshId: tm.mesh.id,
          type: 'loop_discontinuity',
          severity: pGap > canvasSpan * 0.01 ? 'high' : 'medium',
          detail: `循环首尾位置差 ${round2(pGap)}px，速度差 ${round2(vGap)}px/s`,
        });
      }
    }

    perTarget.push({
      meshId: tm.mesh.id,
      name: tm.mesh.name,
      role: tm.role,
      maxDispPx: round2(tm.maxDispPx),
      maxVelocityPxS: round2(maxVel),
      maxAccelPxS2: round2(maxAcc),
      maxJerkPxS3: round2(maxJerk),
      rootDriftPx: round2(tm.rootDriftPx),
      maxNonRigidPct: round2(tm.maxNonRigidPct),
      maxArcLengthChangePct: round2(tm.maxArcLenPct),
      flippedFrames: tm.flippedFrames,
      discontinuityCount: discCount,
    });
  }

  issues.sort((a, b) => (a.severity === b.severity ? a.time - b.time : a.severity === 'high' ? -1 : b.severity === 'high' ? 1 : a.severity === 'medium' ? -1 : 1));
  return {
    clipId: clip.id,
    clipName: clip.name,
    range: [round2(start), round2(end)],
    fps,
    frameCount,
    issues: issues.slice(0, 40),
    perTarget,
    summary: {
      analyzedTargets: perTarget.length,
      highIssues: issues.filter((i) => i.severity === 'high').length,
      mediumIssues: issues.filter((i) => i.severity === 'medium').length,
      totalDiscontinuities,
      loopBreaks,
    },
  };
}

/** 读取单条动作曲线的极值点、速度/加速度/加加速度峰值及循环首尾连续性。 */
export function inspectClipCurve(project: Live2dProject, opts: InspectCurveOptions) {
  const clip = findClip(project, opts.clipId);
  const curve = clip.curves.find((c) => c.parameter === opts.parameterId);
  if (!curve) throw new Error(`片段 ${clip.name} 中未找到参数曲线：${opts.parameterId}`);
  const start = Math.max(0, opts.startTime ?? curve.startTime);
  const end = Math.max(start + 1e-3, opts.endTime ?? (curve.segments[curve.segments.length - 1]?.time ?? clip.duration));
  const rate = Math.max(15, Math.min(120, Math.round(opts.sampleRate ?? 60)));
  const restricted = isClipBezierRestricted(clip);
  const d = sampleCurveDerivatives(curve, start, end, rate, restricted);
  let minVal = Infinity;
  let maxVal = -Infinity;
  let minT = start;
  let maxT = start;
  d.vs.forEach((v, i) => {
    if (v < minVal) {
      minVal = v;
      minT = d.ts[i]!;
    }
    if (v > maxVal) {
      maxVal = v;
      maxT = d.ts[i]!;
    }
  });
  let maxJerk = 0;
  let maxJerkT = start;
  d.jerks.forEach((j, i) => {
    if (Math.abs(j) > maxJerk) {
      maxJerk = Math.abs(j);
      maxJerkT = d.ts[i + 2] ?? start;
    }
  });
  const eps = 1e-3;
  const vStart = evaluateCurve(curve, 0, restricted);
  const vEnd = evaluateCurve(curve, clip.duration, restricted);
  const velStart = (evaluateCurve(curve, eps, restricted) - vStart) / eps;
  const velEnd = (vEnd - evaluateCurve(curve, Math.max(0, clip.duration - eps), restricted)) / eps;
  const full = opts.includeSegments
    ? readFullClipCurve(project, { clipId: clip.id, parameterId: curve.parameter, startTime: start, endTime: end })
    : null;
  return {
    clipId: clip.id,
    parameterId: curve.parameter,
    range: [round3(start), round3(end)],
    keyframeCount: curve.segments.length + 1,
    segmentKinds: curve.segments.reduce<Record<string, number>>((acc, s) => {
      acc[s.kind] = (acc[s.kind] ?? 0) + 1;
      return acc;
    }, {}),
    min: { time: round3(minT), value: round3(minVal) },
    max: { time: round3(maxT), value: round3(maxVal) },
    maxVelocity: round3(d.vels.length ? Math.max(...d.vels.map(Math.abs)) : 0),
    maxAcceleration: round3(d.accs.length ? Math.max(...d.accs.map(Math.abs)) : 0),
    maxJerk: round3(maxJerk),
    maxJerkTime: round3(maxJerkT),
    loopPosGap: round3(Math.abs(vEnd - vStart)),
    loopVelGap: round3(Math.abs(velEnd - velStart)),
    ...(full ? { restrictedBeziers: full.restrictedBeziers, segments: full.segments } : {}),
  };
}

/** 批量检查片段中所有或指定参数曲线的循环首尾位置/斜率连续性。 */
export function checkClipLoopContinuity(project: Live2dProject, opts: { clipId?: string; parameterIds?: readonly string[] } = {}) {
  const clip = findClip(project, opts.clipId);
  const allow = opts.parameterIds?.length ? new Set(opts.parameterIds) : null;
  const eps = 1e-3;
  const restricted = isClipBezierRestricted(clip);
  const items = clip.curves
    .filter((c) => !allow || allow.has(c.parameter))
    .map((curve) => {
      const p = project.parameters.find((x) => x.id === curve.parameter);
      const span = p ? Math.max(1e-3, p.max - p.min) : 1;
      const v0 = evaluateCurve(curve, 0, restricted);
      const v1 = evaluateCurve(curve, clip.duration, restricted);
      const s0 = (evaluateCurve(curve, eps, restricted) - v0) / eps;
      const s1 = (v1 - evaluateCurve(curve, Math.max(0, clip.duration - eps), restricted)) / eps;
      const posGap = Math.abs(v1 - v0);
      const velGap = Math.abs(s1 - s0);
      return {
        parameterId: curve.parameter,
        posGap: round3(posGap),
        posGapPct: round2((posGap / span) * 100),
        velGap: round3(velGap),
        broken: posGap / span > 0.02 || velGap / span > 1.5,
      };
    });
  return { clipId: clip.id, duration: clip.duration, loop: clip.loop, brokenCount: items.filter((x) => x.broken).length, items };
}

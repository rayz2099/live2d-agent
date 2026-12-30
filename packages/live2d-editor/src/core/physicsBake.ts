/**
 * 将 Cubism 摆链物理仿真离线烘焙为动画片段中的平滑三次贝塞尔曲线（对齐 Cubism 5.3）。
 *
 * 通过循环预热使 `loop=true` 片段在 `t=0` 与 `t=duration` 物理动量无缝衔接，
 * 并避免导出到无实时物理环境时头发、飘带、裙摆变成静止纸片。
 */

import { clonePlain } from './clone';
import type { Clip, Curve, CurveSegment, Live2dProject } from './model';
import { evaluateClip } from './motion';
import { PhysicsEngine } from './physics';

export interface PhysicsBakeOptions {
  /** 仿真与初始采样步长（秒），默认对齐 `1 / clip.fps` 或 `1 / 30`。 */
  sampleStep?: number;
  /** 恒定风力向量，默认 `{ x: 0, y: 0 }`。 */
  wind?: { x: number; y: number };
  /** 循环动画预热轮数，使首尾物理状态收敛闭合；默认 1。 */
  warmupLoops?: number;
  /** 是否覆盖片段中已手工编排的同名物理输出曲线；默认 false。 */
  overwriteAuthored?: boolean;
  /** 曲线抽稀后保留的步长倍率（例如 2 表示每 2 帧写 1 个贝塞尔关键帧）；默认 2。 */
  stride?: number;
}

export interface PhysicsBakeResult {
  clip: Clip;
  bakedParams: string[];
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/** 根据等距/非等距采样点生成 Catmull-Rom 切线对应的三次贝塞尔曲线段。 */
function samplesToBezierCurve(
  parameter: string,
  times: readonly number[],
  values: readonly number[],
  loop: boolean,
): Curve {
  const n = times.length;
  if (n === 0) {
    return { parameter, startTime: 0, startValue: 0, segments: [], fadeIn: null, fadeOut: null };
  }
  const slopes = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (n === 1) {
      slopes[i] = 0;
    } else if (i === 0) {
      if (loop && n >= 3) {
        const dtPrev = times[n - 1]! - times[n - 2]!;
        const dtNext = times[1]! - times[0]!;
        const span = dtPrev + dtNext;
        slopes[i] = span > 1e-6 ? (values[1]! - values[n - 2]!) / span : 0;
      } else {
        const dt = times[1]! - times[0]!;
        slopes[i] = dt > 1e-6 ? (values[1]! - values[0]!) / dt : 0;
      }
    } else if (i === n - 1) {
      if (loop && n >= 3) {
        slopes[i] = slopes[0]!;
      } else {
        const dt = times[n - 1]! - times[n - 2]!;
        slopes[i] = dt > 1e-6 ? (values[n - 1]! - values[n - 2]!) / dt : 0;
      }
    } else {
      const span = times[i + 1]! - times[i - 1]!;
      slopes[i] = span > 1e-6 ? (values[i + 1]! - values[i - 1]!) / span : 0;
    }
  }

  const segments: CurveSegment[] = [];
  for (let i = 0; i < n - 1; i++) {
    const t0 = times[i]!;
    const t1 = times[i + 1]!;
    const v0 = values[i]!;
    const v1 = values[i + 1]!;
    const dt = t1 - t0;
    segments.push({
      kind: 'bezier',
      time: round4(t1),
      value: round4(v1),
      c1Time: round4(t0 + dt / 3),
      c1Value: round4(v0 + (slopes[i]! * dt) / 3),
      c2Time: round4(t1 - dt / 3),
      c2Value: round4(v1 - (slopes[i + 1]! * dt) / 3),
    });
  }

  return {
    parameter,
    startTime: round4(times[0]!),
    startValue: round4(values[0]!),
    segments,
    fadeIn: null,
    fadeOut: null,
  };
}

/**
 * 离线运行 PhysicsEngine 并把物理输出参数烘焙到目标动画片段。
 * 默认跳过已手工编排的参数曲线，仅补全自由物理摆动轨道，避免破坏关键帧演技。
 */
export function bakePhysicsToClip(
  project: Live2dProject,
  clip: Clip,
  opts: PhysicsBakeOptions = {},
): PhysicsBakeResult {
  const nextClip = clonePlain(clip);
  if (project.physics.groups.length === 0 || clip.duration <= 0) {
    return { clip: nextClip, bakedParams: [] };
  }

  const outputIdSet = new Set<string>();
  for (const group of project.physics.groups) {
    for (const out of group.outputs) outputIdSet.add(out.parameter);
  }
  const authoredSet = new Set(clip.curves.map((c) => c.parameter));
  const targetIds = [...outputIdSet].filter((id) => opts.overwriteAuthored || !authoredSet.has(id));
  if (targetIds.length === 0) {
    return { clip: nextClip, bakedParams: [] };
  }

  const baseDefaults: Record<string, number> = {};
  for (const p of project.parameters) baseDefaults[p.id] = p.default;

  const fps = clip.fps > 0 ? clip.fps : 30;
  const step = Math.max(1 / 120, Math.min(1 / 10, opts.sampleStep ?? 1 / fps));
  const totalFrames = Math.max(2, Math.round(clip.duration / step));
  const dt = clip.duration / totalFrames;
  const warmupLoops = clip.loop ? Math.max(0, opts.warmupLoops ?? 1) : 0;
  const stride = Math.max(1, Math.round(opts.stride ?? 2));

  const engine = new PhysicsEngine(project.physics, project.parameters, {
    wind: opts.wind ?? { x: 0, y: 0 },
  });
  const initEval = evaluateClip(clip, 0, baseDefaults, 1, { roles: project.parameterRoles });
  engine.stabilization(initEval.parameters);

  // 对循环片段执行预热轮次，消除 t=0 启动瞬态导致的循环跳变。
  for (let loopIdx = 0; loopIdx < warmupLoops; loopIdx++) {
    for (let f = 0; f < totalFrames; f++) {
      const t = f * dt;
      const frame = evaluateClip(clip, t, baseDefaults, 1, { roles: project.parameterRoles });
      engine.evaluate(frame.parameters, dt);
    }
  }

  const times: number[] = [];
  const tracks = new Map<string, number[]>();
  for (const id of targetIds) tracks.set(id, []);

  for (let f = 0; f <= totalFrames; f++) {
    const t = f === totalFrames ? clip.duration : f * dt;
    const frame = evaluateClip(clip, t, baseDefaults, 1, { roles: project.parameterRoles });
    if (f > 0) engine.evaluate(frame.parameters, dt);
    const keep = f === 0 || f === totalFrames || f % stride === 0;
    if (!keep) continue;
    times.push(t);
    for (const id of targetIds) {
      tracks.get(id)!.push(frame.parameters[id] ?? baseDefaults[id] ?? 0);
    }
  }

  const bakedParams: string[] = [];
  for (const id of targetIds) {
    const vals = tracks.get(id)!;
    if (clip.loop && vals.length >= 2) {
      // 强制对齐首尾值，消除数值积分尾差带来的循环接缝。
      vals[vals.length - 1] = vals[0]!;
    }
    const curve = samplesToBezierCurve(id, times, vals, clip.loop);
    const existIdx = nextClip.curves.findIndex((c) => c.parameter === id);
    if (existIdx >= 0) {
      nextClip.curves[existIdx] = curve;
    } else {
      nextClip.curves.push(curve);
    }
    bakedParams.push(id);
  }

  return { clip: nextClip, bakedParams };
}

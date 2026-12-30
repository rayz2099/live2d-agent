/**
 * 交互式光标跟随与实时追踪运行时模拟引擎（纯 TS）。
 *
 * 复用 PhysicsEngine 与 applyPhysicsOverridesStep 模拟真实直播/桌宠运行时循环：
 * - 支持标准 Cubism 头部/身体/眼球映射与显式自定义 mapping；
 * - 支持指数阻尼平滑（smoothingSec）、自动呼吸（ParamBreath）、自动眨眼（EyeBlink 角色或标准眼开合）；
 * - 按航点（gaze_grid / figure8 / nod_shake / custom）输出每格采样姿态、物理响应度与几何安全性指标。
 */

import { evaluateProject } from './eval';
import type { Live2dProject, Parameter } from './model';
import { PhysicsEngine } from './physics';
import { applyPhysicsOverridesStep } from './physicsDebug';
import { computeSceneMetricsLite, getExecutablePhysicsGroups } from './perfAuditHelper';

export const TRACKING_PRESETS = ['gaze_grid', 'figure8', 'nod_shake', 'custom'] as const;
export type TrackingPreset = (typeof TRACKING_PRESETS)[number];

export interface TrackingMappingRule {
  parameter: string;
  axis: 'x' | 'y' | 'xy';
  scale?: number;
  invert?: boolean;
}

export interface TrackingPreviewOptions {
  preset?: TrackingPreset;
  cursorPoints?: ReadonlyArray<[number, number]>;
  mapping?: ReadonlyArray<TrackingMappingRule>;
  includePhysics?: boolean;
  includeBreath?: boolean;
  includeBlink?: boolean;
  smoothingSec?: number;
  holdSec?: number;
  fps?: number;
}

export interface TrackingSampleResult {
  index: number;
  label: string;
  cursor: [number, number];
  time: number;
  params: Record<string, number>;
  physicsDeltaMax: number;
  flippedTriangles: number;
  degenerateTriangles: number;
  invalidGeometry: number;
  maxEdgeStretch: number;
}

export interface TrackingSimulationResult {
  preset: TrackingPreset;
  boundParameters: string[];
  missingStandardParameters: string[];
  trackingCoveragePct: number;
  physicsResponsiveness: number;
  includePhysics: boolean;
  includeBreath: boolean;
  includeBlink: boolean;
  smoothingSec: number;
  holdSec: number;
  fps: number;
  samples: TrackingSampleResult[];
  summary: {
    totalFlipped: number;
    totalDegenerate: number;
    totalInvalidGeometry: number;
    maxEdgeStretch: number;
    avgPhysicsDelta: number;
  };
}

const DEFAULT_STANDARD_RULES: ReadonlyArray<{ id: string; axis: 'x' | 'y' | 'xy'; scale: number }> = [
  { id: 'ParamAngleX', axis: 'x', scale: 30 },
  { id: 'ParamAngleY', axis: 'y', scale: 30 },
  { id: 'ParamAngleZ', axis: 'xy', scale: 18 },
  { id: 'ParamBodyAngleX', axis: 'x', scale: 10 },
  { id: 'ParamBodyAngleY', axis: 'y', scale: 8 },
  { id: 'ParamBodyAngleZ', axis: 'xy', scale: 6 },
  { id: 'ParamEyeBallX', axis: 'x', scale: 1 },
  { id: 'ParamEyeBallY', axis: 'y', scale: 1 },
];

const MAX_TOTAL_STEPS = 1800;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function resolveWaypoints(
  preset: TrackingPreset,
  custom?: ReadonlyArray<[number, number]>,
): Array<{ label: string; cursor: [number, number] }> {
  if (preset === 'custom') {
    if (!Array.isArray(custom) || custom.length === 0 || custom.length > 9) {
      throw new Error('trackingPreset="custom" 需要长度 1..9 的 cursorPoints');
    }
    return custom.map((pt, i) => {
      if (!Array.isArray(pt) || pt.length !== 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) {
        throw new Error(`cursorPoints[${i}] 必须是有限坐标 [nx, ny]`);
      }
      if (pt[0] < -1 || pt[0] > 1 || pt[1] < -1 || pt[1] > 1) {
        throw new Error(`cursorPoints[${i}] 坐标 [${pt[0]}, ${pt[1]}] 超出 [-1, 1] 范围`);
      }
      return { label: `Pt#${i + 1} (${pt[0].toFixed(1)},${pt[1].toFixed(1)})`, cursor: [pt[0], pt[1]] };
    });
  }
  if (preset === 'figure8') {
    return Array.from({ length: 9 }, (_, i) => {
      const a = (i / 8) * Math.PI * 2;
      const nx = round3(Math.sin(a));
      const ny = round3(Math.sin(a * 2) * 0.75);
      return { label: `8字#${i + 1}`, cursor: [nx, ny] };
    });
  }
  if (preset === 'nod_shake') {
    const seq: Array<[string, number, number]> = [
      ['归中', 0, 0],
      ['左摇', -1, 0],
      ['右摇', 1, 0],
      ['上抬头', 0, -1],
      ['下点头', 0, 1],
      ['左上看', -0.7, -0.7],
      ['右下看', 0.7, 0.7],
      ['微斜左', -0.5, 0.5],
      ['回正', 0, 0],
    ];
    return seq.map(([label, nx, ny]) => ({ label, cursor: [nx, ny] }));
  }
  // 默认 gaze_grid：3×3 九向光标矩阵。
  const grid: Array<[string, number, number]> = [
    ['左上', -1, -1],
    ['正上', 0, -1],
    ['右上', 1, -1],
    ['正左', -1, 0],
    ['居中', 0, 0],
    ['正右', 1, 0],
    ['左下', -1, 1],
    ['正下', 0, 1],
    ['右下', 1, 1],
  ];
  return grid.map(([label, nx, ny]) => ({ label, cursor: [nx, ny] }));
}

function findBlinkParamIds(project: Live2dProject): string[] {
  const fromRoles = project.parameterRoles
    .filter((r) => r.role === 'EyeBlink')
    .flatMap((r) => r.parameters)
    .filter((id) => project.parameters.some((p) => p.id === id));
  if (fromRoles.length > 0) return [...new Set(fromRoles)];
  const fallback = ['ParamEyeLOpen', 'ParamEyeROpen'].filter((id) => project.parameters.some((p) => p.id === id));
  return fallback;
}

/** 运行确定性光标跟随仿真，返回 9 格采样姿态、参数覆盖率与物理响应度。 */
export function simulateCursorTracking(
  project: Live2dProject,
  opts: TrackingPreviewOptions = {},
): TrackingSimulationResult {
  const preset = opts.preset ?? 'gaze_grid';
  if (!TRACKING_PRESETS.includes(preset)) {
    throw new Error(`trackingPreset 非法: "${String(preset)}"（支持：${TRACKING_PRESETS.join('/')}）`);
  }
  const smoothingSec = opts.smoothingSec ?? 0.12;
  if (typeof smoothingSec !== 'number' || !Number.isFinite(smoothingSec) || smoothingSec < 0 || smoothingSec > 1) {
    throw new Error(`tracking smoothingSec 必须是 [0, 1] 内的有限数字`);
  }
  const holdSec = opts.holdSec ?? 0.6;
  if (typeof holdSec !== 'number' || !Number.isFinite(holdSec) || holdSec < 0.05 || holdSec > 5) {
    throw new Error(`tracking holdSec 必须是 [0.05, 5] 内的有限数字`);
  }
  const fps = opts.fps ?? 30;
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps < 5 || fps > 60) {
    throw new Error(`tracking fps 必须是 [5, 60] 内的有限数字`);
  }

  const waypoints = resolveWaypoints(preset, opts.cursorPoints);
  const stepsPerWaypoint = Math.max(1, Math.round(holdSec * fps));
  if (waypoints.length * stepsPerWaypoint > MAX_TOTAL_STEPS) {
    throw new Error(`tracking 总仿真步数超出上限 ${MAX_TOTAL_STEPS}，请减小 holdSec 或 fps`);
  }

  const paramMap = new Map<string, Parameter>(project.parameters.map((p) => [p.id, p]));
  const activeRules: Array<{ param: Parameter; axis: 'x' | 'y' | 'xy'; scale: number; invert: boolean }> = [];
  const missingStandardParameters: string[] = [];

  if (opts.mapping !== undefined) {
    if (!Array.isArray(opts.mapping) || opts.mapping.length === 0) {
      throw new Error('tracking mapping 必须是非空映射数组');
    }
    for (const rule of opts.mapping) {
      const p = paramMap.get(rule.parameter);
      if (!p) throw new Error(`tracking mapping 引用了不存在的参数: "${rule.parameter}"`);
      if (rule.axis !== 'x' && rule.axis !== 'y' && rule.axis !== 'xy') {
        throw new Error(`tracking mapping.axis 非法: ${String(rule.axis)}`);
      }
      const spanHalf = Math.max(Math.abs(p.max - p.default), Math.abs(p.default - p.min));
      const scale = rule.scale !== undefined ? rule.scale : spanHalf;
      if (typeof scale !== 'number' || !Number.isFinite(scale)) {
        throw new Error(`tracking mapping.scale 必须是有限数字`);
      }
      activeRules.push({ param: p, axis: rule.axis, scale, invert: rule.invert === true });
    }
  } else {
    for (const std of DEFAULT_STANDARD_RULES) {
      const p = paramMap.get(std.id);
      if (!p) {
        missingStandardParameters.push(std.id);
        continue;
      }
      activeRules.push({ param: p, axis: std.axis, scale: std.scale, invert: false });
    }
  }

  const executableGroups = getExecutablePhysicsGroups(project);
  const includePhysics = opts.includePhysics !== false && executableGroups.length > 0;
  const includeBreath = opts.includeBreath !== false && paramMap.has('ParamBreath');
  const blinkIds = opts.includeBlink !== false ? findBlinkParamIds(project) : [];
  const includeBlink = blinkIds.length > 0;

  const current: Record<string, number> = {};
  for (const p of project.parameters) current[p.id] = project.restPose[p.id] ?? p.default;

  const engines = new Map<string, PhysicsEngine>();
  if (includePhysics) {
    for (const g of executableGroups) {
      const eng = new PhysicsEngine({ fps: project.physics.fps, groups: [g] }, project.parameters);
      eng.stabilization({ ...current });
      engines.set(g.id, eng);
    }
  }

  const restScene = evaluateProject(project, project.restPose, { bypassCache: true });
  const dt = 1 / fps;
  const alpha = smoothingSec <= 1e-4 ? 1 : 1 - Math.exp(-dt / smoothingSec);
  const samples: TrackingSampleResult[] = [];
  let t = 0;
  let totalFlipped = 0;
  let totalDegenerate = 0;
  let totalInvalidGeometry = 0;
  let maxEdgeStretch = 1;
  let physDeltaSum = 0;
  let physNormSum = 0;

  for (let wi = 0; wi < waypoints.length; wi++) {
    const wp = waypoints[wi]!;
    const [nx, ny] = wp.cursor;
    const targets: Record<string, number> = {};
    for (const r of activeRules) {
      const raw = r.axis === 'x' ? nx : r.axis === 'y' ? ny : nx * ny;
      const signed = r.invert ? -raw : raw;
      targets[r.param.id] = clamp(r.param.default + signed * r.scale, Math.min(r.param.min, r.param.max), Math.max(r.param.min, r.param.max));
    }

    let finalParams: Record<string, number> = { ...current };
    let physDeltaMax = 0;
    let physNormMax = 0;
    for (let s = 0; s < stepsPerWaypoint; s++) {
      t += dt;
      for (const [pid, tgt] of Object.entries(targets)) {
        current[pid] = current[pid]! + (tgt - current[pid]!) * alpha;
      }
      if (includeBreath) {
        const bp = paramMap.get('ParamBreath')!;
        const lo = Math.min(bp.min, bp.max);
        const hi = Math.max(bp.min, bp.max);
        const wave = 0.5 + 0.5 * Math.sin(t * Math.PI * 0.65);
        current.ParamBreath = lo + (hi - lo) * wave;
      }
      if (includeBlink) {
        // 每 3.6s 触发一次约 0.2s 的自然眨眼闭合脉冲。
        const phase = t % 3.6;
        const openVal = phase < 0.1 ? 1 - phase / 0.1 : phase < 0.2 ? (phase - 0.1) / 0.1 : 1;
        for (const bid of blinkIds) {
          const bp = paramMap.get(bid)!;
          current[bid] = clamp(openVal, Math.min(bp.min, bp.max), Math.max(bp.min, bp.max));
        }
      }
      const animSnapshot = { ...current };
      if (includePhysics) {
        const out: Record<string, number> = {};
        applyPhysicsOverridesStep(project, engines, animSnapshot, out, dt, null);
        physDeltaMax = 0;
        physNormMax = 0;
        for (const [k, v] of Object.entries(out)) {
          const d = Math.abs(v - (animSnapshot[k] ?? 0));
          if (d > physDeltaMax) physDeltaMax = d;
          const p = paramMap.get(k);
          const span = p ? Math.abs(p.max - p.min) : 0;
          if (span > 1e-4) {
            const norm = d / span;
            if (norm > physNormMax) physNormMax = norm;
          }
        }
        finalParams = out;
      } else {
        finalParams = animSnapshot;
      }
    }

    const sc = evaluateProject(project, finalParams, { bypassCache: true });
    const geom = computeSceneMetricsLite(sc, restScene);
    totalFlipped += geom.flippedTriangles;
    totalDegenerate += geom.degenerateTriangles;
    totalInvalidGeometry += geom.invalidGeometry;
    if (geom.maxEdgeStretch > maxEdgeStretch) maxEdgeStretch = geom.maxEdgeStretch;
    physDeltaSum += physDeltaMax;
    physNormSum += physNormMax;
    samples.push({
      index: wi,
      label: wp.label,
      cursor: [nx, ny],
      time: round3(t),
      params: finalParams,
      physicsDeltaMax: round3(physDeltaMax),
      flippedTriangles: geom.flippedTriangles,
      degenerateTriangles: geom.degenerateTriangles,
      invalidGeometry: geom.invalidGeometry,
      maxEdgeStretch: Number.isFinite(geom.maxEdgeStretch) ? round3(geom.maxEdgeStretch) : Infinity,
    });
  }

  const coveragePct =
    opts.mapping !== undefined
      ? 100
      : Math.round((activeRules.length / DEFAULT_STANDARD_RULES.length) * 100);
  const avgPhysicsDelta = samples.length > 0 ? round3(physDeltaSum / samples.length) : 0;
  const avgPhysicsNorm = samples.length > 0 ? physNormSum / samples.length : 0;

  return {
    preset,
    boundParameters: activeRules.map((r) => r.param.id),
    missingStandardParameters,
    trackingCoveragePct: coveragePct,
    physicsResponsiveness: includePhysics ? Math.min(100, Math.round(avgPhysicsNorm * 100)) : 0,
    includePhysics,
    includeBreath,
    includeBlink,
    smoothingSec,
    holdSec,
    fps,
    samples,
    summary: {
      totalFlipped,
      totalDegenerate,
      totalInvalidGeometry,
      maxEdgeStretch: Number.isFinite(maxEdgeStretch) ? round3(maxEdgeStretch) : Infinity,
      avgPhysicsDelta,
    },
  };
}

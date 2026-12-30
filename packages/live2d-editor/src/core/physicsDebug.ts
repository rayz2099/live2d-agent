/**
 * Physics3 冲突诊断、混合覆盖策略求值与调试仿真引擎（纯 TS）。
 *
 * 直接定位「同一输出参数同时被手写动画曲线与高权重物理覆盖」引发的帧间突变/顿挫，
 * 并通过 authoring.physicsBlendOverrides 提供按组/按片段隔离调优。
 */

import { clamp } from './curvatureRig';
import type { Live2dProject, PhysicsBlendMode, PhysicsBlendOverride, PhysicsGroup } from './model';
import { evaluateClip } from './motion';
import { PhysicsEngine } from './physics';

export const PHYSICS_BLEND_MODES: readonly PhysicsBlendMode[] = [
  'animation_only',
  'physics_only',
  'additive',
  'override',
  'weighted',
  'baked',
];

export interface PhysicsConflict {
  code:
    | 'CURVE_PHYSICS_OVERWRITE'
    | 'MULTI_GROUP_SAME_OUTPUT'
    | 'PHYSICS_SELF_FEEDBACK'
    | 'UNKNOWN_PARAM_REF';
  severity: 'high' | 'medium';
  groupId: string;
  parameter?: string;
  clipId?: string;
  message: string;
}

export interface PhysicsConflictReport {
  conflicts: PhysicsConflict[];
  summary: {
    total: number;
    high: number;
    medium: number;
    affectedGroups: string[];
    affectedParameters: string[];
  };
  overrides: PhysicsBlendOverride[];
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/** 查找针对某物理组（优先匹配 clipId，其次全局）的覆盖策略。 */
export function resolvePhysicsOverride(
  project: Live2dProject,
  groupId: string,
  clipId?: string | null,
): PhysicsBlendOverride | undefined {
  const list = project.authoring.physicsBlendOverrides ?? [];
  if (clipId) {
    const exact = list.find((o) => o.groupId === groupId && o.clipId === clipId);
    if (exact) return exact;
  }
  return list.find((o) => o.groupId === groupId && (o.clipId === null || o.clipId === undefined));
}

/** 扫描物理组与动画曲线间的覆写、重复输出、自反馈和悬空参数引用；按每个 clip 独立解析 override 避免全局状态掩盖片段级启用。 */
export function detectPhysicsConflicts(project: Live2dProject, clipId?: string): PhysicsConflictReport {
  const conflicts: PhysicsConflict[] = [];
  const paramSet = new Set(project.parameters.map((p) => p.id));
  const clips = clipId
    ? project.clips.filter((c) => c.id === clipId || c.name === clipId)
    : project.clips;
  if (clipId && clips.length === 0) {
    throw new Error(`detectPhysicsConflicts 未找到动作片段: ${clipId}`);
  }

  const affectedGroups = new Set<string>();
  const affectedParams = new Set<string>();
  const reportedMulti = new Set<string>();

  for (const g of project.physics.groups) {
    const inputIds = new Set<string>();
    for (const inp of g.inputs) {
      inputIds.add(inp.parameter);
      if (!paramSet.has(inp.parameter)) {
        conflicts.push({
          code: 'UNKNOWN_PARAM_REF',
          severity: 'high',
          groupId: g.id,
          parameter: inp.parameter,
          message: `物理组 "${g.name}" (${g.id}) 输入引用了不存在的参数 ${inp.parameter}`,
        });
        affectedGroups.add(g.id);
        affectedParams.add(inp.parameter);
      }
    }

    for (const out of g.outputs) {
      if (!paramSet.has(out.parameter)) {
        conflicts.push({
          code: 'UNKNOWN_PARAM_REF',
          severity: 'high',
          groupId: g.id,
          parameter: out.parameter,
          message: `物理组 "${g.name}" (${g.id}) 输出引用了不存在的参数 ${out.parameter}`,
        });
        affectedGroups.add(g.id);
        affectedParams.add(out.parameter);
        continue;
      }
      if (inputIds.has(out.parameter)) {
        conflicts.push({
          code: 'PHYSICS_SELF_FEEDBACK',
          severity: 'high',
          groupId: g.id,
          parameter: out.parameter,
          message: `物理组 "${g.name}" (${g.id}) 的输出参数 ${out.parameter} 同时作为输入，易导致震荡发散`,
        });
        affectedGroups.add(g.id);
        affectedParams.add(out.parameter);
      }
    }
  }

  const evalScopes: Array<{ id: string | undefined; name: string; curves: typeof project.clips[number]['curves'] }> =
    clips.length > 0
      ? clips.map((c) => ({ id: c.id, name: c.name, curves: c.curves }))
      : [{ id: undefined, name: '(全局)', curves: [] }];

  for (const scope of evalScopes) {
    const outputOwners = new Map<string, string[]>();
    for (const g of project.physics.groups) {
      const ov = resolvePhysicsOverride(project, g.id, scope.id);
      const mode = ov?.mode ?? 'override';
      const active = ov?.enabled !== false && mode !== 'animation_only' && mode !== 'baked';
      if (!active) continue;

      for (const out of g.outputs) {
        if (!paramSet.has(out.parameter)) continue;
        const owners = outputOwners.get(out.parameter) ?? [];
        if (!owners.includes(g.id)) owners.push(g.id);
        outputOwners.set(out.parameter, owners);

        if (scope.id && mode !== 'additive') {
          const hasCurve = scope.curves.some((c) => c.parameter === out.parameter);
          if (hasCurve) {
            const isHigh = out.weight >= 80 && mode !== 'weighted';
            conflicts.push({
              code: 'CURVE_PHYSICS_OVERWRITE',
              severity: isHigh ? 'high' : 'medium',
              groupId: g.id,
              parameter: out.parameter,
              clipId: scope.id,
              message: `片段 "${scope.name}" 手写曲线与物理组 "${g.name}" (${g.id}, weight=${out.weight}, mode=${mode}) 同时驱动 ${out.parameter}，易造成帧间顿挫跳变`,
            });
            affectedGroups.add(g.id);
            affectedParams.add(out.parameter);
          }
        }
      }
    }

    for (const [paramId, owners] of outputOwners.entries()) {
      if (owners.length > 1) {
        const key = `${scope.id ?? '*'}:${paramId}:${[...owners].sort().join(',')}`;
        if (reportedMulti.has(key)) continue;
        reportedMulti.add(key);
        for (const gid of owners) affectedGroups.add(gid);
        affectedParams.add(paramId);
        conflicts.push({
          code: 'MULTI_GROUP_SAME_OUTPUT',
          severity: 'high',
          groupId: owners[0]!,
          parameter: paramId,
          ...(scope.id ? { clipId: scope.id } : {}),
          message: `多个启用的物理组 (${owners.join(', ')}) 在${scope.id ? `片段 "${scope.name}" ` : '全局'}同时写入参数 ${paramId}`,
        });
      }
    }
  }

  return {
    conflicts,
    summary: {
      total: conflicts.length,
      high: conflicts.filter((c) => c.severity === 'high').length,
      medium: conflicts.filter((c) => c.severity === 'medium').length,
      affectedGroups: [...affectedGroups],
      affectedParameters: [...affectedParams],
    },
    overrides: [...(project.authoring.physicsBlendOverrides ?? [])],
  };
}

interface ParamProposal {
  mode: PhysicsBlendMode;
  weight: number;
  physVal: number;
}

function aggregateParamProposals(
  param: { default: number; min: number; max: number },
  animVal: number,
  proposals: readonly ParamProposal[],
): number {
  const lo = Math.min(param.min, param.max);
  const hi = Math.max(param.min, param.max);
  if (proposals.length === 1) {
    const p = proposals[0]!;
    if (p.mode === 'additive') return clamp(animVal + (p.physVal - param.default), lo, hi);
    if (p.mode === 'weighted') return clamp(animVal * (1 - p.weight) + p.physVal * p.weight, lo, hi);
    return clamp(p.physVal, lo, hi);
  }
  // 多组共享输出参数时采用顺序无关聚合，保证交换 groups 数组顺序结果完全一致。
  if (proposals.every((p) => p.mode === 'additive')) {
    let delta = 0;
    for (const p of proposals) delta += p.physVal - param.default;
    return clamp(animVal + delta, lo, hi);
  }
  let wSum = 0;
  let vSum = 0;
  for (const p of proposals) {
    const w = p.mode === 'weighted' ? p.weight : 1;
    const candidate = p.mode === 'additive' ? animVal + (p.physVal - param.default) : p.physVal;
    vSum += candidate * w;
    wSum += w;
  }
  if (wSum <= 1e-8) return clamp(animVal, lo, hi);
  return clamp(vSum / wSum, lo, hi);
}

/**
 * 依据 physicsBlendOverrides 将物理仿真步进与手写动画参数按组混合写入 outParams。
 * 每个物理组均读取不可变的 animParams 基线并按顺序无关策略聚合共享输出参数。
 */
export function applyPhysicsOverridesStep(
  project: Live2dProject,
  engines: ReadonlyMap<string, PhysicsEngine>,
  animParams: Readonly<Record<string, number>>,
  outParams: Record<string, number>,
  dt: number,
  clipId?: string | null,
  overrideModes?: Readonly<Record<string, { mode?: PhysicsBlendMode; weight?: number; enabled?: boolean }>>,
): void {
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  for (const [k, v] of Object.entries(animParams)) outParams[k] = v;

  const proposalsByParam = new Map<string, ParamProposal[]>();
  for (const g of project.physics.groups) {
    const engine = engines.get(g.id);
    if (!engine) continue;
    const saved = resolvePhysicsOverride(project, g.id, clipId);
    const adHoc = overrideModes?.[g.id];
    const enabled = adHoc?.enabled ?? saved?.enabled ?? true;
    const mode: PhysicsBlendMode = adHoc?.mode ?? saved?.mode ?? 'override';
    const weight = clamp(adHoc?.weight ?? saved?.weight ?? 0.5, 0, 1);

    if (!enabled || mode === 'animation_only' || mode === 'baked') continue;

    // 统一从不可变 animParams 基线步进，避免前序物理组污染后序物理组输入。
    const physInput: Record<string, number> = { ...animParams };
    if (dt > 0) engine.evaluate(physInput, dt);
    else engine.stabilization(physInput);

    for (const out of g.outputs) {
      const p = paramMap.get(out.parameter);
      if (!p) continue;
      const animVal = animParams[out.parameter] ?? p.default;
      const physVal = physInput[out.parameter] ?? animVal;
      const list = proposalsByParam.get(out.parameter) ?? [];
      list.push({ mode, weight, physVal });
      proposalsByParam.set(out.parameter, list);
    }
  }

  for (const [paramId, proposals] of proposalsByParam.entries()) {
    const p = paramMap.get(paramId)!;
    const animVal = animParams[paramId] ?? p.default;
    outParams[paramId] = aggregateParamProposals(p, animVal, proposals);
  }
}

export interface PhysicsDebugSimOptions {
  clipId?: string;
  startTime?: number;
  endTime?: number;
  fps?: number;
  groupIds?: readonly string[];
  wind?: { x: number; y: number };
  gravity?: { x: number; y: number };
  overrideModes?: Record<string, { mode?: PhysicsBlendMode; weight?: number; enabled?: boolean }>;
}

/** 调试运行 Physics3，统计每个输出参数的速度/加速度/加加速度峰值、顿挫时间戳及精简曲线样本。 */
export function debugSimulatePhysics(project: Live2dProject, opts: PhysicsDebugSimOptions = {}) {
  const clip = opts.clipId
    ? project.clips.find((c) => c.id === opts.clipId || c.name === opts.clipId)
    : project.clips[0];
  if (opts.clipId && !clip) throw new Error(`debugSimulatePhysics 未找到片段: ${opts.clipId}`);
  const fps = Math.max(10, Math.min(60, Math.round(opts.fps ?? 30)));
  const start = Math.max(0, opts.startTime ?? 0);
  const end = opts.endTime ?? (clip ? clip.duration : 2);
  if (!(end > start)) throw new Error(`debugSimulatePhysics 区间非法：endTime (${end}) 必须大于 startTime (${start})`);
  const dt = 1 / fps;
  const totalFrames = Math.max(2, Math.min(1800, Math.round((end - start) * fps) + 1));

  const targetGroups: PhysicsGroup[] = opts.groupIds && opts.groupIds.length > 0
    ? project.physics.groups.filter((g) => opts.groupIds!.includes(g.id))
    : project.physics.groups;
  const engines = new Map<string, PhysicsEngine>();
  const t0Params = clip
    ? evaluateClip(clip, 0, { ...project.restPose }, 1, { roles: project.parameterRoles }).parameters
    : { ...project.restPose };
  for (const g of targetGroups) {
    const eng = new PhysicsEngine({ fps: project.physics.fps, groups: [g] }, project.parameters, {
      wind: opts.wind,
      gravity: opts.gravity,
    });
    // 统一从动画起点 t=0 落位，避免 startTime>0 时“以末态初始化再从头预热”的混态偏差。
    eng.stabilization({ ...t0Params });
    engines.set(g.id, eng);
  }

  const outParamIds = [...new Set(targetGroups.flatMap((g) => g.outputs.map((o) => o.parameter)))];
  const samples = new Map<string, Array<{ t: number; anim: number; phys: number }>>();
  for (const pid of outParamIds) samples.set(pid, []);

  // 从 t=0 单调预热到 start（含残余非整数步长），确保切片结果与完整模拟完全一致。
  let startOut: Record<string, number> = {};
  if (start > 0) {
    const warmSteps = Math.floor(start * fps);
    for (let w = 1; w <= warmSteps; w++) {
      const wt = w * dt;
      const base = clip
        ? evaluateClip(clip, wt, { ...project.restPose }, 1, { roles: project.parameterRoles }).parameters
        : { ...project.restPose };
      startOut = {};
      applyPhysicsOverridesStep(project, engines, base, startOut, dt, clip?.id, opts.overrideModes);
    }
    const remain = start - warmSteps * dt;
    if (remain > 1e-6) {
      const baseStart = clip
        ? evaluateClip(clip, start, { ...project.restPose }, 1, { roles: project.parameterRoles }).parameters
        : { ...project.restPose };
      startOut = {};
      applyPhysicsOverridesStep(project, engines, baseStart, startOut, remain, clip?.id, opts.overrideModes);
    }
  } else {
    applyPhysicsOverridesStep(project, engines, t0Params, startOut, 0, clip?.id, opts.overrideModes);
  }

  for (let i = 0; i < totalFrames; i++) {
    const t = Math.min(end, start + i * dt);
    const anim = clip
      ? evaluateClip(clip, t, { ...project.restPose }, 1, { roles: project.parameterRoles }).parameters
      : { ...project.restPose };
    const out: Record<string, number> = {};
    if (i === 0) {
      Object.assign(out, startOut);
    } else {
      applyPhysicsOverridesStep(project, engines, anim, out, dt, clip?.id, opts.overrideModes);
    }
    for (const pid of outParamIds) {
      samples.get(pid)!.push({
        t: round3(t),
        anim: round3(anim[pid] ?? 0),
        phys: round3(out[pid] ?? anim[pid] ?? 0),
      });
    }
  }

  // 检查是否存在多组共享同一输出参数，显式输出 warnings。
  const sharedParams: string[] = [];
  for (const pid of outParamIds) {
    const owners = targetGroups.filter((g) => g.outputs.some((o) => o.parameter === pid)).map((g) => g.id);
    if (owners.length > 1) sharedParams.push(`${pid}(${owners.join(',')})`);
  }
  const warnings = sharedParams.length > 0 ? [`检测到多物理组共享输出参数，已使用顺序无关聚合：${sharedParams.join('；')}`] : [];

  const paramStats = outParamIds.map((pid) => {
    const arr = samples.get(pid)!;
    let maxVel = 0;
    let maxAccel = 0;
    let maxJerk = 0;
    let worstTime = arr[0]?.t ?? start;
    let maxDeltaVsAnim = 0;
    let prevVel = 0;
    let prevAccel = 0;
    for (let i = 0; i < arr.length; i++) {
      const dAnim = Math.abs(arr[i]!.phys - arr[i]!.anim);
      if (dAnim > maxDeltaVsAnim) maxDeltaVsAnim = dAnim;
      if (i === 0) continue;
      const stepDt = Math.max(1e-4, arr[i]!.t - arr[i - 1]!.t);
      const vel = (arr[i]!.phys - arr[i - 1]!.phys) / stepDt;
      const accel = (vel - prevVel) / stepDt;
      const jerk = (accel - prevAccel) / stepDt;
      if (Math.abs(vel) > maxVel) maxVel = Math.abs(vel);
      if (Math.abs(accel) > maxAccel) {
        maxAccel = Math.abs(accel);
        worstTime = arr[i]!.t;
      }
      if (Math.abs(jerk) > maxJerk) maxJerk = Math.abs(jerk);
      prevVel = vel;
      prevAccel = accel;
    }
    // 最多保留 60 个均匀采样点，避免大 JSON 挤占 LLM 上下文。
    const stride = Math.max(1, Math.ceil(arr.length / 60));
    const trace = arr.filter((_, idx) => idx % stride === 0 || idx === arr.length - 1);
    return {
      parameter: pid,
      maxVelocity: round3(maxVel),
      maxAcceleration: round3(maxAccel),
      maxJerk: round3(maxJerk),
      worstTime,
      maxDeltaVsAnim: round3(maxDeltaVsAnim),
      trace,
    };
  });

  paramStats.sort((a, b) => b.maxAcceleration - a.maxAcceleration);
  return {
    clipId: clip?.id ?? null,
    range: [start, end],
    fps,
    frames: totalFrames,
    groups: targetGroups.map((g) => g.id),
    parameters: paramStats,
    warnings,
  };
}

/** 启用或禁用指定物理组（可按 clipId 局部生效），写入 authoring.physicsBlendOverrides。 */
export function setPhysicsGroupEnabled(
  project: Live2dProject,
  groupId: string,
  enabled: boolean,
  clipId?: string | null,
): PhysicsBlendOverride {
  if (!project.physics.groups.some((g) => g.id === groupId)) {
    throw new Error(`未找到物理组: ${groupId}`);
  }
  let normalizedClipId: string | null = null;
  if (clipId) {
    const clip = project.clips.find((c) => c.id === clipId || c.name === clipId);
    if (!clip) throw new Error(`未找到动作片段: ${clipId}`);
    normalizedClipId = clip.id;
  }
  const list = [...(project.authoring.physicsBlendOverrides ?? [])];
  const idx = list.findIndex((o) => o.groupId === groupId && (o.clipId ?? null) === normalizedClipId);
  const next: PhysicsBlendOverride = {
    ...(idx >= 0 ? list[idx]! : { groupId, mode: 'override' as PhysicsBlendMode }),
    groupId,
    clipId: normalizedClipId,
    enabled,
  };
  if (idx >= 0) list[idx] = next;
  else list.push(next);
  project.authoring.physicsBlendOverrides = list;
  return next;
}

/** 配置物理组混合模式（override / physics_only / animation_only / additive / weighted / baked）。 */
export function setPhysicsBlendMode(
  project: Live2dProject,
  groupId: string,
  mode: PhysicsBlendMode,
  opts?: { clipId?: string | null; weight?: number; enabled?: boolean },
): PhysicsBlendOverride {
  if (!project.physics.groups.some((g) => g.id === groupId)) {
    throw new Error(`未找到物理组: ${groupId}`);
  }
  if (!PHYSICS_BLEND_MODES.includes(mode)) {
    throw new Error(`不支持的物理混合模式 "${String(mode)}"（允许：${PHYSICS_BLEND_MODES.join('/')}）`);
  }
  if (opts?.weight !== undefined && (!Number.isFinite(opts.weight) || opts.weight < 0 || opts.weight > 1)) {
    throw new Error(`physics blend weight 必须在 [0, 1] 内（收到 ${String(opts.weight)}）`);
  }
  let normalizedClipId: string | null = null;
  if (opts?.clipId) {
    const clip = project.clips.find((c) => c.id === opts.clipId || c.name === opts.clipId);
    if (!clip) throw new Error(`未找到动作片段: ${opts.clipId}`);
    normalizedClipId = clip.id;
  }
  const list = [...(project.authoring.physicsBlendOverrides ?? [])];
  const idx = list.findIndex((o) => o.groupId === groupId && (o.clipId ?? null) === normalizedClipId);
  const next: PhysicsBlendOverride = {
    groupId,
    clipId: normalizedClipId,
    mode,
    ...(opts?.weight !== undefined ? { weight: opts.weight } : idx >= 0 && list[idx]!.weight !== undefined ? { weight: list[idx]!.weight } : {}),
    ...(opts?.enabled !== undefined ? { enabled: opts.enabled } : idx >= 0 && list[idx]!.enabled !== undefined ? { enabled: list[idx]!.enabled } : {}),
  };
  if (idx >= 0) list[idx] = next;
  else list.push(next);
  project.authoring.physicsBlendOverrides = list;
  return next;
}

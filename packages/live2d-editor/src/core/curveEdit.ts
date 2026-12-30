/**
 * 贝塞尔曲线完整读取、局部控制柄精修与边界连续平滑引擎（纯 TS，对齐 Cubism CBezierPt / restrictedBeziers）。
 */

import type { Clip, Curve, CurveSegment, Live2dProject } from './model';
import { evaluateCurve, isClipBezierRestricted, solveCubicCardano } from './motion';

export interface SmoothCurveOptions {
  clipId?: string;
  parameterId: string;
  startTime?: number;
  endTime?: number;
  preserveExtrema?: boolean;
  preserveTiming?: boolean;
  continuity?: 'C1' | 'C2' | 'monotone';
  maxError?: number;
  windowSize?: number;
  /** 默认 true：将平滑后的关键帧与贝塞尔控制柄同步钳制在参数合法 [min, max] 范围内。 */
  clampToParameterRange?: boolean;
  /** 默认：continuity!=='C2' 时为 true；使用 Fritsch-Carlson 单调斜率缩放杜绝段内过冲。 */
  preventOvershoot?: boolean;
  /** 默认 true：锁定平滑区间左右接缝处的一阶导数，避免修好局部顿挫却撕裂边界。 */
  preserveBoundaryContinuity?: boolean;
}

export interface FullCurveSegmentRecord {
  index: number;
  startTime: number;
  startValue: number;
  kind: CurveSegment['kind'];
  time: number;
  value: number;
  c1Time?: number;
  c1Value?: number;
  c2Time?: number;
  c2Value?: number;
}

export interface CurveHandleEdit {
  segmentIndex?: number;
  time?: number;
  kind?: CurveSegment['kind'];
  value?: number;
  c1Time?: number;
  c1Value?: number;
  c2Time?: number;
  c2Value?: number;
}

export interface EditCurveHandlesOptions {
  clipId?: string;
  parameterId: string;
  edits: readonly CurveHandleEdit[];
  allowUnrestricted?: boolean;
  clampToParameterRange?: boolean;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function findClipLocal(project: Live2dProject, clipId?: string): Clip {
  const clip = clipId
    ? project.clips.find((c) => c.id === clipId || c.name === clipId)
    : project.clips[0];
  if (!clip) throw new Error(clipId ? `未找到动作片段：${clipId}` : '当前工程无可用动作片段');
  return clip;
}

/** 收集单条曲线的全部关键帧（首点 + 各段终点）。 */
export function collectCurveKeyframes(curve: Curve): Array<{ time: number; value: number }> {
  return [{ time: curve.startTime, value: curve.startValue }, ...curve.segments.map((s) => ({ time: s.time, value: s.value }))];
}

/** 采样曲线数值及一/二/三阶有限差分导数。 */
export function sampleCurveDerivatives(curve: Curve, start: number, end: number, rate: number, restricted: boolean) {
  const n = Math.max(4, Math.min(600, Math.floor((end - start) * rate) + 1));
  const dt = (end - start) / (n - 1);
  const ts: number[] = [];
  const vs: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = start + dt * i;
    ts.push(t);
    vs.push(evaluateCurve(curve, t, restricted));
  }
  const vels: number[] = [];
  const accs: number[] = [];
  const jerks: number[] = [];
  for (let i = 1; i < n; i++) vels.push((vs[i]! - vs[i - 1]!) / dt);
  for (let i = 1; i < vels.length; i++) accs.push((vels[i]! - vels[i - 1]!) / dt);
  for (let i = 1; i < accs.length; i++) jerks.push((accs[i]! - accs[i - 1]!) / dt);
  return { ts, vs, vels, accs, jerks, dt };
}

/** 解析求解三次贝塞尔段在 [0, 1] 上的真实极值（包含段内部凸包峰谷）。 */
export function computeBezierSegmentExtrema(
  v0: number,
  c1v: number,
  c2v: number,
  v1: number,
): { min: number; max: number } {
  let min = Math.min(v0, v1);
  let max = Math.max(v0, v1);
  const evalAt = (u: number) => {
    const o = 1 - u;
    return o * o * o * v0 + 3 * o * o * u * c1v + 3 * o * u * u * c2v + u * u * u * v1;
  };
  const a = -v0 + 3 * c1v - 3 * c2v + v1;
  const b = 2 * (v0 - 2 * c1v + c2v);
  const c = c1v - v0;
  const roots: number[] = [];
  if (Math.abs(a) < 1e-10) {
    if (Math.abs(b) > 1e-10) roots.push(-c / b);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sq = Math.sqrt(disc);
      roots.push((-b - sq) / (2 * a), (-b + sq) / (2 * a));
    }
  }
  for (const r of roots) {
    if (r > 0 && r < 1) {
      const val = evalAt(r);
      if (val < min) min = val;
      if (val > max) max = val;
    }
  }
  return { min, max };
}

/** 计算线段末端的精确一阶导数（dy/dt），stepped/inverseStepped 返回 null。 */
export function segmentEndSlope(seg: CurveSegment, t0: number, v0: number): number | null {
  const dt = seg.time - t0;
  if (!(dt > 1e-6)) return null;
  if (seg.kind === 'linear') return (seg.value - v0) / dt;
  if (seg.kind === 'bezier') {
    const span = Math.max(1e-6, seg.time - seg.c2Time);
    return (seg.value - seg.c2Value) / span;
  }
  return null;
}

/** 计算线段起点的精确一阶导数（dy/dt），stepped/inverseStepped 返回 null。 */
export function segmentStartSlope(seg: CurveSegment, t0: number, v0: number): number | null {
  const dt = seg.time - t0;
  if (!(dt > 1e-6)) return null;
  if (seg.kind === 'linear') return (seg.value - v0) / dt;
  if (seg.kind === 'bezier') {
    const span = Math.max(1e-6, seg.c1Time - t0);
    return (seg.c1Value - v0) / span;
  }
  return null;
}

/**
 * Thomas 追赶法求解三次样条（restrictedBeziers 1/3、2/3 时间点下内部严格 C2）：
 * 传入 leftSlope/rightSlope 时使用夹持边界（Clamped Cubic Spline），否则退回自然边界（y''=0）。
 */
export function solveNaturalCubicSlopes(
  pts: ReadonlyArray<{ time: number; value: number }>,
  leftSlope?: number | null,
  rightSlope?: number | null,
): number[] {
  const n = pts.length;
  if (n <= 1) return new Array<number>(n).fill(0);
  if (n === 2) {
    const dt = Math.max(1e-5, pts[1]!.time - pts[0]!.time);
    const s = (pts[1]!.value - pts[0]!.value) / dt;
    return [leftSlope ?? s, rightSlope ?? s];
  }
  const h = new Array<number>(n - 1);
  const dy = new Array<number>(n - 1);
  for (let i = 0; i < n - 1; i++) {
    h[i] = Math.max(1e-5, pts[i + 1]!.time - pts[i]!.time);
    dy[i] = pts[i + 1]!.value - pts[i]!.value;
  }
  const sub = new Array<number>(n).fill(0);
  const diag = new Array<number>(n).fill(0);
  const sup = new Array<number>(n).fill(0);
  const rhs = new Array<number>(n).fill(0);
  if (leftSlope !== undefined && leftSlope !== null && Number.isFinite(leftSlope)) {
    diag[0] = 1;
    sup[0] = 0;
    rhs[0] = leftSlope;
  } else {
    diag[0] = 2;
    sup[0] = 1;
    rhs[0] = (3 * dy[0]!) / h[0]!;
  }
  for (let i = 1; i < n - 1; i++) {
    const invPrev = 1 / h[i - 1]!;
    const invNext = 1 / h[i]!;
    sub[i] = invPrev;
    diag[i] = 2 * (invPrev + invNext);
    sup[i] = invNext;
    rhs[i] = 3 * (dy[i - 1]! * invPrev * invPrev + dy[i]! * invNext * invNext);
  }
  if (rightSlope !== undefined && rightSlope !== null && Number.isFinite(rightSlope)) {
    sub[n - 1] = 0;
    diag[n - 1] = 1;
    rhs[n - 1] = rightSlope;
  } else {
    sub[n - 1] = 1;
    diag[n - 1] = 2;
    rhs[n - 1] = (3 * dy[n - 2]!) / h[n - 2]!;
  }

  const cp = new Array<number>(n).fill(0);
  const dp = new Array<number>(n).fill(0);
  cp[0] = sup[0]! / diag[0]!;
  dp[0] = rhs[0]! / diag[0]!;
  for (let i = 1; i < n; i++) {
    const denom = diag[i]! - sub[i]! * cp[i - 1]!;
    cp[i] = i < n - 1 ? sup[i]! / denom : 0;
    dp[i] = (rhs[i]! - sub[i]! * dp[i - 1]!) / denom;
  }
  const m = new Array<number>(n).fill(0);
  m[n - 1] = dp[n - 1]!;
  for (let i = n - 2; i >= 0; i--) {
    m[i] = dp[i]! - cp[i]! * m[i + 1]!;
  }
  return m;
}

/** 构造兼容 Cubism restrictedBeziers（1/3、2/3 时间点）的贝塞尔段，支持真实 C2、边界夹持、单调防过冲与参数范围钳制。 */
export function fitRestrictedBezierSegments(
  pts: ReadonlyArray<{ time: number; value: number }>,
  continuity: 'C1' | 'C2' | 'monotone',
  opts: {
    preventOvershoot: boolean;
    clampRange?: [number, number];
    leftSlope?: number | null;
    rightSlope?: number | null;
  },
): { segments: CurveSegment[]; clampedHandleCount: number } {
  const n = pts.length;
  let slopes = new Array<number>(n).fill(0);
  const useMonotone = opts.preventOvershoot || continuity === 'monotone';
  if (n >= 2) {
    if (continuity === 'C2' && !useMonotone) {
      slopes = solveNaturalCubicSlopes(pts, opts.leftSlope, opts.rightSlope);
    } else {
      const defL = (pts[1]!.value - pts[0]!.value) / Math.max(1e-5, pts[1]!.time - pts[0]!.time);
      const defR = (pts[n - 1]!.value - pts[n - 2]!.value) / Math.max(1e-5, pts[n - 1]!.time - pts[n - 2]!.time);
      slopes[0] = opts.leftSlope !== undefined && opts.leftSlope !== null ? opts.leftSlope : defL;
      slopes[n - 1] = opts.rightSlope !== undefined && opts.rightSlope !== null ? opts.rightSlope : defR;
      for (let i = 1; i < n - 1; i++) {
        const dtPrev = Math.max(1e-5, pts[i]!.time - pts[i - 1]!.time);
        const dtNext = Math.max(1e-5, pts[i + 1]!.time - pts[i]!.time);
        const mPrev = (pts[i]!.value - pts[i - 1]!.value) / dtPrev;
        const mNext = (pts[i + 1]!.value - pts[i]!.value) / dtNext;
        slopes[i] =
          mPrev * mNext <= 0
            ? 0
            : useMonotone
              ? (mPrev * dtNext + mNext * dtPrev) / (dtPrev + dtNext)
              : 0.5 * (mPrev + mNext);
      }
      if (useMonotone) {
        // Fritsch-Carlson 半径 3 约束：保证每段贝塞尔导数不变号，严格消除过冲。
        for (let i = 0; i < n - 1; i++) {
          const dt = Math.max(1e-5, pts[i + 1]!.time - pts[i]!.time);
          const secant = (pts[i + 1]!.value - pts[i]!.value) / dt;
          if (Math.abs(secant) < 1e-9) {
            slopes[i] = 0;
            slopes[i + 1] = 0;
            continue;
          }
          const alpha = slopes[i]! / secant;
          const beta = slopes[i + 1]! / secant;
          const r2 = alpha * alpha + beta * beta;
          if (r2 > 9) {
            const tau = 3 / Math.sqrt(r2);
            slopes[i] = tau * alpha * secant;
            slopes[i + 1] = tau * beta * secant;
          }
        }
      }
    }
  }
  let clampedHandleCount = 0;
  const clampVal = (v: number, countHandle: boolean) => {
    if (!opts.clampRange) return v;
    const c = Math.max(opts.clampRange[0], Math.min(opts.clampRange[1], v));
    if (countHandle && Math.abs(c - v) > 1e-9) clampedHandleCount++;
    return c;
  };
  const segs: CurveSegment[] = [];
  for (let i = 0; i < n - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const dt = Math.max(1e-5, b.time - a.time);
    segs.push({
      kind: 'bezier',
      c1Time: a.time + dt / 3,
      c1Value: clampVal(a.value + (slopes[i]! * dt) / 3, true),
      c2Time: a.time + (dt * 2) / 3,
      c2Value: clampVal(b.value - (slopes[i + 1]! * dt) / 3, true),
      time: b.time,
      value: clampVal(b.value, false),
    });
  }
  return { segments: segs, clampedHandleCount };
}

/**
 * 在 splitT 处精确拆分单条曲线段（bezier 使用 Cardano + De Casteljau 细分），
 * 保证区间外的段几何形状与插值类型 100% 原样保留。
 */
export function splitSegmentAtTime(
  seg: CurveSegment,
  t0: number,
  v0: number,
  splitT: number,
  restricted: boolean,
): [CurveSegment, CurveSegment] {
  const t1 = seg.time;
  const v1 = seg.value;
  const span = Math.max(1e-9, t1 - t0);
  if (seg.kind === 'linear') {
    const u = clamp01((splitT - t0) / span);
    const vMid = v0 + (v1 - v0) * u;
    return [
      { kind: 'linear', time: splitT, value: vMid },
      { kind: 'linear', time: t1, value: v1 },
    ];
  }
  if (seg.kind === 'stepped') {
    return [
      { kind: 'stepped', time: splitT, value: v0 },
      { kind: 'stepped', time: t1, value: v1 },
    ];
  }
  if (seg.kind === 'inverseStepped') {
    return [
      { kind: 'inverseStepped', time: splitT, value: v1 },
      { kind: 'inverseStepped', time: t1, value: v1 },
    ];
  }
  const c1t = restricted ? t0 + span / 3 : seg.c1Time;
  const c2t = restricted ? t0 + (span * 2) / 3 : seg.c2Time;
  const u = restricted
    ? clamp01((splitT - t0) / span)
    : solveCubicCardano(
        t1 - 3 * c2t + 3 * c1t - t0,
        3 * c2t - 6 * c1t + 3 * t0,
        3 * c1t - 3 * t0,
        t0 - splitT,
      );
  const lerp = (a: number, b: number) => a + (b - a) * u;
  const t01 = lerp(t0, c1t);
  const t12 = lerp(c1t, c2t);
  const t23 = lerp(c2t, t1);
  const t012 = lerp(t01, t12);
  const t123 = lerp(t12, t23);
  const v01 = lerp(v0, seg.c1Value);
  const v12 = lerp(seg.c1Value, seg.c2Value);
  const v23 = lerp(seg.c2Value, v1);
  const v012 = lerp(v01, v12);
  const v123 = lerp(v12, v23);
  const vMid = lerp(v012, v123);
  return [
    { kind: 'bezier', c1Time: t01, c1Value: v01, c2Time: t012, c2Value: v012, time: splitT, value: vMid },
    { kind: 'bezier', c1Time: t123, c1Value: v123, c2Time: t23, c2Value: v23, time: t1, value: v1 },
  ];
}

function scanCurveRange(curve: Curve, paramDef: Live2dProject['parameters'][number] | undefined) {
  let minValue = Infinity;
  let maxValue = -Infinity;
  let outOfRangeCount = 0;
  let scanV0 = curve.startValue;
  for (const seg of curve.segments) {
    let segMin = Math.min(scanV0, seg.value);
    let segMax = Math.max(scanV0, seg.value);
    if (seg.kind === 'bezier') {
      const ext = computeBezierSegmentExtrema(scanV0, seg.c1Value, seg.c2Value, seg.value);
      segMin = ext.min;
      segMax = ext.max;
    }
    if (segMin < minValue) minValue = segMin;
    if (segMax > maxValue) maxValue = segMax;
    if (paramDef) {
      const pLo = Math.min(paramDef.min, paramDef.max);
      const pHi = Math.max(paramDef.min, paramDef.max);
      if (segMin < pLo - 1e-4 || segMax > pHi + 1e-4) outOfRangeCount++;
    }
    scanV0 = seg.value;
  }
  return {
    minValue: round3(Number.isFinite(minValue) ? minValue : 0),
    maxValue: round3(Number.isFinite(maxValue) ? maxValue : 0),
    paramMin: paramDef ? Math.min(paramDef.min, paramDef.max) : null,
    paramMax: paramDef ? Math.max(paramDef.min, paramDef.max) : null,
    outOfRangeCount,
  };
}

/** 完整读取单条参数曲线的每一段与控制柄（可选按时间范围筛选）。 */
export function readFullClipCurve(
  project: Live2dProject,
  opts: { clipId?: string; parameterId: string; startTime?: number; endTime?: number },
) {
  const clip = findClipLocal(project, opts.clipId);
  const curve = clip.curves.find((c) => c.parameter === opts.parameterId);
  if (!curve) throw new Error(`片段 ${clip.name} 中未找到参数曲线：${opts.parameterId}`);
  const paramDef = project.parameters.find((p) => p.id === curve.parameter);
  const segments: FullCurveSegmentRecord[] = [];
  let prevT = curve.startTime;
  let prevV = curve.startValue;
  for (let i = 0; i < curve.segments.length; i++) {
    const seg = curve.segments[i]!;
    const inRange =
      (opts.startTime === undefined || seg.time >= opts.startTime - 1e-6) &&
      (opts.endTime === undefined || prevT <= opts.endTime + 1e-6);
    if (inRange) {
      segments.push({
        index: i,
        startTime: round3(prevT),
        startValue: round3(prevV),
        kind: seg.kind,
        time: round3(seg.time),
        value: round3(seg.value),
        ...(seg.kind === 'bezier'
          ? {
              c1Time: round3(seg.c1Time),
              c1Value: round3(seg.c1Value),
              c2Time: round3(seg.c2Time),
              c2Value: round3(seg.c2Value),
            }
          : {}),
      });
    }
    prevT = seg.time;
    prevV = seg.value;
  }
  return {
    clipId: clip.id,
    parameterId: curve.parameter,
    restrictedBeziers: isClipBezierRestricted(clip),
    startTime: round3(curve.startTime),
    startValue: round3(curve.startValue),
    paramMin: paramDef ? Math.min(paramDef.min, paramDef.max) : null,
    paramMax: paramDef ? Math.max(paramDef.min, paramDef.max) : null,
    segmentCount: curve.segments.length,
    returnedSegments: segments.length,
    segments,
  };
}

function assertOptFiniteNum(val: unknown, label: string): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`${label} 必须是有限数字（收到 ${typeof val}: ${JSON.stringify(val)}）`);
  }
  return val;
}

/** 精确修改单条曲线指定段的插值类型、终点值与贝塞尔控制柄（两阶段预校验，严格遵守 restrictedBeziers 契约）。 */
export function editCurveSegmentHandles(project: Live2dProject, opts: EditCurveHandlesOptions) {
  const clip = findClipLocal(project, opts.clipId);
  const curve = clip.curves.find((c) => c.parameter === opts.parameterId);
  if (!curve) throw new Error(`片段 ${clip.name} 中未找到参数曲线：${opts.parameterId}`);
  if (!Array.isArray(opts.edits) || opts.edits.length === 0) {
    throw new Error('edit_handles 缺少非空 edits 数组');
  }
  const paramDef = project.parameters.find((p) => p.id === curve.parameter);
  const clamp = opts.clampToParameterRange !== false && Boolean(paramDef);
  const pLo = paramDef ? Math.min(paramDef.min, paramDef.max) : -Infinity;
  const pHi = paramDef ? Math.max(paramDef.min, paramDef.max) : Infinity;
  const clampV = (v: number) => (clamp ? Math.max(pLo, Math.min(pHi, v)) : v);
  const isRestricted = isClipBezierRestricted(clip);

  // 两阶段预校验：确保全部编辑项合法后再一次性写入，杜绝半写入或 NaN 污染曲线。
  const planned: Array<{ idx: number; nextSeg: CurveSegment; disableRestricted: boolean }> = [];
  for (let ei = 0; ei < opts.edits.length; ei++) {
    const rawEdit = opts.edits[ei];
    if (!rawEdit || typeof rawEdit !== 'object' || Array.isArray(rawEdit)) {
      throw new Error(`edit_handles.edits[${ei}] 必须是对象`);
    }
    const edit = rawEdit as CurveHandleEdit;
    const segIdxRaw = assertOptFiniteNum(edit.segmentIndex, `edit_handles.edits[${ei}].segmentIndex`);
    const editTime = assertOptFiniteNum(edit.time, `edit_handles.edits[${ei}].time`);
    const editVal = assertOptFiniteNum(edit.value, `edit_handles.edits[${ei}].value`);
    const editC1T = assertOptFiniteNum(edit.c1Time, `edit_handles.edits[${ei}].c1Time`);
    const editC1V = assertOptFiniteNum(edit.c1Value, `edit_handles.edits[${ei}].c1Value`);
    const editC2T = assertOptFiniteNum(edit.c2Time, `edit_handles.edits[${ei}].c2Time`);
    const editC2V = assertOptFiniteNum(edit.c2Value, `edit_handles.edits[${ei}].c2Value`);

    let idx = -1;
    if (segIdxRaw !== undefined) {
      if (!Number.isInteger(segIdxRaw) || segIdxRaw < 0 || segIdxRaw >= curve.segments.length) {
        throw new Error(`segmentIndex 越界：${String(segIdxRaw)}（合法 0..${curve.segments.length - 1}）`);
      }
      idx = segIdxRaw;
    } else if (editTime !== undefined) {
      idx = curve.segments.findIndex((s) => Math.abs(s.time - editTime) <= 1e-3);
      if (idx < 0) throw new Error(`未找到终点时刻接近 ${editTime}s 的曲线段`);
    } else {
      throw new Error('edit_handles 每条 edit 必须提供 segmentIndex 或 time');
    }

    const prevT = idx === 0 ? curve.startTime : curve.segments[idx - 1]!.time;
    const prevV = idx === 0 ? curve.startValue : curve.segments[idx - 1]!.value;
    const oldSeg = curve.segments[idx]!;
    const dt = oldSeg.time - prevT;
    const kind = edit.kind ?? oldSeg.kind;
    if (kind !== 'linear' && kind !== 'bezier' && kind !== 'stepped' && kind !== 'inverseStepped') {
      throw new Error(`不支持的曲线段类型：${String(kind)}`);
    }
    const nextValue = clampV(editVal ?? oldSeg.value);
    if (kind === 'bezier') {
      const defC1T = prevT + dt / 3;
      const defC2T = prevT + (dt * 2) / 3;
      const c1Time = editC1T ?? (oldSeg.kind === 'bezier' ? oldSeg.c1Time : defC1T);
      const c2Time = editC2T ?? (oldSeg.kind === 'bezier' ? oldSeg.c2Time : defC2T);
      const c1Off = Math.abs(c1Time - defC1T) > Math.max(1e-4, dt * 1e-3);
      const c2Off = Math.abs(c2Time - defC2T) > Math.max(1e-4, dt * 1e-3);
      let disableRestricted = false;
      if (isRestricted && (c1Off || c2Off)) {
        if (!opts.allowUnrestricted) {
          throw new Error(
            `当前片段开启 restrictedBeziers（控制柄时间须在段长 1/3 与 2/3 处），请省略 c1Time/c2Time 或显式传 allowUnrestricted=true`,
          );
        }
        disableRestricted = true;
      }
      if (c1Time < prevT || c1Time > oldSeg.time || c2Time < prevT || c2Time > oldSeg.time || c1Time > c2Time) {
        throw new Error(`控制柄时间必须满足 ${round3(prevT)} <= c1Time <= c2Time <= ${round3(oldSeg.time)}`);
      }
      const defC1V = prevV + (nextValue - prevV) / 3;
      const defC2V = prevV + ((nextValue - prevV) * 2) / 3;
      planned.push({
        idx,
        disableRestricted,
        nextSeg: {
          kind: 'bezier',
          c1Time,
          c1Value: clampV(editC1V ?? (oldSeg.kind === 'bezier' ? oldSeg.c1Value : defC1V)),
          c2Time,
          c2Value: clampV(editC2V ?? (oldSeg.kind === 'bezier' ? oldSeg.c2Value : defC2V)),
          time: oldSeg.time,
          value: nextValue,
        },
      });
    } else {
      planned.push({ idx, disableRestricted: false, nextSeg: { kind, time: oldSeg.time, value: nextValue } });
    }
  }

  const editedIndices: number[] = [];
  for (const item of planned) {
    if (item.disableRestricted) clip.restrictedBeziers = false;
    curve.segments[item.idx] = item.nextSeg;
    editedIndices.push(item.idx);
  }

  return {
    clipId: clip.id,
    parameterId: curve.parameter,
    restrictedBeziers: isClipBezierRestricted(clip),
    editedSegments: editedIndices.length,
    editedIndices,
    ...scanCurveRange(curve, paramDef),
  };
}

/**
 * 局部区间平滑动画曲线（在 startTime/endTime 精确拆分边界段，区间外原样保留并默认夹持边界斜率）。
 */
export function smoothClipCurve(project: Live2dProject, opts: SmoothCurveOptions) {
  const clip = findClipLocal(project, opts.clipId);
  const curve = clip.curves.find((c) => c.parameter === opts.parameterId);
  if (!curve) throw new Error(`片段 ${clip.name} 中未找到参数曲线：${opts.parameterId}`);
  const keys = collectCurveKeyframes(curve);
  if (keys.length < 3) {
    return { clipId: clip.id, parameterId: curve.parameter, modified: false, maxError: 0, maxJerkBefore: 0, maxJerkAfter: 0, keyframeCount: keys.length };
  }

  const restricted = isClipBezierRestricted(clip);
  const fullStart = keys[0]!.time;
  const fullEnd = keys[keys.length - 1]!.time;
  const start = Math.max(fullStart, opts.startTime ?? fullStart);
  const end = Math.min(fullEnd, opts.endTime ?? fullEnd);
  if (end <= start + 1e-4) throw new Error('smooth_curve 区间过短');

  const beforeDeriv = sampleCurveDerivatives(curve, start, end, 60, restricted);
  const maxJerkBefore = beforeDeriv.jerks.length ? Math.max(...beforeDeriv.jerks.map(Math.abs)) : 0;

  const eps = 1e-6;
  const inPts = keys.filter((k) => k.time >= start - eps && k.time <= end + eps);
  const preserveExtrema = opts.preserveExtrema !== false;
  const preserveTiming = opts.preserveTiming !== false;
  const winHalf = Math.max(1, Math.min(4, Math.floor((opts.windowSize ?? 5) / 2)));

  let workPts: Array<{ time: number; value: number }>;
  if (preserveTiming && inPts.length >= 3 && Math.abs(inPts[0]!.time - start) <= eps && Math.abs(inPts[inPts.length - 1]!.time - end) <= eps) {
    workPts = inPts.map((k) => ({ ...k }));
  } else if (preserveTiming && inPts.length >= 1) {
    const inner = inPts.filter((k) => k.time > start + eps && k.time < end - eps);
    workPts = [
      { time: start, value: evaluateCurve(curve, start, restricted) },
      ...inner.map((k) => ({ ...k })),
      { time: end, value: evaluateCurve(curve, end, restricted) },
    ];
    if (workPts.length < 3) {
      const sampleCount = Math.max(5, Math.min(60, Math.round((end - start) * 12) + 1));
      workPts = Array.from({ length: sampleCount }, (_, i) => {
        const t = start + ((end - start) * i) / (sampleCount - 1);
        return { time: t, value: evaluateCurve(curve, t, restricted) };
      });
    }
  } else {
    const sampleCount = Math.max(5, Math.min(60, Math.round((end - start) * 12) + 1));
    workPts = Array.from({ length: sampleCount }, (_, i) => {
      const t = start + ((end - start) * i) / (sampleCount - 1);
      return { time: t, value: evaluateCurve(curve, t, restricted) };
    });
  }

  const locked = new Set<number>([0, workPts.length - 1]);
  if (preserveExtrema) {
    for (let i = 1; i < workPts.length - 1; i++) {
      const pv = workPts[i - 1]!.value;
      const cv = workPts[i]!.value;
      const nv = workPts[i + 1]!.value;
      if ((cv >= pv && cv >= nv && (cv > pv || cv > nv)) || (cv <= pv && cv <= nv && (cv < pv || cv < nv))) {
        locked.add(i);
      }
    }
  }

  const smoothed = workPts.map((p) => ({ ...p }));
  let maxError = 0;
  for (let i = 0; i < workPts.length; i++) {
    if (locked.has(i)) continue;
    let wSum = 0;
    let vSum = 0;
    for (let k = -winHalf; k <= winHalf; k++) {
      const idx = Math.max(0, Math.min(workPts.length - 1, i + k));
      const wt = Math.exp(-(k * k) / Math.max(0.8, winHalf));
      wSum += wt;
      vSum += workPts[idx]!.value * wt;
    }
    const candidate = vSum / wSum;
    const err = Math.abs(candidate - workPts[i]!.value);
    if (opts.maxError !== undefined && opts.maxError > 0 && err > opts.maxError) {
      const sign = candidate >= workPts[i]!.value ? 1 : -1;
      smoothed[i]!.value = workPts[i]!.value + sign * opts.maxError;
    } else {
      smoothed[i]!.value = candidate;
    }
    const finalErr = Math.abs(smoothed[i]!.value - workPts[i]!.value);
    if (finalErr > maxError) maxError = finalErr;
  }

  const leftSegs: CurveSegment[] = [];
  const rightSegs: CurveSegment[] = [];
  let curT = curve.startTime;
  let curV = curve.startValue;
  for (const seg of curve.segments) {
    const t0 = curT;
    const v0 = curV;
    const t1 = seg.time;
    const v1 = seg.value;
    if (t1 <= start + eps) {
      leftSegs.push(seg);
    } else if (t0 >= end - eps) {
      rightSegs.push(seg);
    } else if (t0 < start - eps && t1 > end + eps) {
      const [left, rem] = splitSegmentAtTime(seg, t0, v0, start, restricted);
      const [, right] = splitSegmentAtTime(rem, start, left.value, end, restricted);
      leftSegs.push(left);
      rightSegs.push(right);
    } else if (t0 < start - eps) {
      const [left] = splitSegmentAtTime(seg, t0, v0, start, restricted);
      leftSegs.push(left);
    } else if (t1 > end + eps) {
      const [, right] = splitSegmentAtTime(seg, t0, v0, end, restricted);
      rightSegs.push(right);
    }
    curT = t1;
    curV = v1;
  }

  const preserveBoundary = opts.preserveBoundaryContinuity !== false;
  let leftSlopeTarget: number | null = null;
  let rightSlopeTarget: number | null = null;
  if (preserveBoundary && leftSegs.length > 0) {
    const lastL = leftSegs[leftSegs.length - 1]!;
    const prevLT = leftSegs.length >= 2 ? leftSegs[leftSegs.length - 2]!.time : curve.startTime;
    const prevLV = leftSegs.length >= 2 ? leftSegs[leftSegs.length - 2]!.value : curve.startValue;
    leftSlopeTarget = segmentEndSlope(lastL, prevLT, prevLV);
  }
  if (preserveBoundary && rightSegs.length > 0) {
    const firstR = rightSegs[0]!;
    const prevRT = smoothed[smoothed.length - 1]!.time;
    const prevRV = smoothed[smoothed.length - 1]!.value;
    rightSlopeTarget = segmentStartSlope(firstR, prevRT, prevRV);
  }

  const paramDef = project.parameters.find((p) => p.id === curve.parameter);
  const clampToRange = opts.clampToParameterRange !== false && Boolean(paramDef);
  const requestedContinuity = opts.continuity ?? 'monotone';
  const preventOvershoot = opts.preventOvershoot ?? requestedContinuity !== 'C2';
  if (requestedContinuity === 'C2' && preventOvershoot) {
    throw new Error(
      'continuity="C2" 与 preventOvershoot=true 互斥：真实 C2 三次样条允许轻微过冲，请显式传 preventOvershoot=false 或改用 continuity="monotone"',
    );
  }
  const clampRange: [number, number] | undefined =
    clampToRange && paramDef
      ? [Math.min(paramDef.min, paramDef.max), Math.max(paramDef.min, paramDef.max)]
      : undefined;
  if (clampRange) {
    for (const pt of smoothed) {
      pt.value = Math.max(clampRange[0], Math.min(clampRange[1], pt.value));
    }
  }

  const fitOut = fitRestrictedBezierSegments(smoothed, requestedContinuity, {
    preventOvershoot,
    clampRange,
    leftSlope: leftSlopeTarget,
    rightSlope: rightSlopeTarget,
  });
  const effectiveContinuity: 'C1' | 'C2' | 'monotone' =
    preventOvershoot || requestedContinuity === 'monotone'
      ? 'monotone'
      : requestedContinuity === 'C2' && fitOut.clampedHandleCount === 0
        ? 'C2'
        : 'C1';
  curve.segments = [...leftSegs, ...fitOut.segments, ...rightSegs];

  const firstMid = fitOut.segments[0];
  const lastMid = fitOut.segments[fitOut.segments.length - 1];
  const leftSlopeActual = firstMid ? segmentStartSlope(firstMid, smoothed[0]!.time, smoothed[0]!.value) : null;
  const rightSlopeActual =
    lastMid && smoothed.length >= 2
      ? segmentEndSlope(lastMid, smoothed[smoothed.length - 2]!.time, smoothed[smoothed.length - 2]!.value)
      : null;
  const leftDiff = leftSlopeTarget !== null && leftSlopeActual !== null ? Math.abs(leftSlopeActual - leftSlopeTarget) : 0;
  const rightDiff = rightSlopeTarget !== null && rightSlopeActual !== null ? Math.abs(rightSlopeActual - rightSlopeTarget) : 0;

  const afterDeriv = sampleCurveDerivatives(curve, start, end, 60, restricted);
  const maxJerkAfter = afterDeriv.jerks.length ? Math.max(...afterDeriv.jerks.map(Math.abs)) : 0;
  const rangeStats = scanCurveRange(curve, paramDef);

  return {
    clipId: clip.id,
    parameterId: curve.parameter,
    modified: true,
    range: [round3(start), round3(end)],
    maxError: round3(maxError),
    maxJerkBefore: round3(maxJerkBefore),
    maxJerkAfter: round3(maxJerkAfter),
    ...rangeStats,
    effectiveContinuity,
    clampedHandleCount: fitOut.clampedHandleCount,
    boundaryContinuity: {
      leftPreserved: leftSlopeTarget !== null,
      rightPreserved: rightSlopeTarget !== null,
      leftSlopeTarget: leftSlopeTarget !== null ? round3(leftSlopeTarget) : null,
      leftSlopeActual: leftSlopeActual !== null ? round3(leftSlopeActual) : null,
      rightSlopeTarget: rightSlopeTarget !== null ? round3(rightSlopeTarget) : null,
      rightSlopeActual: rightSlopeActual !== null ? round3(rightSlopeActual) : null,
      maxBoundarySlopeDiff: round3(Math.max(leftDiff, rightDiff)),
    },
    keyframeCount: curve.segments.length + 1,
  };
}

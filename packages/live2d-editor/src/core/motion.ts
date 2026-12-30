/**
 * motion3 曲线与动作片段求值器。
 *
 * 对齐 spec-motion3-eval.md：
 * - 支持 Linear / Stepped / InverseStepped / Restricted Bezier / Cardano 解析求解 Bezier。
 * - 支持余弦 FadeIn/Out 与 Model/Parameter/PartOpacity 三类目标曲线。
 */

import type { Clip, Curve, CurveSegment, ParameterRole, TargetCurve } from './model';

const DEFAULT_FADE_SECONDS = 1;

/** 统一动作片段的 restrictedBeziers 默认契约：未显式置为 false 时默认按 Cubism 限制型（1/3、2/3 时间点）求解。 */
export function isClipBezierRestricted(clip: Pick<Clip, 'restrictedBeziers'> | null | undefined): boolean {
  return clip?.restrictedBeziers !== false;
}

function clamp01(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return x;
}

/** 余弦缓动：motion3 FadeIn/Out 标准权重曲线。 */
export function easingSine(x: number): number {
  return 0.5 - 0.5 * Math.cos(clamp01(x) * Math.PI);
}

function cubicDeCasteljau(p0: number, p1: number, p2: number, p3: number, u: number): number {
  const v = 1 - u;
  return v * v * v * p0 + 3 * v * v * u * p1 + 3 * v * u * u * p2 + u * u * u * p3;
}

function cbrtSigned(x: number): number {
  return x < 0 ? -Math.cbrt(-x) : Math.cbrt(x);
}

function pickUnitRoot(roots: readonly number[]): number {
  let best = roots[0] ?? 0;
  let bestDist = Infinity;
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i]!;
    if (!Number.isFinite(r)) continue;
    if (r >= -1e-4 && r <= 1 + 1e-4) return clamp01(r);
    const dist = r < 0 ? -r : r - 1;
    if (dist < bestDist) {
      bestDist = dist;
      best = r;
    }
  }
  return clamp01(best);
}

/**
 * Cardano 三次方程解析求根：求解 a*u^3 + b*u^2 + c*u + d = 0 在 [0, 1] 内的实根。
 * 同时覆盖退化二次与线性情形，供非受限 motion3 Bezier 时间反解使用。
 */
export function solveCubicCardano(a: number, b: number, c: number, d: number): number {
  const eps = 1e-9;
  if (Math.abs(a) < eps) {
    if (Math.abs(b) < eps) {
      if (Math.abs(c) < eps) return 0;
      return clamp01(-d / c);
    }
    const disc2 = c * c - 4 * b * d;
    if (disc2 < 0) return clamp01(-c / (2 * b));
    const sq = Math.sqrt(disc2);
    return pickUnitRoot([(-c - sq) / (2 * b), (-c + sq) / (2 * b)]);
  }
  const p1 = b / a;
  const p2 = c / a;
  const p3 = d / a;
  const q = (3 * p2 - p1 * p1) / 9;
  const r = (9 * p1 * p2 - 27 * p3 - 2 * p1 * p1 * p1) / 54;
  const disc = q * q * q + r * r;
  const shift = p1 / 3;
  if (disc > 0) {
    const sq = Math.sqrt(disc);
    const s = cbrtSigned(r + sq);
    const t = cbrtSigned(r - sq);
    return pickUnitRoot([s + t - shift]);
  }
  if (Math.abs(disc) <= 1e-12) {
    const s = cbrtSigned(r);
    return pickUnitRoot([2 * s - shift, -s - shift]);
  }
  const rho = Math.sqrt(-q * q * q);
  const cosArg = clamp01((r / rho + 1) * 0.5) * 2 - 1;
  const theta = Math.acos(cosArg) / 3;
  const amp = 2 * Math.cbrt(rho);
  const twoPi3 = (Math.PI * 2) / 3;
  return pickUnitRoot([
    amp * Math.cos(theta) - shift,
    amp * Math.cos(theta + twoPi3) - shift,
    amp * Math.cos(theta + 2 * twoPi3) - shift,
  ]);
}

export interface EvaluatableCurve {
  startTime: number;
  startValue: number;
  segments: readonly CurveSegment[];
}

/** 计算单条曲线在 time 秒处的标量值。 */
export function evaluateCurve(
  curve: EvaluatableCurve,
  time: number,
  restricted = false,
): number {
  const segs = curve.segments;
  if (segs.length === 0 || time <= curve.startTime) return curve.startValue;
  let t0 = curve.startTime;
  let v0 = curve.startValue;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const t1 = seg.time;
    const v1 = seg.value;
    if (time <= t1) {
      const span = t1 - t0;
      if (span <= 0) return v1;
      if (seg.kind === 'linear') {
        const u = clamp01((time - t0) / span);
        return v0 + (v1 - v0) * u;
      }
      if (seg.kind === 'stepped') {
        return time >= t1 ? v1 : v0;
      }
      if (seg.kind === 'inverseStepped') {
        return time > t0 ? v1 : v0;
      }
      if (restricted) {
        const u = clamp01((time - t0) / span);
        return cubicDeCasteljau(v0, seg.c1Value, seg.c2Value, v1, u);
      }
      const a = t1 - 3 * seg.c2Time + 3 * seg.c1Time - t0;
      const b = 3 * seg.c2Time - 6 * seg.c1Time + 3 * t0;
      const c = 3 * seg.c1Time - 3 * t0;
      const d = t0 - time;
      const u = solveCubicCardano(a, b, c, d);
      return cubicDeCasteljau(v0, seg.c1Value, seg.c2Value, v1, u);
    }
    t0 = t1;
    v0 = v1;
  }
  return v0;
}

export interface ClipEvalOptions {
  roles?: readonly ParameterRole[];
  /** 片段自开始经过的秒数，用于单曲线独立 fadeIn。 */
  age?: number;
  /** 片段进入淡出后经过的秒数，用于单曲线独立 fadeOut。 */
  fadingElapsed?: number | null;
}

export interface EvaluatedClip {
  parameters: Record<string, number>;
  partOpacity: Record<string, number>;
  modelOpacity: number | null;
  eyeBlink: number | null;
  lipSync: number | null;
}

function collectRoleSet(roles: readonly ParameterRole[] | undefined, roleName: string): Set<string> {
  const out = new Set<string>();
  if (!roles) return out;
  for (let i = 0; i < roles.length; i++) {
    const r = roles[i]!;
    if (r.role !== roleName) continue;
    for (let k = 0; k < r.parameters.length; k++) {
      out.add(r.parameters[k]!);
    }
  }
  return out;
}

function resolveCurveWeight(
  curve: Curve,
  clip: Clip,
  fallbackFadeWeight: number,
  age: number | undefined,
  fadingElapsed: number | null | undefined,
): number {
  if (curve.fadeIn === null && curve.fadeOut === null) return fallbackFadeWeight;
  if (age === undefined) return fallbackFadeWeight;
  const fIn = curve.fadeIn !== null ? curve.fadeIn : (clip.fadeIn ?? DEFAULT_FADE_SECONDS);
  const fOut = curve.fadeOut !== null ? curve.fadeOut : (clip.fadeOut ?? DEFAULT_FADE_SECONDS);
  const wIn = fIn > 0 ? easingSine(age / fIn) : 1;
  let wOut = 1;
  if (fadingElapsed !== null && fadingElapsed !== undefined) {
    wOut = fOut > 0 ? 1 - easingSine(fadingElapsed / fOut) : 0;
  }
  return wIn * wOut;
}

/** 计算动作片段在 time 秒处叠加到 baseParams 后的结果。 */
export function evaluateClip(
  clip: Clip,
  time: number,
  baseParams: Record<string, number>,
  fadeWeight = 1,
  options?: ClipEvalOptions,
): EvaluatedClip {
  const restricted = isClipBezierRestricted(clip);
  const dur = Math.max(0, clip.duration);
  let t = time;
  if (clip.loop && dur > 0) {
    t = ((time % dur) + dur) % dur;
  } else {
    t = Math.min(Math.max(time, 0), dur);
  }
  const params: Record<string, number> = { ...baseParams };
  const partOpacity: Record<string, number> = {};
  let modelOpacity: number | null = null;
  let eyeBlink: number | null = null;
  let lipSync: number | null = null;

  const targetCurves: readonly TargetCurve[] = clip.targetCurves;
  for (let i = 0; i < targetCurves.length; i++) {
    const tc = targetCurves[i]!;
    const v = evaluateCurve(tc, t, restricted);
    if (tc.target.kind === 'partOpacity') {
      partOpacity[tc.target.part] = v;
    } else if (tc.target.kind === 'modelOpacity') {
      modelOpacity = v;
    } else if (tc.target.kind === 'eyeBlink') {
      eyeBlink = v;
    } else {
      lipSync = v;
    }
  }

  const eyeSet = eyeBlink !== null ? collectRoleSet(options?.roles, 'EyeBlink') : new Set<string>();
  const lipSet = lipSync !== null ? collectRoleSet(options?.roles, 'LipSync') : new Set<string>();
  const touched = new Set<string>();

  for (let i = 0; i < clip.curves.length; i++) {
    const c = clip.curves[i]!;
    const id = c.parameter;
    touched.add(id);
    const src = params[id] ?? 0;
    let v = evaluateCurve(c, t, restricted);
    if (eyeBlink !== null && eyeSet.has(id)) v *= eyeBlink;
    if (lipSync !== null && lipSet.has(id)) v += lipSync;
    const w = resolveCurveWeight(c, clip, fadeWeight, options?.age, options?.fadingElapsed);
    params[id] = src + (v - src) * w;
  }

  if (eyeBlink !== null) {
    for (const id of eyeSet) {
      if (touched.has(id)) continue;
      const src = params[id] ?? 0;
      params[id] = src + (src * eyeBlink - src) * fadeWeight;
    }
  }
  if (lipSync !== null) {
    for (const id of lipSet) {
      if (touched.has(id)) continue;
      const src = params[id] ?? 0;
      params[id] = src + lipSync * fadeWeight;
    }
  }

  return {
    parameters: params,
    partOpacity,
    modelOpacity,
    eyeBlink,
    lipSync,
  };
}

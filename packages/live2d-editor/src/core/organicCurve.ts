/**
 * 有机换向曲线合成与相位滞后派生（纯 TS，兼容 Cubism 5.3 restrictedBeziers）。
 *
 * 为何使用 1/3 与 2/3 时间控制点：
 * - 在 restrictedBeziers=true 与 false 两种求值器下值与导数完全一致；
 * - De Casteljau 任意位置切分后子段仍严格满足 1/3、2/3 时间约束，因此周期闭合与相位平移零重采样失真。
 */

import type { Curve, CurveSegment } from './model';

export interface ReversalPoint {
  time: number;
  value: number;
}

export interface OrganicCurveSpec {
  parameter: string;
  reversals: ReversalPoint[];
  duration: number;
  loop?: boolean;
  clampRange?: [number, number];
}

export interface LaggedCurveSpec {
  sourceCurve: Curve;
  targetParameter: string;
  duration: number;
  lagSec: number;
  scale?: number;
  offset?: number;
  clampRange?: [number, number];
}

interface CubicPiece {
  t0: number;
  v0: number;
  c1t: number;
  c1v: number;
  c2t: number;
  c2v: number;
  t1: number;
  v1: number;
  kind: CurveSegment['kind'];
}

const EPS = 1e-6;

function clampVal(v: number, range?: [number, number]): number {
  if (!range) return v;
  const [lo, hi] = range;
  return v < lo ? lo : v > hi ? hi : v;
}

function makeHermitePiece(t0: number, v0: number, t1: number, v1: number): CubicPiece {
  const dt = t1 - t0;
  return {
    t0,
    v0,
    c1t: t0 + dt / 3,
    c1v: v0,
    c2t: t0 + (dt * 2) / 3,
    c2v: v1,
    t1,
    v1,
    kind: 'bezier',
  };
}

function splitCubicValueAt(v0: number, v1: number, v2: number, v3: number, u: number): [
  [number, number, number, number],
  [number, number, number, number],
] {
  const p01 = v0 + (v1 - v0) * u;
  const p12 = v1 + (v2 - v1) * u;
  const p23 = v2 + (v3 - v2) * u;
  const p012 = p01 + (p12 - p01) * u;
  const p123 = p12 + (p23 - p12) * u;
  const mid = p012 + (p123 - p012) * u;
  return [
    [v0, p01, p012, mid],
    [mid, p123, p23, v3],
  ];
}

/** 将单个曲线段在指定时间点切分为左右两段（bezier 用 De Casteljau 保持精确 C1 与数值）。 */
function splitPieceAtTime(piece: CubicPiece, splitT: number): [CubicPiece, CubicPiece] {
  const dt = piece.t1 - piece.t0;
  const u = Math.max(0, Math.min(1, dt > EPS ? (splitT - piece.t0) / dt : 0));
  if (piece.kind === 'linear') {
    const midV = piece.v0 + (piece.v1 - piece.v0) * u;
    return [
      { ...piece, t1: splitT, v1: midV },
      { ...piece, t0: splitT, v0: midV },
    ];
  }
  if (piece.kind === 'stepped') {
    return [
      { ...piece, t1: splitT, v1: piece.v0 },
      { ...piece, t0: splitT, v0: piece.v0 },
    ];
  }
  if (piece.kind === 'inverseStepped') {
    return [
      { ...piece, t1: splitT, v1: piece.v1 },
      { ...piece, t0: splitT, v0: piece.v1 },
    ];
  }
  const [lt, rt] = splitCubicValueAt(piece.t0, piece.c1t, piece.c2t, piece.t1, u);
  const [lv, rv] = splitCubicValueAt(piece.v0, piece.c1v, piece.c2v, piece.v1, u);
  return [
    {
      t0: lt[0],
      v0: lv[0],
      c1t: lt[1],
      c1v: lv[1],
      c2t: lt[2],
      c2v: lv[2],
      t1: splitT,
      v1: lv[3],
      kind: 'bezier',
    },
    {
      t0: splitT,
      v0: rv[0],
      c1t: rt[1],
      c1v: rv[1],
      c2t: rt[2],
      c2v: rv[2],
      t1: rt[3],
      v1: rv[3],
      kind: 'bezier',
    },
  ];
}

function piecesToCurve(parameter: string, pieces: readonly CubicPiece[], fadeIn: number | null, fadeOut: number | null): Curve {
  if (pieces.length === 0) {
    throw new Error('生成有机曲线失败：有效分段数量为 0');
  }
  const segments: CurveSegment[] = pieces.map((p) => {
    if (p.kind === 'bezier') {
      return {
        kind: 'bezier',
        c1Time: p.c1t,
        c1Value: p.c1v,
        c2Time: p.c2t,
        c2Value: p.c2v,
        time: p.t1,
        value: p.v1,
      };
    }
    return { kind: p.kind, time: p.t1, value: p.v1 };
  });
  return {
    parameter,
    startTime: pieces[0]!.t0,
    startValue: pieces[0]!.v0,
    segments,
    fadeIn,
    fadeOut,
  };
}

function curveToPieces(curve: Curve): CubicPiece[] {
  const pieces: CubicPiece[] = [];
  let t0 = curve.startTime;
  let v0 = curve.startValue;
  for (const seg of curve.segments) {
    if (seg.time <= t0 + EPS) {
      t0 = seg.time;
      v0 = seg.value;
      continue;
    }
    if (seg.kind === 'bezier') {
      pieces.push({
        t0,
        v0,
        c1t: seg.c1Time,
        c1v: seg.c1Value,
        c2t: seg.c2Time,
        c2v: seg.c2Value,
        t1: seg.time,
        v1: seg.value,
        kind: 'bezier',
      });
    } else {
      const dt = seg.time - t0;
      pieces.push({
        t0,
        v0,
        c1t: t0 + dt / 3,
        c1v: v0,
        c2t: t0 + (dt * 2) / 3,
        c2v: seg.value,
        t1: seg.time,
        v1: seg.value,
        kind: seg.kind,
      });
    }
    t0 = seg.time;
    v0 = seg.value;
  }
  return pieces;
}

/** 将周期内片段平移 +lagSec 并精确在 [0, duration] 边界切分重拼，确保首尾零重采样闭合。 */
function wrapPiecesToWindow(rawPieces: readonly CubicPiece[], duration: number): CubicPiece[] {
  const wrapped: CubicPiece[] = [];
  for (const piece of rawPieces) {
    let shift = piece.t0;
    while (shift < 0) shift += duration;
    while (shift >= duration) shift -= duration;
    const delta = shift - piece.t0;
    const moved: CubicPiece = {
      ...piece,
      t0: piece.t0 + delta,
      c1t: piece.c1t + delta,
      c2t: piece.c2t + delta,
      t1: piece.t1 + delta,
    };
    if (moved.t1 <= duration + EPS) {
      wrapped.push({ ...moved, t1: Math.min(duration, moved.t1) });
    } else {
      const [left, right] = splitPieceAtTime(moved, duration);
      if (left.t1 - left.t0 > EPS) wrapped.push(left);
      const tail: CubicPiece = {
        ...right,
        t0: 0,
        c1t: right.c1t - duration,
        c2t: right.c2t - duration,
        t1: right.t1 - duration,
      };
      if (tail.t1 - tail.t0 > EPS) wrapped.push(tail);
    }
  }
  wrapped.sort((a, b) => a.t0 - b.t0);
  if (wrapped.length > 0) {
    wrapped[0] = { ...wrapped[0]!, t0: 0 };
    const lastIdx = wrapped.length - 1;
    wrapped[lastIdx] = { ...wrapped[lastIdx]!, t1: duration };
  }
  return wrapped;
}

/** 由极值反转点合成有机变速曲线（仅换向处速度为零，loop=true 时周期精确 C1 闭合）。 */
export function buildReversalOrganicCurve(spec: OrganicCurveSpec): Curve {
  if (!spec.parameter.trim()) throw new Error('generate_organic_curve 缺少 parameter');
  if (!Number.isFinite(spec.duration) || spec.duration <= 0) {
    throw new Error(`generate_organic_curve.duration 必须大于 0（收到 ${String(spec.duration)}）`);
  }
  if (!Array.isArray(spec.reversals) || spec.reversals.length < 2) {
    throw new Error('generate_organic_curve.reversals 至少需要 2 个反转点');
  }
  const pts: ReversalPoint[] = [];
  for (let i = 0; i < spec.reversals.length; i++) {
    const r = spec.reversals[i]!;
    if (!Number.isFinite(r.time) || !Number.isFinite(r.value)) {
      throw new Error(`reversals[${i}] 的 time 与 value 必须是有限数字`);
    }
    if (r.time < -EPS || r.time > spec.duration + EPS) {
      throw new Error(`reversals[${i}].time=${r.time} 超出片段时长 [0, ${spec.duration}]`);
    }
    pts.push({ time: Math.max(0, Math.min(spec.duration, r.time)), value: clampVal(r.value, spec.clampRange) });
  }
  pts.sort((a, b) => a.time - b.time);

  // 去重同刻点（保留后项）
  const dedup: ReversalPoint[] = [];
  for (const p of pts) {
    if (dedup.length > 0 && Math.abs(p.time - dedup[dedup.length - 1]!.time) <= EPS) {
      dedup[dedup.length - 1] = p;
    } else {
      dedup.push(p);
    }
  }
  if (dedup.length < 2) {
    throw new Error('generate_organic_curve.reversals 去重后至少需要 2 个不同时刻');
  }

  const loop = spec.loop !== false;
  const pieces: CubicPiece[] = [];
  if (loop) {
    const hasStart = dedup[0]!.time <= EPS;
    const hasEnd = dedup[dedup.length - 1]!.time >= spec.duration - EPS;
    if (hasStart && hasEnd) {
      for (let i = 1; i < dedup.length; i++) {
        pieces.push(makeHermitePiece(dedup[i - 1]!.time, dedup[i - 1]!.value, dedup[i]!.time, dedup[i]!.value));
      }
      // 强制闭环首尾同值（仅改末值确保 loop=true 严格连续）
      const last = pieces[pieces.length - 1]!;
      if (Math.abs(last.v1 - pieces[0]!.v0) > EPS) {
        pieces[pieces.length - 1] = makeHermitePiece(last.t0, last.v0, last.t1, pieces[0]!.v0);
      }
    } else {
      const cycle = hasEnd ? dedup.slice(0, -1) : dedup;
      for (let i = 0; i < cycle.length; i++) {
        const a = cycle[i]!;
        const b = cycle[(i + 1) % cycle.length]!;
        const t1 = i + 1 === cycle.length ? b.time + spec.duration : b.time;
        if (t1 - a.time <= EPS) continue;
        pieces.push(makeHermitePiece(a.time, a.value, t1, b.value));
      }
      return piecesToCurve(spec.parameter, wrapPiecesToWindow(pieces, spec.duration), null, null);
    }
  } else {
    for (let i = 1; i < dedup.length; i++) {
      pieces.push(makeHermitePiece(dedup[i - 1]!.time, dedup[i - 1]!.value, dedup[i]!.time, dedup[i]!.value));
    }
  }
  return piecesToCurve(spec.parameter, pieces, null, null);
}

/** 将源参数曲线按指定秒数相位滞后 + 缩放偏移派生至目标参数，保持周期精确闭合。 */
export function deriveLaggedCurve(spec: LaggedCurveSpec): Curve {
  if (!spec.targetParameter.trim()) throw new Error('deriveLaggedCurve 缺少 targetParameter');
  if (!Number.isFinite(spec.duration) || spec.duration <= 0) {
    throw new Error(`deriveLaggedCurve.duration 必须大于 0（收到 ${String(spec.duration)}）`);
  }
  if (!Number.isFinite(spec.lagSec)) throw new Error('deriveLaggedCurve.lagSec 必须是有限数字');
  const scale = spec.scale ?? 1;
  const offset = spec.offset ?? 0;
  if (!Number.isFinite(scale) || !Number.isFinite(offset)) {
    throw new Error('deriveLaggedCurve 的 scale 与 offset 必须是有限数字');
  }
  const srcPieces = curveToPieces(spec.sourceCurve);
  if (srcPieces.length === 0) throw new Error(`源曲线 "${spec.sourceCurve.parameter}" 为空，无法派生滞后曲线`);

  const shifted = srcPieces.map((p) => ({
    ...p,
    t0: p.t0 + spec.lagSec,
    c1t: p.c1t + spec.lagSec,
    c2t: p.c2t + spec.lagSec,
    t1: p.t1 + spec.lagSec,
    v0: clampVal(p.v0 * scale + offset, spec.clampRange),
    c1v: clampVal(p.c1v * scale + offset, spec.clampRange),
    c2v: clampVal(p.c2v * scale + offset, spec.clampRange),
    v1: clampVal(p.v1 * scale + offset, spec.clampRange),
  }));
  const wrapped = wrapPiecesToWindow(shifted, spec.duration);
  return piecesToCurve(spec.targetParameter, wrapped, spec.sourceCurve.fadeIn, spec.sourceCurve.fadeOut);
}

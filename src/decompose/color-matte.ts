/**
 * 确定性色彩软遮罩算子：
 * 供交叉部位（红发压白翼、飘带穿发、背景色晕）做 0..1 平滑像素级归属与过滤，
 * 避免硬多边形盲切挖洞或 EDT 向异色边缘拖出长条污迹。
 */
import type { RgbaBuffer } from "./types";

export type ColorChannel = "r" | "g" | "b";

export type ColorFilterSpec =
  | {
      mode: "target_color";
      targetRgbs: Array<[number, number, number]>;
      tolerance?: number;
      softness?: number;
      invert?: boolean;
      allOf?: ColorFilterSpec[];
    }
  | {
      mode: "exclude_color";
      excludeRgbs: Array<[number, number, number]>;
      tolerance?: number;
      softness?: number;
      invert?: boolean;
      allOf?: ColorFilterSpec[];
    }
  | {
      mode: "channel_diff";
      channelA: ColorChannel;
      channelB: ColorChannel;
      threshold: number;
      softness: number;
      invert?: boolean;
      allOf?: ColorFilterSpec[];
    }
  | {
      mode: "luma_range";
      min: number;
      max: number;
      softness?: number;
      invert?: boolean;
      allOf?: ColorFilterSpec[];
    }
  | {
      mode: "saturation_range";
      min: number;
      max: number;
      softness?: number;
      invert?: boolean;
      allOf?: ColorFilterSpec[];
    };

const VALID_CHANNELS = new Set<string>(["r", "g", "b"]);

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function assertFiniteRange(val: number, label: string, min: number, max: number): void {
  if (!Number.isFinite(val) || val < min || val > max) {
    throw new Error(`${label} 必须是 [${min}, ${max}] 内的有限数值（当前 ${String(val)}）`);
  }
}

function assertRgbList(list: unknown, label: string): void {
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`${label} 必须为非空 RGB 数组`);
  }
  for (let i = 0; i < list.length; i++) {
    const rgb = list[i];
    if (!Array.isArray(rgb) || rgb.length !== 3) {
      throw new Error(`${label}[${i}] 必须是 [r, g, b] 三元组`);
    }
    assertFiniteRange(Number(rgb[0]), `${label}[${i}][0]`, 0, 255);
    assertFiniteRange(Number(rgb[1]), `${label}[${i}][1]`, 0, 255);
    assertFiniteRange(Number(rgb[2]), `${label}[${i}][2]`, 0, 255);
  }
}

/** 显式校验 ColorFilterSpec 参数合法性，拒绝未知 mode 与越界阈值。 */
export function validateColorFilterSpec(filter: ColorFilterSpec, path = "colorFilter"): void {
  if (!filter || typeof filter !== "object") {
    throw new Error(`${path} 必须是对象`);
  }
  switch (filter.mode) {
    case "target_color":
      assertRgbList(filter.targetRgbs, `${path}.targetRgbs`);
      if (filter.tolerance !== undefined) assertFiniteRange(filter.tolerance, `${path}.tolerance`, 0, 442);
      if (filter.softness !== undefined) assertFiniteRange(filter.softness, `${path}.softness`, 0, 442);
      break;
    case "exclude_color":
      assertRgbList(filter.excludeRgbs, `${path}.excludeRgbs`);
      if (filter.tolerance !== undefined) assertFiniteRange(filter.tolerance, `${path}.tolerance`, 0, 442);
      if (filter.softness !== undefined) assertFiniteRange(filter.softness, `${path}.softness`, 0, 442);
      break;
    case "channel_diff":
      if (!VALID_CHANNELS.has(filter.channelA) || !VALID_CHANNELS.has(filter.channelB)) {
        throw new Error(`${path}.channelA/channelB 仅支持 r/g/b`);
      }
      assertFiniteRange(filter.threshold, `${path}.threshold`, -255, 255);
      assertFiniteRange(filter.softness, `${path}.softness`, 0.001, 510);
      break;
    case "luma_range":
      assertFiniteRange(filter.min, `${path}.min`, 0, 255);
      assertFiniteRange(filter.max, `${path}.max`, 0, 255);
      if (filter.min > filter.max) {
        throw new Error(`${path}.min (${filter.min}) 不能大于 max (${filter.max})`);
      }
      if (filter.softness !== undefined) assertFiniteRange(filter.softness, `${path}.softness`, 0, 255);
      break;
    case "saturation_range":
      assertFiniteRange(filter.min, `${path}.min`, 0, 1);
      assertFiniteRange(filter.max, `${path}.max`, 0, 1);
      if (filter.min > filter.max) {
        throw new Error(`${path}.min (${filter.min}) 不能大于 max (${filter.max})`);
      }
      if (filter.softness !== undefined) assertFiniteRange(filter.softness, `${path}.softness`, 0, 1);
      break;
    default:
      throw new Error(`不支持的 ${path}.mode: ${String((filter as { mode?: unknown }).mode)}`);
  }

  if (filter.allOf !== undefined) {
    if (!Array.isArray(filter.allOf)) {
      throw new Error(`${path}.allOf 必须是数组`);
    }
    for (let i = 0; i < filter.allOf.length; i++) {
      validateColorFilterSpec(filter.allOf[i]!, `${path}.allOf[${i}]`);
    }
  }
}

/** 人眼感知加权 RGB 欧氏距离（红 0.30 / 绿 0.59 / 蓝 0.11 权重，最大约 255）。 */
function weightedRgbDist(
  r: number,
  g: number,
  b: number,
  tr: number,
  tg: number,
  tb: number,
): number {
  const dr = r - tr;
  const dg = g - tg;
  const db = b - tb;
  return Math.sqrt(0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db);
}

function channelOffset(ch: ColorChannel): 0 | 1 | 2 {
  if (ch === "r") return 0;
  if (ch === "g") return 1;
  return 2;
}

function evaluateSingleFilter(rgba: RgbaBuffer, filter: ColorFilterSpec, out: Float32Array): void {
  const data = rgba.data;
  const total = rgba.width * rgba.height;
  const inv = filter.invert === true;

  if (filter.mode === "target_color" || filter.mode === "exclude_color") {
    const isExclude = filter.mode === "exclude_color";
    const list = isExclude ? filter.excludeRgbs : filter.targetRgbs;
    const tol = filter.tolerance ?? 36;
    const soft = filter.softness ?? 16;
    for (let i = 0; i < total; i++) {
      const o = i * 4;
      const r = data[o]!;
      const g = data[o + 1]!;
      const b = data[o + 2]!;
      let minDist = Infinity;
      for (let k = 0; k < list.length; k++) {
        const t = list[k]!;
        const d = weightedRgbDist(r, g, b, t[0], t[1], t[2]);
        if (d < minDist) minDist = d;
      }
      const match = soft > 0 ? 1 - smoothstep(tol, tol + soft, minDist) : minDist <= tol ? 1 : 0;
      let w = isExclude ? 1 - match : match;
      if (inv) w = 1 - w;
      out[i] = w;
    }
    return;
  }

  if (filter.mode === "channel_diff") {
    const offA = channelOffset(filter.channelA);
    const offB = channelOffset(filter.channelB);
    const thr = filter.threshold;
    const soft = filter.softness;
    for (let i = 0; i < total; i++) {
      const o = i * 4;
      const diff = data[o + offA]! - data[o + offB]!;
      // 与 smooth((A - B - thr) / soft) 完全一致：thr=-2, soft=22 等价 smooth((r-b+2)/22)。
      let w = smoothstep(thr, thr + soft, diff);
      if (inv) w = 1 - w;
      out[i] = w;
    }
    return;
  }

  if (filter.mode === "luma_range") {
    const min = filter.min;
    const max = filter.max;
    const soft = filter.softness ?? 12;
    for (let i = 0; i < total; i++) {
      const o = i * 4;
      const lum = 0.299 * data[o]! + 0.587 * data[o + 1]! + 0.114 * data[o + 2]!;
      const lo = soft > 0 ? smoothstep(min - soft, min, lum) : lum >= min ? 1 : 0;
      const hi = soft > 0 ? 1 - smoothstep(max, max + soft, lum) : lum <= max ? 1 : 0;
      let w = lo * hi;
      if (inv) w = 1 - w;
      out[i] = w;
    }
    return;
  }

  // saturation_range（HSV 饱和度 0..1）
  const min = filter.min;
  const max = filter.max;
  const soft = filter.softness ?? 0.08;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const r = data[o]!;
    const g = data[o + 1]!;
    const b = data[o + 2]!;
    const hiCh = Math.max(r, g, b);
    const loCh = Math.min(r, g, b);
    const sat = hiCh === 0 ? 0 : (hiCh - loCh) / hiCh;
    const lo = soft > 0 ? smoothstep(min - soft, min, sat) : sat >= min ? 1 : 0;
    const hi = soft > 0 ? 1 - smoothstep(max, max + soft, sat) : sat <= max ? 1 : 0;
    let w = lo * hi;
    if (inv) w = 1 - w;
    out[i] = w;
  }
}

/**
 * 计算整张 RGBA 缓冲中每个像素命中 ColorFilterSpec 的 0..1 平滑权重；
 * 若存在 allOf，则将全部子条件权重逐像素相乘。
 */
export function evaluateColorFilterMask(rgba: RgbaBuffer, filter: ColorFilterSpec): Float32Array {
  validateColorFilterSpec(filter);
  const total = rgba.width * rgba.height;
  const out = new Float32Array(total);
  evaluateSingleFilter(rgba, filter, out);
  if (filter.allOf && filter.allOf.length > 0) {
    const sub = new Float32Array(total);
    for (let i = 0; i < filter.allOf.length; i++) {
      evaluateSingleFilter(rgba, filter.allOf[i]!, sub);
      if (filter.allOf[i]!.allOf?.length) {
        const nested = evaluateColorFilterMask(rgba, filter.allOf[i]!);
        for (let p = 0; p < total; p++) out[p] = out[p]! * nested[p]!;
      } else {
        for (let p = 0; p < total; p++) out[p] = out[p]! * sub[p]!;
      }
    }
  }
  return out;
}

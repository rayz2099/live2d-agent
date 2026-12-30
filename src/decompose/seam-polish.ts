import { applyColorBleed } from "../inpaint/color-bleed";
import { assertValidRgba, fromRgbaImage, toRgbaImage } from "./rgba-utils";
import type { RgbaBuffer } from "./types";

export type SeamEdge = "top" | "bottom" | "left" | "right" | "radial_inner";
export type TextureKind = "smooth" | "fine_grain" | "chalk_crayon";

export interface FeatherSeamOptions {
  edge: SeamEdge;
  featherPx: number;
  stripDarkOutlinePx?: number;
  referenceToneRgb?: [number, number, number];
  bleedDepth?: number;
}

export interface GrainProfile {
  meanRgb: [number, number, number];
  meanLab: [number, number, number];
  grainStd: number;
  chromaGrainStd: number;
  sampleCount: number;
  textureKind: TextureKind;
}

export interface MatchGrainOptions {
  seed?: number;
  toneStrength?: number;
  grainStrength?: number;
  featherPx?: number;
}

const MAX_FEATHER_PX = 256;
const MAX_STRIP_PX = 64;
const MAX_BLEED_DEPTH = 64;
const SOBEL_OUTLINE_CUTOFF = 55;

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v);
const roundByte = (v: number): number => {
  const r = Math.round(v);
  return r <= 0 ? 0 : r >= 255 ? 255 : r;
};
const roundTo = (v: number, digits: number): number => {
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
};
const rgbLuma = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b;

const srgbToLin = (v: number): number => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};
const linToSrgbByte = (c: number): number => {
  const g = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(0, c), 1 / 2.4) - 0.055;
  return roundByte(g * 255);
};
const labF = (t: number): number => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
const labFInv = (t: number): number => {
  const t3 = t * t * t;
  return t3 > 216 / 24389 ? t3 : ((116 * t - 16) * 27) / 24389;
};

/** sRGB 转 CIE Lab（D65），与 material-peel 共享感知色差空间以统一局部色温校正口径。 */
export function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const lr = srgbToLin(r), lg = srgbToLin(g), lb = srgbToLin(b);
  const x = labF((0.4124 * lr + 0.3576 * lg + 0.1805 * lb) / 0.95047);
  const y = labF(0.2126 * lr + 0.7152 * lg + 0.0722 * lb);
  const z = labF((0.0193 * lr + 0.1192 * lg + 0.9505 * lb) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** CIE Lab 转回 8-bit sRGB，供色调对齐后写回直通 Alpha 像素缓冲。 */
export function labToRgb(L: number, a: number, b: number): [number, number, number] {
  const fy = (L + 16) / 116;
  const x = labFInv(fy + a / 500) * 0.95047;
  const y = labFInv(fy);
  const z = labFInv(fy - b / 200) * 1.08883;
  const r = linToSrgbByte(3.2406 * x - 1.5372 * y - 0.4986 * z);
  const g = linToSrgbByte(-0.9689 * x + 1.8758 * y + 0.0415 * z);
  const bl = linToSrgbByte(0.0557 * x - 0.204 * y + 1.057 * z);
  return [r, g, bl];
}

/** 双遍 Chamfer 距离变换：求掩码域向内部收缩的距离场，实现周向羽化与掩码内严格零外溢过渡。 */
function computeInwardDistance(
  inside: Uint8Array,
  w: number,
  h: number,
  borderAsOutside: boolean,
): Float32Array {
  const inf = w + h + 16;
  const dist = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const isEdge = borderAsOutside && (x === 0 || y === 0 || x === w - 1 || y === h - 1);
      dist[idx] = !inside[idx] || isEdge ? 0 : inf;
    }
  }
  const orth = 1.0, diag = 1.4142;
  const relax = (idx: number, x: number, y: number, fwd: boolean): void => {
    let d = dist[idx]!;
    if (d === 0) return;
    if (fwd) {
      if (x > 0) d = Math.min(d, dist[idx - 1]! + orth);
      if (y > 0) d = Math.min(d, dist[idx - w]! + orth);
      if (x > 0 && y > 0) d = Math.min(d, dist[idx - w - 1]! + diag);
      if (x + 1 < w && y > 0) d = Math.min(d, dist[idx - w + 1]! + diag);
    } else {
      if (x + 1 < w) d = Math.min(d, dist[idx + 1]! + orth);
      if (y + 1 < h) d = Math.min(d, dist[idx + w]! + orth);
      if (x + 1 < w && y + 1 < h) d = Math.min(d, dist[idx + w + 1]! + diag);
      if (x > 0 && y + 1 < h) d = Math.min(d, dist[idx + w - 1]! + diag);
    }
    dist[idx] = d;
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) relax(y * w + x, x, y, true);
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) relax(y * w + x, x, y, false);
  return dist;
}

/** 逐列/逐行或周向计算每个非透明像素到目标缝合边的距离，兼容倾斜与弧形关节切口。 */
function computeSeamDistance(rgba: RgbaBuffer, edge: SeamEdge): Float32Array {
  const { width: w, height: h, data } = rgba;
  const total = w * h;
  const dist = new Float32Array(total).fill(-1);

  if (edge === "radial_inner") {
    const inside = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (data[i * 4 + 3]! > 0) inside[i] = 1;
    }
    const inward = computeInwardDistance(inside, w, h, true);
    for (let i = 0; i < total; i++) {
      if (inside[i]) dist[i] = Math.max(0, inward[i]! - 1);
    }
    return dist;
  }

  const vertical = edge === "top" || edge === "bottom";
  const outerLen = vertical ? w : h;
  const innerLen = vertical ? h : w;
  const fromStart = edge === "top" || edge === "left";

  for (let u = 0; u < outerLen; u++) {
    let bound = -1;
    for (let step = 0; step < innerLen; step++) {
      const v = fromStart ? step : innerLen - 1 - step;
      const idx = vertical ? v * w + u : u * w + v;
      if (data[idx * 4 + 3]! > 0) { bound = v; break; }
    }
    if (bound < 0) continue;
    for (let v = 0; v < innerLen; v++) {
      const idx = vertical ? v * w + u : u * w + v;
      if (data[idx * 4 + 3]! > 0) dist[idx] = fromStart ? v - bound : bound - v;
    }
  }
  return dist;
}

/** 采样接缝内侧紧邻填充区的平均基色，为中和硬切暗边提供自然目标色；无有效采样返回 null。 */
function estimateSeamInteriorTone(
  rgba: RgbaBuffer,
  seamDist: Float32Array,
  stripPx: number,
  explicitRef?: [number, number, number],
): [number, number, number] | null {
  if (explicitRef) return [Math.round(explicitRef[0]), Math.round(explicitRef[1]), Math.round(explicitRef[2])];
  const { data } = rgba;
  const total = rgba.width * rgba.height;
  const sampleBand = (lo: number, hi: number): [number, number, number] | null => {
    let rS = 0, gS = 0, bS = 0, cnt = 0;
    for (let i = 0; i < total; i++) {
      const d = seamDist[i]!;
      if (d < lo || d > hi) continue;
      const o = i * 4;
      if (data[o + 3]! < 200) continue;
      rS += data[o]!; gS += data[o + 1]!; bS += data[o + 2]!;
      cnt++;
    }
    return cnt > 0 ? [Math.round(rS / cnt), Math.round(gS / cnt), Math.round(bS / cnt)] : null;
  };
  return sampleBand(stripPx + 2, stripPx + 14) ?? sampleBand(stripPx, total);
}

/**
 * 关节内嵌边缘柔化与硬切暗边中和算子：
 * 沿指定内嵌方向施加平滑余弦 Alpha 渐变（0 -> 1），可选先中和人工切割黑边再执行 Color Bleed，
 * 使大角度旋转时的重叠关节无缝融入底色，彻底消除 1px 直线刀切痕。
 */
export function featherSeamEdge(rgba: RgbaBuffer, opts: FeatherSeamOptions): RgbaBuffer {
  assertValidRgba(rgba, "featherSeamEdge.rgba");
  const { edge, featherPx } = opts;
  if (!Number.isFinite(featherPx) || featherPx < 1 || featherPx > MAX_FEATHER_PX) {
    throw new Error(`featherSeamEdge featherPx 必须位于 [1, ${MAX_FEATHER_PX}]（当前 ${featherPx}）`);
  }
  const stripPx = opts.stripDarkOutlinePx ?? 0;
  if (!Number.isInteger(stripPx) || stripPx < 0 || stripPx > MAX_STRIP_PX) {
    throw new Error(`featherSeamEdge stripDarkOutlinePx 必须为 0..${MAX_STRIP_PX} 的整数（当前 ${stripPx}）`);
  }
  const bleedDepth = opts.bleedDepth ?? 16;
  if (!Number.isInteger(bleedDepth) || bleedDepth < 0 || bleedDepth > MAX_BLEED_DEPTH) {
    throw new Error(`featherSeamEdge bleedDepth 必须为 0..${MAX_BLEED_DEPTH} 的整数（当前 ${bleedDepth}）`);
  }

  const { width: w, height: h, data: src } = rgba;
  const total = w * h;
  const seamDist = computeSeamDistance(rgba, edge);
  const out = new Uint8ClampedArray(src);

  if (stripPx > 0) {
    const globalRef = estimateSeamInteriorTone(rgba, seamDist, stripPx, opts.referenceToneRgb);
    if (globalRef) {
      const globalLuma = rgbLuma(globalRef[0], globalRef[1], globalRef[2]);
      const dirX = edge === "left" ? 1 : edge === "right" ? -1 : 0;
      const dirY = edge === "top" ? 1 : edge === "bottom" ? -1 : 0;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const idx = y * w + x;
          const d = seamDist[idx]!;
          if (d < 0 || d > stripPx + 1) continue;
          const o = idx * 4;
          if (src[o + 3]! === 0) continue;

          let refR = globalRef[0], refG = globalRef[1], refB = globalRef[2];
          if (!opts.referenceToneRgb && (dirX !== 0 || dirY !== 0)) {
            let lr = 0, lg = 0, lb = 0, lc = 0;
            for (let step = stripPx + 2; step <= stripPx + 8; step++) {
              const nx = x + dirX * step, ny = y + dirY * step;
              if (nx < 0 || nx >= w || ny < 0 || ny >= h) break;
              const no = (ny * w + nx) * 4;
              if (src[no + 3]! < 200) continue;
              if (rgbLuma(src[no]!, src[no + 1]!, src[no + 2]!) < globalLuma - 28) continue;
              lr += src[no]!; lg += src[no + 1]!; lb += src[no + 2]!; lc++;
            }
            if (lc > 0) {
              refR = Math.round(lr / lc); refG = Math.round(lg / lc); refB = Math.round(lb / lc);
            }
          }

          const pxLuma = rgbLuma(src[o]!, src[o + 1]!, src[o + 2]!);
          const refLuma = rgbLuma(refR, refG, refB);
          if (pxLuma >= refLuma - 20 && pxLuma >= refLuma * 0.82) continue;

          const blend = d < stripPx ? 1.0 : clamp01(1 - (d - stripPx) / 2);
          const inv = 1 - blend;
          out[o] = roundByte(src[o]! * inv + refR * blend);
          out[o + 1] = roundByte(src[o + 1]! * inv + refG * blend);
          out[o + 2] = roundByte(src[o + 2]! * inv + refB * blend);
        }
      }
    }
  }

  // 沿内嵌方向施加平滑余弦 Alpha 渐变，消除旋转交界处的硬直边
  for (let i = 0; i < total; i++) {
    const d = seamDist[i]!;
    if (d < 0 || d >= featherPx) continue;
    const o = i * 4;
    const origA = out[o + 3]!;
    if (origA === 0) continue;
    const t = clamp01(d / featherPx);
    const ramp = 0.5 - 0.5 * Math.cos(Math.PI * t);
    const newA = Math.round(origA * ramp);
    out[o + 3] = newA;
    if (newA === 0) { out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; }
  }

  let res: RgbaBuffer = { width: w, height: h, data: out };
  if (bleedDepth > 0) {
    const img = toRgbaImage(res);
    const bled = applyColorBleed(img, bleedDepth);
    res = fromRgbaImage(bled);
  }
  return res;
}

/**
 * 量化测量图层内部不透明区域的平均色调（RGB/Lab）与高频手绘颗粒标准差：
 * 主动剔除透明边缘与高梯度轮廓线，确保准确刻画蜡笔/粉笔等手绘纸面肌理。
 */
export function measureTextureGrain(rgba: RgbaBuffer, mask?: Uint8Array): GrainProfile {
  assertValidRgba(rgba, "measureTextureGrain.rgba");
  const { width: w, height: h, data } = rgba;
  const total = w * h;
  if (mask && mask.length !== total) {
    throw new Error(`measureTextureGrain mask 长度不匹配: 期望 ${total}, 实际 ${mask.length}`);
  }

  const luma = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    luma[i] = rgbLuma(data[o]!, data[o + 1]!, data[o + 2]!);
  }

  let rSum = 0, gSum = 0, bSum = 0;
  let lSum = 0, aSum = 0, labBSum = 0;
  let resSum = 0, resSq = 0, chrSum = 0, chrSq = 0;
  let count = 0;

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (mask && mask[idx]! <= 127) continue;

      let allOpaque = true, sum3 = 0, r3 = 0, b3 = 0;
      for (let dy = -1; dy <= 1 && allOpaque; dy++) {
        const ro = (y + dy) * w;
        for (let dx = -1; dx <= 1; dx++) {
          const ni = ro + x + dx;
          const no = ni * 4;
          if (data[no + 3]! < 240) { allOpaque = false; break; }
          sum3 += luma[ni]!; r3 += data[no]!; b3 += data[no + 2]!;
        }
      }
      if (!allOpaque) continue;

      const l00 = luma[(y - 1) * w + x - 1]!, l01 = luma[(y - 1) * w + x]!, l02 = luma[(y - 1) * w + x + 1]!;
      const l10 = luma[idx - 1]!, l12 = luma[idx + 1]!;
      const l20 = luma[(y + 1) * w + x - 1]!, l21 = luma[(y + 1) * w + x]!, l22 = luma[(y + 1) * w + x + 1]!;
      const gx = -l00 + l02 - 2 * l10 + 2 * l12 - l20 + l22;
      const gy = -l00 - 2 * l01 - l02 + l20 + 2 * l21 + l22;
      if (Math.hypot(gx, gy) / 4 > SOBEL_OUTLINE_CUTOFF) continue;

      const o = idx * 4;
      const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
      const lab = rgbToLab(r, g, b);
      rSum += r; gSum += g; bSum += b;
      lSum += lab[0]; aSum += lab[1]; labBSum += lab[2];

      const res = luma[idx]! - sum3 / 9;
      resSum += res; resSq += res * res;
      const chromaRes = r - r3 / 9 - (b - b3 / 9);
      chrSum += chromaRes; chrSq += chromaRes * chromaRes;
      count++;
    }
  }

  if (count === 0) throw new Error("measureTextureGrain 未找到足够的不透明内部采样像素");

  const meanRes = resSum / count;
  const grainStd = roundTo(Math.sqrt(Math.max(0, resSq / count - meanRes * meanRes)), 4);
  const meanChr = chrSum / count;
  const chromaGrainStd = roundTo(Math.sqrt(Math.max(0, chrSq / count - meanChr * meanChr)), 4);
  const textureKind: TextureKind = grainStd < 2.0 ? "smooth" : grainStd < 6.0 ? "fine_grain" : "chalk_crayon";

  return {
    meanRgb: [roundTo(rSum / count, 2), roundTo(gSum / count, 2), roundTo(bSum / count, 2)],
    meanLab: [roundTo(lSum / count, 2), roundTo(aSum / count, 2), roundTo(labBSum / count, 2)],
    grainStd,
    chromaGrainStd,
    sampleCount: count,
    textureKind,
  };
}

/** 确定性 2D 整数哈希（0..1），确保同一 seed 在跨运行时复现完全一致的纸面颗粒分布。 */
function hash2d01(x: number, y: number, seed: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return ((h >>> 0) + 0.5) / 4294967296;
}

/** Box-Muller 确定性空间采样，混合单像素细蜡笔颗粒与 2px 粗纸纹。 */
function sampleChalkNoise(x: number, y: number, seed: number): number {
  const u1 = Math.max(1e-6, hash2d01(x, y, seed));
  const u2 = hash2d01(x, y, seed ^ 0x5bf03635);
  const fine = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const u3 = Math.max(1e-6, hash2d01(x >> 1, y >> 1, seed ^ 0x27d4eb2d));
  const u4 = hash2d01(x >> 1, y >> 1, seed ^ 0x165667b1);
  const tooth = Math.sqrt(-2 * Math.log(u3)) * Math.cos(2 * Math.PI * u4);
  return 0.72 * fine + 0.28 * tooth;
}

/**
 * 局部补图色调对齐与手绘颗粒重建算子：
 * 严格冻结 mask 外部 100% 原始字节；在 mask 内部平滑对齐 CIE Lab 色温并注入确定性自标定
 * 蜡笔/粉笔空间颗粒，消除 AI 局部补底后的光滑塑料补丁。
 */
export function matchGrainAndTone(
  target: RgbaBuffer,
  mask: Uint8Array,
  refProfile: GrainProfile,
  opts?: MatchGrainOptions,
): RgbaBuffer {
  assertValidRgba(target, "matchGrainAndTone.target");
  const { width: w, height: h, data: src } = target;
  const total = w * h;
  if (mask.length !== total) {
    throw new Error(`matchGrainAndTone mask 长度不匹配: 期望 ${total}, 实际 ${mask.length}`);
  }
  if (refProfile.sampleCount <= 0 || !Number.isFinite(refProfile.grainStd)) {
    throw new Error("matchGrainAndTone refProfile 无效，缺少有效采样统计");
  }

  const toneStrength = opts?.toneStrength ?? 0.85;
  const grainStrength = opts?.grainStrength ?? 1.0;
  const featherPx = opts?.featherPx ?? 3;
  const seed = opts?.seed ?? 1337;
  if (!Number.isFinite(toneStrength) || toneStrength < 0 || toneStrength > 1) {
    throw new Error(`matchGrainAndTone toneStrength 必须位于 [0, 1]（当前 ${toneStrength}）`);
  }
  if (!Number.isFinite(grainStrength) || grainStrength < 0 || grainStrength > 2) {
    throw new Error(`matchGrainAndTone grainStrength 必须位于 [0, 2]（当前 ${grainStrength}）`);
  }
  if (!Number.isInteger(featherPx) || featherPx < 0 || featherPx > 64) {
    throw new Error(`matchGrainAndTone featherPx 必须为 0..64 的整数（当前 ${featherPx}）`);
  }

  const out = new Uint8ClampedArray(src);
  const binaryMask = new Uint8Array(total);
  const curLuma = new Float32Array(total);
  const rawNoise = new Float32Array(total);
  let lSum = 0, aSum = 0, bSum = 0, labCnt = 0;

  const refLuma = rgbLuma(refProfile.meanRgb[0], refProfile.meanRgb[1], refProfile.meanRgb[2]);
  const darkOutlineCut = refLuma > 105 ? Math.min(82, refLuma - 45) : -1;
  const isOutline = new Uint8Array(total);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x, o = idx * 4;
      curLuma[idx] = rgbLuma(src[o]!, src[o + 1]!, src[o + 2]!);
      if (mask[idx]! > 0) {
        binaryMask[idx] = 1;
        rawNoise[idx] = sampleChalkNoise(x, y, seed);
        if (src[o + 3]! >= 128 && darkOutlineCut > 0 && curLuma[idx]! < darkOutlineCut) {
          isOutline[idx] = 1;
        }
      }
    }
  }
  if (refLuma > 105) {
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        if (mask[idx]! === 0 || isOutline[idx]) continue;
        if (src[idx * 4 + 3]! < 200 || curLuma[idx]! >= refLuma - 25) continue;
        const l00 = curLuma[(y - 1) * w + x - 1]!, l01 = curLuma[(y - 1) * w + x]!, l02 = curLuma[(y - 1) * w + x + 1]!;
        const l10 = curLuma[idx - 1]!, l12 = curLuma[idx + 1]!;
        const l20 = curLuma[(y + 1) * w + x - 1]!, l21 = curLuma[(y + 1) * w + x]!, l22 = curLuma[(y + 1) * w + x + 1]!;
        const gx = -l00 + l02 - 2 * l10 + 2 * l12 - l20 + l22;
        const gy = -l00 - 2 * l01 - l02 + l20 + 2 * l21 + l22;
        if (Math.hypot(gx, gy) / 4 > SOBEL_OUTLINE_CUTOFF) isOutline[idx] = 1;
      }
    }
  }

  for (let pass = 0; pass < 2 && labCnt === 0; pass++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x, o = idx * 4;
        if (mask[idx]! <= 127 || src[o + 3]! < 200) continue;
        if (pass === 0 && isOutline[idx]) continue;
        const lab = rgbToLab(src[o]!, src[o + 1]!, src[o + 2]!);
        lSum += lab[0]; aSum += lab[1]; bSum += lab[2]; labCnt++;
      }
    }
  }
  if (labCnt === 0) return { width: w, height: h, data: out };

  const deltaL = (refProfile.meanLab[0] - lSum / labCnt) * toneStrength;
  const deltaA = (refProfile.meanLab[1] - aSum / labCnt) * toneStrength;
  const deltaB = (refProfile.meanLab[2] - bSum / labCnt) * toneStrength;

  let curResS = 0, curResSq = 0, nResS = 0, nResSq = 0, nCnt = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (mask[idx]! <= 127 || src[idx * 4 + 3]! < 200 || isOutline[idx]) continue;
      let sCur = 0, sNoise = 0, ok = true;
      for (let dy = -1; dy <= 1 && ok; dy++) {
        const ro = (y + dy) * w;
        for (let dx = -1; dx <= 1; dx++) {
          const ni = ro + x + dx;
          if (!binaryMask[ni] || src[ni * 4 + 3]! < 200 || isOutline[ni]) { ok = false; break; }
          sCur += curLuma[ni]!; sNoise += rawNoise[ni]!;
        }
      }
      if (!ok) continue;
      const rc = curLuma[idx]! - sCur / 9, rn = rawNoise[idx]! - sNoise / 9;
      curResS += rc; curResSq += rc * rc;
      nResS += rn; nResSq += rn * rn;
      nCnt++;
    }
  }

  const curMean = nCnt > 0 ? curResS / nCnt : 0;
  const curStd = nCnt > 0 ? Math.sqrt(Math.max(0, curResSq / nCnt - curMean * curMean)) : 0;
  const targetStd = refProfile.grainStd * grainStrength;
  const neededStd = targetStd > curStd ? Math.sqrt(targetStd * targetStd - curStd * curStd) : 0;
  const nMean = nCnt > 0 ? nResS / nCnt : 0;
  const rawHfStd = nCnt > 0 ? Math.sqrt(Math.max(1e-6, nResSq / nCnt - nMean * nMean)) : 0.85;
  const noiseGain = neededStd / rawHfStd;
  const chromaGain = refProfile.chromaGrainStd * grainStrength * 0.12;
  const inwardDist = featherPx > 0 ? computeInwardDistance(binaryMask, w, h, false) : null;
  const hardOutlineCut = refLuma > 105 ? Math.min(72, refLuma - 55) : -1;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x, mVal = mask[idx]!;
      if (mVal === 0) continue;
      const o = idx * 4, origA = src[o + 3]!;
      if (origA === 0) continue;
      let blend = mVal / 255;
      if (isOutline[idx]) {
        if (hardOutlineCut > 0 && curLuma[idx]! <= hardOutlineCut) continue;
        blend *= darkOutlineCut > hardOutlineCut && hardOutlineCut > 0
          ? clamp01((curLuma[idx]! - hardOutlineCut) / (darkOutlineCut - hardOutlineCut)) * 0.35
          : 0.25;
      }
      if (inwardDist && featherPx > 0 && inwardDist[idx]! < featherPx) {
        const t = clamp01(inwardDist[idx]! / featherPx);
        blend *= t * t * (3 - 2 * t);
      }
      if (blend <= 0) continue;
      const lab = rgbToLab(src[o]!, src[o + 1]!, src[o + 2]!);
      const shifted = labToRgb(lab[0] + deltaL, lab[1] + deltaA, lab[2] + deltaB);
      const gDelta = rawNoise[idx]! * noiseGain;
      const cNoise = (hash2d01(x, y, seed ^ 0x6c8e9cf5) - 0.5) * 2 * chromaGain;
      const tr = roundByte(shifted[0] + gDelta + cNoise);
      const tg = roundByte(shifted[1] + gDelta - cNoise * 0.4);
      const tb = roundByte(shifted[2] + gDelta - cNoise * 0.6);
      const inv = 1 - blend;
      out[o] = roundByte(src[o]! * inv + tr * blend);
      out[o + 1] = roundByte(src[o + 1]! * inv + tg * blend);
      out[o + 2] = roundByte(src[o + 2]! * inv + tb * blend);
      out[o + 3] = origA;
    }
  }
  return { width: w, height: h, data: out };
}

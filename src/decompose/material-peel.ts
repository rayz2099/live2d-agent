import { applyColorBleed } from "../inpaint/color-bleed";
import { assertValidRgba, compositeSourceOver, fromRgbaImage, toRgbaImage } from "./rgba-utils";
import type { PeelInput, PeelMetrics, PeelOptions, PeelResult, RgbaBuffer } from "./types";

const MAX_RADIUS = 64;
const MAX_KEEP = 64;
const MAX_COMPARE_SCALE = 8;
const KEEP_REACH = 16;
const MIN_LAB_SAMPLES = 64;
const ASPECT_RATIO_TOL = 0.015;

interface ResolvedPeelOpts {
  low: number;
  high: number;
  growPx: number;
  corePx: number;
  closePx: number;
  colorMatch: boolean;
  colorMatchBand: number;
  bleedDepth: number;
  keepSeeds: Array<[number, number]>;
  compareScale: number;
  regionMask: Uint8Array | null;
}

function clampByte(val: number): number {
  if (val < 0) return 0;
  if (val > 255) return 255;
  return val;
}

function clampRange(val: number, lo: number, hi: number): number {
  if (val < lo) return lo;
  if (val > hi) return hi;
  return val;
}

/** 校验整型半径参数落在合理上界内，防止恶意或畸形参数触发超大滤波开销。 */
function assertRadius(name: string, val: number): number {
  if (!Number.isInteger(val) || val < 0 || val > MAX_RADIUS) {
    throw new Error(`material_peel 参数 ${name} 必须为 0..${MAX_RADIUS} 的整数（当前 ${val}）`);
  }
  return val;
}

/**
 * 校验并对齐 revealed 与 before 的画幅：
 * 仅允许等比整数/近似等比缩放（兼容生图网关输出分辨率差异），非等比尺寸直接报错阻断。
 */
function alignRevealedToBefore(
  before: RgbaBuffer,
  revealed: RgbaBuffer,
): { aligned: RgbaBuffer; inferredScale: number } {
  const bw = before.width;
  const bh = before.height;
  const rw = revealed.width;
  const rh = revealed.height;
  if (rw === bw && rh === bh) {
    return { aligned: revealed, inferredScale: 1 };
  }
  const scaleX = bw / rw;
  const scaleY = bh / rh;
  const minScale = 1 / MAX_COMPARE_SCALE;
  const inBounds =
    scaleX >= minScale &&
    scaleX <= MAX_COMPARE_SCALE &&
    scaleY >= minScale &&
    scaleY <= MAX_COMPARE_SCALE;
  const ratioDiff = Math.abs(scaleX - scaleY);
  const maxScale = Math.max(scaleX, scaleY);
  if (!inBounds || ratioDiff > ASPECT_RATIO_TOL * maxScale) {
    throw new Error(
      `material_peel 尺寸不匹配: revealed (${rw}x${rh}) 与 before (${bw}x${bh}) 非等比缩放`,
    );
  }
  const resampled = resampleBilinear(revealed, bw, bh);
  const rawScale = bw > rw ? Math.round(scaleX) : 1;
  const inferredScale = clampRange(rawScale, 1, MAX_COMPARE_SCALE);
  return { aligned: resampled, inferredScale };
}

/** 预乘加权双线性重采样，避免半透明边缘在放大/缩小时混入透明黑底脏色。 */
function resampleBilinear(src: RgbaBuffer, dstW: number, dstH: number): RgbaBuffer {
  const sw = src.width;
  const sh = src.height;
  const sd = src.data;
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = sw / dstW;
  const scaleY = sh / dstH;

  for (let y = 0; y < dstH; y++) {
    const fy = clampRange((y + 0.5) * scaleY - 0.5, 0, sh - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = fy - y0;
    const invTy = 1 - ty;

    for (let x = 0; x < dstW; x++) {
      const fx = clampRange((x + 0.5) * scaleX - 0.5, 0, sw - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = fx - x0;
      const invTx = 1 - tx;

      const w00 = invTx * invTy;
      const w10 = tx * invTy;
      const w01 = invTx * ty;
      const w11 = tx * ty;

      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;

      const a00 = sd[i00 + 3]! / 255;
      const a10 = sd[i10 + 3]! / 255;
      const a01 = sd[i01 + 3]! / 255;
      const a11 = sd[i11 + 3]! / 255;

      const outA = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
      const dstIdx = (y * dstW + x) * 4;
      const alphaByte = Math.round(outA * 255);
      out[dstIdx + 3] = clampByte(alphaByte);
      if (outA <= 1e-6) continue;

      for (let c = 0; c < 3; c++) {
        const premul =
          sd[i00 + c]! * a00 * w00 +
          sd[i10 + c]! * a10 * w10 +
          sd[i01 + c]! * a01 * w01 +
          sd[i11 + c]! * a11 * w11;
        const chByte = Math.round(premul / outA);
        out[dstIdx + c] = clampByte(chByte);
      }
    }
  }
  return { width: dstW, height: dstH, data: out };
}

/** 解析并校验全部剥离选项，确保阈值与掩码维度满足不变量。 */
function resolveOptions(
  opts: PeelOptions | undefined,
  pixelCount: number,
  inferredScale: number,
): ResolvedPeelOpts {
  const thresh = opts?.diffThreshold ?? [8, 30];
  const low = thresh[0];
  const high = thresh[1];
  if (!Number.isFinite(low) || !Number.isFinite(high) || low < 0 || high <= low || high > 255) {
    throw new Error(`material_peel 差分阈值非法: [${low}, ${high}]，需满足 0 <= low < high <= 255`);
  }
  const growPx = assertRadius("growPx", opts?.growPx ?? 0);
  const corePx = assertRadius("corePx", opts?.corePx ?? 0);
  const closePx = assertRadius("closePx", opts?.closePx ?? 2);
  const colorMatchBand = assertRadius("colorMatchBand", opts?.colorMatchBand ?? 24);
  const bleedDepth = assertRadius("bleedDepth", opts?.bleedDepth ?? 24);
  const keepSeeds = opts?.keepSeeds ?? [];
  if (keepSeeds.length > MAX_KEEP) {
    throw new Error(`material_peel keepSeeds 最多允许 ${MAX_KEEP} 个种子点`);
  }
  const compareScale = opts?.compareScale ?? inferredScale;
  if (!Number.isInteger(compareScale) || compareScale < 1 || compareScale > MAX_COMPARE_SCALE) {
    throw new Error(`material_peel compareScale 必须为 1..${MAX_COMPARE_SCALE} 的整数`);
  }
  const regionMask = opts?.regionMask ?? null;
  if (regionMask && regionMask.length !== pixelCount) {
    throw new Error(
      `material_peel regionMask 长度不匹配: 期望 ${pixelCount}, 实际 ${regionMask.length}`,
    );
  }
  return {
    low,
    high,
    growPx,
    corePx,
    closePx,
    colorMatch: opts?.colorMatch ?? true,
    colorMatchBand,
    bleedDepth,
    keepSeeds,
    compareScale,
    regionMask,
  };
}

/** 分离式二维核归约，使盒式模糊与形态学膨胀/腐蚀保持 O(W*H*r) 线性开销。 */
function separableFilter(
  src: Float32Array,
  w: number,
  h: number,
  r: number,
  reduce: (line: Float32Array, from: number, to: number) => number,
): Float32Array {
  if (r <= 0) return new Float32Array(src);
  const rows = new Float32Array(src.length);
  const maxDim = Math.max(w, h);
  const line = new Float32Array(maxDim);

  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) line[x] = src[rowOff + x]!;
    for (let x = 0; x < w; x++) {
      const lo = x > r ? x - r : 0;
      const hi = x + r < w ? x + r : w - 1;
      rows[rowOff + x] = reduce(line, lo, hi);
    }
  }

  const out = new Float32Array(src.length);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) line[y] = rows[y * w + x]!;
    for (let y = 0; y < h; y++) {
      const lo = y > r ? y - r : 0;
      const hi = y + r < h ? y + r : h - 1;
      out[y * w + x] = reduce(line, lo, hi);
    }
  }
  return out;
}

/** 盒式均值滤波：用于轻度平滑差分场以抑制噪点与线条微抖。 */
function boxBlur(v: Float32Array, w: number, h: number, r: number): Float32Array {
  return separableFilter(v, w, h, r, (line, from, to) => {
    let sum = 0;
    for (let k = from; k <= to; k++) sum += line[k]!;
    return sum / (to - from + 1);
  });
}

/** 最大值滤波：形态学膨胀，用于扩边与构造边界参照环带。 */
function maxFilter(v: Float32Array, w: number, h: number, r: number): Float32Array {
  return separableFilter(v, w, h, r, (line, from, to) => {
    let best = line[from]!;
    for (let k = from + 1; k <= to; k++) {
      const cur = line[k]!;
      if (cur > best) best = cur;
    }
    return best;
  });
}

/** 最小值滤波：形态学腐蚀，配合膨胀实现闭运算填平内部空洞。 */
function minFilter(v: Float32Array, w: number, h: number, r: number): Float32Array {
  return separableFilter(v, w, h, r, (line, from, to) => {
    let best = line[from]!;
    for (let k = from + 1; k <= to; k++) {
      const cur = line[k]!;
      if (cur < best) best = cur;
    }
    return best;
  });
}

/** 按 compareScale 做 Alpha 加权块平均降采样，对齐生图模型实际工作尺度。 */
function shrinkRgba(rgba: Uint8ClampedArray, w: number, h: number, scale: number): Float32Array {
  const sw = Math.ceil(w / scale);
  const sh = Math.ceil(h / scale);
  if (scale === 1) {
    const out = new Float32Array(w * h * 4);
    for (let i = 0; i < out.length; i++) out[i] = rgba[i]!;
    return out;
  }
  const out = new Float32Array(sw * sh * 4);
  const cnt = new Int32Array(sw * sh);

  for (let y = 0; y < h; y++) {
    const ty = Math.floor(y / scale);
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const t = ty * sw + Math.floor(x / scale);
      const a = rgba[o + 3]!;
      const aw = a / 255;
      out[t * 4] = out[t * 4]! + rgba[o]! * aw;
      out[t * 4 + 1] = out[t * 4 + 1]! + rgba[o + 1]! * aw;
      out[t * 4 + 2] = out[t * 4 + 2]! + rgba[o + 2]! * aw;
      out[t * 4 + 3] = out[t * 4 + 3]! + a;
      cnt[t] = cnt[t]! + 1;
    }
  }

  for (let t = 0; t < cnt.length; t++) {
    const c = cnt[t]!;
    if (c <= 0) continue;
    const base = t * 4;
    out[base] = out[base]! / c;
    out[base + 1] = out[base + 1]! / c;
    out[base + 2] = out[base + 2]! / c;
    out[base + 3] = out[base + 3]! / c;
    const normA = out[base + 3]! / 255;
    if (normA > 0) {
      out[base] = out[base]! / normA;
      out[base + 1] = out[base + 1]! / normA;
      out[base + 2] = out[base + 2]! / normA;
    } else {
      out[base] = 0;
      out[base + 1] = 0;
      out[base + 2] = 0;
    }
  }
  return out;
}

/**
 * 统计未遮挡参照像素的全局中位数 RGB 偏移，避免生图模型整体亮暗/色温漂移被误判成前景部件。
 */
function estimateMedianShift(
  b: Float32Array,
  r: Float32Array,
  n: number,
  regionMask: Uint8Array | null,
  scale: number,
): [number, number, number] {
  const histR = new Int32Array(511);
  const histG = new Int32Array(511);
  const histB = new Int32Array(511);
  const hists = [histR, histG, histB] as const;

  const sampleWithOutsideOnly = regionMask !== null && scale === 1;
  let count = 0;
  if (sampleWithOutsideOnly) {
    for (let i = 0; i < n; i++) {
      if (regionMask[i]! > 0) continue;
      const o = i * 4;
      if (b[o + 3]! < 249.5 || r[o + 3]! < 249.5) continue;
      for (let c = 0; c < 3; c++) {
        const delta = Math.round(r[o + c]! - b[o + c]!);
        const bin = clampRange(delta, -255, 255) + 255;
        hists[c]![bin] = hists[c]![bin]! + 1;
      }
      count++;
    }
  }

  if (count < MIN_LAB_SAMPLES) {
    histR.fill(0);
    histG.fill(0);
    histB.fill(0);
    count = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      if (b[o + 3]! < 249.5 || r[o + 3]! < 249.5) continue;
      for (let c = 0; c < 3; c++) {
        const delta = Math.round(r[o + c]! - b[o + c]!);
        const bin = clampRange(delta, -255, 255) + 255;
        hists[c]![bin] = hists[c]![bin]! + 1;
      }
      count++;
    }
  }

  const shift: [number, number, number] = [0, 0, 0];
  if (count === 0) return shift;
  const half = Math.floor(count / 2);
  for (let c = 0; c < 3; c++) {
    const h = hists[c]!;
    let seen = 0;
    let k = 0;
    while (k < 510 && seen + h[k]! <= half) {
      seen += h[k]!;
      k++;
    }
    shift[c] = k - 255;
  }
  return shift;
}

/** 计算抵消全局色偏后的平滑差分场，并按需双线性上采样回原始分辨率。 */
function computeDiffField(
  before: RgbaBuffer,
  revealed: RgbaBuffer,
  scale: number,
  regionMask: Uint8Array | null,
): { smooth: Float32Array; medianShiftRgb: [number, number, number] } {
  const w = before.width;
  const h = before.height;
  const sw = Math.ceil(w / scale);
  const sh = Math.ceil(h / scale);
  const b = shrinkRgba(before.data, w, h, scale);
  const r = shrinkRgba(revealed.data, w, h, scale);
  const n = sw * sh;
  const medianShiftRgb = estimateMedianShift(b, r, n, regionMask, scale);

  const diff = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const ab = b[o + 3]! / 255;
    const ar = r[o + 3]! / 255;
    let d = Math.abs(ab - ar) * 255;
    for (let c = 0; c < 3; c++) {
      const premulDelta = Math.abs(b[o + c]! * ab - (r[o + c]! - medianShiftRgb[c]!) * ar);
      if (premulDelta > d) d = premulDelta;
    }
    diff[i] = d;
  }

  const pass1 = boxBlur(diff, sw, sh, 1);
  const smooth = boxBlur(pass1, sw, sh, 1);
  if (scale === 1) return { smooth, medianShiftRgb };

  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = clampRange((y + 0.5) / scale - 0.5, 0, sh - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = clampRange((x + 0.5) / scale - 0.5, 0, sw - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = fx - x0;
      const top = smooth[y0 * sw + x0]! * (1 - tx) + smooth[y0 * sw + x1]! * tx;
      const bottom = smooth[y1 * sw + x0]! * (1 - tx) + smooth[y1 * sw + x1]! * tx;
      out[y * w + x] = top * (1 - ty) + bottom * ty;
    }
  }
  return { smooth: out, medianShiftRgb };
}

/** 仅保留包含种子点（16px 吸附半径内）的 8-连通前景域，剔除生图模型在画布别处误改的杂点。 */
function keepConnected(
  alpha: Float32Array,
  w: number,
  h: number,
  keepSeeds: Array<[number, number]>,
): void {
  const kept = new Uint8Array(alpha.length);
  const queue = new Int32Array(alpha.length);
  let tail = 0;
  const maxDistSq = KEEP_REACH * KEEP_REACH;

  for (const seed of keepSeeds) {
    const kx = seed[0];
    const ky = seed[1];
    if (!Number.isInteger(kx) || !Number.isInteger(ky) || kx < 0 || kx >= w || ky < 0 || ky >= h) {
      throw new Error(`keepSeed [${kx}, ${ky}] 超出图像范围 ${w}x${h}`);
    }
    let best = -1;
    let bestDist = Number.MAX_SAFE_INTEGER;
    const yLo = Math.max(0, ky - KEEP_REACH);
    const yHi = Math.min(h - 1, ky + KEEP_REACH);
    const xLo = Math.max(0, kx - KEEP_REACH);
    const xHi = Math.min(w - 1, kx + KEEP_REACH);
    for (let y = yLo; y <= yHi; y++) {
      for (let x = xLo; x <= xHi; x++) {
        const dx = x - kx;
        const dy = y - ky;
        const distSq = dx * dx + dy * dy;
        const idx = y * w + x;
        if (alpha[idx]! > 0 && distSq < bestDist && distSq <= maxDistSq) {
          best = idx;
          bestDist = distSq;
        }
      }
    }
    if (best < 0) {
      throw new Error(`keepSeed [${kx}, ${ky}] 周边 ${KEEP_REACH}px 内未命中有效剥离前景`);
    }
    if (!kept[best]) {
      kept[best] = 1;
      queue[tail++] = best;
    }
  }

  let head = 0;
  while (head < tail) {
    const idx = queue[head++]!;
    const x = idx % w;
    const y = Math.floor(idx / w);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        const nIdx = ny * w + nx;
        if (!kept[nIdx] && alpha[nIdx]! > 0) {
          kept[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
    }
  }

  for (let i = 0; i < alpha.length; i++) {
    if (!kept[i]) alpha[i] = 0;
  }
}

function srgbToLinear(v: number): number {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgbByte(c: number): number {
  const g = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  const rounded = Math.floor(g * 255 + 0.5);
  return clampByte(rounded);
}

function labF(t: number): number {
  return t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116;
}

function labFInv(t: number): number {
  const t3 = t * t * t;
  return t3 > 216 / 24389 ? t3 : ((116 * t - 16) * 27) / 24389;
}

function rgbaToLab(rgba: Uint8ClampedArray, o: number, out: Float64Array): void {
  const r = srgbToLinear(rgba[o]!);
  const g = srgbToLinear(rgba[o + 1]!);
  const b = srgbToLinear(rgba[o + 2]!);
  const x = labF((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
  const y = labF(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const z = labF((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
  out[0] = 116 * y - 16;
  out[1] = 500 * (x - y);
  out[2] = 200 * (y - z);
}

function labToRgba(lab: Float64Array, out: Uint8ClampedArray, o: number): void {
  const fy = (lab[0]! + 16) / 116;
  const fx = fy + lab[1]! / 500;
  const fz = fy - lab[2]! / 200;
  const x = labFInv(fx) * 0.95047;
  const y = labFInv(fy);
  const z = labFInv(fz) * 1.08883;
  out[o] = linearToSrgbByte(3.2406 * x - 1.5372 * y - 0.4986 * z);
  out[o + 1] = linearToSrgbByte(-0.9689 * x + 1.8758 * y + 0.0415 * z);
  out[o + 2] = linearToSrgbByte(0.0557 * x - 0.204 * y + 1.057 * z);
}

/**
 * 基于外围未改动环带执行 CIE Lab 均值与方差对齐，消除暖调蜡笔/彩铅等手绘纹理在生成补底后的接缝色差。
 */
function colorMatchLabBand(
  before: RgbaBuffer,
  revealed: RgbaBuffer,
  alpha: Float32Array,
  band: number,
): Uint8ClampedArray | null {
  if (band <= 0) return null;
  const w = before.width;
  const h = before.height;
  const n = w * h;
  const inPart = new Float32Array(n);
  const lowTouch = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = alpha[i]!;
    if (a > 0.5) inPart[i] = 1;
    if (a > 0.02) lowTouch[i] = 1;
  }
  const near = maxFilter(inPart, w, h, band);
  const touched = maxFilter(lowTouch, w, h, 2);

  const sums = new Float64Array(12);
  let count = 0;
  const lb = new Float64Array(3);
  const lr = new Float64Array(3);
  const bd = before.data;
  const rd = revealed.data;

  for (let i = 0; i < n; i++) {
    if (near[i]! === 0 || touched[i]! > 0) continue;
    const o = i * 4;
    if (bd[o + 3]! < 250 || rd[o + 3]! < 250) continue;
    rgbaToLab(bd, o, lb);
    rgbaToLab(rd, o, lr);
    for (let c = 0; c < 3; c++) {
      const vb = lb[c]!;
      const vr = lr[c]!;
      sums[c] = sums[c]! + vb;
      sums[3 + c] = sums[3 + c]! + vb * vb;
      sums[6 + c] = sums[6 + c]! + vr;
      sums[9 + c] = sums[9 + c]! + vr * vr;
    }
    count++;
  }
  if (count < MIN_LAB_SAMPLES) return null;

  const mb = new Float64Array(3);
  const mr = new Float64Array(3);
  const gain = new Float64Array(3);
  for (let c = 0; c < 3; c++) {
    const meanB = sums[c]! / count;
    const meanR = sums[6 + c]! / count;
    const varB = Math.max(1e-6, sums[3 + c]! / count - meanB * meanB);
    const varR = Math.max(1e-6, sums[9 + c]! / count - meanR * meanR);
    const stdB = Math.sqrt(varB);
    const stdR = Math.sqrt(varR);
    mb[c] = meanB;
    mr[c] = meanR;
    // 平坦色块环带不含对比度统计信息，仅平移均值以免放大噪点。
    gain[c] = stdR < 1 || stdB < 1 ? 1 : clampRange(stdB / stdR, 0.5, 2.0);
  }

  const out = new Uint8ClampedArray(rd);
  const cur = new Float64Array(3);
  for (let i = 0; i < n; i++) {
    if (alpha[i]! <= 0) continue;
    const o = i * 4;
    rgbaToLab(rd, o, cur);
    for (let c = 0; c < 3; c++) {
      cur[c] = (cur[c]! - mr[c]!) * gain[c]! + mb[c]!;
    }
    labToRgba(cur, out, o);
  }
  return out;
}

/** 对 revealed 施加全局中位数 RGB 偏移补偿，先消除整图亮度与白平衡漂移。 */
function compensateMedianShift(
  revealed: RgbaBuffer,
  shift: [number, number, number],
): RgbaBuffer {
  if (shift[0] === 0 && shift[1] === 0 && shift[2] === 0) return revealed;
  const src = revealed.data;
  const out = new Uint8ClampedArray(src.length);
  const total = revealed.width * revealed.height;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    out[o] = clampByte(src[o]! - shift[0]);
    out[o + 1] = clampByte(src[o + 1]! - shift[1]);
    out[o + 2] = clampByte(src[o + 2]! - shift[2]);
    out[o + 3] = src[o + 3]!;
  }
  return { width: revealed.width, height: revealed.height, data: out };
}

/** 量化检验 source-over(part, base) 与原图 before 的重建误差，确保剥离过程可逆无色偏。 */
function measureReconstruction(before: RgbaBuffer, part: RgbaBuffer, base: RgbaBuffer): {
  maxReconErr: number;
  rmseRecon: number;
} {
  const recon = compositeSourceOver(part, base);
  const bd = before.data;
  const rd = recon.data;
  const n = before.width * before.height;
  let maxErr = 0;
  let sumSq = 0;

  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const ba = bd[o + 3]!;
    const ra = rd[o + 3]!;
    if (ba === 0 && ra === 0) continue;
    const da = Math.abs(ra - ba);
    if (da > maxErr) maxErr = da;
    sumSq += da * da;
    const bScale = ba / 255;
    const rScale = ra / 255;
    for (let c = 0; c < 3; c++) {
      const diff = Math.abs(rd[o + c]! * rScale - bd[o + c]! * bScale);
      if (diff > maxErr) maxErr = diff;
      sumSq += diff * diff;
    }
  }
  const rmse = Math.sqrt(sumSq / (n * 4));
  return {
    maxReconErr: Math.round(maxErr * 1000) / 1000,
    rmseRecon: Math.round(rmse * 10000) / 10000,
  };
}

/**
 * 材质级精确剥离算子（纯 TypeScript 忠实复刻 psd2live WorkspaceMaterialPeel）：
 * 给定原图 before 与移除目标部件后的生成底图 revealed，通过全局色偏补偿、边界环带 CIE Lab 配色
 * 与逐像素可逆 Alpha 求解，将图层拆分为独立前景 part 与修补底图 base，保证 source-over(part, base) ≈ before
 * 且掩码外未改动像素在 base 上保持 100% 原始字节零漂移。
 */
export function peelMaterial(input: PeelInput): PeelResult {
  assertValidRgba(input.before, "before");
  assertValidRgba(input.revealed, "revealed");
  const before = input.before;
  const w = before.width;
  const h = before.height;
  const n = w * h;

  const { aligned, inferredScale } = alignRevealedToBefore(before, input.revealed);
  const opts = resolveOptions(input.options, n, inferredScale);
  const { smooth, medianShiftRgb } = computeDiffField(before, aligned, opts.compareScale, opts.regionMask);

  const span = opts.high - opts.low;
  const alpha = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    alpha[i] = clampRange((smooth[i]! - opts.low) / span, 0, 1);
  }

  let allowed: Float32Array | null = null;
  if (opts.regionMask) {
    const inside = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      inside[i] = opts.regionMask[i]! > 127 ? 1 : 0;
    }
    allowed = opts.growPx > 0 ? maxFilter(inside, w, h, opts.growPx) : inside;
    for (let i = 0; i < n; i++) alpha[i] = alpha[i]! * allowed[i]!;
    if (opts.corePx > 0) {
      const eroded = minFilter(inside, w, h, opts.corePx);
      const core = boxBlur(eroded, w, h, 1);
      for (let i = 0; i < n; i++) {
        if (core[i]! > alpha[i]!) alpha[i] = core[i]!;
      }
    }
  }

  let closed: Float32Array = alpha;
  if (opts.closePx > 0) {
    const dilAlpha = maxFilter(alpha, w, h, opts.closePx);
    closed = minFilter(dilAlpha, w, h, opts.closePx);
  }
  if (allowed) {
    // 闭运算后再次用允许区域截断，确保区域外零像素渗漏。
    for (let i = 0; i < n; i++) closed[i] = closed[i]! * allowed[i]!;
  }
  if (opts.keepSeeds.length > 0) {
    keepConnected(closed, w, h, opts.keepSeeds);
  }

  let highAlphaCount = 0;
  for (let i = 0; i < n; i++) {
    if (closed[i]! > 0.5) highAlphaCount++;
  }
  const coverage = highAlphaCount / n;

  const shifted = opts.colorMatch ? compensateMedianShift(aligned, medianShiftRgb) : aligned;
  const labMatched = opts.colorMatch ? colorMatchLabBand(before, shifted, closed, opts.colorMatchBand) : null;
  const labColorMatched = labMatched !== null;
  const source = labMatched ?? shifted.data;

  const bd = before.data;
  const partData = new Uint8ClampedArray(n * 4);
  const baseData = new Uint8ClampedArray(n * 4);
  let touchedPixels = 0;

  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const a = closed[i]!;
    const ab = bd[o + 3]!;
    if (a <= 0 || ab === 0) {
      baseData[o] = bd[o]!;
      baseData[o + 1] = bd[o + 1]!;
      baseData[o + 2] = bd[o + 2]!;
      baseData[o + 3] = ab;
      continue;
    }

    touchedPixels++;
    const ar = source[o + 3]!;
    const invA = 1 - a;
    const outA = ab * invA + ar * a;
    let needed = ab * a;

    for (let c = 0; c < 3; c++) {
      const orig = bd[o + c]!;
      const rawUnder = outA > 0 ? (orig * ab * invA + source[o + c]! * ar * a) / outA : 0;
      const underInt = Math.floor(rawUnder + 0.5);
      const under = clampByte(underInt);
      baseData[o + c] = under;
      // 确保反解出的前景颜色严格落在 [0, 255] 内，避免高反差边界被截断产生还原色差。
      if (under > orig) {
        const reqA = (ab * (under - orig)) / under;
        if (reqA > needed) needed = reqA;
      }
      if (under < orig) {
        const reqA = (ab * (orig - under)) / (255 - under);
        if (reqA > needed) needed = reqA;
      }
    }

    const ceilNeed = Math.ceil(needed);
    const pa = clampRange(ceilNeed, 1, ab);
    const rawBa = pa === 255 ? outA : ((ab - pa) * 255) / (255 - pa);
    const baInt = Math.floor(rawBa + 0.5);
    const ba = clampByte(baInt);
    baseData[o + 3] = ba;
    partData[o + 3] = pa;

    const invPa = 1 - pa / 255;
    for (let c = 0; c < 3; c++) {
      const orig = bd[o + c]!;
      const under = baseData[o + c]!;
      const rawPart = (orig * ab - under * ba * invPa) / pa;
      const partInt = Math.floor(rawPart + 0.5);
      partData[o + c] = clampByte(partInt);
    }
  }

  let finalPart: RgbaBuffer = { width: w, height: h, data: partData };
  let finalBase: RgbaBuffer = { width: w, height: h, data: baseData };

  if (opts.bleedDepth > 0) {
    const partImg = toRgbaImage(finalPart);
    const bledPart = applyColorBleed(partImg, opts.bleedDepth);
    finalPart = fromRgbaImage(bledPart);

    const baseImg = toRgbaImage(finalBase);
    const bledBase = applyColorBleed(baseImg, opts.bleedDepth);
    finalBase = fromRgbaImage(bledBase);
    // 严格恢复未触及像素的原始字节，保证仅在被剥离改动的底图边界外延色彩。
    for (let i = 0; i < n; i++) {
      if (closed[i]! > 0) continue;
      const o = i * 4;
      finalBase.data[o] = bd[o]!;
      finalBase.data[o + 1] = bd[o + 1]!;
      finalBase.data[o + 2] = bd[o + 2]!;
      finalBase.data[o + 3] = bd[o + 3]!;
    }
  }

  const recon = measureReconstruction(before, finalPart, finalBase);
  const metrics: PeelMetrics = {
    maxReconErr: recon.maxReconErr,
    rmseRecon: recon.rmseRecon,
    touchedPixels,
    medianShiftRgb,
    labColorMatched,
    coverage,
  };
  return { part: finalPart, base: finalBase, metrics };
}

export { compositeSourceOver };

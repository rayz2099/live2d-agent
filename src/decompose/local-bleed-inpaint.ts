/**
 * 本地离线确定性遮挡补底算子（纯 TS，零外部生图依赖）。
 *
 * 使用 Felzenszwalb-Huttenlocher 两遍分离精确欧氏距离变换（O(W*H)）：
 * 1. 先向内腐蚀已知像素掩码，跳过切割边沿残留的衣物深色描线；
 * 2. 仅在 fillMask（目标待补区 & ~原已知区 & 膨胀可达区）内从最近干净源像素预乘回填；
 * 3. 可选按 tangentSlope 沿翼脉/边缘切线方向采样融合；
 * 4. 仅对 fillMask 施加多尺度分离盒滤波平滑过渡，保留 100% 原画已知清晰像素与半透明 Alpha。
 */

import { evaluateColorFilterMask, type ColorFilterSpec } from "./color-matte";
import { fillClosedInteriorHoles } from "./texture-patch";
import type { CanvasRect, RgbaBuffer } from "./types";

const INF = 1e20;

export interface LocalBleedFillOptions {
  /** 待补画布像素矩形（与 fillMask 二选一或取交集）。 */
  fillMask?: Uint8Array;
  /** 向外最大延拓像素数（默认 80）。 */
  expandPx?: number;
  /** 源像素向内腐蚀半径，避开切割边沿混色描线（默认 6）。 */
  erodeSourcePx?: number;
  /** 可选切向斜率 dy/dx，用于翼脉/肩缘切向延拓融合。 */
  tangentSlope?: number;
  /** 多尺度平滑盒滤波窗口尺寸列表（默认 [29, 17, 9, 5]）。 */
  smoothPasses?: number[];
  /** 源像素有效 Alpha 阈值（默认 128）。 */
  alphaThreshold?: number;
  /** 为 true 时允许覆盖 fillMask 内既有的不透明脏污/涂抹像素。 */
  overwriteOpaque?: boolean;
  /** 从清洁源像素中排除命中的异色/描边色（防止 EDT 拖出异色长条）。 */
  excludeColor?: ColorFilterSpec;
  /** 填补边界与既有像素间的羽化过渡半径（默认 0）。 */
  edgeFeatherPx?: number;
  /** 补底完成后自动填补未触边的封闭透明内孔（绝不封死开放羽缝）。 */
  fillHoles?: boolean;
}

export interface LocalBleedFillResult {
  rgba: RgbaBuffer;
  filledPixels: number;
  roi: CanvasRect;
}

/** 1D 精确平方欧氏距离变换（Felzenszwalb-Huttenlocher 下包络），同步输出最近特征下标。 */
function edt1d(
  f: Float64Array,
  n: number,
  outDist: Float64Array,
  outIdx: Int32Array,
  v: Int32Array,
  z: Float64Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (k > 0 && s <= z[k]!) {
      k--;
      s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const idx = v[k]!;
    const dx = q - idx;
    outDist[q] = dx * dx + f[idx]!;
    outIdx[q] = idx;
  }
}

/** 2D 精确平方欧氏距离变换：返回每个像素到最近 feature=true 像素的平方距离与线性下标。 */
function edt2d(
  feature: Uint8Array,
  w: number,
  h: number,
): { distSq: Float64Array; nearestIdx: Int32Array } {
  const total = w * h;
  const maxDim = Math.max(w, h);
  const f = new Float64Array(maxDim);
  const dTmp = new Float64Array(maxDim);
  const iTmp = new Int32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);

  const colDist = new Float64Array(total);
  const colY = new Int32Array(total);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      f[y] = feature[y * w + x]! ? 0 : INF;
    }
    edt1d(f, h, dTmp, iTmp, v, z);
    for (let y = 0; y < h; y++) {
      colDist[y * w + x] = dTmp[y]!;
      colY[y * w + x] = iTmp[y]!;
    }
  }

  const distSq = new Float64Array(total);
  const nearestIdx = new Int32Array(total);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      f[x] = colDist[row + x]!;
    }
    edt1d(f, w, dTmp, iTmp, v, z);
    for (let x = 0; x < w; x++) {
      const srcX = iTmp[x]!;
      const srcY = colY[row + srcX]!;
      distSq[row + x] = dTmp[x]!;
      nearestIdx[row + x] = srcY * w + srcX;
    }
  }
  return { distSq, nearestIdx };
}

function samplePremulBilinear(buf: Float32Array, w: number, h: number, sx: number, sy: number): [number, number, number, number] {
  const x = Math.max(0, Math.min(w - 1.001, sx));
  const y = Math.max(0, Math.min(h - 1.001, sy));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const u = x - x0;
  const v = y - y0;
  const i00 = (y0 * w + x0) * 4;
  const i10 = i00 + 4;
  const i01 = i00 + w * 4;
  const i11 = i01 + 4;
  const out: [number, number, number, number] = [0, 0, 0, 0];
  for (let c = 0; c < 4; c++) {
    const top = buf[i00 + c]! * (1 - u) + buf[i10 + c]! * u;
    const bot = buf[i01 + c]! * (1 - u) + buf[i11 + c]! * u;
    out[c] = top * (1 - v) + bot * v;
  }
  return out;
}

/** 仅在 fillMask 内执行单尺度预乘 RGBA 分离盒滤波，已知源像素保持零模糊。 */
function maskedBoxSmooth(data: Float32Array, tmp: Float32Array, fillMask: Uint8Array, w: number, h: number, win: number): void {
  const half = Math.floor(win / 2);
  if (half <= 0) return;

  // 横向滑窗前缀和
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sumR = 0, sumG = 0, sumB = 0, sumA = 0, cnt = 0;
    const initEnd = Math.min(w - 1, half);
    for (let x = 0; x <= initEnd; x++) {
      const o = (row + x) * 4;
      sumR += data[o]!; sumG += data[o + 1]!; sumB += data[o + 2]!; sumA += data[o + 3]!;
      cnt++;
    }
    for (let x = 0; x < w; x++) {
      const o = (row + x) * 4;
      tmp[o] = sumR / cnt;
      tmp[o + 1] = sumG / cnt;
      tmp[o + 2] = sumB / cnt;
      tmp[o + 3] = sumA / cnt;
      const dropX = x - half;
      if (dropX >= 0) {
        const d = (row + dropX) * 4;
        sumR -= data[d]!; sumG -= data[d + 1]!; sumB -= data[d + 2]!; sumA -= data[d + 3]!;
        cnt--;
      }
      const addX = x + half + 1;
      if (addX < w) {
        const a = (row + addX) * 4;
        sumR += data[a]!; sumG += data[a + 1]!; sumB += data[a + 2]!; sumA += data[a + 3]!;
        cnt++;
      }
    }
  }

  // 纵向滑窗前缀和，仅回写 fillMask 内像素
  for (let x = 0; x < w; x++) {
    let sumR = 0, sumG = 0, sumB = 0, sumA = 0, cnt = 0;
    const initEnd = Math.min(h - 1, half);
    for (let y = 0; y <= initEnd; y++) {
      const o = (y * w + x) * 4;
      sumR += tmp[o]!; sumG += tmp[o + 1]!; sumB += tmp[o + 2]!; sumA += tmp[o + 3]!;
      cnt++;
    }
    for (let y = 0; y < h; y++) {
      const idx = y * w + x;
      if (fillMask[idx]) {
        const o = idx * 4;
        data[o] = sumR / cnt;
        data[o + 1] = sumG / cnt;
        data[o + 2] = sumB / cnt;
        data[o + 3] = sumA / cnt;
      }
      const dropY = y - half;
      if (dropY >= 0) {
        const d = (dropY * w + x) * 4;
        sumR -= tmp[d]!; sumG -= tmp[d + 1]!; sumB -= tmp[d + 2]!; sumA -= tmp[d + 3]!;
        cnt--;
      }
      const addY = y + half + 1;
      if (addY < h) {
        const a = (addY * w + x) * 4;
        sumR += tmp[a]!; sumG += tmp[a + 1]!; sumB += tmp[a + 2]!; sumA += tmp[a + 3]!;
        cnt++;
      }
    }
  }
}

/** 对目标 RGBA 缓冲执行离线确定性 EDT 遮挡延拓补底，原画已知区域逐字节保留。 */
export function computeLocalBleedFill(rgba: RgbaBuffer, opts: LocalBleedFillOptions = {}): LocalBleedFillResult {
  const { width: w, height: h, data } = rgba;
  const total = w * h;
  const expandPx = Math.max(1, Math.round(opts.expandPx ?? 80));
  const erodePx = Math.max(0, Math.round(opts.erodeSourcePx ?? 6));
  const alphaThr = opts.alphaThreshold ?? 128;
  const passes = opts.smoothPasses ?? [29, 17, 9, 5];
  const overwriteOpaque = opts.overwriteOpaque === true;
  const edgeFeatherPx = Math.max(0, opts.edgeFeatherPx ?? 0);

  if (opts.fillMask && opts.fillMask.length !== total) {
    throw new Error(`fillMask 长度不匹配：期望 ${total}，实际 ${opts.fillMask.length}`);
  }
  const excluded = opts.excludeColor ? evaluateColorFilterMask(rgba, opts.excludeColor) : null;

  const known = new Uint8Array(total);
  let knownCount = 0;
  for (let i = 0; i < total; i++) {
    const ok = data[i * 4 + 3]! >= alphaThr ? 1 : 0;
    known[i] = ok;
    knownCount += ok;
  }
  if (knownCount === 0) {
    throw new Error("目标图层缺少有效不透明源像素（alpha >= threshold），无法执行本地延拓补底");
  }

  // 计算到非已知区域的距离，向内腐蚀跳过切割边沿残留的衣物深色描线；
  // overwriteOpaque 模式下同步排除待覆盖污块与 excludeColor 命中色，防止脏像素自污染。
  const eligible = new Uint8Array(total);
  let eligibleCount = 0;
  for (let i = 0; i < total; i++) {
    if (!known[i]) continue;
    if (overwriteOpaque && opts.fillMask && opts.fillMask[i]! > 0) continue;
    if (excluded && excluded[i]! >= 0.5) continue;
    eligible[i] = 1;
    eligibleCount++;
  }
  if (eligibleCount === 0) {
    throw new Error("排除待覆盖区域与 excludeColor 后缺少有效干净源像素，请放宽条件");
  }

  const cleanSrc = new Uint8Array(total);
  if (erodePx > 0) {
    const notEligible = new Uint8Array(total);
    for (let i = 0; i < total; i++) notEligible[i] = eligible[i] ? 0 : 1;
    const { distSq: innerDistSq } = edt2d(notEligible, w, h);
    const erodeSq = erodePx * erodePx;
    let cleanCount = 0;
    for (let i = 0; i < total; i++) {
      if (eligible[i] && innerDistSq[i]! >= erodeSq) {
        cleanSrc[i] = 1;
        cleanCount++;
      }
    }
    if (cleanCount === 0) cleanSrc.set(eligible);
  } else {
    cleanSrc.set(eligible);
  }

  const { distSq: fillDistSq, nearestIdx } = edt2d(cleanSrc, w, h);
  const maxDistSq = (expandPx + erodePx) * (expandPx + erodePx);
  const fillMask = new Uint8Array(total);
  let filledPixels = 0;
  let rx0 = w, ry0 = h, rx1 = -1, ry1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const requested = opts.fillMask ? opts.fillMask[idx]! > 0 : true;
      const canWrite = overwriteOpaque ? requested : requested && !known[idx];
      if (canWrite && fillDistSq[idx]! <= maxDistSq) {
        fillMask[idx] = 1;
        filledPixels++;
        if (x < rx0) rx0 = x;
        if (x > rx1) rx1 = x;
        if (y < ry0) ry0 = y;
        if (y > ry1) ry1 = y;
      }
    }
  }

  const outData = new Uint8ClampedArray(data);
  if (filledPixels === 0) {
    return { rgba: { width: w, height: h, data: outData }, filledPixels: 0, roi: { x: 0, y: 0, width: w, height: h } };
  }

  // 在预乘浮点空间回填与平滑，杜绝透明像素隐藏黑底污染边缘。
  const premul = new Float32Array(total * 4);
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const a = data[o + 3]! / 255;
    premul[o] = data[o]! * a;
    premul[o + 1] = data[o + 1]! * a;
    premul[o + 2] = data[o + 2]! * a;
    premul[o + 3] = data[o + 3]!;
  }

  const hasSlope = typeof opts.tangentSlope === "number" && Number.isFinite(opts.tangentSlope);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      if (!fillMask[idx]) continue;
      const srcIdx = nearestIdx[idx]!;
      const o = idx * 4;
      const so = srcIdx * 4;
      if (hasSlope) {
        const srcX = srcIdx % w;
        const srcY = Math.floor(srcIdx / w);
        const dx = x - srcX;
        const shiftX = srcX;
        const shiftY = srcY + dx * opts.tangentSlope!;
        const s = samplePremulBilinear(premul, w, h, shiftX, shiftY);
        const useTan = s[3] >= alphaThr ? 0.5 : 0;
        premul[o] = premul[so]! * (1 - useTan) + s[0] * useTan;
        premul[o + 1] = premul[so + 1]! * (1 - useTan) + s[1] * useTan;
        premul[o + 2] = premul[so + 2]! * (1 - useTan) + s[2] * useTan;
        premul[o + 3] = premul[so + 3]! * (1 - useTan) + s[3] * useTan;
      } else {
        premul[o] = premul[so]!;
        premul[o + 1] = premul[so + 1]!;
        premul[o + 2] = premul[so + 2]!;
        premul[o + 3] = premul[so + 3]!;
      }
    }
  }

  const tmp = new Float32Array(total * 4);
  for (const win of passes) {
    if (win >= 3) maskedBoxSmooth(premul, tmp, fillMask, w, h, win);
  }

  // 仅写回 fillMask 区域并反预乘还原直通 RGBA；可选 edgeFeatherPx 在边界柔化融入原层。
  let featherDistSq: Float64Array | null = null;
  if (edgeFeatherPx > 0) {
    const notFill = new Uint8Array(total);
    for (let i = 0; i < total; i++) notFill[i] = fillMask[i] ? 0 : 1;
    featherDistSq = edt2d(notFill, w, h).distSq;
  }
  for (let i = 0; i < total; i++) {
    if (!fillMask[i]) continue;
    const o = i * 4;
    let wgt = 1;
    if (featherDistSq) {
      const t = Math.max(0, Math.min(1, Math.sqrt(featherDistSq[i]!) / edgeFeatherPx));
      wgt = t * t * (3 - 2 * t);
    }
    const origA = data[o + 3]!;
    const origAn = origA / 255;
    const pr = data[o]! * origAn * (1 - wgt) + premul[o]! * wgt;
    const pg = data[o + 1]! * origAn * (1 - wgt) + premul[o + 1]! * wgt;
    const pb = data[o + 2]! * origAn * (1 - wgt) + premul[o + 2]! * wgt;
    const a255 = Math.max(0, Math.min(255, origA * (1 - wgt) + premul[o + 3]! * wgt));
    if (a255 < 0.5) {
      outData[o] = 0;
      outData[o + 1] = 0;
      outData[o + 2] = 0;
      outData[o + 3] = 0;
      continue;
    }
    const alpha = a255 / 255;
    outData[o] = Math.max(0, Math.min(255, Math.round(pr / alpha)));
    outData[o + 1] = Math.max(0, Math.min(255, Math.round(pg / alpha)));
    outData[o + 2] = Math.max(0, Math.min(255, Math.round(pb / alpha)));
    outData[o + 3] = Math.round(a255);
  }

  let finalRgba: RgbaBuffer = { width: w, height: h, data: outData };
  let totalFilled = filledPixels;
  if (opts.fillHoles) {
    const holeRes = fillClosedInteriorHoles(finalRgba);
    finalRgba = holeRes.rgba;
    totalFilled += holeRes.filledPixels;
  }

  return {
    rgba: finalRgba,
    filledPixels: totalFilled,
    roi: { x: rx0, y: ry0, width: rx1 - rx0 + 1, height: ry1 - ry0 + 1 },
  };
}

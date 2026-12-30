import { applyColorBleed } from "../inpaint/color-bleed";
import { assertValidRgba, fromRgbaImage, toRgbaImage } from "./rgba-utils";
import type { RgbaBuffer } from "./types";

export type BackdropKind = "transparent" | "chroma_green" | "chroma_blue" | "solid_paper" | "complex";

export interface BackdropDetection {
  kind: BackdropKind;
  keyRgb: [number, number, number] | null;
  borderUniformity: number;
  borderOpaquePct: number;
}

export interface ChromaKeyOptions {
  /** 显式指定键色 RGB；未传时使用边界统计推导的键色。 */
  keyRgb?: [number, number, number];
  /** 抠图通道模式；未传时按检测结果或 keyRgb 自动判定。 */
  mode?: "green" | "blue" | "solid";
  /** 溢色净化强度（0..1，默认 1.0）。 */
  despillStrength?: number;
  /** 抠图后 Color Bleed 边缘外延深度（像素，默认 24）。 */
  bleedDepth?: number;
  /** 透明安全留白扩边像素数；未传且前景贴近边缘（<5%）时自动补 64px，传 0 显式关闭。 */
  padPx?: number;
}

export interface ChromaKeyResult {
  rgba: RgbaBuffer;
  keyRgb: [number, number, number];
  keyedPixels: number;
  despilledPixels: number;
  remainingHaloPixels: number;
}

type KeyMode = "green" | "blue" | "solid";

const MAX_BLEED_DEPTH = 64;
const MAX_PAD_PX = 512;
const UNIFORM_INLIER_DIFF = 35;
const MIN_BORDER_UNIFORMITY = 0.72;
const DEFAULT_AUTO_PAD_PX = 64;
const NEAR_BORDER_RATIO = 0.05;
const HALO_EXCESS_THRESHOLD = 12;

const roundByte = (v: number): number => {
  const r = Math.round(v);
  return r <= 0 ? 0 : r >= 255 ? 255 : r;
};
const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v);

function roundTo(v: number, digits: number): number {
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
}

function writePx(out: Uint8ClampedArray, o: number, r: number, g: number, b: number, a: number): void {
  out[o] = r;
  out[o + 1] = g;
  out[o + 2] = b;
  out[o + 3] = a;
}

/** 256 桶直方图线性求中位数，避免大尺寸画布边界采样排序产生额外内存开销。 */
function histMedian(hist: Int32Array, count: number): number {
  const half = Math.floor(count / 2);
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i]!;
    if (acc > half) return i;
  }
  return 255;
}

/** 采样图像四边与四角像素并做鲁棒中位数统计，识别透明、绿幕、蓝幕、纯色纸底或复杂背景。 */
export function detectBackdropKind(rgba: RgbaBuffer): BackdropDetection {
  assertValidRgba(rgba, "detectBackdropKind.rgba");
  const { width: w, height: h, data } = rgba;
  const minDim = Math.min(w, h);
  const band = Math.max(1, Math.min(4, Math.round(minDim * 0.012)));
  const corner = Math.max(2, Math.min(10, Math.round(minDim * 0.025)));
  const step = Math.max(1, Math.floor(Math.max(w, h) / 512));

  const seen = new Uint8Array(w * h);
  const samples: number[] = [];
  const addRect = (x0: number, y0: number, x1: number, y1: number, st: number): void => {
    for (let y = y0; y < y1; y += st) {
      for (let x = x0; x < x1; x += st) {
        const idx = y * w + x;
        if (seen[idx]) continue;
        seen[idx] = 1;
        samples.push(idx);
      }
    }
  };
  const hEnd = Math.max(0, h - band), wEnd = Math.max(0, w - band);
  const cX = Math.max(0, w - corner), cY = Math.max(0, h - corner);
  addRect(0, 0, w, band, step);
  addRect(0, hEnd, w, h, step);
  addRect(0, 0, band, h, step);
  addRect(wEnd, 0, w, h, step);
  addRect(0, 0, corner, corner, 1);
  addRect(cX, 0, w, corner, 1);
  addRect(0, cY, corner, h, 1);
  addRect(cX, cY, w, h, 1);

  const histR = new Int32Array(256), histG = new Int32Array(256), histB = new Int32Array(256);
  let opaqueCount = 0;
  for (let i = 0; i < samples.length; i++) {
    const o = samples[i]! * 4;
    if (data[o + 3]! < 16) continue;
    const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
    histR[r] = histR[r]! + 1;
    histG[g] = histG[g]! + 1;
    histB[b] = histB[b]! + 1;
    opaqueCount++;
  }

  const borderOpaquePct = roundTo((opaqueCount / samples.length) * 100, 2);
  if (borderOpaquePct < 10) return { kind: "transparent", keyRgb: null, borderUniformity: 1, borderOpaquePct };

  const medR = histMedian(histR, opaqueCount);
  const medG = histMedian(histG, opaqueCount);
  const medB = histMedian(histB, opaqueCount);
  let inliers = 0, diffSum = 0;
  for (let i = 0; i < samples.length; i++) {
    const o = samples[i]! * 4;
    if (data[o + 3]! < 16) continue;
    const maxDiff = Math.max(Math.abs(data[o]! - medR), Math.abs(data[o + 1]! - medG), Math.abs(data[o + 2]! - medB));
    if (maxDiff <= UNIFORM_INLIER_DIFF) { inliers++; diffSum += maxDiff; }
  }

  const meanDiff = inliers > 0 ? diffSum / inliers : UNIFORM_INLIER_DIFF;
  const rawUni = clamp01((inliers / opaqueCount) * (1 - Math.min(0.2, meanDiff / 160)));
  const borderUniformity = roundTo(rawUni, 4);
  if (borderUniformity < MIN_BORDER_UNIFORMITY) {
    return { kind: "complex", keyRgb: null, borderUniformity, borderOpaquePct };
  }

  const keyRgb: [number, number, number] = [medR, medG, medB];
  const gExcess = medG - Math.max(medR, medB);
  if (medG >= 110 && gExcess >= 55 && medG > medR * 1.25 && medG > medB * 1.25) {
    return { kind: "chroma_green", keyRgb, borderUniformity, borderOpaquePct };
  }
  const bExcess = medB - Math.max(medR, medG);
  if (medB >= 110 && bExcess >= 55 && medB > medR * 1.25 && medB > medG * 1.25) {
    return { kind: "chroma_blue", keyRgb, borderUniformity, borderOpaquePct };
  }
  return { kind: "solid_paper", keyRgb, borderUniformity, borderOpaquePct };
}

/** 仅从四边出发 BFS 标记外围背景与 3px 过渡环带，保证角色内部黄背带/蓝领口/红领巾零误抠。 */
function buildExteriorDistMap(
  rgba: RgbaBuffer,
  keyRgb: [number, number, number],
  mode: KeyMode,
  keyExcess: number,
): Uint8Array {
  const { width: w, height: h, data } = rgba;
  const total = w * h;
  const distMap = new Uint8Array(total).fill(255);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const minReach = keyExcess * 0.32;

  const isReachable = (idx: number): boolean => {
    const o = idx * 4;
    if (data[o + 3]! < 16) return true;
    const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
    const dr = r - keyRgb[0], dg = g - keyRgb[1], db = b - keyRgb[2];
    if (mode === "solid") return dr * dr + dg * dg + db * db <= 45 * 45;
    const excess = mode === "green" ? g - Math.max(r, b) : b - Math.max(r, g);
    const maxD = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db));
    return excess >= minReach && maxD <= 175;
  };

  const forNeighbors = (idx: number, fn: (nIdx: number) => void): void => {
    const x = idx % w;
    const y = Math.floor(idx / w);
    if (x > 0) fn(idx - 1);
    if (x + 1 < w) fn(idx + 1);
    if (y > 0) fn(idx - w);
    if (y + 1 < h) fn(idx + w);
  };

  const trySeed = (idx: number): void => {
    if (distMap[idx] === 0 || !isReachable(idx)) return;
    distMap[idx] = 0;
    queue[tail++] = idx;
  };

  for (let x = 0; x < w; x++) {
    trySeed(x);
    trySeed((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    trySeed(y * w);
    trySeed(y * w + (w - 1));
  }
  while (head < tail) forNeighbors(queue[head++]!, trySeed);

  // 向前景外缘内扩 3px 标记抗锯齿过渡与溢色净化环带，深层内部严格维持 255
  let rHead = 0;
  let rTail = tail;
  for (let ring = 1; ring <= 3 && rHead < rTail; ring++) {
    const end = rTail;
    const expand = (nIdx: number): void => {
      if (distMap[nIdx]! <= ring) return;
      distMap[nIdx] = ring;
      queue[rTail++] = nIdx;
    };
    while (rHead < end) forNeighbors(queue[rHead++]!, expand);
  }
  return distMap;
}

/** 校验抠图参数范围，非法数值直接显式抛错禁止静默容错。 */
function resolveChromaOptions(opts?: ChromaKeyOptions) {
  const despillStrength = opts?.despillStrength ?? 1.0;
  if (!Number.isFinite(despillStrength) || despillStrength < 0 || despillStrength > 1) {
    throw new Error(`extractChromaKey despillStrength 必须位于 [0, 1]（当前 ${despillStrength}）`);
  }
  const bleedDepth = opts?.bleedDepth ?? 24;
  if (!Number.isInteger(bleedDepth) || bleedDepth < 0 || bleedDepth > MAX_BLEED_DEPTH) {
    throw new Error(`extractChromaKey bleedDepth 必须为 0..${MAX_BLEED_DEPTH} 的整数（当前 ${bleedDepth}）`);
  }
  const explicitPadPx = opts?.padPx;
  if (explicitPadPx !== undefined && (!Number.isInteger(explicitPadPx) || explicitPadPx < 0 || explicitPadPx > MAX_PAD_PX)) {
    throw new Error(`extractChromaKey padPx 必须为 0..${MAX_PAD_PX} 的整数（当前 ${explicitPadPx}）`);
  }
  let explicitKeyRgb: [number, number, number] | undefined;
  if (opts?.keyRgb) {
    const [kr, kg, kb] = opts.keyRgb;
    const ok = (c: number) => Number.isFinite(c) && c >= 0 && c <= 255;
    if (!ok(kr) || !ok(kg) || !ok(kb)) {
      throw new Error(`extractChromaKey keyRgb 通道值非法: [${kr}, ${kg}, ${kb}]`);
    }
    explicitKeyRgb = [Math.round(kr), Math.round(kg), Math.round(kb)];
  }
  return { despillStrength, bleedDepth, explicitPadPx, explicitKeyRgb };
}

/** 贴边自动透明留白与 Color Bleed 后处理，避免绑定拉伸裁切与 WebGL 边缘插值污染。 */
function finalizeExtracted(buf: RgbaBuffer, explicitPadPx: number | undefined, bleedDepth: number): RgbaBuffer {
  let outBuf = buf;
  let padPx = explicitPadPx ?? 0;
  if (explicitPadPx === undefined) {
    const { width: w, height: h, data } = buf;
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3]! <= 0) continue;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
    if (maxX >= minX && maxY >= minY) {
      const minMargin = Math.min(minX, minY, w - 1 - maxX, h - 1 - maxY);
      const trigger = Math.max(1, Math.round(Math.min(w, h) * NEAR_BORDER_RATIO));
      padPx = minMargin < trigger ? DEFAULT_AUTO_PAD_PX : 0;
    }
  }
  if (padPx > 0) {
    const newW = outBuf.width + padPx * 2, newH = outBuf.height + padPx * 2;
    const padded = new Uint8ClampedArray(newW * newH * 4);
    const rowBytes = outBuf.width * 4;
    for (let y = 0; y < outBuf.height; y++) {
      const sOff = y * rowBytes, dOff = ((y + padPx) * newW + padPx) * 4;
      padded.set(outBuf.data.subarray(sOff, sOff + rowBytes), dOff);
    }
    outBuf = { width: newW, height: newH, data: padded };
  }
  if (bleedDepth > 0) {
    const img = toRgbaImage(outBuf);
    const bled = applyColorBleed(img, bleedDepth);
    outBuf = fromRgbaImage(bled);
  }
  return outBuf;
}

/**
 * 边界连通色度键抠图 + 连续柔边 Alpha + 色彩反混与溢色净化（Despill）+ Color Bleed：
 * 仅处理外围连通背景与 3px 过渡带，确保角色内部黄背带/蓝领口/红领巾零误抠且暖棕描边零绿边光晕。
 */
export function extractChromaKey(rgba: RgbaBuffer, opts?: ChromaKeyOptions): ChromaKeyResult {
  assertValidRgba(rgba, "extractChromaKey.rgba");
  const cfg = resolveChromaOptions(opts);
  const det = detectBackdropKind(rgba);
  if (det.kind === "complex") {
    throw new Error(`拒绝执行色度键盲抠：检测到复杂非均匀背景（borderUniformity=${det.borderUniformity}）`);
  }

  const { width: w, height: h, data: src } = rgba;
  const total = w * h;
  if (det.kind === "transparent" && !cfg.explicitKeyRgb) {
    const copy: RgbaBuffer = { width: w, height: h, data: new Uint8ClampedArray(src) };
    const out = finalizeExtracted(copy, cfg.explicitPadPx, cfg.bleedDepth);
    return { rgba: out, keyRgb: [0, 0, 0], keyedPixels: 0, despilledPixels: 0, remainingHaloPixels: 0 };
  }

  const keyRgb: [number, number, number] = cfg.explicitKeyRgb ?? det.keyRgb!;
  const gEx = keyRgb[1] - Math.max(keyRgb[0], keyRgb[2]);
  const bEx = keyRgb[2] - Math.max(keyRgb[0], keyRgb[1]);
  const autoMode: KeyMode = cfg.explicitKeyRgb
    ? keyRgb[1] >= 110 && gEx >= 55 ? "green" : keyRgb[2] >= 110 && bEx >= 55 ? "blue" : "solid"
    : det.kind === "chroma_green" ? "green" : det.kind === "chroma_blue" ? "blue" : "solid";
  const mode: KeyMode = opts?.mode ?? autoMode;

  const keyCh = mode === "blue" ? 2 : 1;
  const otherA = 0;
  const otherB = mode === "blue" ? 1 : 2;
  const keyExcess = Math.max(60, keyRgb[keyCh]! - Math.max(keyRgb[otherA]!, keyRgb[otherB]!));
  const extDist = buildExteriorDistMap(rgba, keyRgb, mode, keyExcess);

  const outData = new Uint8ClampedArray(total * 4);
  const highExcess = keyExcess * 0.88;
  const lowExcess = Math.max(8, keyExcess * 0.04);
  const excessSpan = highExcess - lowExcess;
  let keyedPixels = 0;
  let despilledPixels = 0;
  let remainingHaloPixels = 0;

  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const origA = src[o + 3]!;
    if (origA === 0) continue;
    const dist = extDist[i]!;
    const r = src[o]!, g = src[o + 1]!, b = src[o + 2]!;
    if (dist > 3) { writePx(outData, o, r, g, b, origA); continue; }

    if (mode === "solid") {
      const euclid = Math.hypot(r - keyRgb[0], g - keyRgb[1], b - keyRgb[2]);
      if (dist === 0 && euclid <= 18) { keyedPixels++; continue; }
      if (dist <= 1 && euclid < 52) {
        const fgFrac = clamp01((euclid - 18) / 34);
        const newA = Math.round(origA * fgFrac);
        if (newA <= 2) { keyedPixels++; continue; }
        const denom = Math.max(fgFrac, 0.25), bgW = 1 - fgFrac;
        const uR = roundByte((r - bgW * keyRgb[0]) / denom);
        const uG = roundByte((g - bgW * keyRgb[1]) / denom);
        const uB = roundByte((b - bgW * keyRgb[2]) / denom);
        writePx(outData, o, uR, uG, uB, newA);
        if (newA < 200 && Math.hypot(uR - keyRgb[0], uG - keyRgb[1], uB - keyRgb[2]) < 15) remainingHaloPixels++;
        continue;
      }
      writePx(outData, o, r, g, b, origA);
      continue;
    }

    const chVals = [r, g, b];
    const chKey = chVals[keyCh]!, chA = chVals[otherA]!, chB = chVals[otherB]!;
    const excess = chKey - Math.max(chA, chB);
    if (dist === 0 && excess >= highExcess) { keyedPixels++; continue; }

    let newA = origA;
    if ((dist <= 1 && excess > lowExcess) || (dist === 2 && excess > lowExcess * 1.5)) {
      const bgFrac = clamp01((excess - lowExcess) / excessSpan);
      newA = Math.round(origA * (1 - bgFrac));
      if (newA <= 2) { keyedPixels++; continue; }
    }

    const aNorm = newA / origA;
    let uA = chA, uB = chB, uKey = chKey;
    if (aNorm < 0.995) {
      const denom = Math.max(aNorm, 0.2), bgW = 1 - aNorm;
      uA = roundByte((chA - bgW * keyRgb[otherA]!) / denom);
      uB = roundByte((chB - bgW * keyRgb[otherB]!) / denom);
      const rawK = (chKey - bgW * keyRgb[keyCh]!) / denom;
      // 反混键通道以非键通道较小值为底限，避免小 Alpha 过减产生洋红伪色且不抬高纯红/纯黄副通道
      const minOther = Math.min(uA, uB);
      const floorK = Math.min(chKey, minOther);
      uKey = roundByte(Math.max(floorK, rawK));
    }

    const maxOther = Math.max(uA, uB);
    if (uKey > maxOther && cfg.despillStrength > 0) {
      const weight = dist <= 2 || newA < 255 ? 1 : 0.5;
      const dKey = roundByte(uKey - (uKey - maxOther) * cfg.despillStrength * weight);
      if (dKey < uKey) { despilledPixels++; uKey = dKey; }
    }

    const rgb: [number, number, number] = [0, 0, 0];
    rgb[otherA] = uA;
    rgb[otherB] = uB;
    rgb[keyCh] = uKey;
    writePx(outData, o, rgb[0], rgb[1], rgb[2], newA);
    if (dist <= 2 && uKey - Math.max(uA, uB) > HALO_EXCESS_THRESHOLD) remainingHaloPixels++;
  }

  const rawBuf: RgbaBuffer = { width: w, height: h, data: outData };
  const finalBuf = finalizeExtracted(rawBuf, cfg.explicitPadPx, cfg.bleedDepth);
  return { rgba: finalBuf, keyRgb, keyedPixels, despilledPixels, remainingHaloPixels };
}

/**
 * 确定性纹理修补与封闭内孔填补算子（复刻 vid-tmp v4/v5 的高质量翼根补底方法）：
 * 1. fillClosedInteriorHoles：仅填补不触碰画布四边的封闭透明小孔，绝不封死羽毛间开放缝隙；
 * 2. applyAffineClonePatch：将同部件未遮挡处的真实纹理（如外侧羽毛）经仿射变换、羽化与
 *    边缘色调对齐克隆回被手臂/发丝遮挡的根部，消除大面积纯色涂抹感。
 */
import { rasterizeGeometryMask } from "./layer-cleanup";
import { assertValidRgba } from "./rgba-utils";
import type { CanvasRect, CleanupMaskStroke, RgbaBuffer } from "./types";

const INF = 1e20;

export interface FillHolesOptions {
  /** 认定为实体轮廓的最小 Alpha（默认 125）。 */
  alphaThreshold?: number;
  /** 可选最大内孔面积（px）；省略时填补全部未触边封闭内孔。 */
  maxHoleArea?: number;
}

export interface FillHolesResult {
  rgba: RgbaBuffer;
  filledPixels: number;
  holeCount: number;
}

export interface ClonePatchOptions {
  sourceRect?: CanvasRect;
  sourcePolygon?: Array<[number, number]>;
  destRect?: CanvasRect;
  destPolygon?: Array<[number, number]>;
  destMaskStrokes?: CleanupMaskStroke[];
  /** 画布空间源到目标平移（省略时自动将源区域中心对齐至目标区域中心）。 */
  offsetX?: number;
  offsetY?: number;
  rotationDeg?: number;
  scaleX?: number;
  scaleY?: number;
  flipX?: boolean;
  flipY?: boolean;
  /** 目标边缘羽化像素（默认 16）。 */
  featherPx?: number;
  /** 源有效像素向内腐蚀避开切割杂边（默认 2）。 */
  erodeSourcePx?: number;
  /** 为 true 时仅填充目标层的透明空缺处，不覆盖既有实体像素（默认 false）。 */
  onlyFillTransparent?: boolean;
  /** 为 true 时在目标边界重叠带对克隆 RGB 做温和均值色温匹配（默认 true）。 */
  matchTone?: boolean;
}

export interface ClonePatchResult {
  rgba: RgbaBuffer;
  left: number;
  top: number;
  patchedPixels: number;
  toneShift: [number, number, number];
}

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
    let s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (k > 0 && s <= z[k]!) {
      k--;
      s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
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

/** 2D 精确欧氏平方距离变换并返回最近 feature=1 线性下标。 */
export function computeEdt2d(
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
    for (let x = 0; x < w; x++) f[x] = colDist[row + x]!;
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

/**
 * 仅填充实体轮廓内部封闭的透明小孔（防止网格变形时露出底色针孔），
 * 严格保留触及包围盒边界的羽毛凹缝与外部透明空气。
 */
export function fillClosedInteriorHoles(rgba: RgbaBuffer, opts: FillHolesOptions = {}): FillHolesResult {
  assertValidRgba(rgba, "fillClosedInteriorHoles.rgba");
  const { width: w, height: h, data } = rgba;
  const total = w * h;
  const alphaThr = Math.max(1, Math.min(254, Math.round(opts.alphaThreshold ?? 125)));
  const maxHoleArea = opts.maxHoleArea;

  const solid = new Uint8Array(total);
  let solidCount = 0;
  for (let i = 0; i < total; i++) {
    if (data[i * 4 + 3]! >= alphaThr) {
      solid[i] = 1;
      solidCount++;
    }
  }
  if (solidCount === 0) {
    return { rgba: { width: w, height: h, data: new Uint8ClampedArray(data) }, filledPixels: 0, holeCount: 0 };
  }

  // 从四边对非 solid 做 BFS 标记外部连通空气。
  const exterior = new Uint8Array(total);
  const q = new Int32Array(total);
  let qh = 0;
  let qt = 0;
  const push = (idx: number) => {
    if (solid[idx] || exterior[idx]) return;
    exterior[idx] = 1;
    q[qt++] = idx;
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + (w - 1));
  }
  while (qh < qt) {
    const cur = q[qh++]!;
    const cx = cur % w;
    const cy = (cur - cx) / w;
    if (cx > 0) push(cur - 1);
    if (cx + 1 < w) push(cur + 1);
    if (cy > 0) push(cur - w);
    if (cy + 1 < h) push(cur + w);
  }

  // 按连通域统计每个封闭内孔，支持 maxHoleArea 过滤较大的真实镂空（如手臂与腰间空气）。
  const visited = new Uint8Array(total);
  const fillFlag = new Uint8Array(total);
  const compQueue = new Int32Array(total);
  let holeCount = 0;
  let filledPixels = 0;

  for (let i = 0; i < total; i++) {
    if (solid[i] || exterior[i] || visited[i]) continue;
    let ch = 0;
    let ct = 0;
    compQueue[ct++] = i;
    visited[i] = 1;
    while (ch < ct) {
      const cur = compQueue[ch++]!;
      const cx = cur % w;
      const cy = (cur - cx) / w;
      const nbs = [
        cx > 0 ? cur - 1 : -1,
        cx + 1 < w ? cur + 1 : -1,
        cy > 0 ? cur - w : -1,
        cy + 1 < h ? cur + w : -1,
      ];
      for (const nb of nbs) {
        if (nb < 0 || solid[nb] || exterior[nb] || visited[nb]) continue;
        visited[nb] = 1;
        compQueue[ct++] = nb;
      }
    }
    if (maxHoleArea !== undefined && ct > maxHoleArea) continue;
    holeCount++;
    filledPixels += ct;
    for (let k = 0; k < ct; k++) fillFlag[compQueue[k]!] = 1;
  }

  const outData = new Uint8ClampedArray(data);
  if (filledPixels === 0) {
    return { rgba: { width: w, height: h, data: outData }, filledPixels: 0, holeCount: 0 };
  }

  const { nearestIdx } = computeEdt2d(solid, w, h);
  for (let i = 0; i < total; i++) {
    if (!fillFlag[i]) continue;
    const so = nearestIdx[i]! * 4;
    const o = i * 4;
    outData[o] = data[so]!;
    outData[o + 1] = data[so + 1]!;
    outData[o + 2] = data[so + 2]!;
    outData[o + 3] = 255;
  }
  return { rgba: { width: w, height: h, data: outData }, filledPixels, holeCount };
}

function maskBounds(mask: Uint8Array, w: number, h: number): { x0: number; y0: number; x1: number; y1: number } | null {
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!mask[row + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 >= x0 ? { x0, y0, x1, y1 } : null;
}

function samplePremulBilinear(
  data: Float32Array,
  w: number,
  h: number,
  x: number,
  y: number,
): [number, number, number, number] {
  if (x < -0.5 || y < -0.5 || x > w - 0.5 || y > h - 0.5) return [0, 0, 0, 0];
  const cx = Math.max(0, Math.min(w - 1.0001, x));
  const cy = Math.max(0, Math.min(h - 1.0001, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const u = cx - x0;
  const v = cy - y0;
  const i00 = (y0 * w + x0) * 4;
  const i10 = i00 + 4;
  const i01 = i00 + w * 4;
  const i11 = i01 + 4;
  const out: [number, number, number, number] = [0, 0, 0, 0];
  for (let c = 0; c < 4; c++) {
    const top = data[i00 + c]! * (1 - u) + data[i10 + c]! * u;
    const bot = data[i01 + c]! * (1 - u) + data[i11 + c]! * u;
    out[c] = top * (1 - v) + bot * v;
  }
  return out;
}

function computeFeatheredMask(mask: Uint8Array, w: number, h: number, featherPx: number): Float32Array {
  const total = w * h;
  const out = new Float32Array(total);
  if (featherPx <= 0) {
    for (let i = 0; i < total; i++) out[i] = mask[i] ? 1 : 0;
    return out;
  }
  const inv = new Uint8Array(total);
  for (let i = 0; i < total; i++) inv[i] = mask[i] ? 0 : 1;
  const { distSq: insideDistSq } = computeEdt2d(inv, w, h);
  for (let i = 0; i < total; i++) {
    if (!mask[i]) continue;
    const d = Math.sqrt(insideDistSq[i]!);
    const t = Math.max(0, Math.min(1, d / featherPx));
    out[i] = t * t * (3 - 2 * t);
  }
  return out;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/**
 * 在画布坐标系下将源图层干净纹理按仿射变换（平移/旋转/缩放/镜像）克隆至目标图层区域，
 * 支持目标羽化、腐蚀源边避开切割杂线与边界色调匹配，自动扩展目标层包围盒。
 */
export function applyAffineClonePatch(
  target: RgbaBuffer,
  targetLeft: number,
  targetTop: number,
  source: RgbaBuffer,
  sourceLeft: number,
  sourceTop: number,
  opts: ClonePatchOptions,
): ClonePatchResult {
  assertValidRgba(target, "applyAffineClonePatch.target");
  assertValidRgba(source, "applyAffineClonePatch.source");

  const hasSrcGeom = Boolean(opts.sourceRect || (opts.sourcePolygon && opts.sourcePolygon.length >= 3));
  const hasDstGeom = Boolean(
    opts.destRect ||
      (opts.destPolygon && opts.destPolygon.length >= 3) ||
      (opts.destMaskStrokes && opts.destMaskStrokes.length > 0),
  );
  if (!hasSrcGeom) throw new Error("clone_patch 需要提供 sourceRect 或 sourcePolygon");
  if (!hasDstGeom) throw new Error("clone_patch 需要提供 destRect、destPolygon 或 destMaskStrokes");

  const featherPx = Math.max(0, opts.featherPx ?? 16);
  const erodePx = Math.max(0, Math.round(opts.erodeSourcePx ?? 2));
  const scaleX = opts.scaleX ?? 1;
  const scaleY = opts.scaleY ?? 1;
  if (!Number.isFinite(scaleX) || scaleX <= 0 || !Number.isFinite(scaleY) || scaleY <= 0) {
    throw new Error("scaleX / scaleY 必须为正有限数");
  }
  const rotRad = ((opts.rotationDeg ?? 0) * Math.PI) / 180;
  const cosR = Math.cos(rotRad);
  const sinR = Math.sin(rotRad);
  const sxSign = opts.flipX ? -scaleX : scaleX;
  const sySign = opts.flipY ? -scaleY : scaleY;

  // 在源图层本地坐标栅格化 source 选区并向内腐蚀跳过边缘杂色描线。
  const srcMask = rasterizeGeometryMask(source.width, source.height, sourceLeft, sourceTop, {
    regionRect: opts.sourceRect,
    polygon: opts.sourcePolygon,
  });
  if (!srcMask) throw new Error("源选区为空");
  const srcValid = new Uint8Array(source.width * source.height);
  for (let i = 0; i < srcValid.length; i++) {
    if (srcMask[i] && source.data[i * 4 + 3]! >= 16) srcValid[i] = 1;
  }
  if (erodePx > 0) {
    const srcNotValid = new Uint8Array(srcValid.length);
    for (let i = 0; i < srcValid.length; i++) srcNotValid[i] = srcValid[i] ? 0 : 1;
    const { distSq } = computeEdt2d(srcNotValid, source.width, source.height);
    const eSq = erodePx * erodePx;
    let kept = 0;
    for (let i = 0; i < srcValid.length; i++) {
      if (srcValid[i] && distSq[i]! >= eSq) kept++;
      else srcValid[i] = 0;
    }
    if (kept === 0) throw new Error("腐蚀后源纹理区域为空，请减小 erodeSourcePx 或扩大 source 选区");
  }
  const srcB = maskBounds(srcValid, source.width, source.height);
  if (!srcB) throw new Error("源纹理选区内无有效不透明像素");
  const srcCenterX = sourceLeft + (srcB.x0 + srcB.x1) * 0.5;
  const srcCenterY = sourceTop + (srcB.y0 + srcB.y1) * 0.5;

  // 计算画布空间目标区域工作画布（并集覆盖原目标图层与待贴目标几何框）。
  let dx0 = targetLeft;
  let dy0 = targetTop;
  let dx1 = targetLeft + target.width;
  let dy1 = targetTop + target.height;
  const expand = (x: number, y: number) => {
    dx0 = Math.min(dx0, Math.floor(x));
    dy0 = Math.min(dy0, Math.floor(y));
    dx1 = Math.max(dx1, Math.ceil(x));
    dy1 = Math.max(dy1, Math.ceil(y));
  };
  if (opts.destRect) {
    expand(opts.destRect.x, opts.destRect.y);
    expand(opts.destRect.x + opts.destRect.width, opts.destRect.y + opts.destRect.height);
  }
  if (opts.destPolygon) {
    for (const [px, py] of opts.destPolygon) expand(px, py);
  }
  if (opts.destMaskStrokes) {
    for (const st of opts.destMaskStrokes) {
      if (st.shape === "rect" && st.points.length >= 4) {
        expand(st.points[0]!, st.points[1]!);
        expand(st.points[0]! + st.points[2]!, st.points[1]! + st.points[3]!);
      } else if (st.shape === "brush") {
        const pad = Math.ceil(st.radius ?? 16);
        for (let k = 0; k + 1 < st.points.length; k += 2) {
          expand(st.points[k]! - pad, st.points[k + 1]! - pad);
          expand(st.points[k]! + pad, st.points[k + 1]! + pad);
        }
      }
    }
  }
  const ww = Math.max(1, dx1 - dx0);
  const wh = Math.max(1, dy1 - dy0);
  const dstMask = rasterizeGeometryMask(ww, wh, dx0, dy0, {
    regionRect: opts.destRect,
    polygon: opts.destPolygon,
    maskStrokes: opts.destMaskStrokes,
  });
  if (!dstMask) throw new Error("目标选区为空");
  const dstB = maskBounds(dstMask, ww, wh);
  if (!dstB) throw new Error("目标选区未命中任何像素");
  const dstCenterX = dx0 + (dstB.x0 + dstB.x1) * 0.5;
  const dstCenterY = dy0 + (dstB.y0 + dstB.y1) * 0.5;

  // 若用户未显式传入 offset，则默认让源中心映射到目标中心（围绕源中心旋转/缩放/镜像）。
  const txCenter =
    opts.offsetX !== undefined || opts.offsetY !== undefined
      ? srcCenterX + (opts.offsetX ?? 0)
      : dstCenterX;
  const tyCenter =
    opts.offsetX !== undefined || opts.offsetY !== undefined
      ? srcCenterY + (opts.offsetY ?? 0)
      : dstCenterY;

  // 预乘源有效像素缓冲用于高质量双线性采样。
  const srcPremul = new Float32Array(source.width * source.height * 4);
  for (let i = 0; i < srcValid.length; i++) {
    if (!srcValid[i]) continue;
    const o = i * 4;
    const a = source.data[o + 3]! / 255;
    srcPremul[o] = source.data[o]! * a;
    srcPremul[o + 1] = source.data[o + 1]! * a;
    srcPremul[o + 2] = source.data[o + 2]! * a;
    srcPremul[o + 3] = source.data[o + 3]!;
  }

  // 先将原目标图层拷贝到扩展画布。
  const out = new Uint8ClampedArray(ww * wh * 4);
  for (let y = 0; y < target.height; y++) {
    const wy = targetTop + y - dy0;
    const dstOff = (wy * ww + (targetLeft - dx0)) * 4;
    const srcOff = y * target.width * 4;
    out.set(target.data.subarray(srcOff, srcOff + target.width * 4), dstOff);
  }

  const dstWeights = computeFeatheredMask(dstMask, ww, wh, featherPx);
  const onlyTrans = opts.onlyFillTransparent === true;

  // 在边界重叠带采集色调差，消除克隆块与原翼根间的亮度/冷暖跳变。
  let toneShift: [number, number, number] = [0, 0, 0];
  if (opts.matchTone !== false) {
    let sr = 0, sg = 0, sb = 0, dr = 0, dg = 0, db = 0, cnt = 0;
    for (let y = dstB.y0; y <= dstB.y1; y++) {
      for (let x = dstB.x0; x <= dstB.x1; x++) {
        const idx = y * ww + x;
        const wgt = dstWeights[idx]!;
        if (wgt <= 0.05 || wgt >= 0.95) continue;
        const o = idx * 4;
        if (out[o + 3]! < 160) continue;
        const gx = dx0 + x - txCenter;
        const gy = dy0 + y - tyCenter;
        const rx = gx * cosR + gy * sinR;
        const ry = -gx * sinR + gy * cosR;
        const sx = srcCenterX + rx / sxSign - sourceLeft;
        const sy = srcCenterY + ry / sySign - sourceTop;
        const sp = samplePremulBilinear(srcPremul, source.width, source.height, sx, sy);
        if (sp[3] < 160) continue;
        const sa = sp[3] / 255;
        sr += sp[0] / sa; sg += sp[1] / sa; sb += sp[2] / sa;
        dr += out[o]!; dg += out[o + 1]!; db += out[o + 2]!;
        cnt++;
      }
    }
    if (cnt >= 12) {
      const clampShift = (v: number) => Math.max(-45, Math.min(45, v));
      toneShift = [clampShift((dr - sr) / cnt), clampShift((dg - sg) / cnt), clampShift((db - sb) / cnt)];
    }
  }

  let patchedPixels = 0;
  for (let y = dstB.y0; y <= dstB.y1; y++) {
    for (let x = dstB.x0; x <= dstB.x1; x++) {
      const idx = y * ww + x;
      const wgt = dstWeights[idx]!;
      if (wgt <= 0.001) continue;
      const o = idx * 4;
      const dstA = out[o + 3]! / 255;
      if (onlyTrans && dstA >= 0.95) continue;

      const gx = dx0 + x - txCenter;
      const gy = dy0 + y - tyCenter;
      const rx = gx * cosR + gy * sinR;
      const ry = -gx * sinR + gy * cosR;
      const sx = srcCenterX + rx / sxSign - sourceLeft;
      const sy = srcCenterY + ry / sySign - sourceTop;
      const sp = samplePremulBilinear(srcPremul, source.width, source.height, sx, sy);
      if (sp[3] <= 0.5) continue;

      const sa = sp[3] / 255;
      const cr = Math.max(0, Math.min(255, sp[0] / sa + toneShift[0]));
      const cg = Math.max(0, Math.min(255, sp[1] / sa + toneShift[1]));
      const cb = Math.max(0, Math.min(255, sp[2] / sa + toneShift[2]));
      const effW = onlyTrans ? wgt * (1 - dstA) : wgt;

      // 在预乘空间按 effW 过渡，避免羽化边缘出现暗色环。
      const pr = out[o]! * dstA * (1 - effW) + cr * sa * effW;
      const pg = out[o + 1]! * dstA * (1 - effW) + cg * sa * effW;
      const pb = out[o + 2]! * dstA * (1 - effW) + cb * sa * effW;
      const pa = dstA * (1 - effW) + sa * effW;
      if (pa <= 0.002) {
        out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 0;
      } else {
        out[o] = clampByte(pr / pa);
        out[o + 1] = clampByte(pg / pa);
        out[o + 2] = clampByte(pb / pa);
        out[o + 3] = clampByte(pa * 255);
      }
      patchedPixels++;
    }
  }

  return {
    rgba: { width: ww, height: wh, data: out },
    left: dx0,
    top: dy0,
    patchedPixels,
    toneShift: [
      Math.round(toneShift[0] * 10) / 10,
      Math.round(toneShift[1] * 10) / 10,
      Math.round(toneShift[2] * 10) / 10,
    ],
  };
}

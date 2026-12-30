/**
 * 图层污点巡检与 PS 级直通 Alpha 像素清理纯算子。
 *
 * 为何独立于 seam-polish.ts 与 layer-postprocess.ts：
 * - seam-polish.ts 专注关节内嵌边羽化；layer-postprocess.ts 专注推理后多图回填与排他归属；
 * - 本模块专注单层拆图残余（离群微尘、语义污渍、边缘色晕/白边、历史原画还原），
 *   同时供后端 HTTP、Agent 工具箱与前端画布手修共用同一份确定性实现。
 */

import { createCanvas } from "@napi-rs/canvas";
import { applyColorBleed } from "../inpaint/color-bleed";
import { evaluateColorFilterMask, type ColorFilterSpec } from "./color-matte";
import { assertValidRgba, fromRgbaImage, toRgbaImage } from "./rgba-utils";
import type {
  CanvasRect,
  CleanupMagicWandOptions,
  CleanupMaskStroke,
  RgbaBuffer,
} from "./types";

import {
  analyzeLayerIslands,
  DEFAULT_ALPHA_THRESHOLD,
  DEFAULT_MAX_DUST_AREA,
  DEFAULT_MAX_SUSPICIOUS_AREA,
  inspectLayerArtifacts,
  type AnalyzeIslandsOptions,
  type AnalyzeIslandsResult,
  type InspectArtifactsOptions,
  type InspectArtifactsRenderResult,
} from "./layer-cleanup-inspect";

export {
  analyzeLayerIslands,
  inspectLayerArtifacts,
  type AnalyzeIslandsOptions,
  type AnalyzeIslandsResult,
  type InspectArtifactsOptions,
  type InspectArtifactsRenderResult,
};

export interface EraseRegionOptions {
  autoDust?: boolean;
  alphaThreshold?: number;
  maxDustArea?: number;
  maxSuspiciousArea?: number;
  islandIds?: number[];
  regionRect?: CanvasRect;
  polygon?: Array<[number, number]>;
  maskStrokes?: CleanupMaskStroke[];
  magicWand?: CleanupMagicWandOptions;
  colorFilter?: ColorFilterSpec;
  featherPx?: number;
  opacity?: number;
  canvasWidth?: number;
  canvasHeight?: number;
}

export interface EraseRegionResult {
  rgba: RgbaBuffer;
  erasedPixels: number;
  removedIslandIds: number[];
  remainingOpaquePixels: number;
}

export interface RestoreSourceOptions {
  regionRect?: CanvasRect;
  polygon?: Array<[number, number]>;
  maskStrokes?: CleanupMaskStroke[];
  colorFilter?: ColorFilterSpec;
  featherPx?: number;
  strength?: number;
}

export interface RestoreSourceResult {
  rgba: RgbaBuffer;
  left: number;
  top: number;
  restoredPixels: number;
}

export interface DefringeEdgeOptions {
  chokePx?: number;
  decontaminatePx?: number;
  alphaCutoff?: number;
  featherPx?: number;
  regionRect?: CanvasRect;
  polygon?: Array<[number, number]>;
  maskStrokes?: CleanupMaskStroke[];
}

export interface DefringeEdgeResult {
  rgba: RgbaBuffer;
  defringedPixels: number;
  chokedPixels: number;
  remainingOpaquePixels: number;
}

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v);
const clampByte = (v: number): number => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));
const rgbLuma = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b;

/** 将画布像素包围盒转换为 0..1000 归一化 [x1, y1, x2, y2]。 */
function computeChamferDistance(active: Uint8Array, w: number, h: number, borderZero: boolean): Float32Array {
  const inf = w + h + 16;
  const dist = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const isBorder = borderZero && (x === 0 || y === 0 || x === w - 1 || y === h - 1);
      dist[idx] = !active[idx] || isBorder ? 0 : inf;
    }
  }
  const orth = 1.0;
  const diag = 1.4142;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      let d = dist[i]!;
      if (d === 0) continue;
      if (x > 0) d = Math.min(d, dist[i - 1]! + orth);
      if (y > 0) d = Math.min(d, dist[i - w]! + orth);
      if (x > 0 && y > 0) d = Math.min(d, dist[i - w - 1]! + diag);
      if (x + 1 < w && y > 0) d = Math.min(d, dist[i - w + 1]! + diag);
      dist[i] = d;
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    const row = y * w;
    for (let x = w - 1; x >= 0; x--) {
      const i = row + x;
      let d = dist[i]!;
      if (d === 0) continue;
      if (x + 1 < w) d = Math.min(d, dist[i + 1]! + orth);
      if (y + 1 < h) d = Math.min(d, dist[i + w]! + orth);
      if (x + 1 < w && y + 1 < h) d = Math.min(d, dist[i + w + 1]! + diag);
      if (x > 0 && y + 1 < h) d = Math.min(d, dist[i + w - 1]! + diag);
      dist[i] = d;
    }
  }
  return dist;
}

/** 射线法判断点 (px, py) 是否位于多边形内。 */
function pointInPolygon(px: number, py: number, poly: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]![0];
    const yi = poly[i]![1];
    const xj = poly[j]![0];
    const yj = poly[j]![1];
    const crosses = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

/** 将画布坐标系下的 rect / polygon / maskStrokes 栅格化到局部二值掩码（0/1），供清理与局部补底共享。 */
export function rasterizeGeometryMask(
  w: number,
  h: number,
  originX: number,
  originY: number,
  opts: {
    regionRect?: CanvasRect;
    polygon?: Array<[number, number]>;
    maskStrokes?: CleanupMaskStroke[];
  },
): Uint8Array | null {
  const hasRect = Boolean(opts.regionRect);
  const hasPoly = Boolean(opts.polygon && opts.polygon.length >= 3);
  const hasStrokes = Boolean(opts.maskStrokes && opts.maskStrokes.length > 0);
  if (!hasRect && !hasPoly && !hasStrokes) return null;

  const mask = new Uint8Array(w * h);
  if (hasRect) {
    const r = opts.regionRect!;
    const x0 = Math.max(0, Math.floor(r.x - originX));
    const y0 = Math.max(0, Math.floor(r.y - originY));
    const x1 = Math.min(w, Math.ceil(r.x + r.width - originX));
    const y1 = Math.min(h, Math.ceil(r.y + r.height - originY));
    for (let y = y0; y < y1; y++) {
      const row = y * w;
      for (let x = x0; x < x1; x++) mask[row + x] = 1;
    }
  }

  if (hasPoly) {
    const poly = opts.polygon!;
    let px0 = w;
    let py0 = h;
    let px1 = -1;
    let py1 = -1;
    for (const [gx, gy] of poly) {
      px0 = Math.min(px0, Math.floor(gx - originX));
      py0 = Math.min(py0, Math.floor(gy - originY));
      px1 = Math.max(px1, Math.ceil(gx - originX));
      py1 = Math.max(py1, Math.ceil(gy - originY));
    }
    const x0 = Math.max(0, px0);
    const y0 = Math.max(0, py0);
    const x1 = Math.min(w, px1 + 1);
    const y1 = Math.min(h, py1 + 1);
    for (let y = y0; y < y1; y++) {
      const row = y * w;
      const gy = originY + y + 0.5;
      for (let x = x0; x < x1; x++) {
        if (pointInPolygon(originX + x + 0.5, gy, poly)) mask[row + x] = 1;
      }
    }
  }

  if (hasStrokes) {
    // 借助 @napi-rs/canvas 复用与前端 SVG / raster-ops 一致的圆头描边与 add/erase 语义。
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext("2d");
    const imgData = ctx.createImageData(w, h);
    for (let p = 0; p < w * h; p++) {
      if (mask[p]) {
        imgData.data[p * 4] = 255;
        imgData.data[p * 4 + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);

    for (const st of opts.maskStrokes!) {
      ctx.globalCompositeOperation = st.mode === "add" ? "source-over" : "destination-out";
      ctx.fillStyle = "rgba(255,0,0,1)";
      ctx.strokeStyle = "rgba(255,0,0,1)";
      if (st.shape === "rect" && st.points.length >= 4) {
        ctx.fillRect(st.points[0]! - originX, st.points[1]! - originY, st.points[2]!, st.points[3]!);
      } else if (st.shape === "brush" && st.points.length >= 2) {
        const rad = Math.max(1, st.radius ?? 16);
        ctx.lineWidth = rad * 2;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        const sx = st.points[0]! - originX;
        const sy = st.points[1]! - originY;
        ctx.moveTo(sx, sy);
        if (st.points.length === 2) {
          ctx.lineTo(sx + 0.01, sy);
        } else {
          for (let k = 2; k + 1 < st.points.length; k += 2) {
            ctx.lineTo(st.points[k]! - originX, st.points[k + 1]! - originY);
          }
        }
        ctx.stroke();
      }
    }

    const after = ctx.getImageData(0, 0, w, h).data;
    for (let p = 0; p < w * h; p++) {
      mask[p] = after[p * 4 + 3]! > 16 ? 1 : 0;
    }
  }

  return mask;
}

/** 将二值选区按羽化半径转换为 0..1 余弦平滑权重图，消除硬锯齿擦除边界。 */
function buildFeatheredWeights(mask: Uint8Array, w: number, h: number, featherPx: number): Float32Array {
  const total = w * h;
  const weights = new Float32Array(total);
  if (featherPx <= 0) {
    for (let i = 0; i < total; i++) weights[i] = mask[i] ? 1 : 0;
    return weights;
  }
  const half = Math.max(0.5, featherPx / 2);
  const inv = new Uint8Array(total);
  for (let i = 0; i < total; i++) inv[i] = mask[i] ? 0 : 1;
  const distIn = computeChamferDistance(mask, w, h, false);
  const distOut = computeChamferDistance(inv, w, h, false);
  for (let i = 0; i < total; i++) {
    if (mask[i]) {
      const t = clamp01((distIn[i]! - 0.5) / half);
      weights[i] = 0.5 + 0.5 * Math.sin((t * Math.PI) / 2);
    } else if (distOut[i]! <= half) {
      const t = clamp01(1 - (distOut[i]! - 0.5) / half);
      weights[i] = 0.5 * (1 - Math.cos((t * Math.PI) / 2));
    }
  }
  return weights;
}

/** 在指定半径环内采样最靠近的不透明内部像素（alpha >= 235）均值 RGB，失败返回 null。 */
export function sampleNearestInteriorRgb(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  minR: number,
  maxR: number,
): [number, number, number] | null {
  let rS = 0;
  let gS = 0;
  let bS = 0;
  let cnt = 0;
  for (let rad = minR; rad <= maxR; rad++) {
    const x0 = Math.max(0, cx - rad);
    const x1 = Math.min(w - 1, cx + rad);
    const y0 = Math.max(0, cy - rad);
    const y1 = Math.min(h - 1, cy + rad);
    for (let x = x0; x <= x1; x++) {
      for (const y of rad === 0 ? [cy] : [y0, y1]) {
        const o = (y * w + x) * 4;
        if (data[o + 3]! >= 235) {
          rS += data[o]!;
          gS += data[o + 1]!;
          bS += data[o + 2]!;
          cnt++;
        }
      }
    }
    if (rad > 0) {
      for (let y = y0 + 1; y < y1; y++) {
        for (const x of [x0, x1]) {
          const o = (y * w + x) * 4;
          if (data[o + 3]! >= 235) {
            rS += data[o]!;
            gS += data[o + 1]!;
            bS += data[o + 2]!;
            cnt++;
          }
        }
      }
    }
    if (cnt > 0) return [rS / cnt, gS / cnt, bS / cnt];
  }
  return null;
}

/** 扫描外轮廓半透明色晕/白边像素并聚合成最多 8 个簇。 */
export function eraseLayerRegion(
  rgba: RgbaBuffer,
  layerLeft: number,
  layerTop: number,
  opts: EraseRegionOptions,
): EraseRegionResult {
  assertValidRgba(rgba, "eraseLayerRegion.rgba");
  const hasIds = Boolean(opts.islandIds && opts.islandIds.length > 0);
  const hasAutoDust = Boolean(opts.autoDust);
  const hasGeom = Boolean(opts.regionRect || (opts.polygon && opts.polygon.length >= 3) || (opts.maskStrokes && opts.maskStrokes.length > 0));
  const hasWand = Boolean(opts.magicWand);
  const hasColorFilter = Boolean(opts.colorFilter);
  if (!hasIds && !hasAutoDust && !hasGeom && !hasWand && !hasColorFilter) {
    throw new Error("eraseLayerRegion 至少需要指定 autoDust / islandIds / regionRect / polygon / maskStrokes / magicWand / colorFilter 之一");
  }

  const featherPx = opts.featherPx ?? 0;
  if (!Number.isFinite(featherPx) || featherPx < 0 || featherPx > 32) {
    throw new Error(`featherPx 必须位于 [0, 32]（当前 ${featherPx}）`);
  }
  const opacity = opts.opacity ?? 1;
  if (!Number.isFinite(opacity) || opacity <= 0 || opacity > 1) {
    throw new Error(`opacity 必须位于 (0, 1]（当前 ${opacity}）`);
  }

  const { width: w, height: h, data } = rgba;
  const total = w * h;
  const selected = new Uint8Array(total);
  const removedIslandIds: number[] = [];

  if (hasIds || hasAutoDust) {
    const analyzed = analyzeLayerIslands(rgba, layerLeft, layerTop, {
      alphaThreshold: opts.alphaThreshold,
      maxDustArea: opts.maxDustArea,
      maxSuspiciousArea: opts.maxSuspiciousArea,
      canvasWidth: opts.canvasWidth,
      canvasHeight: opts.canvasHeight,
    });
    const byId = new Map(analyzed.islands.map((isl) => [isl.id, isl]));
    const targetIds = new Set<number>();
    if (hasAutoDust) {
      for (const isl of analyzed.islands) {
        if (isl.kind === "dust") targetIds.add(isl.id);
      }
    }
    if (hasIds) {
      for (const id of opts.islandIds!) {
        if (!byId.has(id)) {
          throw new Error(`孤岛 ID #${id} 在当前图层中不存在（有效范围: 1..${analyzed.islands.length}）`);
        }
        targetIds.add(id);
      }
    }
    for (const id of targetIds) removedIslandIds.push(id);
    removedIslandIds.sort((a, b) => a - b);
    if (targetIds.size > 0) {
      for (let i = 0; i < total; i++) {
        const lbl = analyzed.labels[i]!;
        if (lbl > 0 && targetIds.has(lbl)) selected[i] = 1;
      }
    }
  }

  const geomMask = rasterizeGeometryMask(w, h, layerLeft, layerTop, {
    regionRect: opts.regionRect,
    polygon: opts.polygon,
    maskStrokes: opts.maskStrokes,
  });
  if (geomMask && !hasWand) {
    for (let i = 0; i < total; i++) {
      if (geomMask[i]) selected[i] = 1;
    }
  }

  if (hasWand) {
    const wand = opts.magicWand!;
    const sx = Math.floor(wand.seed[0] - layerLeft);
    const sy = Math.floor(wand.seed[1] - layerTop);
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) {
      throw new Error(`magicWand 种子点 (${wand.seed[0]}, ${wand.seed[1]}) 超出当前图层包围盒`);
    }
    const tol = wand.tolerance ?? 28;
    if (!Number.isFinite(tol) || tol < 0 || tol > 255) {
      throw new Error(`magicWand tolerance 必须位于 [0, 255]（当前 ${tol}）`);
    }
    const sOff = (sy * w + sx) * 4;
    const sr = data[sOff]!;
    const sg = data[sOff + 1]!;
    const sb = data[sOff + 2]!;
    const sa = data[sOff + 3]!;
    const tolSq = tol * tol * 4;
    const match = (idx: number): boolean => {
      if (geomMask && !geomMask[idx]) return false;
      const o = idx * 4;
      const dr = data[o]! - sr;
      const dg = data[o + 1]! - sg;
      const db = data[o + 2]! - sb;
      const da = data[o + 3]! - sa;
      return dr * dr + dg * dg + db * db + da * da <= tolSq;
    };

    if (wand.contiguous !== false) {
      const seedIdx = sy * w + sx;
      if (match(seedIdx)) {
        const vis = new Uint8Array(total);
        const q = new Int32Array(total);
        let qh = 0;
        let qt = 0;
        q[qt++] = seedIdx;
        vis[seedIdx] = 1;
        while (qh < qt) {
          const p = q[qh++]!;
          selected[p] = 1;
          const x = p % w;
          const y = (p - x) / w;
          if (x > 0 && !vis[p - 1] && match(p - 1)) { vis[p - 1] = 1; q[qt++] = p - 1; }
          if (x + 1 < w && !vis[p + 1] && match(p + 1)) { vis[p + 1] = 1; q[qt++] = p + 1; }
          if (y > 0 && !vis[p - w] && match(p - w)) { vis[p - w] = 1; q[qt++] = p - w; }
          if (y + 1 < h && !vis[p + w] && match(p + w)) { vis[p + w] = 1; q[qt++] = p + w; }
        }
      }
    } else {
      for (let i = 0; i < total; i++) {
        if (match(i)) selected[i] = 1;
      }
    }
  }

  if (hasColorFilter && !hasIds && !hasAutoDust && !hasGeom && !hasWand) {
    selected.fill(1);
  }
  const colorWeights = opts.colorFilter ? evaluateColorFilterMask(rgba, opts.colorFilter) : null;
  const weights = buildFeatheredWeights(selected, w, h, featherPx);
  const out = new Uint8ClampedArray(data);
  let erasedPixels = 0;
  let remainingOpaquePixels = 0;

  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const oldA = out[o + 3]!;
    const wt = weights[i]! * (colorWeights ? colorWeights[i]! : 1) * opacity;
    if (oldA > 0 && wt > 0) {
      const nextA = Math.round(oldA * (1 - wt));
      if (nextA !== oldA) erasedPixels++;
      out[o + 3] = nextA;
      if (nextA === 0) {
        out[o] = 0;
        out[o + 1] = 0;
        out[o + 2] = 0;
      }
    }
    if (out[o + 3]! > 0) remainingOpaquePixels++;
  }

  return { rgba: { width: w, height: h, data: out }, erasedPixels, removedIslandIds, remainingOpaquePixels };
}

/** 历史画笔还原：从无损原画 original.png 按选区刷回被误擦的像素（自动按并集包围盒扩张）。 */
export function restoreLayerFromSource(
  layerRgba: RgbaBuffer,
  layerLeft: number,
  layerTop: number,
  sourceRgba: RgbaBuffer,
  opts: RestoreSourceOptions,
): RestoreSourceResult {
  assertValidRgba(layerRgba, "restoreLayerFromSource.layerRgba");
  assertValidRgba(sourceRgba, "restoreLayerFromSource.sourceRgba");
  const featherPx = opts.featherPx ?? 0;
  if (!Number.isFinite(featherPx) || featherPx < 0 || featherPx > 32) {
    throw new Error(`featherPx 必须位于 [0, 32]（当前 ${featherPx}）`);
  }
  const strength = opts.strength ?? 1;
  if (!Number.isFinite(strength) || strength <= 0 || strength > 1) {
    throw new Error(`strength 必须位于 (0, 1]（当前 ${strength}）`);
  }

  const cw = sourceRgba.width;
  const ch = sourceRgba.height;
  const pad = Math.ceil(featherPx) + 2;
  let uX0 = Math.max(0, layerLeft);
  let uY0 = Math.max(0, layerTop);
  let uX1 = Math.min(cw, layerLeft + layerRgba.width);
  let uY1 = Math.min(ch, layerTop + layerRgba.height);

  let hasGeom = false;
  if (opts.regionRect) {
    hasGeom = true;
    uX0 = Math.min(uX0, Math.max(0, Math.floor(opts.regionRect.x - pad)));
    uY0 = Math.min(uY0, Math.max(0, Math.floor(opts.regionRect.y - pad)));
    uX1 = Math.max(uX1, Math.min(cw, Math.ceil(opts.regionRect.x + opts.regionRect.width + pad)));
    uY1 = Math.max(uY1, Math.min(ch, Math.ceil(opts.regionRect.y + opts.regionRect.height + pad)));
  }
  if (opts.polygon && opts.polygon.length >= 3) {
    hasGeom = true;
    for (const [gx, gy] of opts.polygon) {
      uX0 = Math.min(uX0, Math.max(0, Math.floor(gx - pad)));
      uY0 = Math.min(uY0, Math.max(0, Math.floor(gy - pad)));
      uX1 = Math.max(uX1, Math.min(cw, Math.ceil(gx + pad)));
      uY1 = Math.max(uY1, Math.min(ch, Math.ceil(gy + pad)));
    }
  }
  if (opts.maskStrokes && opts.maskStrokes.length > 0) {
    hasGeom = true;
    for (const st of opts.maskStrokes) {
      if (st.shape === "rect" && st.points.length >= 4) {
        uX0 = Math.min(uX0, Math.max(0, Math.floor(st.points[0]! - pad)));
        uY0 = Math.min(uY0, Math.max(0, Math.floor(st.points[1]! - pad)));
        uX1 = Math.max(uX1, Math.min(cw, Math.ceil(st.points[0]! + st.points[2]! + pad)));
        uY1 = Math.max(uY1, Math.min(ch, Math.ceil(st.points[1]! + st.points[3]! + pad)));
      } else if (st.shape === "brush") {
        const rad = Math.max(1, st.radius ?? 16) + pad;
        for (let k = 0; k + 1 < st.points.length; k += 2) {
          const px = st.points[k]!;
          const py = st.points[k + 1]!;
          uX0 = Math.min(uX0, Math.max(0, Math.floor(px - rad)));
          uY0 = Math.min(uY0, Math.max(0, Math.floor(py - rad)));
          uX1 = Math.max(uX1, Math.min(cw, Math.ceil(px + rad)));
          uY1 = Math.max(uY1, Math.min(ch, Math.ceil(py + rad)));
        }
      }
    }
  }
  if (!hasGeom) {
    throw new Error("restoreLayerFromSource 至少需要指定 regionRect / polygon / maskStrokes 之一");
  }

  const uw = uX1 - uX0;
  const uh = uY1 - uY0;
  if (uw <= 0 || uh <= 0) {
    throw new Error("还原区域与原画画布无交集");
  }

  const out = new Uint8ClampedArray(uw * uh * 4);
  for (let ly = 0; ly < layerRgba.height; ly++) {
    const gy = layerTop + ly;
    if (gy < uY0 || gy >= uY1) continue;
    const dstY = gy - uY0;
    for (let lx = 0; lx < layerRgba.width; lx++) {
      const gx = layerLeft + lx;
      if (gx < uX0 || gx >= uX1) continue;
      const dstO = (dstY * uw + (gx - uX0)) * 4;
      const srcO = (ly * layerRgba.width + lx) * 4;
      out[dstO] = layerRgba.data[srcO]!;
      out[dstO + 1] = layerRgba.data[srcO + 1]!;
      out[dstO + 2] = layerRgba.data[srcO + 2]!;
      out[dstO + 3] = layerRgba.data[srcO + 3]!;
    }
  }

  const mask = rasterizeGeometryMask(uw, uh, uX0, uY0, {
    regionRect: opts.regionRect,
    polygon: opts.polygon,
    maskStrokes: opts.maskStrokes,
  })!;
  const weights = buildFeatheredWeights(mask, uw, uh, featherPx);
  let colorWeights: Float32Array | null = null;
  if (opts.colorFilter) {
    const srcSlice = new Uint8ClampedArray(uw * uh * 4);
    for (let y = 0; y < uh; y++) {
      const sRow = ((uY0 + y) * cw + uX0) * 4;
      srcSlice.set(sourceRgba.data.subarray(sRow, sRow + uw * 4), y * uw * 4);
    }
    colorWeights = evaluateColorFilterMask({ width: uw, height: uh, data: srcSlice }, opts.colorFilter);
  }
  let restoredPixels = 0;

  // 采用预乘空间插值再还原直通 RGBA，避免全透明区 RGB=(0,0,0) 拉黑恢复出的半透明发梢。
  for (let y = 0; y < uh; y++) {
    const gy = uY0 + y;
    for (let x = 0; x < uw; x++) {
      const i = y * uw + x;
      const t = weights[i]! * (colorWeights ? colorWeights[i]! : 1) * strength;
      if (t <= 0) continue;
      const gx = uX0 + x;
      const dO = i * 4;
      const sO = (gy * cw + gx) * 4;
      const a0 = out[dO + 3]! / 255;
      const a1 = sourceRgba.data[sO + 3]! / 255;
      const aOut = a0 + (a1 - a0) * t;
      const changed =
        Math.round(aOut * 255) !== out[dO + 3]! ||
        Math.abs(sourceRgba.data[sO]! - out[dO]!) > 0 ||
        Math.abs(sourceRgba.data[sO + 1]! - out[dO + 1]!) > 0 ||
        Math.abs(sourceRgba.data[sO + 2]! - out[dO + 2]!) > 0;
      if (!changed) continue;
      restoredPixels++;
      if (aOut <= 1e-4) {
        out[dO] = 0;
        out[dO + 1] = 0;
        out[dO + 2] = 0;
        out[dO + 3] = 0;
      } else {
        const pr = out[dO]! * a0 + (sourceRgba.data[sO]! * a1 - out[dO]! * a0) * t;
        const pg = out[dO + 1]! * a0 + (sourceRgba.data[sO + 1]! * a1 - out[dO + 1]! * a0) * t;
        const pb = out[dO + 2]! * a0 + (sourceRgba.data[sO + 2]! * a1 - out[dO + 2]! * a0) * t;
        out[dO] = clampByte(pr / aOut);
        out[dO + 1] = clampByte(pg / aOut);
        out[dO + 2] = clampByte(pb / aOut);
        out[dO + 3] = clampByte(aOut * 255);
      }
    }
  }

  return { rgba: { width: uw, height: uh, data: out }, left: uX0, top: uY0, restoredPixels };
}

/** 边缘去色晕、微尘截断与收边算子，末端复用 Color Bleed 消除双线性黑边。 */
export function defringeLayerEdge(
  rgba: RgbaBuffer,
  layerLeft: number,
  layerTop: number,
  opts: DefringeEdgeOptions = {},
): DefringeEdgeResult {
  assertValidRgba(rgba, "defringeLayerEdge.rgba");
  const chokePx = opts.chokePx ?? 1;
  const decontaminatePx = opts.decontaminatePx ?? 3;
  const alphaCutoff = opts.alphaCutoff ?? 10;
  const featherPx = opts.featherPx ?? 0;

  if (!Number.isFinite(chokePx) || chokePx < 0 || chokePx > 6) {
    throw new Error(`chokePx 必须位于 [0, 6]（当前 ${chokePx}）`);
  }
  if (!Number.isFinite(decontaminatePx) || decontaminatePx < 0 || decontaminatePx > 8) {
    throw new Error(`decontaminatePx 必须位于 [0, 8]（当前 ${decontaminatePx}）`);
  }
  if (!Number.isFinite(alphaCutoff) || alphaCutoff < 0 || alphaCutoff > 80) {
    throw new Error(`alphaCutoff 必须位于 [0, 80]（当前 ${alphaCutoff}）`);
  }
  if (!Number.isFinite(featherPx) || featherPx < 0 || featherPx > 8) {
    throw new Error(`featherPx 必须位于 [0, 8]（当前 ${featherPx}）`);
  }

  const { width: w, height: h, data: src } = rgba;
  const total = w * h;
  const roiMask = rasterizeGeometryMask(w, h, layerLeft, layerTop, {
    regionRect: opts.regionRect,
    polygon: opts.polygon,
    maskStrokes: opts.maskStrokes,
  });
  const out = new Uint8ClampedArray(src);
  let chokedPixels = 0;
  let defringedPixels = 0;

  if (alphaCutoff > 0) {
    for (let i = 0; i < total; i++) {
      if (roiMask && !roiMask[i]) continue;
      const o = i * 4;
      const a = out[o + 3]!;
      if (a > 0 && a < alphaCutoff) {
        out[o] = 0;
        out[o + 1] = 0;
        out[o + 2] = 0;
        out[o + 3] = 0;
        chokedPixels++;
      }
    }
  }

  if (chokePx > 0 || featherPx > 0) {
    const inside = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (out[i * 4 + 3]! > 0) inside[i] = 1;
    }
    const inward = computeChamferDistance(inside, w, h, true);
    for (let i = 0; i < total; i++) {
      if (!inside[i] || (roiMask && !roiMask[i])) continue;
      const o = i * 4;
      const d = inward[i]!;
      let scale = 1;
      if (chokePx > 0 && d <= chokePx) {
        scale = Math.min(scale, clamp01((d - 1) / chokePx));
      }
      if (featherPx > 0) {
        const effD = Math.max(0, d - chokePx);
        if (effD < featherPx) {
          const t = clamp01(effD / featherPx);
          scale = Math.min(scale, 0.5 - 0.5 * Math.cos(t * Math.PI));
        }
      }
      if (scale < 1) {
        const oldA = out[o + 3]!;
        const nextA = Math.round(oldA * scale);
        if (nextA !== oldA) {
          out[o + 3] = nextA;
          if (nextA === 0) {
            out[o] = 0;
            out[o + 1] = 0;
            out[o + 2] = 0;
          }
          chokedPixels++;
        }
      }
    }
  }

  if (decontaminatePx > 0) {
    const snap = new Uint8ClampedArray(out);
    const maxR = Math.ceil(decontaminatePx) + 3;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (roiMask && !roiMask[i]) continue;
        const o = i * 4;
        const a = snap[o + 3]!;
        if (a <= 0 || a > 240) continue;
        const clean = sampleNearestInteriorRgb(snap, w, h, x, y, 1, maxR);
        if (!clean) continue;
        const nr = clampByte(clean[0]);
        const ng = clampByte(clean[1]);
        const nb = clampByte(clean[2]);
        if (Math.abs(nr - snap[o]!) + Math.abs(ng - snap[o + 1]!) + Math.abs(nb - snap[o + 2]!) > 3) {
          out[o] = nr;
          out[o + 1] = ng;
          out[o + 2] = nb;
          defringedPixels++;
        }
      }
    }
  }

  const bled = fromRgbaImage(applyColorBleed(toRgbaImage({ width: w, height: h, data: out }), 4));
  let remainingOpaquePixels = 0;
  for (let i = 0; i < total; i++) {
    if (bled.data[i * 4 + 3]! > 0) remainingOpaquePixels++;
  }
  return { rgba: bled, defringedPixels, chokedPixels, remainingOpaquePixels };
}

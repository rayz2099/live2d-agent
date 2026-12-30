/**
 * 商业级拆图本地全分辨率后处理算子（P0 + P1）：
 * 1. preserveSourcePixels：可见区回填高清原画 RGB，遮挡区保留模型补全，半透明层叠在底图上方时避让以防吃色；
 * 2. maskOnly：绝不使用模型重绘颜色，100% 从原画取色并按顶向下排他剩余不透明度拆分；
 * 3. preserveSourceAlpha：保护蝶翼/薄纱的原始半透明 Alpha 与外部透明轮廓；
 * 4. exclusiveOwnership：扣除被高层不透明前景完全复制覆盖的重复人物/重影像素；
 * 5. autoOrderLayers：调用 layer-order.ts 自动按底到顶语义分档重排；
 * 6. computeMaskReassignment：多层遮罩归属修正（transfer / subtract / deduplicate）。
 */

import { applyColorBleed } from "../inpaint/color-bleed";
import { featherByteMask } from "./inpaint-adapter";
import { autoOrderLayersBottomToTop } from "./layer-order";
import { fromRgbaImage, toRgbaImage } from "./rgba-utils";
import type {
  AcceleratorPostProcessMetrics,
  AcceleratorPostProcessOptions,
  CanvasRect,
  LayerOrderMove,
  RgbaBuffer,
} from "./types";

const DEFAULT_BLEED_DEPTH = 8;
const MAX_BLEED_DEPTH = 32;
const ALPHA_ZERO_EPS = 4;

/** 底层/蒙版保护正则：严禁保守重影去重在这些图层上挖洞，防止转头/眨眼/摆臂/拍翼露底。 */
export const PROTECTED_UNDERLAY_RE =
  /(?:face_?base|head_?base|back_?hair|rear_?hair|eye_?sclera|sclera|mouth_?cavity|back_?wings?|(?:^|[\s_-])wings?(?:$|[\s_-]))|脸底|面底|素脸|后发|背发|眼白|巩膜|口腔内|羽翼|翅膀/i;

/** 光学半透明材质正则：仅这些图层在叠底时保留低 Alpha 原画回填避让，避免吃掉薄纱/光效解混色。 */
export const TRANSLUCENT_LAYER_RE =
  /(?:wing|veil|gauze|lace|sheer|shadow|blush|glow|sparkle|effect|halo)|翼|纱|蕾丝|影|腮红|光|晕/i;

export interface PostProcessLayerInput<TMeta = Record<string, unknown>> {
  name: string;
  group?: string;
  rgba: RgbaBuffer;
  left: number;
  top: number;
  meta: TMeta;
}

export interface PostProcessResult<TMeta = Record<string, unknown>> {
  layers: Array<PostProcessLayerInput<TMeta>>;
  metrics: AcceleratorPostProcessMetrics;
  orderMoves: LayerOrderMove[];
}

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return v | 0;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** 将局部包围盒图层展开到全画布尺寸缓冲，便于跨层逐像素透射率与归属分析。 */
function blitToCanvas(layer: RgbaBuffer, left: number, top: number, cw: number, ch: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(cw * ch * 4);
  const sd = layer.data;
  const sw = layer.width;
  const sh = layer.height;
  for (let y = 0; y < sh; y++) {
    const dy = top + y;
    if (dy < 0 || dy >= ch) continue;
    for (let x = 0; x < sw; x++) {
      const dx = left + x;
      if (dx < 0 || dx >= cw) continue;
      const si = (y * sw + x) * 4;
      const di = (dy * cw + dx) * 4;
      out[di] = sd[si]!;
      out[di + 1] = sd[si + 1]!;
      out[di + 2] = sd[si + 2]!;
      out[di + 3] = sd[si + 3]!;
    }
  }
  return out;
}

/** 从底到顶合成直通 Alpha 图层栈并与原画计算 RMSE，用于量化后处理增益。 */
function computeCompositeRmse(bufs: readonly Uint8ClampedArray[], source: Uint8ClampedArray, totalPx: number): number {
  let sqErr = 0;
  for (let i = 0; i < totalPx; i++) {
    const o = i * 4;
    let pr = 0;
    let pg = 0;
    let pb = 0;
    let pa = 0;
    for (let k = 0; k < bufs.length; k++) {
      const d = bufs[k]!;
      const sa = d[o + 3]! / 255;
      if (sa <= 0) continue;
      const inv = 1 - sa;
      pr = d[o]! * sa + pr * inv;
      pg = d[o + 1]! * sa + pg * inv;
      pb = d[o + 2]! * sa + pb * inv;
      pa = sa + pa * inv;
    }
    const r = pa > 1e-6 ? pr / pa : 0;
    const g = pa > 1e-6 ? pg / pa : 0;
    const b = pa > 1e-6 ? pb / pa : 0;
    const a = pa * 255;
    const dr = r - source[o]!;
    const dg = g - source[o + 1]!;
    const db = b - source[o + 2]!;
    const da = a - source[o + 3]!;
    sqErr += (dr * dr + dg * dg + db * db + da * da) * 0.25;
  }
  return Math.round(Math.sqrt(sqErr / Math.max(1, totalPx)) * 100) / 100;
}

/** 将全画布缓冲裁切回紧致非透明包围盒并清零透明像素 RGB，避免直通合成黑边。 */
function trimCanvasBuffer(buf: Uint8ClampedArray, cw: number, ch: number, bleedDepth: number): {
  rgba: RgbaBuffer;
  left: number;
  top: number;
} | null {
  let minX = cw;
  let minY = ch;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < ch; y++) {
    const row = y * cw;
    for (let x = 0; x < cw; x++) {
      const oi = (row + x) * 4;
      if (buf[oi + 3]! <= ALPHA_ZERO_EPS) {
        buf[oi + 3] = 0;
        continue;
      }
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;

  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcRow = (minY + y) * cw;
    const dstRow = y * w;
    for (let x = 0; x < w; x++) {
      const si = (srcRow + minX + x) * 4;
      const di = (dstRow + x) * 4;
      const a = buf[si + 3]!;
      out[di + 3] = a;
      if (a > 0) {
        out[di] = buf[si]!;
        out[di + 1] = buf[si + 1]!;
        out[di + 2] = buf[si + 2]!;
      }
    }
  }
  let rgba: RgbaBuffer = { width: w, height: h, data: out };
  if (bleedDepth > 0) {
    rgba = fromRgbaImage(applyColorBleed(toRgbaImage(rgba), bleedDepth));
  }
  return { rgba, left: minX, top: minY };
}

/** 校验并规范化后处理选项；显式拒绝 maskOnly 与 preserveSourcePixels 同时开启的矛盾请求。 */
export function assertValidPostProcessOptions(opts?: AcceleratorPostProcessOptions): {
  preserveSourcePixels: boolean;
  maskOnly: boolean;
  preserveSourceAlpha: boolean;
  exclusiveOwnership: boolean;
  autoOrderLayers: boolean;
  bleedDepth: number;
  anyPixelOp: boolean;
} {
  const preserveSourcePixels = opts?.preserveSourcePixels === true;
  const maskOnly = opts?.maskOnly === true;
  if (preserveSourcePixels && maskOnly) {
    throw new Error("preserveSourcePixels 与 maskOnly 互斥，请仅开启其中之一");
  }
  const preserveSourceAlpha = opts?.preserveSourceAlpha === true;
  const exclusiveOwnership = opts?.exclusiveOwnership === true;
  const autoOrderLayers = opts?.autoOrderLayers === true;
  const bleedDepth = opts?.bleedDepth ?? DEFAULT_BLEED_DEPTH;
  if (!Number.isInteger(bleedDepth) || bleedDepth < 0 || bleedDepth > MAX_BLEED_DEPTH) {
    throw new Error(`bleedDepth 必须为 0..${MAX_BLEED_DEPTH} 的整数（当前 ${String(bleedDepth)}）`);
  }
  const anyPixelOp = preserveSourcePixels || maskOnly || preserveSourceAlpha || exclusiveOwnership;
  return {
    preserveSourcePixels,
    maskOnly,
    preserveSourceAlpha,
    exclusiveOwnership,
    autoOrderLayers,
    bleedDepth,
    anyPixelOp,
  };
}

/**
 * 在全分辨率原画坐标系下对拆图结果执行 P0/P1 后处理。
 * 所有布尔开关默认为 false，调用方按需开启，确保既有无选项调用行为 100% 不变。
 */
export function applyAcceleratorPostProcess<TMeta>(
  inputLayers: ReadonlyArray<PostProcessLayerInput<TMeta>>,
  sourceRgba: RgbaBuffer,
  rawOpts?: AcceleratorPostProcessOptions,
): PostProcessResult<TMeta> {
  const opts = assertValidPostProcessOptions(rawOpts);
  const cw = sourceRgba.width;
  const ch = sourceRgba.height;
  const totalPx = cw * ch;

  const orderRes = opts.autoOrderLayers
    ? autoOrderLayersBottomToTop(inputLayers, cw, ch)
    : { ordered: [...inputLayers], moves: [] as LayerOrderMove[] };

  if (!opts.anyPixelOp) {
    return {
      layers: orderRes.ordered,
      orderMoves: orderRes.moves,
      metrics: {
        sourceWidth: cw,
        sourceHeight: ch,
        layerCountIn: inputLayers.length,
        layerCountOut: orderRes.ordered.length,
        restoredPixels: 0,
        alphaProtectedPixels: 0,
        dedupedPixels: 0,
        reorderedCount: orderRes.moves.length,
        compositeRmseBefore: 0,
        compositeRmseAfter: 0,
      },
    };
  }

  const bufs = orderRes.ordered.map((l) => blitToCanvas(l.rgba, l.left, l.top, cw, ch));
  const src = sourceRgba.data;
  const rmseBefore = computeCompositeRmse(bufs, src, totalPx);

  const count = bufs.length;
  // 预计算图层语义标记，避免在逐像素热循环中重复执行正则。
  const isProtected = orderRes.ordered.map((l) => PROTECTED_UNDERLAY_RE.test(l.name));
  const isTranslucent = orderRes.ordered.map((l) => TRANSLUCENT_LAYER_RE.test(l.name));
  // 预计算每个像素的下层累积不透明度 B_k 与上层透射率 T_k
  const transAbove = new Float32Array(count);
  const opaqueBelow = new Float32Array(count);
  const layerAlpha = new Float32Array(count);
  const dedupFlags = new Uint8Array(count);

  let restoredPixels = 0;
  let alphaProtectedPixels = 0;
  let dedupedPixels = 0;

  for (let i = 0; i < totalPx; i++) {
    const o = i * 4;
    const sr = src[o]!;
    const sg = src[o + 1]!;
    const sb = src[o + 2]!;
    const sa = src[o + 3]!;
    const saNorm = sa / 255;

    for (let k = 0; k < count; k++) {
      layerAlpha[k] = bufs[k]![o + 3]! / 255;
    }

    // 1) 从顶到底计算上层透射率 T_k（k 之上未被遮挡的比例）
    let tAcc = 1.0;
    for (let k = count - 1; k >= 0; k--) {
      transAbove[k] = tAcc;
      tAcc *= 1 - layerAlpha[k]!;
    }
    // 2) 从底到顶计算下层累积不透明度 B_k
    let belowTrans = 1.0;
    for (let k = 0; k < count; k++) {
      opaqueBelow[k] = 1 - belowTrans;
      belowTrans *= 1 - layerAlpha[k]!;
    }

    // 3) 仅提取遮罩模式：RGB 100% 取自原画，默认顶向下排他归属避免重复人物
    if (opts.maskOnly) {
      const useExclusive = rawOpts?.exclusiveOwnership !== false;
      let activeSingle = -1;
      let activeCount = 0;
      let otherMax = 0;
      for (let k = 0; k < count; k++) {
        const ak = layerAlpha[k]!;
        if (ak >= 0.15) {
          activeSingle = k;
          activeCount++;
        } else if (ak > otherMax) {
          otherMax = ak;
        }
      }
      for (let k = 0; k < count; k++) {
        const d = bufs[k]!;
        const ak = layerAlpha[k]!;
        if (ak <= 0) continue;
        let outA = useExclusive ? ak * transAbove[k]! : ak;
        if (opts.preserveSourceAlpha) {
          if (sa === 0) {
            outA = 0;
            alphaProtectedPixels++;
          } else if (activeCount === 1 && k === activeSingle && otherMax < 0.05) {
            outA = saNorm;
            alphaProtectedPixels++;
          } else if (outA > saNorm) {
            outA = saNorm;
            alphaProtectedPixels++;
          }
        }
        d[o] = sr;
        d[o + 1] = sg;
        d[o + 2] = sb;
        d[o + 3] = clampByte(Math.round(outA * 255));
        restoredPixels++;
      }
      continue;
    }

    // 4) 非 maskOnly：保守重影去重（严禁挖穿脸底/后发/眼白/口腔/羽翼，且要求低层同时雷同原画与顶层）
    dedupFlags.fill(0);
    if (opts.exclusiveOwnership) {
      let coveredByTop = false;
      let topR = 0;
      let topG = 0;
      let topB = 0;
      for (let k = count - 1; k >= 0; k--) {
        const d = bufs[k]!;
        const ak = layerAlpha[k]!;
        if (coveredByTop && ak >= 0.5 && !isProtected[k]) {
          const origDiff = (Math.abs(d[o]! - sr) + Math.abs(d[o + 1]! - sg) + Math.abs(d[o + 2]! - sb)) / 3;
          const topDiff = (Math.abs(d[o]! - topR) + Math.abs(d[o + 1]! - topG) + Math.abs(d[o + 2]! - topB)) / 3;
          // 仅扣除与原画及顶层前景双重雷同的复制重影（如躯干内残留的垂袖），绝不挖穿被遮挡的底层新像素。
          if (origDiff < 20 && topDiff < 20) {
            d[o + 3] = 0;
            layerAlpha[k] = 0;
            dedupFlags[k] = 1;
            dedupedPixels++;
          }
        }
        if (ak >= 0.85 && !coveredByTop) {
          coveredByTop = true;
          topR = d[o]!;
          topG = d[o + 1]!;
          topB = d[o + 2]!;
        }
      }
    }

    // 若发生去重则刷新透射率与下层累积 RGB 供后续回填/假描边抑制/Alpha 钳位使用
    if (opts.exclusiveOwnership) {
      let ta2 = 1.0;
      for (let k = count - 1; k >= 0; k--) {
        transAbove[k] = ta2;
        ta2 *= 1 - layerAlpha[k]!;
      }
    }

    // 5) 原图像素回填：先抑制高色差假描边壳，若有清除则刷新透射率后再按真实可见度回填 RGB
    if (opts.preserveSourcePixels) {
      let accPr = 0;
      let accPg = 0;
      let accPb = 0;
      let accPa = 0;
      let suppressedAny = false;
      for (let k = 0; k < count; k++) {
        if (dedupFlags[k]) continue;
        const d = bufs[k]!;
        const ak = layerAlpha[k]!;
        if (ak <= 0) continue;
        // 下层已精确匹配原画且非半透明本层为高色差半透明边时，判定为生成式假描边外壳并清除。
        if (!isTranslucent[k] && accPa > 0.8 && ak < 0.85) {
          const br = accPr / accPa;
          const bg = accPg / accPa;
          const bb = accPb / accPa;
          const belowDiff = (Math.abs(br - sr) + Math.abs(bg - sg) + Math.abs(bb - sb)) / 3;
          const layerDiff = (Math.abs(d[o]! - sr) + Math.abs(d[o + 1]! - sg) + Math.abs(d[o + 2]! - sb)) / 3;
          if (belowDiff < 10 && layerDiff > 35) {
            d[o + 3] = 0;
            layerAlpha[k] = 0;
            dedupFlags[k] = 1;
            suppressedAny = true;
            continue;
          }
        }
        const invNow = 1 - ak;
        accPr = d[o]! * ak + accPr * invNow;
        accPg = d[o + 1]! * ak + accPg * invNow;
        accPb = d[o + 2]! * ak + accPb * invNow;
        accPa = ak + accPa * invNow;
      }
      if (suppressedAny) {
        let ta3 = 1.0;
        for (let k = count - 1; k >= 0; k--) {
          transAbove[k] = ta3;
          ta3 *= 1 - layerAlpha[k]!;
        }
      }
      let belowA = 0;
      for (let k = 0; k < count; k++) {
        if (dedupFlags[k]) continue;
        const d = bufs[k]!;
        const ak = layerAlpha[k]!;
        if (ak <= 0) continue;
        const vis = smoothstep(0.15, 0.85, transAbove[k]!);
        const w = isTranslucent[k]
          ? belowA > 0.05 && ak < 0.85
            ? vis * smoothstep(0.35, 0.85, ak)
            : vis
          : vis * smoothstep(0.08, 0.35, ak);
        if (w > 0.01) {
          const invW = 1 - w;
          d[o] = clampByte(Math.round(d[o]! * invW + sr * w));
          d[o + 1] = clampByte(Math.round(d[o + 1]! * invW + sg * w));
          d[o + 2] = clampByte(Math.round(d[o + 2]! * invW + sb * w));
          if (w > 0.25) restoredPixels++;
        }
        belowA = ak + belowA * (1 - ak);
      }
    }

    // 6) 原始 Alpha 保护：透明外轮廓强制归零，单层半透明区直接对齐原 Alpha，重叠区合成 Alpha 钳位 <= A_s
    if (opts.preserveSourceAlpha) {
      if (sa === 0) {
        for (let k = 0; k < count; k++) {
          if (bufs[k]![o + 3]! > 0) {
            bufs[k]![o + 3] = 0;
            alphaProtectedPixels++;
          }
        }
      } else {
        let activeSingle = -1;
        let activeCount = 0;
        let otherMax = 0;
        let compTrans = 1.0;
        for (let k = 0; k < count; k++) {
          const ak = bufs[k]![o + 3]! / 255;
          compTrans *= 1 - ak;
          if (ak >= 0.15) {
            activeSingle = k;
            activeCount++;
          } else if (ak > otherMax) {
            otherMax = ak;
          }
        }
        const compA = 1 - compTrans;
        if (activeCount === 1 && otherMax < 0.05 && sa < 255) {
          bufs[activeSingle]![o + 3] = sa;
          alphaProtectedPixels++;
        } else if (compA > saNorm + 1e-4 && compA > 0) {
          const scale = saNorm / compA;
          for (let k = 0; k < count; k++) {
            const d = bufs[k]!;
            if (d[o + 3]! === 0) continue;
            d[o + 3] = clampByte(Math.round(d[o + 3]! * scale));
          }
          alphaProtectedPixels++;
        }
      }
    }
  }

  const rmseAfter = computeCompositeRmse(bufs, src, totalPx);
  const outLayers: Array<PostProcessLayerInput<TMeta>> = [];
  for (let k = 0; k < count; k++) {
    const trimmed = trimCanvasBuffer(bufs[k]!, cw, ch, opts.bleedDepth);
    if (!trimmed) continue;
    const orig = orderRes.ordered[k]!;
    outLayers.push({
      name: orig.name,
      ...(orig.group ? { group: orig.group } : {}),
      rgba: trimmed.rgba,
      left: trimmed.left,
      top: trimmed.top,
      meta: orig.meta,
    });
  }

  return {
    layers: outLayers,
    orderMoves: orderRes.moves,
    metrics: {
      sourceWidth: cw,
      sourceHeight: ch,
      layerCountIn: inputLayers.length,
      layerCountOut: outLayers.length,
      restoredPixels,
      alphaProtectedPixels,
      dedupedPixels,
      reorderedCount: orderRes.moves.length,
      compositeRmseBefore: rmseBefore,
      compositeRmseAfter: rmseAfter,
    },
  };
}

function pointInPoly(x: number, y: number, poly: ReadonlyArray<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]![0];
    const yi = poly[i]![1];
    const xj = poly[j]![0];
    const yj = poly[j]![1];
    const hit = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

/** 根据可选矩形或多边形构建画布级 0..255 选择遮罩；均省略时覆盖全画布。 */
export function buildSelectionMask(
  cw: number,
  ch: number,
  rect?: CanvasRect,
  polygon?: ReadonlyArray<[number, number]>,
  featherPx = 0,
): Uint8Array {
  const mask = new Uint8Array(cw * ch);
  if (!rect && (!polygon || polygon.length === 0)) {
    mask.fill(255);
  } else if (rect) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(cw, Math.ceil(rect.x + rect.width));
    const y1 = Math.min(ch, Math.ceil(rect.y + rect.height));
    for (let y = y0; y < y1; y++) {
      const row = y * cw;
      for (let x = x0; x < x1; x++) mask[row + x] = 255;
    }
  } else if (polygon && polygon.length >= 3) {
    let minX = cw;
    let minY = ch;
    let maxX = 0;
    let maxY = 0;
    for (const [px, py] of polygon) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const x0 = Math.max(0, Math.floor(minX));
    const y0 = Math.max(0, Math.floor(minY));
    const x1 = Math.min(cw, Math.ceil(maxX));
    const y1 = Math.min(ch, Math.ceil(maxY));
    for (let y = y0; y < y1; y++) {
      const row = y * cw;
      for (let x = x0; x < x1; x++) {
        if (pointInPoly(x + 0.5, y + 0.5, polygon)) mask[row + x] = 255;
      }
    }
  } else {
    throw new Error("polygon 至少需要 3 个顶点");
  }
  return featherPx > 0 ? featherByteMask(mask, cw, ch, featherPx) : mask;
}

function erodeByteMask(src: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  if (radius <= 0) return src;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let minV = 255;
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(h - 1, y + radius);
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      for (let ny = y0; ny <= y1 && minV > 0; ny++) {
        const row = ny * w;
        for (let nx = x0; nx <= x1; nx++) {
          const v = src[row + nx]!;
          if (v < minV) minV = v;
        }
      }
      out[y * w + x] = minV;
    }
  }
  return out;
}

function compositePixelOver(dst: Uint8ClampedArray, o: number, sr: number, sg: number, sb: number, saByte: number): void {
  const sa = saByte / 255;
  if (sa <= 0) return;
  const da = dst[o + 3]! / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 1e-6) return;
  dst[o] = clampByte(Math.round((sr * sa + dst[o]! * da * (1 - sa)) / outA));
  dst[o + 1] = clampByte(Math.round((sg * sa + dst[o + 1]! * da * (1 - sa)) / outA));
  dst[o + 2] = clampByte(Math.round((sb * sa + dst[o + 2]! * da * (1 - sa)) / outA));
  dst[o + 3] = clampByte(Math.round(outA * 255));
}

export interface MaskReassignResultItem {
  lyid: number;
  rgba: RgbaBuffer | null;
  left: number;
  top: number;
}

/**
 * 执行多层遮罩归属修正（纯函数）：
 * - transfer：把 fromLayer 在选区内的像素迁移合并至 toLayer（默认扣除源层）；
 * - subtract：把 maskLayers 的合并遮罩从 targetLayer 扣除（支持腐蚀与羽化）；
 * - deduplicate：按传入的从前到后优先序执行排他归属扣除。
 */
export function computeMaskReassignment(params: {
  mode: "transfer" | "subtract" | "deduplicate";
  canvasWidth: number;
  canvasHeight: number;
  sourceRgba?: RgbaBuffer;
  selectionMask: Uint8Array;
  /** 可选 0..1 颜色软遮罩权重，与几何选区相乘实现发丝/翼羽 Porter-Duff OVER 精确守恒拆分。 */
  colorWeights?: Float32Array;
  /** transfer 模式下目标层是否位于源层上方（默认 true）；为 false（如翅膀在主体下）时反向求解下层 Alpha 防挖洞。 */
  toAboveFrom?: boolean;
  fromLayer?: { lyid: number; rgba: RgbaBuffer; left: number; top: number };
  toLayer?: { lyid: number; rgba: RgbaBuffer; left: number; top: number };
  targetLayer?: { lyid: number; rgba: RgbaBuffer; left: number; top: number };
  maskLayers?: Array<{ lyid: number; rgba: RgbaBuffer; left: number; top: number }>;
  priorityLayers?: Array<{ lyid: number; rgba: RgbaBuffer; left: number; top: number }>;
  erodePx?: number;
  featherPx?: number;
  keepInSource?: boolean;
  preserveSourcePixels?: boolean;
  bleedDepth?: number;
}): { updates: MaskReassignResultItem[]; affectedPixels: number } {
  const { canvasWidth: cw, canvasHeight: ch, selectionMask, colorWeights } = params;
  const totalPx = cw * ch;
  if (colorWeights && colorWeights.length !== totalPx) {
    throw new Error(`colorWeights 长度不匹配：期望 ${totalPx}，实际 ${colorWeights.length}`);
  }
  const bleedDepth = params.bleedDepth ?? DEFAULT_BLEED_DEPTH;
  const srcData = params.sourceRgba?.data;
  let affectedPixels = 0;

  const pack = (lyid: number, buf: Uint8ClampedArray): MaskReassignResultItem => {
    const trimmed = trimCanvasBuffer(buf, cw, ch, bleedDepth);
    return trimmed ? { lyid, rgba: trimmed.rgba, left: trimmed.left, top: trimmed.top } : { lyid, rgba: null, left: 0, top: 0 };
  };

  if (params.mode === "transfer") {
    if (!params.fromLayer || !params.toLayer) throw new Error("transfer 模式必须提供 fromLayer 与 toLayer");
    const fromBuf = blitToCanvas(params.fromLayer.rgba, params.fromLayer.left, params.fromLayer.top, cw, ch);
    const toBuf = blitToCanvas(params.toLayer.rgba, params.toLayer.left, params.toLayer.top, cw, ch);
    const toAboveFrom = params.toAboveFrom !== false;
    for (let i = 0; i < totalPx; i++) {
      const m = selectionMask[i]!;
      if (m === 0) continue;
      const cwgt = colorWeights ? colorWeights[i]! : 1;
      const w = (m / 255) * cwgt;
      if (w < 0.01) continue;
      const o = i * 4;
      const fa = fromBuf[o + 3]!;
      if (fa === 0) continue;
      const useSrc = Boolean(params.preserveSourcePixels && srcData && srcData[o + 3]! > 0);
      const r = useSrc ? srcData![o]! : fromBuf[o]!;
      const g = useSrc ? srcData![o + 1]! : fromBuf[o + 1]!;
      const b = useSrc ? srcData![o + 2]! : fromBuf[o + 2]!;
      if (params.keepInSource) {
        const moveA = clampByte(Math.round(fa * w));
        if (moveA === 0) continue;
        compositePixelOver(toBuf, o, r, g, b, moveA);
        affectedPixels++;
        continue;
      }
      if (w >= 0.99) {
        compositePixelOver(toBuf, o, r, g, b, fa);
        fromBuf[o + 3] = 0;
        affectedPixels++;
        continue;
      }
      // 精确逆解 Porter-Duff OVER（aTop + aBot * (1 - aTop) === faNorm），消除线性拆分导致的 0.5 OVER 0.5 = 0.75 半透孔洞。
      const faNorm = fa / 255;
      if (toAboveFrom) {
        const aTop = faNorm * w;
        const aBot = Math.min(1, (faNorm - aTop) / Math.max(1e-6, 1 - aTop));
        const toA = clampByte(Math.round(aTop * 255));
        if (toA > 0) compositePixelOver(toBuf, o, r, g, b, toA);
        fromBuf[o + 3] = clampByte(Math.round(aBot * 255));
      } else {
        const aTop = faNorm * (1 - w);
        const aBot = Math.min(1, (faNorm - aTop) / Math.max(1e-6, 1 - aTop));
        const toA = clampByte(Math.round(aBot * 255));
        if (toA > 0) compositePixelOver(toBuf, o, r, g, b, toA);
        fromBuf[o + 3] = clampByte(Math.round(aTop * 255));
      }
      affectedPixels++;
    }
    return {
      updates: [pack(params.fromLayer.lyid, fromBuf), pack(params.toLayer.lyid, toBuf)],
      affectedPixels,
    };
  }

  if (params.mode === "subtract") {
    if (!params.targetLayer || !params.maskLayers || params.maskLayers.length === 0) {
      throw new Error("subtract 模式必须提供 targetLayer 与非空 maskLayers");
    }
    const targetBuf = blitToCanvas(params.targetLayer.rgba, params.targetLayer.left, params.targetLayer.top, cw, ch);
    const unionMask = new Uint8Array(totalPx);
    for (const ml of params.maskLayers) {
      const mb = blitToCanvas(ml.rgba, ml.left, ml.top, cw, ch);
      for (let i = 0; i < totalPx; i++) {
        const a = mb[i * 4 + 3]!;
        if (a > unionMask[i]!) unionMask[i] = a;
      }
    }
    let effMask = erodeByteMask(unionMask, cw, ch, params.erodePx ?? 0);
    if ((params.featherPx ?? 0) > 0) {
      effMask = featherByteMask(effMask, cw, ch, params.featherPx!);
    }
    for (let i = 0; i < totalPx; i++) {
      const sel = selectionMask[i]!;
      if (sel === 0) continue;
      const cwgt = colorWeights ? colorWeights[i]! : 1;
      const cut = ((effMask[i]! * sel) / (255 * 255)) * cwgt;
      if (cut <= 0) continue;
      const o = i * 4;
      const ta = targetBuf[o + 3]!;
      if (ta === 0) continue;
      targetBuf[o + 3] = clampByte(Math.round(ta * (1 - cut)));
      affectedPixels++;
    }
    return { updates: [pack(params.targetLayer.lyid, targetBuf)], affectedPixels };
  }

  // deduplicate：按传入的从前到后优先序执行顶向下排他归属扣除
  const pLayers = params.priorityLayers ?? [];
  if (pLayers.length < 2) throw new Error("deduplicate 模式至少需要 2 个图层");
  const pBufs = pLayers.map((l) => blitToCanvas(l.rgba, l.left, l.top, cw, ch));
  for (let i = 0; i < totalPx; i++) {
    if (selectionMask[i] === 0) continue;
    const o = i * 4;
    let trans = 1.0;
    for (let k = 0; k < pBufs.length; k++) {
      const d = pBufs[k]!;
      const ak = d[o + 3]! / 255;
      if (ak <= 0) continue;
      const nextA = clampByte(Math.round(ak * trans * 255));
      if (nextA !== d[o + 3]!) {
        d[o + 3] = nextA;
        affectedPixels++;
      }
      trans *= 1 - ak;
    }
  }
  return { updates: pLayers.map((l, k) => pack(l.lyid, pBufs[k]!)), affectedPixels };
}

/** 计算两个全画布同尺寸包围盒图层间的 Alpha IoU，供单层重拆自动匹配目标层。 */
export function computeLayerAlphaIou(
  a: { rgba: RgbaBuffer; left: number; top: number },
  b: { rgba: RgbaBuffer; left: number; top: number },
  cw: number,
  ch: number,
): number {
  const ab = blitToCanvas(a.rgba, a.left, a.top, cw, ch);
  const bb = blitToCanvas(b.rgba, b.left, b.top, cw, ch);
  let inter = 0;
  let union = 0;
  for (let i = 3; i < ab.length; i += 4) {
    const ha = ab[i]! > 20;
    const hb = bb[i]! > 20;
    if (ha && hb) inter++;
    if (ha || hb) union++;
  }
  return union > 0 ? inter / union : 0;
}

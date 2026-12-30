import { encodePngRgba, type RgbaBuffer } from "../psd-doc";

export interface AtlasLayerInput {
  id: string;
  rgba: RgbaBuffer;
}

export interface PackedAtlasSlot {
  id: string;
  page: number;
  /** 图集页上的实际放置左上角像素坐标（不含 extrude 边界）。 */
  x: number;
  y: number;
  /** 图集页上的实际放置宽/高（若 rotated=true，则 width=sourceHeight, height=sourceWidth）。 */
  width: number;
  height: number;
  /** 源图归一化后的原始像素宽/高。 */
  sourceWidth: number;
  sourceHeight: number;
  /** 为 true 时表示源图已顺时针旋转 90° 放入图集槽位。 */
  rotated: boolean;
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

export interface PackedAtlasPage {
  index: number;
  width: number;
  height: number;
  png: Uint8Array;
}

export interface AtlasPackResult {
  pages: PackedAtlasPage[];
  slots: Record<string, PackedAtlasSlot>;
}

export interface AtlasPackOptions {
  /** 单页图集最大边长（px），默认 4096（对齐 Cubism 4K 标准）。 */
  maxPageSize?: number;
  /** 槽位之间的透明间距（px），默认 4。 */
  padding?: number;
  /** 图层四边复制外扩像素（px），防止 WebGL 双线性采样出现黑/白边；默认 2。 */
  extrude?: number;
  /** 是否允许顺时针 90° 旋转提升图集装箱率，默认 true。 */
  allowRotate?: boolean;
}

interface FreeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PlacedRect {
  id: string;
  rgba: RgbaBuffer;
  x: number;
  y: number;
  /** 图集放置宽高（含旋转后交换）。 */
  w: number;
  h: number;
  rotated: boolean;
}

interface MaxRectsPage {
  freeRects: FreeRect[];
  items: PlacedRect[];
  usedW: number;
  usedH: number;
}

interface LayoutCandidate {
  pages: MaxRectsPage[];
  dims: Array<[number, number]>;
  totalPixels: number;
}

/** 将源图层归一化坐标 `(nx, ny)` 精确映射到图集槽位 UV（与核心 `mapUvToRect` 公式一致）。 */
export function mapSlotUv(slot: PackedAtlasSlot, nx: number, ny: number): [number, number] {
  const du = slot.u1 - slot.u0;
  const dv = slot.v1 - slot.v0;
  return slot.rotated
    ? [slot.u0 + (1 - ny) * du, slot.v0 + nx * dv]
    : [slot.u0 + nx * du, slot.v0 + ny * dv];
}

function nextPowerOfTwo(v: number, cap: number): number {
  let p = 1;
  while (p < v && p < cap) p <<= 1;
  return Math.min(cap, Math.max(256, p));
}

function splitFreeRects(freeRects: FreeRect[], used: FreeRect): FreeRect[] {
  const out: FreeRect[] = [];
  const ux0 = used.x;
  const uy0 = used.y;
  const ux1 = used.x + used.w;
  const uy1 = used.y + used.h;

  for (let i = 0; i < freeRects.length; i++) {
    const f = freeRects[i]!;
    if (ux0 >= f.x + f.w || ux1 <= f.x || uy0 >= f.y + f.h || uy1 <= f.y) {
      out.push(f);
      continue;
    }
    if (ux0 > f.x) out.push({ x: f.x, y: f.y, w: ux0 - f.x, h: f.h });
    if (ux1 < f.x + f.w) out.push({ x: ux1, y: f.y, w: f.x + f.w - ux1, h: f.h });
    if (uy0 > f.y) out.push({ x: f.x, y: f.y, w: f.w, h: uy0 - f.y });
    if (uy1 < f.y + f.h) out.push({ x: f.x, y: uy1, w: f.w, h: f.y + f.h - uy1 });
  }

  // 裁剪被其他空闲矩形完全包含的冗余碎片，保持后续评分开销线性可控。
  const pruned: FreeRect[] = [];
  for (let i = 0; i < out.length; i++) {
    const a = out[i]!;
    let contained = false;
    for (let j = 0; j < out.length; j++) {
      if (i === j) continue;
      const b = out[j]!;
      if (a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h) {
        if (a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && j > i) continue;
        contained = true;
        break;
      }
    }
    if (!contained) pruned.push(a);
  }
  return pruned;
}

interface PlacementScore {
  x: number;
  y: number;
  placedW: number;
  placedH: number;
  rotated: boolean;
  shortSide: number;
  longSide: number;
}

function findBestOnPage(
  page: MaxRectsPage,
  effW: number,
  effH: number,
  allowRotate: boolean,
): PlacementScore | null {
  let best: PlacementScore | null = null;
  for (let i = 0; i < page.freeRects.length; i++) {
    const f = page.freeRects[i]!;
    if (effW <= f.w && effH <= f.h) {
      const s = Math.min(f.w - effW, f.h - effH);
      const l = Math.max(f.w - effW, f.h - effH);
      if (!best || s < best.shortSide || (s === best.shortSide && l < best.longSide)) {
        best = { x: f.x, y: f.y, placedW: effW, placedH: effH, rotated: false, shortSide: s, longSide: l };
      }
    }
    if (allowRotate && effW !== effH && effH <= f.w && effW <= f.h) {
      const s = Math.min(f.w - effH, f.h - effW);
      const l = Math.max(f.w - effH, f.h - effW);
      if (!best || s < best.shortSide || (s === best.shortSide && l < best.longSide)) {
        best = { x: f.x, y: f.y, placedW: effH, placedH: effW, rotated: true, shortSide: s, longSide: l };
      }
    }
  }
  return best;
}

function runMaxRectsLayout(
  ordered: readonly AtlasLayerInput[],
  maxPageSize: number,
  padding: number,
  extrude: number,
  allowRotate: boolean,
): LayoutCandidate {
  const pages: MaxRectsPage[] = [];

  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i]!;
    const effW = item.rgba.width + extrude * 2;
    const effH = item.rgba.height + extrude * 2;
    let bestPageIdx = -1;
    let bestScore: PlacementScore | null = null;

    for (let p = 0; p < pages.length; p++) {
      const cand = findBestOnPage(pages[p]!, effW, effH, allowRotate);
      if (
        cand &&
        (!bestScore ||
          cand.shortSide < bestScore.shortSide ||
          (cand.shortSide === bestScore.shortSide && cand.longSide < bestScore.longSide))
      ) {
        bestScore = cand;
        bestPageIdx = p;
      }
    }

    if (!bestScore) {
      const fresh: MaxRectsPage = {
        freeRects: [{ x: 0, y: 0, w: maxPageSize, h: maxPageSize }],
        items: [],
        usedW: 0,
        usedH: 0,
      };
      bestScore = findBestOnPage(fresh, effW, effH, allowRotate);
      if (!bestScore) {
        throw new Error(`图层 "${item.id}" 尺寸 (${item.rgba.width}x${item.rgba.height}) 超出图集上限 ${maxPageSize}`);
      }
      pages.push(fresh);
      bestPageIdx = pages.length - 1;
    }

    const page = pages[bestPageIdx]!;
    const innerW = bestScore.rotated ? item.rgba.height : item.rgba.width;
    const innerH = bestScore.rotated ? item.rgba.width : item.rgba.height;
    page.items.push({
      id: item.id,
      rgba: item.rgba,
      x: bestScore.x + extrude,
      y: bestScore.y + extrude,
      w: innerW,
      h: innerH,
      rotated: bestScore.rotated,
    });
    page.usedW = Math.max(page.usedW, bestScore.x + bestScore.placedW);
    page.usedH = Math.max(page.usedH, bestScore.y + bestScore.placedH);

    // padding 仅在切分空闲矩形时追加，防止单边贴近 4096 的满幅图层因末尾 padding 无故溢出。
    const used: FreeRect = {
      x: bestScore.x,
      y: bestScore.y,
      w: Math.min(maxPageSize - bestScore.x, bestScore.placedW + padding),
      h: Math.min(maxPageSize - bestScore.y, bestScore.placedH + padding),
    };
    page.freeRects = splitFreeRects(page.freeRects, used);
  }

  const dims = pages.map((pg): [number, number] => [
    nextPowerOfTwo(pg.usedW, maxPageSize),
    nextPowerOfTwo(pg.usedH, maxPageSize),
  ]);
  const totalPixels = dims.reduce((acc, [w, h]) => acc + w * h, 0);
  return { pages, dims, totalPixels };
}

function blitWithExtrude(
  dst: Uint8ClampedArray,
  dstW: number,
  dstH: number,
  src: RgbaBuffer,
  destX: number,
  destY: number,
  rotated: boolean,
  extrude: number,
): void {
  const sw = src.width;
  const sh = src.height;
  const sdata = src.data;
  const placedW = rotated ? sh : sw;
  const placedH = rotated ? sw : sh;

  if (!rotated) {
    for (let sy = 0; sy < sh; sy++) {
      const rowOff = (destY + sy) * dstW + destX;
      dst.set(sdata.subarray(sy * sw * 4, (sy + 1) * sw * 4), rowOff * 4);
    }
  } else {
    // 顺时针 90°：src(sx, sy) -> dst(destX + (sh - 1 - sy), destY + sx)，与 mapSlotUv 严格对偶。
    for (let sy = 0; sy < sh; sy++) {
      const dx = destX + (sh - 1 - sy);
      for (let sx = 0; sx < sw; sx++) {
        const dy = destY + sx;
        const si = (sy * sw + sx) * 4;
        const di = (dy * dstW + dx) * 4;
        dst[di] = sdata[si]!;
        dst[di + 1] = sdata[si + 1]!;
        dst[di + 2] = sdata[si + 2]!;
        dst[di + 3] = sdata[si + 3]!;
      }
    }
  }
  if (extrude <= 0) return;

  const copyDst = (sx: number, sy: number, tx: number, ty: number) => {
    if (tx < 0 || ty < 0 || tx >= dstW || ty >= dstH) return;
    const si = (sy * dstW + sx) * 4;
    const di = (ty * dstW + tx) * 4;
    dst[di] = dst[si]!;
    dst[di + 1] = dst[si + 1]!;
    dst[di + 2] = dst[si + 2]!;
    dst[di + 3] = dst[si + 3]!;
  };

  // 从已写入的目标核心矩形四边向外扩写，使旋转与非旋转槽位共用一致的抗白/黑边保护。
  const x0 = destX;
  const y0 = destY;
  const x1 = destX + placedW - 1;
  const y1 = destY + placedH - 1;
  for (let e = 1; e <= extrude; e++) {
    for (let x = x0; x <= x1; x++) {
      copyDst(x, y0, x, y0 - e);
      copyDst(x, y1, x, y1 + e);
    }
    for (let y = y0; y <= y1; y++) {
      copyDst(x0, y, x0 - e, y);
      copyDst(x1, y, x1 + e, y);
    }
    for (let ex = 1; ex <= extrude; ex++) {
      copyDst(x0, y0, x0 - ex, y0 - e);
      copyDst(x1, y0, x1 + ex, y0 - e);
      copyDst(x0, y1, x0 - ex, y1 + e);
      copyDst(x1, y1, x1 + ex, y1 + e);
    }
  }
}

/**
 * 使用 MaxRects-BSSF + 可选 90° 顺时针旋转将多张直通 RGBA 图层紧凑装箱为多页图集 PNG。
 * 先按面积/最长边/周长三种排序做纯坐标试探，仅对总像素面积最小的胜出方案执行 blit 与 PNG 编码。
 */
export function packLayersToAtlases(
  layers: readonly AtlasLayerInput[],
  opts: AtlasPackOptions = {},
): AtlasPackResult {
  if (layers.length === 0) return { pages: [], slots: {} };

  const maxPageSize = Math.max(256, Math.round(opts.maxPageSize ?? 4096));
  const padding = Math.max(0, Math.round(opts.padding ?? 4));
  const extrude = Math.max(0, Math.round(opts.extrude ?? 2));
  const allowRotate = opts.allowRotate !== false;

  // 若单层超过 maxPageSize-2*extrude，等比缩放到可装箱尺寸，避免溢出或死循环。
  const maxInner = Math.max(1, maxPageSize - extrude * 2);
  const normalized: AtlasLayerInput[] = layers.map((layer) => {
    const { width, height, data } = layer.rgba;
    if (width <= maxInner && height <= maxInner) return layer;
    const scale = Math.min(maxInner / width, maxInner / height);
    const nw = Math.max(1, Math.floor(width * scale));
    const nh = Math.max(1, Math.floor(height * scale));
    const resized = new Uint8ClampedArray(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      const sy = Math.min(height - 1, Math.floor(y / scale));
      for (let x = 0; x < nw; x++) {
        const sx = Math.min(width - 1, Math.floor(x / scale));
        const si = (sy * width + sx) * 4;
        const di = (y * nw + x) * 4;
        resized[di] = data[si]!;
        resized[di + 1] = data[si + 1]!;
        resized[di + 2] = data[si + 2]!;
        resized[di + 3] = data[si + 3]!;
      }
    }
    return { id: layer.id, rgba: { width: nw, height: nh, data: resized } };
  });

  const orders: AtlasLayerInput[][] = [
    [...normalized].sort((a, b) => b.rgba.width * b.rgba.height - a.rgba.width * a.rgba.height),
    [...normalized].sort(
      (a, b) =>
        Math.max(b.rgba.width, b.rgba.height) - Math.max(a.rgba.width, a.rgba.height) ||
        b.rgba.width * b.rgba.height - a.rgba.width * a.rgba.height,
    ),
    [...normalized].sort(
      (a, b) =>
        b.rgba.width + b.rgba.height - (a.rgba.width + a.rgba.height) ||
        b.rgba.width * b.rgba.height - a.rgba.width * a.rgba.height,
    ),
  ];

  let best = runMaxRectsLayout(orders[0]!, maxPageSize, padding, extrude, allowRotate);
  for (let i = 1; i < orders.length; i++) {
    const cand = runMaxRectsLayout(orders[i]!, maxPageSize, padding, extrude, allowRotate);
    if (
      cand.totalPixels < best.totalPixels ||
      (cand.totalPixels === best.totalPixels && cand.pages.length < best.pages.length)
    ) {
      best = cand;
    }
  }

  const outPages: PackedAtlasPage[] = [];
  const slots: Record<string, PackedAtlasSlot> = {};
  for (let pIdx = 0; pIdx < best.pages.length; pIdx++) {
    const page = best.pages[pIdx]!;
    const [pageW, pageH] = best.dims[pIdx]!;
    const canvasData = new Uint8ClampedArray(pageW * pageH * 4);
    for (const item of page.items) {
      blitWithExtrude(canvasData, pageW, pageH, item.rgba, item.x, item.y, item.rotated, extrude);
      slots[item.id] = {
        id: item.id,
        page: pIdx,
        x: item.x,
        y: item.y,
        width: item.w,
        height: item.h,
        sourceWidth: item.rgba.width,
        sourceHeight: item.rgba.height,
        rotated: item.rotated,
        u0: item.x / pageW,
        v0: item.y / pageH,
        u1: (item.x + item.w) / pageW,
        v1: (item.y + item.h) / pageH,
      };
    }
    outPages.push({
      index: pIdx,
      width: pageW,
      height: pageH,
      png: encodePngRgba({ width: pageW, height: pageH, data: canvasData }),
    });
  }

  return { pages: outPages, slots };
}

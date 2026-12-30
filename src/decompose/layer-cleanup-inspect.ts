/**
 * 图层污点巡检、连通孤岛分析、边缘色晕检测与棋盘格接触表渲染。
 */
import { createCanvas, ImageData } from "@napi-rs/canvas";
import { assertValidRgba } from "./rgba-utils";
import { sampleNearestInteriorRgb } from "./layer-cleanup";
import type {
  CanvasRect,
  EdgeHaloClusterSummary,
  LayerIslandKind,
  LayerIslandSummary,
  RgbaBuffer,
} from "./types";

export const DEFAULT_ALPHA_THRESHOLD = 8;
export const DEFAULT_MAX_DUST_AREA = 16;
export const DEFAULT_MAX_SUSPICIOUS_AREA = 8000;
const DEFAULT_MAX_CROPS = 12;
const HALO_LUMA_DIFF = 38;
const HALO_RGB_L1_DIFF = 110;
const HALO_BUCKET_PX = 64;

export interface AnalyzeIslandsOptions {
  alphaThreshold?: number;
  maxDustArea?: number;
  maxSuspiciousArea?: number;
  canvasWidth?: number;
  canvasHeight?: number;
}

export interface AnalyzeIslandsResult {
  mainComponent: { area: number; bbox: [number, number, number, number] } | null;
  islands: LayerIslandSummary[];
  dustCount: number;
  suspiciousCount: number;
  secondaryPartCount: number;
  labels: Int32Array;
}

export interface InspectArtifactsOptions extends AnalyzeIslandsOptions {
  maxCrops?: number;
  roiRect?: CanvasRect;
}

export interface InspectArtifactsRenderResult {
  mainComponent: { area: number; bbox: [number, number, number, number] } | null;
  islands: LayerIslandSummary[];
  dustCount: number;
  suspiciousCount: number;
  secondaryPartCount: number;
  edgeHaloPixels: number;
  haloClusters: EdgeHaloClusterSummary[];
  sheetPng: Buffer;
}

const rgbLuma = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b;

export function toBbox1000(
  bbox: [number, number, number, number],
  cw: number,
  ch: number,
): [number, number, number, number] {
  const safeW = Math.max(1, cw);
  const safeH = Math.max(1, ch);
  const x1 = Math.max(0, Math.min(1000, Math.round((bbox[0] / safeW) * 1000)));
  const y1 = Math.max(0, Math.min(1000, Math.round((bbox[1] / safeH) * 1000)));
  const x2 = Math.max(x1, Math.min(1000, Math.round(((bbox[0] + bbox[2]) / safeW) * 1000)));
  const y2 = Math.max(y1, Math.min(1000, Math.round(((bbox[1] + bbox[3]) / safeH) * 1000)));
  return [x1, y1, x2, y2];
}

/** 计算两个轴对齐矩形包围盒之间的最小欧氏距离（相交或接触返回 0）。 */
export function boxGapDistance(
  a: [number, number, number, number],
  b: [number, number, number, number],
): number {
  const dx = Math.max(0, a[0] - (b[0] + b[2]), b[0] - (a[0] + a[2]));
  const dy = Math.max(0, a[1] - (b[1] + b[3]), b[1] - (a[1] + a[3]));
  return Math.round(Math.hypot(dx, dy));
}

export function classifyIslandKind(
  area: number,
  maxAlpha: number,
  maxDustArea: number,
  maxSuspiciousArea: number,
): LayerIslandKind {
  if (area <= maxDustArea || (area <= 48 && maxAlpha <= 40)) {
    return "dust";
  }
  if (area <= maxSuspiciousArea || (area <= 20000 && maxAlpha <= 110)) {
    return "suspicious";
  }
  return "secondary_part";
}

/**
 * 4-邻域连通域扫描并给出稳定编号（#1..#N）。
 * labels 中：0 表示空像素，-1 表示面积最大的主连通域，1..N 对应 islands 里的 id。
 */
export function analyzeLayerIslands(
  rgba: RgbaBuffer,
  layerLeft: number,
  layerTop: number,
  opts: AnalyzeIslandsOptions = {},
): AnalyzeIslandsResult {
  assertValidRgba(rgba, "analyzeLayerIslands.rgba");
  const alphaThr = Math.max(1, Math.min(254, Math.round(opts.alphaThreshold ?? DEFAULT_ALPHA_THRESHOLD)));
  const maxDustArea = Math.max(1, Math.round(opts.maxDustArea ?? DEFAULT_MAX_DUST_AREA));
  const maxSuspiciousArea = Math.max(maxDustArea, Math.round(opts.maxSuspiciousArea ?? DEFAULT_MAX_SUSPICIOUS_AREA));
  const { width: w, height: h, data } = rgba;
  const cw = opts.canvasWidth ?? Math.max(w + layerLeft, 1);
  const ch = opts.canvasHeight ?? Math.max(h + layerTop, 1);

  const total = w * h;
  const rawLabels = new Int32Array(total);
  const queue = new Int32Array(total);

  interface RawComp {
    rawId: number;
    area: number;
    maxAlpha: number;
    alphaSum: number;
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  }

  const comps: RawComp[] = [];
  let nextRawId = 1;

  for (let i = 0; i < total; i++) {
    if (rawLabels[i] !== 0 || data[i * 4 + 3]! < alphaThr) continue;
    const rawId = nextRawId++;
    let qh = 0;
    let qt = 0;
    queue[qt++] = i;
    rawLabels[i] = rawId;

    let area = 0;
    let maxAlpha = 0;
    let alphaSum = 0;
    let x0 = w;
    let y0 = h;
    let x1 = 0;
    let y1 = 0;

    while (qh < qt) {
      const p = queue[qh++]!;
      const x = p % w;
      const y = (p - x) / w;
      const a = data[p * 4 + 3]!;
      area++;
      alphaSum += a;
      if (a > maxAlpha) maxAlpha = a;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;

      if (x > 0 && rawLabels[p - 1] === 0 && data[(p - 1) * 4 + 3]! >= alphaThr) {
        rawLabels[p - 1] = rawId;
        queue[qt++] = p - 1;
      }
      if (x + 1 < w && rawLabels[p + 1] === 0 && data[(p + 1) * 4 + 3]! >= alphaThr) {
        rawLabels[p + 1] = rawId;
        queue[qt++] = p + 1;
      }
      if (y > 0 && rawLabels[p - w] === 0 && data[(p - w) * 4 + 3]! >= alphaThr) {
        rawLabels[p - w] = rawId;
        queue[qt++] = p - w;
      }
      if (y + 1 < h && rawLabels[p + w] === 0 && data[(p + w) * 4 + 3]! >= alphaThr) {
        rawLabels[p + w] = rawId;
        queue[qt++] = p + w;
      }
    }

    comps.push({ rawId, area, maxAlpha, alphaSum, x0, y0, x1, y1 });
  }

  if (comps.length === 0) {
    return {
      mainComponent: null,
      islands: [],
      dustCount: 0,
      suspiciousCount: 0,
      secondaryPartCount: 0,
      labels: rawLabels,
    };
  }

  comps.sort((a, b) => b.area - a.area || a.y0 - b.y0 || a.x0 - b.x0);
  const main = comps[0]!;
  const mainBbox: [number, number, number, number] = [
    layerLeft + main.x0,
    layerTop + main.y0,
    main.x1 - main.x0 + 1,
    main.y1 - main.y0 + 1,
  ];

  // 非主连通域按显著度降序确定性排序，保证同一修订多次巡检/擦除的 island id 完全一致。
  const rest = comps.slice(1).map((c) => ({
    ...c,
    score: Math.round(c.area * (c.maxAlpha / 255) * 10) / 10,
  }));
  rest.sort((a, b) => b.score - a.score || b.area - a.area || a.y0 - b.y0 || a.x0 - b.x0);

  const remap = new Int32Array(nextRawId);
  remap[main.rawId] = -1;

  const islands: LayerIslandSummary[] = [];
  let dustCount = 0;
  let suspiciousCount = 0;
  let secondaryPartCount = 0;

  for (let i = 0; i < rest.length; i++) {
    const c = rest[i]!;
    const id = i + 1;
    remap[c.rawId] = id;
    const bbox: [number, number, number, number] = [
      layerLeft + c.x0,
      layerTop + c.y0,
      c.x1 - c.x0 + 1,
      c.y1 - c.y0 + 1,
    ];
    const kind = classifyIslandKind(c.area, c.maxAlpha, maxDustArea, maxSuspiciousArea);
    if (kind === "dust") dustCount++;
    else if (kind === "suspicious") suspiciousCount++;
    else secondaryPartCount++;

    islands.push({
      id,
      kind,
      area: c.area,
      maxAlpha: c.maxAlpha,
      meanAlpha: Math.round((c.alphaSum / c.area) * 10) / 10,
      score: c.score,
      bbox,
      bbox1000: toBbox1000(bbox, cw, ch),
      distanceToMainPx: boxGapDistance(bbox, mainBbox),
    });
  }

  for (let i = 0; i < total; i++) {
    const rv = rawLabels[i]!;
    if (rv > 0) rawLabels[i] = remap[rv]!;
  }

  return {
    mainComponent: { area: main.area, bbox: mainBbox },
    islands,
    dustCount,
    suspiciousCount,
    secondaryPartCount,
    labels: rawLabels,
  };
}

/** 双遍 Chamfer 距离变换：计算非零像素到最近零像素的近似欧氏距离。 */

function detectEdgeHalos(
  rgba: RgbaBuffer,
  layerLeft: number,
  layerTop: number,
  cw: number,
  ch: number,
): { count: number; clusters: EdgeHaloClusterSummary[] } {
  const { width: w, height: h, data } = rgba;
  const buckets = new Map<number, { count: number; x0: number; y0: number; x1: number; y1: number }>();
  const cols = Math.ceil(w / HALO_BUCKET_PX);
  let count = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const o = idx * 4;
      const a = data[o + 3]!;
      if (a < 8 || a > 220) continue;
      const touchesEmpty =
        x === 0 ||
        y === 0 ||
        x === w - 1 ||
        y === h - 1 ||
        data[(idx - 1) * 4 + 3]! < 8 ||
        data[(idx + 1) * 4 + 3]! < 8 ||
        data[(idx - w) * 4 + 3]! < 8 ||
        data[(idx + w) * 4 + 3]! < 8;
      if (!touchesEmpty) continue;

      const inner = sampleNearestInteriorRgb(data, w, h, x, y, 3, 8);
      if (!inner) continue;
      const r = data[o]!;
      const g = data[o + 1]!;
      const b = data[o + 2]!;
      const lumaDiff = Math.abs(rgbLuma(r, g, b) - rgbLuma(inner[0], inner[1], inner[2]));
      const rgbL1 = Math.abs(r - inner[0]) + Math.abs(g - inner[1]) + Math.abs(b - inner[2]);
      if (lumaDiff <= HALO_LUMA_DIFF && rgbL1 <= HALO_RGB_L1_DIFF) continue;

      count++;
      const bx = Math.floor(x / HALO_BUCKET_PX);
      const by = Math.floor(y / HALO_BUCKET_PX);
      const key = by * cols + bx;
      const cur = buckets.get(key);
      if (!cur) {
        buckets.set(key, { count: 1, x0: x, y0: y, x1: x, y1: y });
      } else {
        cur.count++;
        if (x < cur.x0) cur.x0 = x;
        if (x > cur.x1) cur.x1 = x;
        if (y < cur.y0) cur.y0 = y;
        if (y > cur.y1) cur.y1 = y;
      }
    }
  }

  const sorted = [...buckets.values()].sort((a, b) => b.count - a.count || a.y0 - b.y0 || a.x0 - b.x0).slice(0, 8);
  const clusters: EdgeHaloClusterSummary[] = sorted.map((b, i) => {
    const bbox: [number, number, number, number] = [
      layerLeft + b.x0,
      layerTop + b.y0,
      b.x1 - b.x0 + 1,
      b.y1 - b.y0 + 1,
    ];
    return { id: i + 1, pixelCount: b.count, bbox, bbox1000: toBbox1000(bbox, cw, ch) };
  });
  return { count, clusters };
}

function drawCheckerboard(
  ctx: ReturnType<ReturnType<typeof createCanvas>["getContext"]>,
  x: number,
  y: number,
  w: number,
  h: number,
  size = 10,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.fillStyle = "#2b303a";
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = "#3c4352";
  for (let py = y; py < y + h; py += size) {
    const rowParity = Math.floor((py - y) / size) & 1;
    for (let px = x + rowParity * size; px < x + w; px += size * 2) {
      ctx.fillRect(px, py, size, size);
    }
  }
  ctx.restore();
}

function islandStrokeColor(kind: LayerIslandKind): string {
  if (kind === "dust") return "#22d3ee";
  if (kind === "suspicious") return "#f43f5e";
  return "#f59e0b";
}

/** 渲染带编号框的高倍棋盘格巡检审视图 PNG，供 VLM 与画师直观区分污点与星屑。 */
function renderInspectSheetPng(
  rgba: RgbaBuffer,
  layerLeft: number,
  layerTop: number,
  islands: LayerIslandSummary[],
  haloClusters: EdgeHaloClusterSummary[],
  opts: { maxCrops: number; roiRect?: CanvasRect },
): Buffer {
  const srcCanvas = createCanvas(rgba.width, rgba.height);
  const sctx = srcCanvas.getContext("2d");
  sctx.putImageData(new ImageData(new Uint8ClampedArray(rgba.data), rgba.width, rgba.height), 0, 0);

  // 指定 ROI 时直接放大展示该局部窗口，便于复检红箭头这类极小污点区域。
  if (opts.roiRect) {
    const rx0 = Math.max(0, Math.floor(opts.roiRect.x - layerLeft));
    const ry0 = Math.max(0, Math.floor(opts.roiRect.y - layerTop));
    const rx1 = Math.min(rgba.width, Math.ceil(opts.roiRect.x + opts.roiRect.width - layerLeft));
    const ry1 = Math.min(rgba.height, Math.ceil(opts.roiRect.y + opts.roiRect.height - layerTop));
    const rw = Math.max(1, rx1 - rx0);
    const rh = Math.max(1, ry1 - ry0);
    const scale = Math.min(6, Math.max(1, Math.min(960 / rw, 760 / rh)));
    const outW = Math.max(360, Math.round(rw * scale) + 32);
    const outH = Math.max(240, Math.round(rh * scale) + 56);
    const canvas = createCanvas(outW, outH);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#161920";
    ctx.fillRect(0, 0, outW, outH);
    ctx.fillStyle = "#e2e8f0";
    ctx.font = "bold 13px monospace";
    ctx.fillText(`ROI (${layerLeft + rx0},${layerTop + ry0}) ${rw}x${rh}  x${scale.toFixed(1)}`, 16, 24);
    const dx = 16;
    const dy = 38;
    const dw = Math.round(rw * scale);
    const dh = Math.round(rh * scale);
    drawCheckerboard(ctx, dx, dy, dw, dh, 12);
    ctx.imageSmoothingEnabled = scale < 2;
    ctx.drawImage(srcCanvas, rx0, ry0, rw, rh, dx, dy, dw, dh);
    ctx.imageSmoothingEnabled = true;
    ctx.font = "bold 11px monospace";
    for (const isl of islands) {
      const ix0 = isl.bbox[0] - layerLeft;
      const iy0 = isl.bbox[1] - layerTop;
      if (ix0 + isl.bbox[2] < rx0 || iy0 + isl.bbox[3] < ry0 || ix0 > rx1 || iy0 > ry1) continue;
      const sx = dx + (ix0 - rx0) * scale;
      const sy = dy + (iy0 - ry0) * scale;
      const sw = Math.max(4, isl.bbox[2] * scale);
      const sh = Math.max(4, isl.bbox[3] * scale);
      ctx.strokeStyle = islandStrokeColor(isl.kind);
      ctx.lineWidth = 2;
      ctx.strokeRect(sx, sy, sw, sh);
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(sx, Math.max(dy, sy - 15), 42, 14);
      ctx.fillStyle = islandStrokeColor(isl.kind);
      ctx.fillText(`#${isl.id}`, sx + 3, Math.max(dy + 11, sy - 4));
    }
    return canvas.toBuffer("image/png");
  }

  const maxCrops = Math.max(0, Math.min(24, opts.maxCrops));
  const picked = islands.filter((i) => i.kind !== "secondary_part").slice(0, maxCrops);
  const pad = 16;
  const headerH = 38;
  const overviewW = 540;
  const overviewH = 640;
  const cols = picked.length > 0 ? 3 : 0;
  const tileW = 200;
  const tileImgH = 152;
  const tileMetaH = 32;
  const tileH = tileImgH + tileMetaH;
  const gap = 12;
  const rows = cols > 0 ? Math.ceil(picked.length / cols) : 0;
  const rightW = cols > 0 ? cols * tileW + (cols - 1) * gap : 0;
  const rightH = rows > 0 ? rows * tileH + (rows - 1) * gap : 0;
  const totalW = pad * 2 + overviewW + (rightW > 0 ? gap + rightW : 0);
  const totalH = pad * 2 + headerH + Math.max(overviewH, rightH);

  const canvas = createCanvas(totalW, totalH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#161920";
  ctx.fillRect(0, 0, totalW, totalH);

  ctx.fillStyle = "#f1f5f9";
  ctx.font = "bold 14px monospace";
  const dustCnt = islands.filter((i) => i.kind === "dust").length;
  const susCnt = islands.filter((i) => i.kind === "suspicious").length;
  ctx.fillText(
    `Cleanup Inspect | islands=${islands.length} (susp=${susCnt}, dust=${dustCnt}) | halos=${haloClusters.reduce((s, c) => s + c.pixelCount, 0)}px`,
    pad,
    pad + 18,
  );
  ctx.font = "11px monospace";
  ctx.fillStyle = "#94a3b8";
  ctx.fillText("Red=suspicious  Cyan=dust  Amber=secondary  Magenta=haloCluster", pad, pad + 32);

  // 左侧全层总览
  const ox = pad;
  const oy = pad + headerH;
  drawCheckerboard(ctx, ox, oy, overviewW, overviewH, 12);
  const fit = Math.min(overviewW / rgba.width, overviewH / rgba.height);
  const drawW = rgba.width * fit;
  const drawH = rgba.height * fit;
  const drawX = ox + (overviewW - drawW) / 2;
  const drawY = oy + (overviewH - drawH) / 2;
  ctx.drawImage(srcCanvas, 0, 0, rgba.width, rgba.height, drawX, drawY, drawW, drawH);

  ctx.strokeStyle = "#e879f9";
  ctx.lineWidth = 1.5;
  for (const hc of haloClusters) {
    const sx = drawX + (hc.bbox[0] - layerLeft) * fit;
    const sy = drawY + (hc.bbox[1] - layerTop) * fit;
    ctx.strokeRect(sx, sy, Math.max(4, hc.bbox[2] * fit), Math.max(4, hc.bbox[3] * fit));
  }

  ctx.font = "bold 10px monospace";
  for (const isl of islands.slice(0, 40)) {
    const sx = drawX + (isl.bbox[0] - layerLeft) * fit;
    const sy = drawY + (isl.bbox[1] - layerTop) * fit;
    const sw = Math.max(6, isl.bbox[2] * fit);
    const sh = Math.max(6, isl.bbox[3] * fit);
    const color = islandStrokeColor(isl.kind);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(sx, sy, sw, sh);
    if (isl.id <= 18) {
      ctx.fillStyle = "rgba(15,23,42,0.88)";
      ctx.fillRect(sx, Math.max(oy, sy - 12), 28, 12);
      ctx.fillStyle = color;
      ctx.fillText(`#${isl.id}`, sx + 2, Math.max(oy + 9, sy - 2));
    }
  }

  // 右侧可疑孤岛与微尘 2x-6x 放大贴片
  const rxStart = pad + overviewW + gap;
  for (let i = 0; i < picked.length; i++) {
    const isl = picked[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const tx = rxStart + col * (tileW + gap);
    const ty = oy + row * (tileH + gap);
    const color = islandStrokeColor(isl.kind);

    ctx.fillStyle = "#1f2430";
    ctx.fillRect(tx, ty, tileW, tileH);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(tx, ty, tileW, tileH);

    const padSrc = Math.max(24, Math.round(Math.max(isl.bbox[2], isl.bbox[3]) * 0.6));
    const cx0 = Math.max(0, isl.bbox[0] - layerLeft - padSrc);
    const cy0 = Math.max(0, isl.bbox[1] - layerTop - padSrc);
    const cx1 = Math.min(rgba.width, isl.bbox[0] - layerLeft + isl.bbox[2] + padSrc);
    const cy1 = Math.min(rgba.height, isl.bbox[1] - layerTop + isl.bbox[3] + padSrc);
    const cw = Math.max(1, cx1 - cx0);
    const ch = Math.max(1, cy1 - cy0);
    const cScale = Math.min(6, Math.max(1, Math.min(tileW / cw, tileImgH / ch)));
    const cdw = cw * cScale;
    const cdh = ch * cScale;
    const cdx = tx + (tileW - cdw) / 2;
    const cdy = ty + (tileImgH - cdh) / 2;

    drawCheckerboard(ctx, tx + 1, ty + 1, tileW - 2, tileImgH - 2, 10);
    // 严格裁剪在贴片画框内，避免大尺寸孤岛或贴边微尘溢出覆盖相邻格子与标题。
    ctx.save();
    ctx.beginPath();
    ctx.rect(tx + 1, ty + 1, tileW - 2, tileImgH - 2);
    ctx.clip();
    ctx.imageSmoothingEnabled = cScale < 2;
    ctx.drawImage(srcCanvas, cx0, cy0, cw, ch, cdx, cdy, cdw, cdh);
    ctx.imageSmoothingEnabled = true;

    const bx = cdx + (isl.bbox[0] - layerLeft - cx0) * cScale;
    const by = cdy + (isl.bbox[1] - layerTop - cy0) * cScale;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2;
    ctx.strokeRect(bx, by, Math.max(4, isl.bbox[2] * cScale), Math.max(4, isl.bbox[3] * cScale));
    ctx.restore();

    ctx.fillStyle = color;
    ctx.font = "bold 11px monospace";
    ctx.fillText(`#${isl.id} ${isl.kind === "dust" ? "DUST" : "SUSP"} ${isl.area}px A:${isl.maxAlpha}`, tx + 6, ty + tileImgH + 13);
    ctx.fillStyle = "#cbd5e1";
    ctx.font = "10px monospace";
    ctx.fillText(`(${isl.bbox[0]},${isl.bbox[1]}) ${isl.bbox[2]}x${isl.bbox[3]}`, tx + 6, ty + tileImgH + 26);
  }

  return canvas.toBuffer("image/png");
}

/** 扫描单层离群连通岛与外缘色晕，并渲染高倍放大棋盘格审视图。 */
export function inspectLayerArtifacts(
  rgba: RgbaBuffer,
  layerLeft: number,
  layerTop: number,
  opts: InspectArtifactsOptions = {},
): InspectArtifactsRenderResult {
  assertValidRgba(rgba, "inspectLayerArtifacts.rgba");
  const cw = opts.canvasWidth ?? Math.max(rgba.width + layerLeft, 1);
  const ch = opts.canvasHeight ?? Math.max(rgba.height + layerTop, 1);
  const analyzed = analyzeLayerIslands(rgba, layerLeft, layerTop, { ...opts, canvasWidth: cw, canvasHeight: ch });
  const halos = detectEdgeHalos(rgba, layerLeft, layerTop, cw, ch);
  const sheetPng = renderInspectSheetPng(rgba, layerLeft, layerTop, analyzed.islands, halos.clusters, {
    maxCrops: opts.maxCrops ?? DEFAULT_MAX_CROPS,
    roiRect: opts.roiRect,
  });
  return {
    mainComponent: analyzed.mainComponent,
    islands: analyzed.islands,
    dustCount: analyzed.dustCount,
    suspiciousCount: analyzed.suspiciousCount,
    secondaryPartCount: analyzed.secondaryPartCount,
    edgeHaloPixels: halos.count,
    haloClusters: halos.clusters,
    sheetPng,
  };
}

/** 智能橡皮擦：支持一键清微尘、按岛 ID 删岛、几何选区/画笔羽化擦除与魔棒容差擦除。 */


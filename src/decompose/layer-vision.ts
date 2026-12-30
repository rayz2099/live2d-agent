/**
 * 高清带世界像素坐标网格的单层视觉自检渲染器：
 * 让多模态 Agent 能像人类画师单独关掉其他图层一样，精准看清：
 * - rgba：棋盘格下的单层原始像素与边缘裁切；
 * - alpha：灰度 Alpha 遮罩（洋红=半透明过渡，青色=封闭针孔）；
 * - overlap：与指定层或其余可见层的重叠分布（亮黄=双层重叠，青=仅目标，洋红=仅对层）；
 * - composite_diff：ROI 局部高倍 3 联对比（原画 | 当前合图 | 5x 差分热图）。
 */
import { existsSync } from "node:fs";
import { createCanvas, GlobalFonts, ImageData, type SKRSContext2D } from "@napi-rs/canvas";
import { toBbox1000 } from "./layer-cleanup-inspect";
import { assertValidRgba } from "./rgba-utils";
import type { CanvasRect, RgbaBuffer } from "./types";

export type LayerVisionView = "rgba" | "alpha" | "overlap" | "composite_diff";

export interface LayerVisionPeer {
  lyid: number;
  name: string;
  left: number;
  top: number;
  rgba: RgbaBuffer;
}

export interface LayerVisionOverlapItem {
  lyid: number;
  name: string;
  overlapPixels: number;
  bbox: [number, number, number, number];
  bbox1000: [number, number, number, number];
}

export interface LayerVisionOptions {
  view: LayerVisionView;
  canvasWidth: number;
  canvasHeight: number;
  target: LayerVisionPeer;
  roiRect?: CanvasRect;
  comparePeers?: LayerVisionPeer[];
  originalCanvas?: RgbaBuffer;
  compositeCanvas?: RgbaBuffer;
  maxEdge?: number;
  gridStepPx?: number;
}

export interface LayerVisionResult {
  png: Buffer;
  roi: CanvasRect;
  gridStepPx: number;
  opaquePixels: number;
  semiTransparentPixels: number;
  enclosedHolePixels: number;
  rgbQuantiles: {
    p25: [number, number, number];
    p50: [number, number, number];
    p75: [number, number, number];
  } | null;
  overlapPixels?: number;
  overlapBbox?: [number, number, number, number] | null;
  overlapBbox1000?: [number, number, number, number] | null;
  overlappingLayers?: LayerVisionOverlapItem[];
}

const FONT_FAMILY = "RsiCjkSans";
const CJK_PATHS = [
  "/System/Library/Fonts/PingFang.ttc",
  "/System/Library/Fonts/Hiragino Sans GB.ttc",
  "/System/Library/Fonts/STHeiti Medium.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
];

function ensureFont(): string {
  if (!GlobalFonts.has(FONT_FAMILY)) {
    for (const fp of CJK_PATHS) {
      if (!existsSync(fp)) continue;
      try {
        GlobalFonts.registerFromPath(fp, FONT_FAMILY);
        if (GlobalFonts.has(FONT_FAMILY)) break;
      } catch {
        // 跳过不可读系统字体继续探测。
      }
    }
  }
  return GlobalFonts.has(FONT_FAMILY) ? `${FONT_FAMILY}, sans-serif` : "sans-serif";
}

function chooseGridStep(span: number): number {
  if (span <= 360) return 50;
  if (span <= 900) return 100;
  if (span <= 2200) return 200;
  return 500;
}

function sliceIntoRoi(layer: LayerVisionPeer, roi: CanvasRect): RgbaBuffer {
  const out = new Uint8ClampedArray(roi.width * roi.height * 4);
  const { width: sw, height: sh, data: sd } = layer.rgba;
  for (let y = 0; y < sh; y++) {
    const dy = layer.top + y - roi.y;
    if (dy < 0 || dy >= roi.height) continue;
    for (let x = 0; x < sw; x++) {
      const dx = layer.left + x - roi.x;
      if (dx < 0 || dx >= roi.width) continue;
      const si = (y * sw + x) * 4;
      const di = (dy * roi.width + dx) * 4;
      out[di] = sd[si]!;
      out[di + 1] = sd[si + 1]!;
      out[di + 2] = sd[si + 2]!;
      out[di + 3] = sd[si + 3]!;
    }
  }
  return { width: roi.width, height: roi.height, data: out };
}

function detectEnclosedHolesMask(rgba: RgbaBuffer, alphaThr = 125): { mask: Uint8Array; count: number } {
  const { width: w, height: h, data } = rgba;
  const total = w * h;
  const solid = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (data[i * 4 + 3]! >= alphaThr) solid[i] = 1;
  }
  const ext = new Uint8Array(total);
  const q = new Int32Array(total);
  let qh = 0;
  let qt = 0;
  const push = (idx: number) => {
    if (solid[idx] || ext[idx]) return;
    ext[idx] = 1;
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
  const mask = new Uint8Array(total);
  let count = 0;
  for (let i = 0; i < total; i++) {
    if (!solid[i] && !ext[i]) {
      mask[i] = 1;
      count++;
    }
  }
  return { mask, count };
}

function computeLayerStats(rgba: RgbaBuffer): {
  opaquePixels: number;
  semiTransparentPixels: number;
  rgbQuantiles: LayerVisionResult["rgbQuantiles"];
} {
  const total = rgba.width * rgba.height;
  const d = rgba.data;
  const rHist = new Int32Array(256);
  const gHist = new Int32Array(256);
  const bHist = new Int32Array(256);
  let opaque = 0;
  let semi = 0;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const a = d[o + 3]!;
    if (a >= 240) {
      opaque++;
      rHist[d[o]!] = rHist[d[o]!]! + 1;
      gHist[d[o + 1]!] = gHist[d[o + 1]!]! + 1;
      bHist[d[o + 2]!] = bHist[d[o + 2]!]! + 1;
    } else if (a >= 8) {
      semi++;
    }
  }
  const quantile = (hist: Int32Array, q: number): number => {
    const rank = Math.floor(opaque * q);
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v]!;
      if (acc >= rank) return v;
    }
    return 255;
  };
  const rgbQuantiles =
    opaque >= 16
      ? {
          p25: [quantile(rHist, 0.25), quantile(gHist, 0.25), quantile(bHist, 0.25)] as [number, number, number],
          p50: [quantile(rHist, 0.5), quantile(gHist, 0.5), quantile(bHist, 0.5)] as [number, number, number],
          p75: [quantile(rHist, 0.75), quantile(gHist, 0.75), quantile(bHist, 0.75)] as [number, number, number],
        }
      : null;
  return { opaquePixels: opaque, semiTransparentPixels: semi, rgbQuantiles };
}

function drawChecker(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, size = 12): void {
  ctx.fillStyle = "#262b36";
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = "#363d4c";
  for (let py = y; py < y + h; py += size) {
    const row = Math.floor((py - y) / size) & 1;
    for (let px = x + row * size; px < x + w; px += size * 2) {
      ctx.fillRect(px, py, Math.min(size, x + w - px), Math.min(size, y + h - py));
    }
  }
}

function drawGridOverlay(
  ctx: SKRSContext2D,
  panelX: number,
  panelY: number,
  panelW: number,
  panelH: number,
  roi: CanvasRect,
  gridStep: number,
  font: string,
): void {
  if (gridStep <= 0) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(panelX, panelY, panelW, panelH);
  ctx.clip();

  ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
  ctx.lineWidth = 1;
  ctx.font = `11px ${font}`;

  const firstX = Math.ceil(roi.x / gridStep) * gridStep;
  for (let gx = firstX; gx < roi.x + roi.width; gx += gridStep) {
    const sx = panelX + ((gx - roi.x) / roi.width) * panelW;
    ctx.beginPath();
    ctx.moveTo(sx, panelY);
    ctx.lineTo(sx, panelY + panelH);
    ctx.stroke();
    ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
    ctx.fillRect(sx + 2, panelY + 2, 36, 14);
    ctx.fillStyle = "#bae6fd";
    ctx.fillText(String(gx), sx + 4, panelY + 13);
  }

  const firstY = Math.ceil(roi.y / gridStep) * gridStep;
  for (let gy = firstY; gy < roi.y + roi.height; gy += gridStep) {
    const sy = panelY + ((gy - roi.y) / roi.height) * panelH;
    ctx.beginPath();
    ctx.moveTo(panelX, sy);
    ctx.lineTo(panelX + panelW, sy);
    ctx.stroke();
    ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
    ctx.fillRect(panelX + 2, sy + 2, 36, 14);
    ctx.fillStyle = "#bae6fd";
    ctx.fillText(String(gy), panelX + 4, sy + 13);
  }
  ctx.restore();
}

function heatRgb(err5x: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, err5x / 255));
  if (t <= 0.004) return [12, 18, 34];
  if (t < 0.33) return [12, Math.round(40 + 215 * (t / 0.33)), Math.round(120 + 135 * (t / 0.33))];
  if (t < 0.66) {
    const k = (t - 0.33) / 0.33;
    return [Math.round(12 + 243 * k), 255, Math.round(255 * (1 - k))];
  }
  return [255, Math.round(255 * (1 - (t - 0.66) / 0.34)), 0];
}

function putRgbaScaled(
  ctx: SKRSContext2D,
  buf: RgbaBuffer,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
): void {
  const off = createCanvas(buf.width, buf.height);
  const offCtx = off.getContext("2d");
  offCtx.putImageData(new ImageData(new Uint8ClampedArray(buf.data), buf.width, buf.height), 0, 0);
  ctx.drawImage(off, dx, dy, dw, dh);
}

/** 渲染带画布坐标网格的单层高清视检图与结构化色彩/重叠/针孔统计。 */
export function renderLayerVisionInspection(opts: LayerVisionOptions): LayerVisionResult {
  assertValidRgba(opts.target.rgba, "layerVision.target.rgba");
  const { canvasWidth: cw, canvasHeight: ch, target } = opts;
  const maxEdge = Math.max(256, Math.min(1600, Math.round(opts.maxEdge ?? 1024)));

  const pad = 32;
  const rawRoi: CanvasRect = opts.roiRect ?? {
    x: target.left - pad,
    y: target.top - pad,
    width: target.rgba.width + pad * 2,
    height: target.rgba.height + pad * 2,
  };
  const rx0 = Math.max(0, Math.floor(rawRoi.x));
  const ry0 = Math.max(0, Math.floor(rawRoi.y));
  const rx1 = Math.min(cw, Math.ceil(rawRoi.x + rawRoi.width));
  const ry1 = Math.min(ch, Math.ceil(rawRoi.y + rawRoi.height));
  if (rx1 <= rx0 || ry1 <= ry0) {
    throw new Error("视检 ROI 与画布无交集");
  }
  const roi: CanvasRect = { x: rx0, y: ry0, width: rx1 - rx0, height: ry1 - ry0 };
  const gridStep =
    opts.gridStepPx === 0
      ? 0
      : opts.gridStepPx !== undefined
        ? Math.max(10, Math.round(opts.gridStepPx))
        : chooseGridStep(Math.max(roi.width, roi.height));
  const font = ensureFont();

  const targetSlice = sliceIntoRoi(target, roi);
  const stats = computeLayerStats(target.rgba);
  const holes = detectEnclosedHolesMask(target.rgba, 125);

  if (opts.view === "composite_diff") {
    if (!opts.originalCanvas || !opts.compositeCanvas) {
      throw new Error("composite_diff 视图需要 originalCanvas 与 compositeCanvas");
    }
    const origSlice = sliceIntoRoi({ lyid: 0, name: "orig", left: 0, top: 0, rgba: opts.originalCanvas }, roi);
    const compSlice = sliceIntoRoi({ lyid: 0, name: "comp", left: 0, top: 0, rgba: opts.compositeCanvas }, roi);
    const heat = new Uint8ClampedArray(roi.width * roi.height * 4);
    for (let i = 0; i < roi.width * roi.height; i++) {
      const o = i * 4;
      const oa = origSlice.data[o + 3]! / 255;
      const ca = compSlice.data[o + 3]! / 255;
      let err = Math.abs(origSlice.data[o + 3]! - compSlice.data[o + 3]!);
      for (let c = 0; c < 3; c++) {
        err = Math.max(err, Math.abs(compSlice.data[o + c]! * ca - origSlice.data[o + c]! * oa));
      }
      const [hr, hg, hb] = heatRgb(err * 5);
      heat[o] = hr; heat[o + 1] = hg; heat[o + 2] = hb; heat[o + 3] = 255;
    }
    const panelMax = Math.max(160, Math.floor((maxEdge - 40) / 3));
    const scale = Math.min(panelMax / roi.width, 480 / roi.height);
    const pw = Math.max(1, Math.round(roi.width * scale));
    const ph = Math.max(1, Math.round(roi.height * scale));
    const headerH = 28;
    const gap = 10;
    const canvas = createCanvas(gap * 4 + pw * 3, gap * 2 + headerH + ph);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const panels: Array<[string, RgbaBuffer]> = [
      ["原画 ROI", origSlice],
      ["当前合图 ROI", compSlice],
      ["5x 差分热图", { width: roi.width, height: roi.height, data: heat }],
    ];
    panels.forEach(([label, buf], i) => {
      const px = gap + i * (pw + gap);
      ctx.fillStyle = "#1e293b";
      ctx.fillRect(px, gap, pw, headerH);
      ctx.fillStyle = "#f8fafc";
      ctx.font = `bold 12px ${font}`;
      ctx.fillText(label, px + 8, gap + 19);
      drawChecker(ctx, px, gap + headerH, pw, ph);
      putRgbaScaled(ctx, buf, px, gap + headerH, pw, ph);
      drawGridOverlay(ctx, px, gap + headerH, pw, ph, roi, gridStep, font);
    });
    return {
      png: canvas.toBuffer("image/png"),
      roi,
      gridStepPx: gridStep,
      opaquePixels: stats.opaquePixels,
      semiTransparentPixels: stats.semiTransparentPixels,
      enclosedHolePixels: holes.count,
      rgbQuantiles: stats.rgbQuantiles,
    };
  }

  let renderBuf = targetSlice;
  let title = `#${target.lyid} ${target.name} · ${opts.view.toUpperCase()} · ROI(${roi.x},${roi.y},${roi.width}×${roi.height})`;
  let overlapPixels: number | undefined;
  let overlapBbox: [number, number, number, number] | null | undefined;
  let overlapBbox1000: [number, number, number, number] | null | undefined;
  let overlappingLayers: LayerVisionOverlapItem[] | undefined;

  if (opts.view === "alpha") {
    const holeSlice = detectEnclosedHolesMask(targetSlice, 125).mask;
    const out = new Uint8ClampedArray(roi.width * roi.height * 4);
    for (let i = 0; i < roi.width * roi.height; i++) {
      const o = i * 4;
      const a = targetSlice.data[o + 3]!;
      if (holeSlice[i]) {
        out[o] = 34; out[o + 1] = 211; out[o + 2] = 238; out[o + 3] = 255;
      } else if (a >= 1 && a <= 240) {
        out[o] = Math.round(a * 0.4 + 217 * 0.6);
        out[o + 1] = Math.round(a * 0.35);
        out[o + 2] = Math.round(a * 0.4 + 190 * 0.6);
        out[o + 3] = 255;
      } else {
        out[o] = a; out[o + 1] = a; out[o + 2] = a; out[o + 3] = 255;
      }
    }
    renderBuf = { width: roi.width, height: roi.height, data: out };
    title = `${title} (白=不透明 洋红=半透明 青=封闭内孔:${holes.count}px)`;
  } else if (opts.view === "overlap") {
    const peers = opts.comparePeers ?? [];
    const peerSlices = peers.map((p) => ({ peer: p, slice: sliceIntoRoi(p, roi) }));
    const out = new Uint8ClampedArray(roi.width * roi.height * 4);
    let ox0 = roi.width, oy0 = roi.height, ox1 = -1, oy1 = -1;
    let ovTotal = 0;
    const perPeer = peers.map(() => ({ count: 0, x0: roi.width, y0: roi.height, x1: -1, y1: -1 }));

    for (let y = 0; y < roi.height; y++) {
      for (let x = 0; x < roi.width; x++) {
        const i = y * roi.width + x;
        const o = i * 4;
        const tOn = targetSlice.data[o + 3]! >= 16;
        let pOn = false;
        for (let k = 0; k < peerSlices.length; k++) {
          if (peerSlices[k]!.slice.data[o + 3]! >= 16) {
            pOn = true;
            if (tOn) {
              const st = perPeer[k]!;
              st.count++;
              if (x < st.x0) st.x0 = x; if (x > st.x1) st.x1 = x;
              if (y < st.y0) st.y0 = y; if (y > st.y1) st.y1 = y;
            }
          }
        }
        if (tOn && pOn) {
          ovTotal++;
          if (x < ox0) ox0 = x; if (x > ox1) ox1 = x;
          if (y < oy0) oy0 = y; if (y > oy1) oy1 = y;
          out[o] = 250; out[o + 1] = 204; out[o + 2] = 21; out[o + 3] = 255;
        } else if (tOn) {
          out[o] = 34; out[o + 1] = 211; out[o + 2] = 238; out[o + 3] = 220;
        } else if (pOn) {
          out[o] = 236; out[o + 1] = 72; out[o + 2] = 153; out[o + 3] = 160;
        }
      }
    }
    renderBuf = { width: roi.width, height: roi.height, data: out };
    overlapPixels = ovTotal;
    overlapBbox = ox1 >= ox0 ? [roi.x + ox0, roi.y + oy0, ox1 - ox0 + 1, oy1 - oy0 + 1] : null;
    overlapBbox1000 = overlapBbox ? toBbox1000(overlapBbox, cw, ch) : null;
    overlappingLayers = peers
      .map((p, k) => {
        const st = perPeer[k]!;
        if (st.count === 0) return null;
        const bbox: [number, number, number, number] = [roi.x + st.x0, roi.y + st.y0, st.x1 - st.x0 + 1, st.y1 - st.y0 + 1];
        return { lyid: p.lyid, name: p.name, overlapPixels: st.count, bbox, bbox1000: toBbox1000(bbox, cw, ch) };
      })
      .filter((x): x is LayerVisionOverlapItem => x !== null)
      .sort((a, b) => b.overlapPixels - a.overlapPixels);
    title = `${title} (青=仅目标 洋红=仅对层 黄=重叠:${ovTotal}px)`;
  }

  const headerH = 30;
  const padOut = 10;
  const scale = Math.min((maxEdge - padOut * 2) / roi.width, (maxEdge - padOut * 2 - headerH) / roi.height);
  const pw = Math.max(1, Math.round(roi.width * scale));
  const ph = Math.max(1, Math.round(roi.height * scale));
  const canvas = createCanvas(pw + padOut * 2, ph + headerH + padOut * 2);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(padOut, padOut, pw, headerH);
  ctx.fillStyle = "#f8fafc";
  ctx.font = `bold 12px ${font}`;
  ctx.fillText(title, padOut + 8, padOut + 20);
  drawChecker(ctx, padOut, padOut + headerH, pw, ph);
  putRgbaScaled(ctx, renderBuf, padOut, padOut + headerH, pw, ph);
  drawGridOverlay(ctx, padOut, padOut + headerH, pw, ph, roi, gridStep, font);

  return {
    png: canvas.toBuffer("image/png"),
    roi,
    gridStepPx: gridStep,
    opaquePixels: stats.opaquePixels,
    semiTransparentPixels: stats.semiTransparentPixels,
    enclosedHolePixels: holes.count,
    rgbQuantiles: stats.rgbQuantiles,
    ...(overlapPixels !== undefined ? { overlapPixels, overlapBbox, overlapBbox1000, overlappingLayers } : {}),
  };
}

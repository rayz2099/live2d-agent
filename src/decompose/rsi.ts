import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createCanvas, GlobalFonts, ImageData, type SKRSContext2D } from "@napi-rs/canvas";
import { assertValidRgba, rgbaBufferToPng, writeFileAtomic } from "./rgba-utils";
import type { RgbaBuffer, RsiArtifacts, RsiLayerInput, RsiMetrics, RsiReport } from "./types";

const RSI_CJK_FAMILY = "RsiCjkSans";
const CJK_FONT_PATHS = [
  "/System/Library/Fonts/PingFang.ttc",
  "/System/Library/Fonts/Hiragino Sans GB.ttc",
  "/System/Library/Fonts/STHeiti Medium.ttc",
  "/System/Library/Fonts/STHeiti Light.ttc",
  "/System/Library/Fonts/Supplemental/Songti.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
];

let cachedRsiFontFamily: string | null = null;

/** 启动时优先注册系统 CJK 字体，避免 macOS/Linux 无头 Skia 渲染中文标题与图层名时出现方框乱码。 */
function resolveRsiFontFamily(): string {
  if (cachedRsiFontFamily !== null) return cachedRsiFontFamily;
  if (GlobalFonts.has(RSI_CJK_FAMILY)) {
    cachedRsiFontFamily = `${RSI_CJK_FAMILY}, sans-serif`;
    return cachedRsiFontFamily;
  }
  for (const fontPath of CJK_FONT_PATHS) {
    if (!existsSync(fontPath)) continue;
    try {
      GlobalFonts.registerFromPath(fontPath, RSI_CJK_FAMILY);
      if (GlobalFonts.has(RSI_CJK_FAMILY)) {
        cachedRsiFontFamily = `${RSI_CJK_FAMILY}, sans-serif`;
        return cachedRsiFontFamily;
      }
    } catch {
      // 跳过系统目录中个别无法解析的字库集合，继续检查下一个标准字体路径。
    }
  }
  cachedRsiFontFamily = "sans-serif";
  return cachedRsiFontFamily;
}

/** 构造统一带 CJK 字族的 Canvas font 字符串。 */
function rsiFont(sizePx: number, bold: boolean): string {
  const family = resolveRsiFontFamily();
  return bold ? `bold ${sizePx}px ${family}` : `${sizePx}px ${family}`;
}

export interface RsiMaskFreezeCheck {
  before: RgbaBuffer;
  after: RgbaBuffer;
  editMask: Uint8Array;
}

export interface RsiRenderOptions {
  original: RgbaBuffer;
  layers: RsiLayerInput[];
  outputDir: string;
  maxRmseThreshold?: number;
  maxAlphaHaloPixels?: number;
  maskFreezeCheck?: RsiMaskFreezeCheck;
}

export interface StripPanel {
  label: string;
  rgba: RgbaBuffer;
}

const DEFAULT_MAX_RMSE = 6.0;
const CHECKER_SIZE = 16;
const HALO_LUMA_DIFF = 80;
const CONTACT_COLS = 4;

function clampVal(v: number, lo: number, hi: number): number {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

/** 判断图层是否属于默认基础合成层（排除隐藏层及变体/道具/参考层）。 */
function isBaseCompositeLayer(layer: RsiLayerInput): boolean {
  if (layer.hidden) return false;
  const role = layer.variantRole;
  return role !== "variant" && role !== "prop" && role !== "reference";
}

/** 扫描图层是否包含至少一个非透明像素，及时暴露空层以免污染绑定槽位。 */
function isLayerEmpty(rgba: RgbaBuffer): boolean {
  const data = rgba.data;
  const total = rgba.width * rgba.height;
  for (let i = 0; i < total; i++) {
    if (data[i * 4 + 3]! > 0) return false;
  }
  return true;
}

/** 将直通 Alpha 图层按画布坐标 source-over 贴合至主合图缓冲区。 */
function compositeLayerInto(dst: RgbaBuffer, layer: RsiLayerInput): void {
  const cw = dst.width;
  const ch = dst.height;
  const lw = layer.rgba.width;
  const lh = layer.rgba.height;
  const offX = Math.round(layer.left);
  const offY = Math.round(layer.top);

  const startX = Math.max(0, -offX);
  const startY = Math.max(0, -offY);
  const endX = Math.min(lw, cw - offX);
  const endY = Math.min(lh, ch - offY);
  if (startX >= endX || startY >= endY) return;

  const sd = layer.rgba.data;
  const dd = dst.data;

  for (let ly = startY; ly < endY; ly++) {
    const cy = ly + offY;
    for (let lx = startX; lx < endX; lx++) {
      const sIdx = (ly * lw + lx) * 4;
      const saByte = sd[sIdx + 3]!;
      if (saByte === 0) continue;

      const dIdx = (cy * cw + (lx + offX)) * 4;
      const sa = saByte / 255;
      const da = dd[dIdx + 3]! / 255;
      const invSa = 1 - sa;
      const outA = sa + da * invSa;
      if (outA <= 1e-6) continue;

      const dstWeight = da * invSa;
      const r = (sd[sIdx]! * sa + dd[dIdx]! * dstWeight) / outA;
      const g = (sd[sIdx + 1]! * sa + dd[dIdx + 1]! * dstWeight) / outA;
      const b = (sd[sIdx + 2]! * sa + dd[dIdx + 2]! * dstWeight) / outA;
      dd[dIdx] = Math.round(r);
      dd[dIdx + 1] = Math.round(g);
      dd[dIdx + 2] = Math.round(b);
      dd[dIdx + 3] = Math.round(outA * 255);
    }
  }
}

/** 统计单层中疑似白边/黑边杂色半透明边缘像素，尽早发现未清理的抠图光晕。 */
function countLayerAlphaHalo(rgba: RgbaBuffer): number {
  const w = rgba.width;
  const h = rgba.height;
  const d = rgba.data;
  let haloCount = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const a = d[idx + 3]!;
      if (a < 1 || a > 64) continue;

      const pxLuma = 0.299 * d[idx]! + 0.587 * d[idx + 1]! + 0.114 * d[idx + 2]!;
      let lumaSum = 0;
      let opaqueNeighbors = 0;
      const yLo = Math.max(0, y - 2);
      const yHi = Math.min(h - 1, y + 2);
      const xLo = Math.max(0, x - 2);
      const xHi = Math.min(w - 1, x + 2);

      for (let ny = yLo; ny <= yHi; ny++) {
        for (let nx = xLo; nx <= xHi; nx++) {
          if (nx === x && ny === y) continue;
          const nIdx = (ny * w + nx) * 4;
          if (d[nIdx + 3]! < 200) continue;
          lumaSum += 0.299 * d[nIdx]! + 0.587 * d[nIdx + 1]! + 0.114 * d[nIdx + 2]!;
          opaqueNeighbors++;
        }
      }
      if (opaqueNeighbors === 0) continue;
      const avgLuma = lumaSum / opaqueNeighbors;
      if (Math.abs(pxLuma - avgLuma) > HALO_LUMA_DIFF) {
        haloCount++;
      }
    }
  }
  return haloCount;
}

/** 将单像素误差映射到蓝→青→黄→红热力色带，放大细微接缝便于人眼与多模态模型检视。 */
function mapErrorToHeatRgb(amplifiedErr: number): [number, number, number] {
  const t = clampVal(amplifiedErr / 255, 0, 1);
  if (t <= 0.004) return [12, 18, 34];
  if (t < 0.33) {
    const k = t / 0.33;
    return [12, Math.round(40 + 215 * k), Math.round(120 + 135 * k)];
  }
  if (t < 0.66) {
    const k = (t - 0.33) / 0.33;
    return [Math.round(12 + 243 * k), 255, Math.round(255 * (1 - k))];
  }
  const k = (t - 0.66) / 0.34;
  return [255, Math.round(255 * (1 - k)), 0];
}

/** 对比原图与可见图层合图，同时输出量化误差指标与 5 倍放大的差分热图。 */
function compareAndBuildHeatmap(
  original: RgbaBuffer,
  composite: RgbaBuffer,
): { compositeRmse: number; maxChannelDiff: number; heatmap: RgbaBuffer } {
  const w = original.width;
  const h = original.height;
  const total = w * h;
  const od = original.data;
  const cd = composite.data;
  const heatData = new Uint8ClampedArray(total * 4);

  let sumSq = 0;
  let maxDiff = 0;

  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const oa = od[o + 3]!;
    const ca = cd[o + 3]!;
    let pxMax = 0;

    if (oa > 0 || ca > 0) {
      const da = Math.abs(ca - oa);
      pxMax = da;
      sumSq += da * da;
      const oScale = oa / 255;
      const cScale = ca / 255;
      for (let c = 0; c < 3; c++) {
        const dc = Math.abs(cd[o + c]! * cScale - od[o + c]! * oScale);
        if (dc > pxMax) pxMax = dc;
        sumSq += dc * dc;
      }
      if (pxMax > maxDiff) maxDiff = pxMax;
    }

    const rgb = mapErrorToHeatRgb(pxMax * 5);
    heatData[o] = rgb[0];
    heatData[o + 1] = rgb[1];
    heatData[o + 2] = rgb[2];
    heatData[o + 3] = 255;
  }

  const rmse = Math.sqrt(sumSq / (total * 4));
  return {
    compositeRmse: Math.round(rmse * 10000) / 10000,
    maxChannelDiff: Math.round(maxDiff * 1000) / 1000,
    heatmap: { width: w, height: h, data: heatData },
  };
}

/** 核验遮罩外冻结区域是否保持逐字节零漂移，防止局部补图或剥离污染未编辑像素。 */
function measureOutsideMaskDriftPct(check: RsiMaskFreezeCheck): number {
  assertValidRgba(check.before, "maskFreezeCheck.before");
  assertValidRgba(check.after, "maskFreezeCheck.after");
  const w = check.before.width;
  const h = check.before.height;
  if (check.after.width !== w || check.after.height !== h) {
    throw new Error("maskFreezeCheck.before 与 after 尺寸不一致");
  }
  const total = w * h;
  if (check.editMask.length !== total) {
    throw new Error(`maskFreezeCheck.editMask 长度不匹配: 期望 ${total}, 实际 ${check.editMask.length}`);
  }
  const bd = check.before.data;
  const ad = check.after.data;
  let outsideTotal = 0;
  let drifted = 0;

  for (let i = 0; i < total; i++) {
    if (check.editMask[i]! > 0) continue;
    outsideTotal++;
    const o = i * 4;
    const same =
      bd[o] === ad[o] &&
      bd[o + 1] === ad[o + 1] &&
      bd[o + 2] === ad[o + 2] &&
      bd[o + 3] === ad[o + 3];
    if (!same) drifted++;
  }
  if (outsideTotal === 0) return 0;
  return Math.round((drifted / outsideTotal) * 100 * 10000) / 10000;
}

/** 在指定区域绘制 16px 棋盘格背景，使透明边界与杂边在视觉检查中一目了然。 */
function fillCheckerRect(
  ctx: SKRSContext2D,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  colorA: string,
  colorB: string,
): void {
  ctx.fillStyle = colorA;
  ctx.fillRect(rx, ry, rw, rh);
  ctx.fillStyle = colorB;
  for (let y = 0; y < rh; y += CHECKER_SIZE) {
    const row = Math.floor(y / CHECKER_SIZE);
    const tileH = Math.min(CHECKER_SIZE, rh - y);
    for (let x = 0; x < rw; x += CHECKER_SIZE) {
      const col = Math.floor(x / CHECKER_SIZE);
      if ((row + col) % 2 === 0) continue;
      const tileW = Math.min(CHECKER_SIZE, rw - x);
      ctx.fillRect(rx + x, ry + y, tileW, tileH);
    }
  }
}

/** 将 RgbaBuffer 转换为离屏 Canvas，便于按比例绘制到对照面板与接触表。 */
function rgbaToCanvas(rgba: RgbaBuffer) {
  const c = createCanvas(rgba.width, rgba.height);
  const ctx = c.getContext("2d");
  const clamped = new Uint8ClampedArray(rgba.data);
  const imgData = new ImageData(clamped, rgba.width, rgba.height);
  ctx.putImageData(imgData, 0, 0);
  return c;
}

/** 在目标矩形内等比居中绘制图像，避免不同尺寸面板被拉伸失真。 */
function drawContained(
  ctx: SKRSContext2D,
  rgba: RgbaBuffer,
  x: number,
  y: number,
  boxW: number,
  boxH: number,
): void {
  const srcCanvas = rgbaToCanvas(rgba);
  const scale = Math.min(boxW / rgba.width, boxH / rgba.height);
  const rawW = Math.round(rgba.width * scale);
  const rawH = Math.round(rgba.height * scale);
  const drawW = Math.max(1, rawW);
  const drawH = Math.max(1, rawH);
  const drawX = x + Math.floor((boxW - drawW) / 2);
  const drawY = y + Math.floor((boxH - drawH) / 2);
  ctx.drawImage(srcCanvas, drawX, drawY, drawW, drawH);
}

/**
 * 渲染横向多面板视觉对照长图（复用给 RSI 差分条与 Phase 2 参考帧对照表），
 * 每个面板附带标题栏与 16px 棋盘格衬底。
 */
export function renderStripComparison(panels: StripPanel[]): Buffer {
  if (panels.length === 0) {
    throw new Error("renderStripComparison 至少需要 1 个面板");
  }
  for (let i = 0; i < panels.length; i++) {
    assertValidRgba(panels[i]!.rgba, `panels[${i}]`);
  }

  const first = panels[0]!.rgba;
  const panelW = clampVal(first.width, 120, 420);
  const ratio = first.height / first.width;
  const rawH = Math.round(panelW * ratio);
  const panelH = clampVal(rawH, 100, 540);
  const headerH = 28;
  const gap = 10;
  const totalW = gap + panels.length * (panelW + gap);
  const totalH = gap + headerH + panelH + gap;

  const canvas = createCanvas(totalW, totalH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, totalW, totalH);

  for (let i = 0; i < panels.length; i++) {
    const panel = panels[i]!;
    const px = gap + i * (panelW + gap);
    const py = gap;
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(px, py, panelW, headerH);
    ctx.fillStyle = "#f8fafc";
    ctx.font = rsiFont(13, true);
    ctx.fillText(panel.label, px + 8, py + 19);

    const imgY = py + headerH;
    fillCheckerRect(ctx, px, imgY, panelW, panelH, "#e2e8f0", "#cbd5e1");
    drawContained(ctx, panel.rgba, px, imgY, panelW, panelH);
  }

  return canvas.toBuffer("image/png");
}

/** 渲染明暗双 16px 棋盘格 Alpha 杂边检查图，同时暴露深色与浅色边缘光晕。 */
function renderCheckerInspection(composite: RgbaBuffer): Buffer {
  const panelW = clampVal(composite.width, 128, 512);
  const ratio = composite.height / composite.width;
  const rawH = Math.round(panelW * ratio);
  const panelH = clampVal(rawH, 128, 640);
  const headerH = 28;
  const gap = 10;
  const totalW = gap * 3 + panelW * 2;
  const totalH = gap * 2 + headerH + panelH;

  const canvas = createCanvas(totalW, totalH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, totalW, totalH);

  const specs = [
    { label: "浅色 16px 棋盘格（查暗边）", light: "#f1f5f9", dark: "#cbd5e1" },
    { label: "深色 16px 棋盘格（查白边）", light: "#334155", dark: "#1e293b" },
  ] as const;

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]!;
    const px = gap + i * (panelW + gap);
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(px, gap, panelW, headerH);
    ctx.fillStyle = "#f8fafc";
    ctx.font = rsiFont(13, true);
    ctx.fillText(spec.label, px + 8, gap + 19);

    const imgY = gap + headerH;
    fillCheckerRect(ctx, px, imgY, panelW, panelH, spec.light, spec.dark);
    drawContained(ctx, composite, px, imgY, panelW, panelH);
  }

  return canvas.toBuffer("image/png");
}

/** 构造图层接触表徽章文本，使隐藏层、表情变体与道具层在 4 列总览中一眼可辨。 */
function formatLayerBadge(layer: RsiLayerInput): string {
  const tags: string[] = [];
  if (layer.hidden) tags.push("HIDDEN");
  if (layer.variantRole && layer.variantRole !== "base") {
    tags.push(layer.variantRole.toUpperCase());
  }
  return tags.length > 0 ? `[${tags.join("/")}]` : "";
}

/** 渲染 4 列全图层接触表，逐格展示每个图层的名称、lyid、包围盒与棋盘格预览。 */
function renderContactSheet(layers: RsiLayerInput[]): Buffer {
  const tileW = 240;
  const headerH = 44;
  const imgH = 200;
  const tileH = headerH + imgH;
  const gap = 10;
  const count = Math.max(1, layers.length);
  const cols = Math.min(CONTACT_COLS, count);
  const rows = Math.ceil(count / CONTACT_COLS);
  const totalW = gap + cols * (tileW + gap);
  const totalH = gap + rows * (tileH + gap);

  const canvas = createCanvas(totalW, totalH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, totalW, totalH);

  if (layers.length === 0) {
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(gap, gap, tileW, tileH);
    ctx.fillStyle = "#94a3b8";
    ctx.font = rsiFont(13, true);
    ctx.fillText("No layers", gap + 12, gap + 28);
    return canvas.toBuffer("image/png");
  }

  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i]!;
    const col = i % CONTACT_COLS;
    const row = Math.floor(i / CONTACT_COLS);
    const tx = gap + col * (tileW + gap);
    const ty = gap + row * (tileH + gap);

    const badge = formatLayerBadge(layer);
    const headerBg = layer.hidden ? "#334155" : "#1e293b";
    ctx.fillStyle = headerBg;
    ctx.fillRect(tx, ty, tileW, headerH);

    ctx.fillStyle = "#f8fafc";
    ctx.font = rsiFont(12, true);
    const title = layer.name.length > 22 ? `${layer.name.slice(0, 21)}…` : layer.name;
    ctx.fillText(title, tx + 8, ty + 16);

    ctx.fillStyle = badge ? "#fbbf24" : "#94a3b8";
    ctx.font = rsiFont(11, false);
    const dims = `${layer.rgba.width}x${layer.rgba.height}`;
    const sub = badge ? `lyid:${layer.lyid} · ${dims} ${badge}` : `lyid:${layer.lyid} · ${dims}`;
    ctx.fillText(sub, tx + 8, ty + 34);

    const imgY = ty + headerH;
    fillCheckerRect(ctx, tx, imgY, tileW, imgH, "#e2e8f0", "#cbd5e1");
    drawContained(ctx, layer.rgba, tx, imgY, tileW, imgH);
  }

  return canvas.toBuffer("image/png");
}

/**
 * 确定性 RSI 视觉自检与量化门禁引擎：
 * 原子产出 4 张审视工件（合图、原图/合图/5x差分热图条、明暗棋盘格、4列接触表），
 * 并输出 RMSE、遮罩冻结漂移率、透明杂边像素数与空层清单驱动拆图迭代闭环。
 */
export async function renderRsiArtifacts(opts: RsiRenderOptions): Promise<RsiReport> {
  assertValidRgba(opts.original, "original");
  const outDir = opts.outputDir.trim();
  if (!outDir) {
    throw new Error("RSI 工件输出目录 outputDir 不能为空");
  }
  const maxRmse = opts.maxRmseThreshold ?? DEFAULT_MAX_RMSE;
  if (!Number.isFinite(maxRmse) || maxRmse < 0) {
    throw new Error(`maxRmseThreshold 必须为非负有限数（当前 ${maxRmse}）`);
  }

  for (let i = 0; i < opts.layers.length; i++) {
    assertValidRgba(opts.layers[i]!.rgba, `layers[${i}]`);
  }

  const w = opts.original.width;
  const h = opts.original.height;
  const composite: RgbaBuffer = {
    width: w,
    height: h,
    data: new Uint8ClampedArray(w * h * 4),
  };

  const emptyLayerLyids: number[] = [];
  let visibleLayerCount = 0;
  let baseLayerCount = 0;
  let alphaHaloPixels = 0;
  let worstHaloLayer: { lyid: number; name: string; halo: number } | null = null;

  for (const layer of opts.layers) {
    if (isLayerEmpty(layer.rgba)) {
      emptyLayerLyids.push(layer.lyid);
    }
    if (!layer.hidden) {
      visibleLayerCount++;
    }
    if (isBaseCompositeLayer(layer)) {
      baseLayerCount++;
      compositeLayerInto(composite, layer);
      const layerHalo = countLayerAlphaHalo(layer.rgba);
      alphaHaloPixels += layerHalo;
      if (!worstHaloLayer || layerHalo > worstHaloLayer.halo) {
        worstHaloLayer = { lyid: layer.lyid, name: layer.name, halo: layerHalo };
      }
    }
  }

  const cmp = compareAndBuildHeatmap(opts.original, composite);
  const outsideMaskDriftPct = opts.maskFreezeCheck
    ? measureOutsideMaskDriftPct(opts.maskFreezeCheck)
    : 0;

  // 多层精细拆图总周长随基础层数自然增长，总阈值按层数温和放大，同时保留单层峰值门禁防脏层混入。
  const baseBudget = Math.max(64, Math.round(w * h * 0.002));
  const scaledLimit = Math.round(baseBudget * Math.min(4.0, 1 + Math.max(0, baseLayerCount - 8) * 0.08));
  const maxHalo = opts.maxAlphaHaloPixels ?? scaledLimit;
  const issues: string[] = [];

  if (opts.layers.length === 0) {
    issues.push("拆层清单为空，未包含任何图层");
  }
  if (visibleLayerCount === 0) {
    issues.push("没有可见图层参与基础合成还原");
  }
  if (cmp.compositeRmse > maxRmse) {
    issues.push(`合成还原 RMSE=${cmp.compositeRmse.toFixed(2)} 超过门禁阈值 ${maxRmse}`);
  }
  if (outsideMaskDriftPct > 0) {
    issues.push(`遮罩外冻结区域存在像素漂移 (${outsideMaskDriftPct.toFixed(4)}%)`);
  }
  if (emptyLayerLyids.length > 0) {
    const idsText = emptyLayerLyids.join(", ");
    issues.push(`检测到 ${emptyLayerLyids.length} 个空像素图层 (lyid: ${idsText})`);
  }
  if (alphaHaloPixels > maxHalo) {
    issues.push(`检测到 ${alphaHaloPixels} 个疑似透明杂边像素（阈值 ${maxHalo}）`);
  } else if (
    opts.maxAlphaHaloPixels === undefined &&
    baseLayerCount > 8 &&
    worstHaloLayer &&
    worstHaloLayer.halo > baseBudget
  ) {
    issues.push(
      `图层 #${worstHaloLayer.lyid}「${worstHaloLayer.name}」疑似透明杂边像素 ${worstHaloLayer.halo} 超过单层阈值 ${baseBudget}`,
    );
  }

  await mkdir(outDir, { recursive: true });
  const compositePath = join(outDir, "composite.png");
  const diffPath = join(outDir, "diff.png");
  const checkerPath = join(outDir, "checker.png");
  const contactPath = join(outDir, "contact.png");

  const compPng = rgbaBufferToPng(composite);
  const diffPng = renderStripComparison([
    { label: "原图", rgba: opts.original },
    { label: "合成还原", rgba: composite },
    { label: "5x差分热图", rgba: cmp.heatmap },
  ]);
  const checkerPng = renderCheckerInspection(composite);
  const contactPng = renderContactSheet(opts.layers);

  await Promise.all([
    writeFileAtomic(compositePath, compPng),
    writeFileAtomic(diffPath, diffPng),
    writeFileAtomic(checkerPath, checkerPng),
    writeFileAtomic(contactPath, contactPng),
  ]);

  const metrics: RsiMetrics = {
    compositeRmse: cmp.compositeRmse,
    maxChannelDiff: cmp.maxChannelDiff,
    outsideMaskDriftPct,
    alphaHaloPixels,
    emptyLayerLyids,
    layerCount: opts.layers.length,
    visibleLayerCount,
  };
  const artifacts: RsiArtifacts = {
    compositePath,
    diffPath,
    checkerPath,
    contactPath,
  };
  return { passed: issues.length === 0, issues, metrics, artifacts };
}

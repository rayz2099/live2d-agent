import { createCanvas, GlobalFonts, ImageData, type Canvas } from "@napi-rs/canvas";
import { existsSync } from "node:fs";
import type { RgbaBuffer } from "./types";

export interface StressPanelData {
  title: string;
  subtitle: string;
  rgba: RgbaBuffer;
  slitMask: Uint8Array;
  failed: boolean;
}

const RSI_CJK_FAMILY = "RsiCjkSans";
const CJK_FONT_PATHS = [
  "/System/Library/Fonts/PingFang.ttc",
  "/System/Library/Fonts/Hiragino Sans GB.ttc",
  "/System/Library/Fonts/STHeiti Medium.ttc",
  "/System/Library/Fonts/Supplemental/Songti.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
];
export const CHECKER_SIZE = 16;
export const DEFAULT_MAX_SEAM_SLIT_PX = 8;
let cachedFontFamily: string | null = null;

/** 复用 src/decompose/rsi.ts 的 RsiCjkSans 全局字体注册，确保压测面板中文标题正常渲染。 */
export function resolveStressFontFamily(): string {
  if (cachedFontFamily !== null) return cachedFontFamily;
  if (!GlobalFonts.has(RSI_CJK_FAMILY)) {
    for (const fp of CJK_FONT_PATHS) {
      if (!existsSync(fp)) continue;
      try {
        GlobalFonts.registerFromPath(fp, RSI_CJK_FAMILY);
        if (GlobalFonts.has(RSI_CJK_FAMILY)) break;
      } catch {
        // 跳过无法解析的系统字体集合，继续尝试下一个标准 CJK 路径。
      }
    }
  }
  cachedFontFamily = GlobalFonts.has(RSI_CJK_FAMILY) ? `${RSI_CJK_FAMILY}, sans-serif` : "sans-serif";
  return cachedFontFamily;
}

export const stressFont = (sizePx: number, bold: boolean): string =>
  bold ? `bold ${sizePx}px ${resolveStressFontFamily()}` : `${sizePx}px ${resolveStressFontFamily()}`;

export const rgbLuma = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b;


export function rgbaToOffscreenCanvas(rgba: RgbaBuffer): Canvas {
  const c = createCanvas(rgba.width, rgba.height);
  const ctx = c.getContext("2d");
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba.data), rgba.width, rgba.height), 0, 0);
  return c;
}

export function renderFourPanelGrid(panels: StressPanelData[]): Buffer {
  const first = panels[0]!.rgba;
  const panelW = Math.max(280, Math.min(420, first.width));
  const panelH = Math.max(220, Math.min(440, Math.round(panelW * (first.height / first.width))));
  const headerH = 44, gap = 12;
  const totalW = gap * 3 + panelW * 2, totalH = gap * 3 + (headerH + panelH) * 2;
  const canvas = createCanvas(totalW, totalH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, totalW, totalH);

  for (let i = 0; i < panels.length; i++) {
    const p = panels[i]!;
    const px = gap + (i % 2) * (panelW + gap), py = gap + Math.floor(i / 2) * (headerH + panelH + gap);
    ctx.fillStyle = p.failed ? "#7f1d1d" : "#1e293b";
    ctx.fillRect(px, py, panelW, headerH);
    ctx.fillStyle = "#f8fafc"; ctx.font = stressFont(14, true); ctx.fillText(p.title, px + 10, py + 19);
    ctx.fillStyle = p.failed ? "#fecaca" : "#94a3b8"; ctx.font = stressFont(11, false); ctx.fillText(p.subtitle, px + 10, py + 36);

    const imgY = py + headerH;
    ctx.fillStyle = "#e2e8f0"; ctx.fillRect(px, imgY, panelW, panelH);
    ctx.fillStyle = "#cbd5e1";
    for (let y = 0; y < panelH; y += CHECKER_SIZE) {
      const row = Math.floor(y / CHECKER_SIZE), th = Math.min(CHECKER_SIZE, panelH - y);
      for (let x = 0; x < panelW; x += CHECKER_SIZE) {
        if ((row + Math.floor(x / CHECKER_SIZE)) % 2 === 0) continue;
        ctx.fillRect(px + x, imgY + y, Math.min(CHECKER_SIZE, panelW - x), th);
      }
    }

    const overlay = new Uint8ClampedArray(p.rgba.data);
    for (let k = 0; k < p.slitMask.length; k++) {
      const m = p.slitMask[k]!;
      if (!m) continue;
      const o = k * 4;
      if (m === 2) {
        // 开放外轮廓缺角使用琥珀色高亮，与封闭夹心缝的品红高亮区分。
        overlay[o] = 245; overlay[o + 1] = 158; overlay[o + 2] = 11; overlay[o + 3] = 230;
      } else {
        overlay[o] = 255; overlay[o + 1] = 32; overlay[o + 2] = 110; overlay[o + 3] = 220;
      }
    }
    const panelCanvas = rgbaToOffscreenCanvas({ width: p.rgba.width, height: p.rgba.height, data: overlay });
    const scale = Math.min(panelW / p.rgba.width, panelH / p.rgba.height);
    const dw = Math.max(1, Math.round(p.rgba.width * scale));
    const dh = Math.max(1, Math.round(p.rgba.height * scale));
    ctx.drawImage(panelCanvas, px + Math.floor((panelW - dw) / 2), imgY + Math.floor((panelH - dh) / 2), dw, dh);
  }
  return canvas.toBuffer("image/png");
}

/**
 * 绑定前 4 面板极端姿态压力测试门禁（Pose-Stress RSI）：
 * 模拟「头部歪转 +20°」「双臂差动压测（高举+105°/袖口差动摆臂）」「下身迈步/下蹲压测」「表情与道具切换」，
 * 量化检出颈部/肩袖/髋部撕裂透明缝、袖口内部空洞、暴露暗切边与 head_base 表情重影，并原子落盘 pose-stress.png。
 */


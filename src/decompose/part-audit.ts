import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createCanvas, GlobalFonts, ImageData, type SKRSContext2D } from "@napi-rs/canvas";
import { assertValidRgba, writeFileAtomic } from "./rgba-utils";
import type { RgbaBuffer, RsiLayerInput } from "./types";

/** 单个可动结构/关节部件的独立完整性审计结果。 */
export interface JointPartAuditItem {
  lyid: number;
  name: string;
  width: number;
  height: number;
  flatPatchRatio: number;
  razorEdgePx: number;
  openNotchDepthPx: number;
  interiorSeamBarPx: number;
  issues: string[];
}

/** 1:1 独立关节部件审计入参（传入 canvas 可豁免触碰画幅四边的自然裁切边）。 */
export interface JointsAuditOptions {
  layers: RsiLayerInput[];
  outputDir: string;
  canvas?: { width: number; height: number };
}

/** 1:1 独立关节部件完整性审计报告与落盘审视图路径。 */
export interface JointsAuditReport {
  passed: boolean;
  issues: string[];
  parts: JointPartAuditItem[];
  artifactPath: string;
}

/** 封闭外轮廓中检出的锐利内凹 V 型缺角几何描述。 */
export interface ContourNotchHit {
  depthPx: number;
  chordPx: number;
  p0: { x: number; y: number };
  p1: { x: number; y: number };
  apex: { x: number; y: number };
}

export interface ContourNotchScanOptions {
  minDepthPx?: number;
  minDepthRatio?: number;
  minArcRatio?: number;
  maxArcRatio?: number;
  minApexDot?: number;
  maxChordPx?: number;
  maxArcPx?: number;
  roi?: { x0: number; y0: number; x1: number; y1: number };
  ignoreBottomCenterSplit?: boolean;
  ignoreTopNeckCollarJunction?: boolean;
  ignoreHeadEarJunction?: boolean;
  imgWidth?: number;
  imgHeight?: number;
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

const INCLUDE_JOINT_RE =
  /sleeve|cuff|arm|hand|paw|wing|torso|chest|shirt|lower_?body|belly|hip|pelvis|leg|thigh|calf|foot|(?:^|[\s_-])tail(?:$|[\s_-])|head_?base|\bhead\b|backpack|bag|ribbon|bow|neckerchief|scarf|collar|袖|臂|手|爪|躯干|身体|上衣|下身|下半身|腿|脚|尾|头底|头部底图|头部|背包|书包|丝带|蝴蝶结|领巾|围巾/;
const EXCLUDE_SPRITE_RE =
  /(?:^|[_-])(eye|pupil|iris|lash|brow|mouth|lip|nose|snout|cheek|blush|shadow|highlight|hair|hat|headwear|ref|reference|guide|residual|details?|sparkle|glow|particle|floating_?feather)(?:$|[_-])|眼|瞳|睫|眉|嘴|唇|鼻|腮|红晕|阴影|高光|发|帽|参考|原图|残差|细节|光效|散光|浮羽/;
const WING_NOTCH_SKIP_RE = /(?:^|[\s_-])wings?(?:$|[\s_-])|back_wings|羽翼|蝶翼|翅膀|左翼|右翼/i;
const FORK_ALLOWED_RE = /lower_?body|ribbon|bow|tail|neckerchief|scarf|foot|paw|claw|toe|hand|skirt|dress|下身|下半身|丝带|蝴蝶结|尾|领巾|围巾|腿足|脚|爪|足|手|裙|衣裙/;
const HELD_PROP_COUPLED_RE =
  /(?:\b(?:book|staff|wand|sword|weapon|shield|fan|umbrella|instrument)\b|托书|书本|持杖|魔杖|手杖|长杖|法杖|权杖|持剑|长剑|佩剑|持刀|持弓|持盾|武器|盾牌|持伞|纸伞|雨伞|持扇|折扇|乐器)/i;
const BAG_EXCLUDE_RE = /书包|背包|backpack|bag/i;
const TORSO_NECK_RE = /torso|chest|shirt|躯干|身体|上衣/;
const HEAD_EAR_RE = /head_?base|\bhead\b|头底|头部底图|头部/;
const LIMB_SEAM_RE = /foot|leg|thigh|calf|shin|arm|hand|paw|wing|tail|neck|腿|脚|足|爪|臂|翼|翅|尾|颈/i;
const LEG_SEAM_RE = /foot|leg|thigh|calf|shin|腿|脚|足/i;
const HORIZ_LIMB_RE = /wing|arm|tail|sleeve|翼|翅|臂|尾|袖/i;
const CLOTH_TORSO_RE = /sweater|shirt|torso|chest|coat|dress|skirt|毛衣|上衣|躯干|胸|裙/i;
const HEAD_SEAM_RE = /head_?base|\bhead\b|头部|头底/i;
const PATCH_LINER_RE = /(?:羽衬|内衬|衬层|补丁|垫片|搭接|patch|liner|filler|backing|underlay)/i;

const CHECKER_SIZE = 16;
const TILE_W = 360;
const TILE_IMG_H = 320;
const TILE_HEADER_H = 48;
const TILE_MARGIN = 16;
const SHEET_GAP = 14;
const MIN_RAZOR_RUN_PX = 32;
const FLAT_STD_CUTOFF = 0.35;
const FLAT_RATIO_LIMIT = 0.04;
const GRAIN_STD_MIN = 0.45;
const SOBEL_OUTLINE_CUTOFF = 55;
const NOTCH_DEPTH_LIMIT = 10;

const DIRS_8: ReadonlyArray<readonly [number, number]> = [
  [0, -1],
  [1, -1],
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
];

let cachedAuditFont: string | null = null;

/** 注册系统 CJK 字体族，保证 joints-audit.png 中文图层名无方框乱码。 */
function resolveAuditFontFamily(): string {
  if (cachedAuditFont !== null) return cachedAuditFont;
  if (!GlobalFonts.has(RSI_CJK_FAMILY)) {
    for (const fp of CJK_FONT_PATHS) {
      if (!existsSync(fp)) continue;
      try {
        GlobalFonts.registerFromPath(fp, RSI_CJK_FAMILY);
        if (GlobalFonts.has(RSI_CJK_FAMILY)) break;
      } catch {
        // 跳过无法加载的字库文件，继续探测后续路径。
      }
    }
  }
  cachedAuditFont = GlobalFonts.has(RSI_CJK_FAMILY) ? `${RSI_CJK_FAMILY}, sans-serif` : "sans-serif";
  return cachedAuditFont;
}

function auditFont(sizePx: number, bold: boolean): string {
  const family = resolveAuditFontFamily();
  return bold ? `bold ${sizePx}px ${family}` : `${sizePx}px ${family}`;
}

/** 筛选需独立 1:1 审计的可动结构/关节层，跳过隐藏层、变体及眼眉嘴阴影等小精灵。 */
export function isAuditableJointLayer(layer: RsiLayerInput): boolean {
  if (layer.hidden) return false;
  const role = layer.variantRole;
  if (role === "variant" || role === "prop" || role === "reference") return false;
  const tok = layer.name.toLowerCase();
  if (EXCLUDE_SPRITE_RE.test(tok)) return false;
  return INCLUDE_JOINT_RE.test(tok);
}

/** 裁剪掉图层四周全透明留白并保留原画偏移，供画布外沿自然截断边豁免计算。 */
function tightCropRgba(rgba: RgbaBuffer): { rgba: RgbaBuffer; offsetX: number; offsetY: number } | null {
  const { width: w, height: h, data } = rgba;
  let minX = w, minY = h, maxX = -1, maxY = -1, opaque = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3]! < 8) continue;
      opaque++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY || opaque < 32) return null;
  const tw = maxX - minX + 1;
  const th = maxY - minY + 1;
  if (tw < 6 || th < 6) return null;
  const out = new Uint8ClampedArray(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const srcOff = ((minY + y) * w + minX) * 4;
    const dstOff = y * tw * 4;
    out.set(data.subarray(srcOff, srcOff + tw * 4), dstOff);
  }
  return { rgba: { width: tw, height: th, data: out }, offsetX: minX, offsetY: minY };
}

/**
 * 统计颗粒肌理部件内部出现大面积零方差平坦几何补丁（flatPatchRatio）的占比：
 * 仅当同部件非平坦区域存在手绘/肌理颗粒（grainStd >= 0.45）时才认定平坦块为疑似作弊补丁，
 * 避免误伤本来就是纯平涂赛璐璐画风的图层。
 */
function measureFlatPatchStats(rgba: RgbaBuffer): { flatPatchRatio: number; restGrainStd: number } {
  const { width: w, height: h, data } = rgba;
  const total = w * h;
  const luma = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    luma[i] = 0.299 * data[o]! + 0.587 * data[o + 1]! + 0.114 * data[o + 2]!;
  }

  const isInterior = new Uint8Array(total);
  const isFlat = new Uint8Array(total);
  let interiorCount = 0;

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      let allOpaque = true;
      let sumR = 0, sumG = 0, sumB = 0;
      let sqR = 0, sqG = 0, sqB = 0;
      for (let dy = -1; dy <= 1 && allOpaque; dy++) {
        const ro = (y + dy) * w;
        for (let dx = -1; dx <= 1; dx++) {
          const no = (ro + x + dx) * 4;
          if (data[no + 3]! < 240) {
            allOpaque = false;
            break;
          }
          const r = data[no]!, g = data[no + 1]!, b = data[no + 2]!;
          sumR += r; sumG += g; sumB += b;
          sqR += r * r; sqG += g * g; sqB += b * b;
        }
      }
      if (!allOpaque) continue;
      isInterior[idx] = 1;
      interiorCount++;
      // 8-bit 逆光纯白高光（RGB 饱和至 >=250）天然零方差，豁免不计入平坦作弊补丁，仍严格拦截灰肤/纯色平涂矩形。
      const co = idx * 4;
      const isBlownHighlight = data[co]! >= 250 && data[co + 1]! >= 250 && data[co + 2]! >= 250;
      const mR = sumR / 9, mG = sumG / 9, mB = sumB / 9;
      const vR = Math.max(0, sqR / 9 - mR * mR);
      const vG = Math.max(0, sqG / 9 - mG * mG);
      const vB = Math.max(0, sqB / 9 - mB * mB);
      if (!isBlownHighlight && Math.sqrt((vR + vG + vB) / 3) < FLAT_STD_CUTOFF) {
        isFlat[idx] = 1;
      }
    }
  }

  if (interiorCount < 64) return { flatPatchRatio: 0, restGrainStd: 0 };

  const minBlockPx = Math.max(24, Math.round(interiorCount * 0.02));
  const visited = new Uint8Array(total);
  const inLargeFlat = new Uint8Array(total);
  const q = new Int32Array(total);
  let largeFlatPx = 0;

  for (let i = 0; i < total; i++) {
    if (!isFlat[i] || visited[i]) continue;
    let head = 0, tail = 0;
    q[tail++] = i;
    visited[i] = 1;
    while (head < tail) {
      const cur = q[head++]!;
      const cx = cur % w;
      const cy = Math.floor(cur / w);
      const nbs = [
        cx > 0 ? cur - 1 : -1,
        cx + 1 < w ? cur + 1 : -1,
        cy > 0 ? cur - w : -1,
        cy + 1 < h ? cur + w : -1,
      ];
      for (const nb of nbs) {
        if (nb >= 0 && isFlat[nb] && !visited[nb]) {
          visited[nb] = 1;
          q[tail++] = nb;
        }
      }
    }
    if (tail >= minBlockPx) {
      largeFlatPx += tail;
      for (let k = 0; k < tail; k++) inLargeFlat[q[k]!] = 1;
    }
  }

  let resSum = 0, resSq = 0, restCnt = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (!isInterior[idx] || inLargeFlat[idx]) continue;
      const l00 = luma[(y - 1) * w + x - 1]!, l01 = luma[(y - 1) * w + x]!, l02 = luma[(y - 1) * w + x + 1]!;
      const l10 = luma[idx - 1]!, l11 = luma[idx]!, l12 = luma[idx + 1]!;
      const l20 = luma[(y + 1) * w + x - 1]!, l21 = luma[(y + 1) * w + x]!, l22 = luma[(y + 1) * w + x + 1]!;
      const gx = -l00 + l02 - 2 * l10 + 2 * l12 - l20 + l22;
      const gy = -l00 - 2 * l01 - l02 + l20 + 2 * l21 + l22;
      if (Math.hypot(gx, gy) / 4 > SOBEL_OUTLINE_CUTOFF) continue;
      const mean3 = (l00 + l01 + l02 + l10 + l11 + l12 + l20 + l21 + l22) / 9;
      const res = l11 - mean3;
      resSum += res;
      resSq += res * res;
      restCnt++;
    }
  }

  const flatPatchRatio = Math.round((largeFlatPx / interiorCount) * 10000) / 10000;
  if (restCnt < 32) return { flatPatchRatio, restGrainStd: 0 };
  const meanRes = resSum / restCnt;
  const restGrainStd = Math.sqrt(Math.max(0, resSq / restCnt - meanRes * meanRes));
  return { flatPatchRatio, restGrainStd: Math.round(restGrainStd * 1000) / 1000 };
}

/** 扫描四向 Alpha 硬边界，捕捉 >= 32px 无抗锯齿羽化的刀切直边；按逐像素画布坐标豁免原画四边自然截断。 */
function measureRazorEdgePx(
  rgba: RgbaBuffer,
  canvasBounds?: { x0: number; y0: number; cw: number; ch: number },
): number {
  const { width: w, height: h, data } = rgba;
  const alphaAt = (x: number, y: number): number => {
    if (x < 0 || x >= w || y < 0 || y >= h) return 0;
    return data[(y * w + x) * 4 + 3]!;
  };
  const onCanvasEdge = (x: number, y: number, dx: number, dy: number): boolean => {
    if (!canvasBounds) return false;
    const cx = canvasBounds.x0 + x;
    const cy = canvasBounds.y0 + y;
    if (dy === -1 && cy <= 1) return true;
    if (dy === 1 && cy >= canvasBounds.ch - 2) return true;
    if (dx === -1 && cx <= 1) return true;
    if (dx === 1 && cx >= canvasBounds.cw - 2) return true;
    return false;
  };
  let razorTotal = 0;

  for (const dy of [-1, 1] as const) {
    for (let y = 0; y < h; y++) {
      let run = 0;
      for (let x = 0; x < w; x++) {
        if (alphaAt(x, y) >= 240 && alphaAt(x, y + dy) === 0 && !onCanvasEdge(x, y, 0, dy)) {
          run++;
        } else {
          if (run >= MIN_RAZOR_RUN_PX) razorTotal += run;
          run = 0;
        }
      }
      if (run >= MIN_RAZOR_RUN_PX) razorTotal += run;
    }
  }

  for (const dx of [-1, 1] as const) {
    for (let x = 0; x < w; x++) {
      let run = 0;
      for (let y = 0; y < h; y++) {
        if (alphaAt(x, y) >= 240 && alphaAt(x + dx, y) === 0 && !onCanvasEdge(x, y, dx, 0)) {
          run++;
        } else {
          if (run >= MIN_RAZOR_RUN_PX) razorTotal += run;
          run = 0;
        }
      }
      if (run >= MIN_RAZOR_RUN_PX) razorTotal += run;
    }
  }

  return razorTotal;
}

/** 按 Moore 邻域追踪最大连通前景块的有序封闭外轮廓，供独立部件审计与姿态压测共享。 */
export function traceLargestOuterContour(rgba: RgbaBuffer): Array<{ x: number; y: number }> {
  const { width: w, height: h, data } = rgba;
  const total = w * h;
  const fg = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (data[i * 4 + 3]! >= 128) fg[i] = 1;
  }

  const visited = new Uint8Array(total);
  const q = new Int32Array(total);
  let bestPixels: Int32Array | null = null;
  let bestCount = 0;

  for (let i = 0; i < total; i++) {
    if (!fg[i] || visited[i]) continue;
    let head = 0, tail = 0;
    q[tail++] = i;
    visited[i] = 1;
    while (head < tail) {
      const cur = q[head++]!;
      const cx = cur % w;
      const cy = Math.floor(cur / w);
      const nbs = [
        cx > 0 ? cur - 1 : -1,
        cx + 1 < w ? cur + 1 : -1,
        cy > 0 ? cur - w : -1,
        cy + 1 < h ? cur + w : -1,
      ];
      for (const nb of nbs) {
        if (nb >= 0 && fg[nb] && !visited[nb]) {
          visited[nb] = 1;
          q[tail++] = nb;
        }
      }
    }
    if (tail > bestCount) {
      bestCount = tail;
      bestPixels = q.slice(0, tail);
    }
  }

  if (!bestPixels || bestCount < 32) return [];
  const comp = new Uint8Array(total);
  let startIdx = bestPixels[0]!;
  for (let k = 0; k < bestCount; k++) {
    const idx = bestPixels[k]!;
    comp[idx] = 1;
    if (idx < startIdx) startIdx = idx;
  }

  const sx = startIdx % w;
  const sy = Math.floor(startIdx / w);
  const isIn = (x: number, y: number): boolean => x >= 0 && x < w && y >= 0 && y < h && comp[y * w + x] === 1;

  const contour: Array<{ x: number; y: number }> = [{ x: sx, y: sy }];
  let cx = sx, cy = sy;
  let bx = sx - 1, by = sy;
  const initBx = bx, initBy = by;
  const maxSteps = Math.min(total * 2, 32000);

  for (let step = 0; step < maxSteps; step++) {
    const dxB = bx - cx;
    const dyB = by - cy;
    let bDir = 0;
    for (let d = 0; d < 8; d++) {
      if (DIRS_8[d]![0] === dxB && DIRS_8[d]![1] === dyB) {
        bDir = d;
        break;
      }
    }
    let foundDir = -1;
    for (let s = 1; s <= 8; s++) {
      const dir = (bDir + s) % 8;
      const nx = cx + DIRS_8[dir]![0];
      const ny = cy + DIRS_8[dir]![1];
      if (isIn(nx, ny)) {
        foundDir = dir;
        break;
      }
    }
    if (foundDir < 0) break;
    const prevDir = (foundDir + 7) % 8;
    const nbx = cx + DIRS_8[prevDir]![0];
    const nby = cy + DIRS_8[prevDir]![1];
    const nx = cx + DIRS_8[foundDir]![0];
    const ny = cy + DIRS_8[foundDir]![1];
    if (nx === sx && ny === sy && nbx === initBx && nby === initBy) break;
    contour.push({ x: nx, y: ny });
    cx = nx; cy = ny;
    bx = nbx; by = nby;
  }

  return contour;
}

/**
 * 沿有序封闭轮廓扫描尖锐内凹 V 型缺角（弦跨越透明区且深度/弦长与弧长/弦长满足三角形缺角特征）。
 */
export function scanContourVNotches(
  rgba: RgbaBuffer,
  contour: Array<{ x: number; y: number }>,
  opts?: ContourNotchScanOptions,
): ContourNotchHit[] {
  if (contour.length < 16) return [];
  const minDepth = opts?.minDepthPx ?? NOTCH_DEPTH_LIMIT;
  const minDepthRatio = opts?.minDepthRatio ?? 0.32;
  const minArcRatio = opts?.minArcRatio ?? 1.18;
  const maxArcRatio = opts?.maxArcRatio ?? 2.45;
  const minApexDot = opts?.minApexDot ?? -0.42;
  const roi = opts?.roi;

  const stride = contour.length > 360 ? Math.max(1, Math.floor(contour.length / 320)) : 1;
  const pts: Array<{ x: number; y: number }> = [];
  const cumArc: number[] = [];
  let acc = 0;
  for (let k = 0; k < contour.length; k++) {
    const p = contour[k]!;
    if (k > 0) {
      const prev = contour[k - 1]!;
      acc += Math.hypot(p.x - prev.x, p.y - prev.y);
    }
    if (k % stride === 0) {
      pts.push(p);
      cumArc.push(acc);
    }
  }
  const m = pts.length;
  if (m < 8) return [];
  const lastRaw = contour[contour.length - 1]!;
  const firstRaw = contour[0]!;
  const totalPerim = acc + Math.hypot(firstRaw.x - lastRaw.x, firstRaw.y - lastRaw.y);
  const maxArc = Math.min(opts?.maxArcPx ?? 280, totalPerim * 0.42);
  const maxChord = opts?.maxChordPx ?? Infinity;
  const imgW = opts?.imgWidth ?? rgba.width;
  const imgH = opts?.imgHeight ?? rgba.height;
  const inRoi = (p: { x: number; y: number }): boolean =>
    !roi || (p.x >= roi.x0 && p.x <= roi.x1 && p.y >= roi.y0 && p.y <= roi.y1);

  const hits: ContourNotchHit[] = [];
  const maxWin = Math.floor(m * 0.42);

  for (let i = 0; i < m; i++) {
    const p0 = pts[i]!;
    if (!inRoi(p0)) continue;
    for (let win = 2; win <= maxWin; win++) {
      const jRaw = i + win;
      const j = jRaw % m;
      const p1 = pts[j]!;
      if (!inRoi(p1)) continue;

      const arc = jRaw < m ? cumArc[j]! - cumArc[i]! : totalPerim - cumArc[i]! + cumArc[j]!;
      if (arc < 14 || arc > maxArc) continue;
      const chord = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      if (chord < 8 || chord > maxChord) continue;
      const arcRatio = arc / chord;
      if (arcRatio < minArcRatio || arcRatio > maxArcRatio) continue;

      // 确认弦中段穿行透明区域，保证检测到的是向内凹陷而非外凸圆角。
      let emptySamples = 0;
      for (const t of [0.25, 0.4, 0.5, 0.6, 0.75]) {
        const sx = Math.round(p0.x + (p1.x - p0.x) * t);
        const sy = Math.round(p0.y + (p1.y - p0.y) * t);
        if (sx < 0 || sx >= rgba.width || sy < 0 || sy >= rgba.height || rgba.data[(sy * rgba.width + sx) * 4 + 3]! < 64) {
          emptySamples++;
        }
      }
      if (emptySamples < 3) continue;

      const ux = (p1.x - p0.x) / chord;
      const uy = (p1.y - p0.y) / chord;
      let maxD = 0;
      let apex = p0;
      for (let s = 1; s < win; s++) {
        const pt = pts[(i + s) % m]!;
        const dx = pt.x - p0.x;
        const dy = pt.y - p0.y;
        const d = Math.abs(dx * uy - dy * ux);
        if (d > maxD) {
          maxD = d;
          apex = pt;
        }
      }
      if (maxD < minDepth || maxD / chord < minDepthRatio || !inRoi(apex)) continue;

      const l0 = Math.hypot(p0.x - apex.x, p0.y - apex.y);
      const l1 = Math.hypot(p1.x - apex.x, p1.y - apex.y);
      if (l0 < 4 || l1 < 4) continue;
      const dot = ((p0.x - apex.x) * (p1.x - apex.x) + (p0.y - apex.y) * (p1.y - apex.y)) / (l0 * l1);
      if (dot < minApexDot) continue;

      if (
        opts?.ignoreBottomCenterSplit &&
        p0.y > imgH * 0.55 &&
        p1.y > imgH * 0.55 &&
        apex.y > imgH * 0.45 &&
        Math.abs(apex.x - imgW / 2) < imgW * 0.28
      ) {
        continue;
      }

      if (
        opts?.ignoreTopNeckCollarJunction &&
        apex.y < imgH * 0.28 &&
        apex.x > imgW * 0.18 &&
        apex.x < imgW * 0.82
      ) {
        continue;
      }

      if (
        opts?.ignoreHeadEarJunction &&
        apex.y < imgH * 0.52 &&
        (apex.x < imgW * 0.25 || apex.x > imgW * 0.75)
      ) {
        continue;
      }

      hits.push({
        depthPx: Math.round(maxD * 10) / 10,
        chordPx: Math.round(chord * 10) / 10,
        p0,
        p1,
        apex,
      });
    }
  }

  hits.sort((a, b) => b.depthPx - a.depthPx);
  return hits;
}

function drawCheckerTile(ctx: SKRSContext2D, x: number, y: number, w: number, h: number): void {
  ctx.fillStyle = "#e2e8f0";
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = "#cbd5e1";
  for (let yy = 0; yy < h; yy += CHECKER_SIZE) {
    const row = Math.floor(yy / CHECKER_SIZE);
    const th = Math.min(CHECKER_SIZE, h - yy);
    for (let xx = 0; xx < w; xx += CHECKER_SIZE) {
      if ((row + Math.floor(xx / CHECKER_SIZE)) % 2 === 0) continue;
      ctx.fillRect(x + xx, y + yy, Math.min(CHECKER_SIZE, w - xx), th);
    }
  }
}

/** 渲染 2-3 列高分辨率 1:1 独立可动部件检查图（>= 320px 单元格 + 16px 留白棋盘格 + 警示红框）。 */
function renderJointsAuditSheet(
  entries: Array<{ item: JointPartAuditItem; tight: RgbaBuffer }>,
): Buffer {
  const tileH = TILE_HEADER_H + TILE_IMG_H;
  if (entries.length === 0) {
    const c = createCanvas(TILE_W + SHEET_GAP * 2, tileH + SHEET_GAP * 2);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(SHEET_GAP, SHEET_GAP, TILE_W, TILE_HEADER_H);
    ctx.fillStyle = "#94a3b8";
    ctx.font = auditFont(13, true);
    ctx.fillText("未检测到可动结构/关节部件", SHEET_GAP + 12, SHEET_GAP + 30);
    drawCheckerTile(ctx, SHEET_GAP, SHEET_GAP + TILE_HEADER_H, TILE_W, TILE_IMG_H);
    return c.toBuffer("image/png");
  }

  const cols = entries.length <= 2 ? entries.length : entries.length <= 4 ? 2 : 3;
  const rows = Math.ceil(entries.length / cols);
  const totalW = SHEET_GAP + cols * (TILE_W + SHEET_GAP);
  const totalH = SHEET_GAP + rows * (tileH + SHEET_GAP);
  const canvas = createCanvas(totalW, totalH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, totalW, totalH);

  for (let i = 0; i < entries.length; i++) {
    const { item, tight } = entries[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const tx = SHEET_GAP + col * (TILE_W + SHEET_GAP);
    const ty = SHEET_GAP + row * (tileH + SHEET_GAP);
    const flagged = item.issues.length > 0;

    ctx.fillStyle = flagged ? "#7f1d1d" : "#1e293b";
    ctx.fillRect(tx, ty, TILE_W, TILE_HEADER_H);

    ctx.fillStyle = "#f8fafc";
    ctx.font = auditFont(14, true);
    const title = `#${item.lyid} ${item.name} · ${item.width}×${item.height}`;
    const trimmed = title.length > 34 ? `${title.slice(0, 33)}…` : title;
    ctx.fillText(trimmed, tx + 10, ty + 20);

    ctx.fillStyle = flagged ? "#fecaca" : "#94a3b8";
    ctx.font = auditFont(11, false);
    const statusPrefix = flagged ? "⚠ 异常" : "OK";
    const flatPct = `${(item.flatPatchRatio * 100).toFixed(1)}%`;
    const sub = `${statusPrefix} · flat=${flatPct} · razor=${item.razorEdgePx}px · notch=${item.openNotchDepthPx}px${
      item.interiorSeamBarPx > 0 ? ` · seam=${item.interiorSeamBarPx}px` : ""
    }`;
    ctx.fillText(sub, tx + 10, ty + 39);

    const imgY = ty + TILE_HEADER_H;
    drawCheckerTile(ctx, tx, imgY, TILE_W, TILE_IMG_H);

    const off = createCanvas(tight.width, tight.height);
    const offCtx = off.getContext("2d");
    const clamped = new Uint8ClampedArray(tight.data);
    offCtx.putImageData(new ImageData(clamped, tight.width, tight.height), 0, 0);

    const boxW = TILE_W - TILE_MARGIN * 2;
    const boxH = TILE_IMG_H - TILE_MARGIN * 2;
    const scale = Math.min(boxW / tight.width, boxH / tight.height);
    const dw = Math.max(1, Math.round(tight.width * scale));
    const dh = Math.max(1, Math.round(tight.height * scale));
    const dx = tx + TILE_MARGIN + Math.floor((boxW - dw) / 2);
    const dy = imgY + TILE_MARGIN + Math.floor((boxH - dh) / 2);
    ctx.drawImage(off, dx, dy, dw, dh);

    if (flagged) {
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 4;
      ctx.strokeRect(tx + 2, ty + 2, TILE_W - 4, tileH - 4);
    }
  }

  return canvas.toBuffer("image/png");
}

/**
 * 检测可动肢体或头底内部贯穿的邻层切口暗线/克隆叠贴拼接疤（不透明深色横/纵线）：
 * 区分部件自身外轮廓与内部夹心暗线，专抓「内部上下/左右均为高亮度填充肉色、中间夹横贯深色切线」的黑疤。
 */
export function measureInteriorSeamBarPx(rgba: RgbaBuffer, layerName: string): number {
  const isHead = HEAD_SEAM_RE.test(layerName) && !CLOTH_TORSO_RE.test(layerName);
  const isLimb = LIMB_SEAM_RE.test(layerName) && !CLOTH_TORSO_RE.test(layerName);
  if (!isHead && !isLimb) return 0;

  const { width: w, height: h, data } = rgba;
  const total = w * h;
  const luma = new Float32Array(total);
  const hist = new Int32Array(256);
  let opaqueCnt = 0;

  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const lum = 0.299 * data[o]! + 0.587 * data[o + 1]! + 0.114 * data[o + 2]!;
    luma[i] = lum;
    if (data[o + 3]! >= 220) {
      const bin = Math.min(255, Math.max(0, Math.round(lum)));
      hist[bin] = hist[bin]! + 1;
      opaqueCnt++;
    }
  }
  if (opaqueCnt < 64) return 0;

  const rank70 = Math.floor(opaqueCnt * 0.7);
  let acc = 0;
  let bodyLuma = 0;
  for (let b = 0; b < 256; b++) {
    acc += hist[b]!;
    if (acc >= rank70) {
      bodyLuma = b;
      break;
    }
  }
  if (bodyLuma < 110) return 0;

  const darkCut = Math.min(105, bodyLuma - 45);
  const fillMin = Math.max(darkCut + 35, bodyLuma - 30);
  const minHits = isHead ? 24 : 14;

  const hasBrightSide = (x: number, y: number, dx: number, dy: number): boolean => {
    let bright = 0;
    for (let step = 3; step <= 16; step++) {
      const nx = x + dx * step;
      const ny = y + dy * step;
      if (nx < 0 || nx >= w || ny < 0 || ny >= h) break;
      const idx = ny * w + nx;
      if (data[idx * 4 + 3]! >= 200 && luma[idx]! >= fillMin) {
        bright++;
        if (bright >= 2) return true;
      }
    }
    return false;
  };

  let maxBar = 0;
  const yStart = isHead ? Math.max(4, Math.floor(h * 0.76)) : Math.max(4, Math.floor(h * 0.08));
  const yEnd = isHead
    ? h - 5
    : LEG_SEAM_RE.test(layerName)
      ? Math.min(h - 5, Math.floor(h * 0.65))
      : Math.min(h - 5, Math.ceil(h * 0.92));

  for (let y = yStart; y <= yEnd; y++) {
    let x0 = -1;
    let x1 = -1;
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3]! >= 200) {
        if (x0 < 0) x0 = x;
        x1 = x;
      }
    }
    if (x0 < 0 || x1 - x0 + 1 < 16) continue;
    const inner0 = x0 + 3;
    const inner1 = x1 - 3;
    const innerSpan = inner1 - inner0 + 1;
    if (innerSpan < minHits) continue;

    let hits = 0;
    for (let x = inner0; x <= inner1; x++) {
      let hasDark = false;
      for (let sy = Math.max(0, y - 2); sy <= Math.min(h - 1, y + 2); sy++) {
        const si = sy * w + x;
        if (data[si * 4 + 3]! >= 180 && luma[si]! <= darkCut) {
          hasDark = true;
          break;
        }
      }
      if (!hasDark) continue;
      if (hasBrightSide(x, y, 0, -1) && hasBrightSide(x, y, 0, 1)) hits++;
    }
    if (hits >= minHits && hits / innerSpan >= 0.55 && hits > maxBar) {
      maxBar = hits;
    }
  }

  if (isLimb && HORIZ_LIMB_RE.test(layerName)) {
    const xStart = Math.max(4, Math.floor(w * 0.08));
    const xEnd = Math.min(w - 5, Math.ceil(w * 0.92));
    for (let x = xStart; x <= xEnd; x++) {
      let y0 = -1;
      let y1 = -1;
      for (let y = 0; y < h; y++) {
        if (data[(y * w + x) * 4 + 3]! >= 200) {
          if (y0 < 0) y0 = y;
          y1 = y;
        }
      }
      if (y0 < 0 || y1 - y0 + 1 < 16) continue;
      const inner0 = y0 + 3;
      const inner1 = y1 - 3;
      const innerSpan = inner1 - inner0 + 1;
      if (innerSpan < minHits) continue;

      let hits = 0;
      for (let y = inner0; y <= inner1; y++) {
        let hasDark = false;
        for (let sx = Math.max(0, x - 2); sx <= Math.min(w - 1, x + 2); sx++) {
          const si = y * w + sx;
          if (data[si * 4 + 3]! >= 180 && luma[si]! <= darkCut) {
            hasDark = true;
            break;
          }
        }
        if (!hasDark) continue;
        if (hasBrightSide(x, y, -1, 0) && hasBrightSide(x, y, 1, 0)) hits++;
      }
      if (hits >= minHits && hits / innerSpan >= 0.55 && hits > maxBar) {
        maxBar = hits;
      }
    }
  }

  return maxBar;
}

/**
 * 1:1 独立可动部件完整性审计（Joint Completeness Audit）：
 * 剥离叠加遮挡后逐一渲染并校验所有可动结构/关节部件，抓出平坦几何假补丁、
 * 未羽化轴向刀切直边、外轮廓锐利 V 型缺角、内部黑线拼接疤与独立衬片碎片，输出高分辨率 joints-audit.png。
 */
export async function auditStandaloneJointParts(opts: JointsAuditOptions): Promise<JointsAuditReport> {
  const outDir = opts.outputDir.trim();
  if (!outDir) throw new Error("auditStandaloneJointParts outputDir 不能为空");
  for (let i = 0; i < opts.layers.length; i++) {
    assertValidRgba(opts.layers[i]!.rgba, `partAudit.layers[${i}]`);
  }

  const entries: Array<{ item: JointPartAuditItem; tight: RgbaBuffer }> = [];
  const allIssues: string[] = [];

  for (const layer of opts.layers) {
    const role = layer.variantRole;
    const isVisibleBase = !layer.hidden && role !== "variant" && role !== "prop" && role !== "reference";
    const isPatchLiner = isVisibleBase && PATCH_LINER_RE.test(layer.name.toLowerCase());
    const isJoint = isAuditableJointLayer(layer);
    if (!isJoint && !isPatchLiner) continue;

    const cropped = tightCropRgba(layer.rgba);
    if (!cropped) continue;
    const tight = cropped.rgba;

    const partIssues: string[] = [];
    if (isPatchLiner) {
      partIssues.push(
        `#lyid=${layer.lyid}「${layer.name}」疑似额外拆分的独立内衬/补丁碎片层（动起来易相对主体网格滑出穿帮）；请删除该补丁层并将遮挡裕量直接补绘在对应主体层内部`,
      );
    }

    let flatPatchRatio = 0;
    let razorEdgePx = 0;
    let openNotchDepthPx = 0;
    let interiorSeamBarPx = 0;
    if (isJoint) {
      const tok = layer.name.toLowerCase();
      // 持物耦合层（如托书手、持杖臂，显式排除书包/背包）天然含光滑道具面与手指-道具夹角，跳过平涂与缺角误报，保留硬切边与内部拼接线审查。
      const isHeldPropCoupled = HELD_PROP_COUPLED_RE.test(tok) && !BAG_EXCLUDE_RE.test(tok);
      const canvasBounds = opts.canvas
        ? {
            x0: layer.left + cropped.offsetX,
            y0: layer.top + cropped.offsetY,
            cw: opts.canvas.width,
            ch: opts.canvas.height,
          }
        : undefined;
      const flatStats = isHeldPropCoupled ? { flatPatchRatio: 0, restGrainStd: 0 } : measureFlatPatchStats(tight);
      flatPatchRatio = flatStats.flatPatchRatio;
      razorEdgePx = measureRazorEdgePx(tight, canvasBounds);
      // 缺角深度阈值按部件短边 5% 缩放并限制在 [10px, 120px]；羽翼层天然含羽毛锯齿与翼弓凹弧，跳过 V 缺角误报。
      const isWingLayer = WING_NOTCH_SKIP_RE.test(tok);
      const minNotchDepth = Math.min(120, Math.max(NOTCH_DEPTH_LIMIT, Math.round(Math.min(tight.width, tight.height) * 0.05)));
      if (!isHeldPropCoupled && !isWingLayer) {
        const contour = traceLargestOuterContour(tight);
        const allowBottomSplit = FORK_ALLOWED_RE.test(tok);
        const allowTopNeckJunction = TORSO_NECK_RE.test(tok);
        const allowHeadEarJunction = HEAD_EAR_RE.test(tok);
        const notches = scanContourVNotches(tight, contour, {
          minDepthPx: minNotchDepth,
          minDepthRatio: 0.38,
          minApexDot: -0.25,
          ignoreBottomCenterSplit: allowBottomSplit,
          ignoreTopNeckCollarJunction: allowTopNeckJunction,
          ignoreHeadEarJunction: allowHeadEarJunction,
          imgWidth: tight.width,
          imgHeight: tight.height,
        });
        openNotchDepthPx = notches.length > 0 ? notches[0]!.depthPx : 0;
      }
      interiorSeamBarPx = measureInteriorSeamBarPx(tight, layer.name);

      if (!isHeldPropCoupled && flatStats.flatPatchRatio >= FLAT_RATIO_LIMIT && flatStats.restGrainStd >= GRAIN_STD_MIN) {
        const pct = (flatStats.flatPatchRatio * 100).toFixed(1);
        partIssues.push(`#lyid=${layer.lyid}「${layer.name}」含 ${pct}% 零颗粒平坦几何补丁（疑似平涂圆/矩形作弊，周围肌理 std=${flatStats.restGrainStd}）`);
      }
      if (razorEdgePx >= MIN_RAZOR_RUN_PX) {
        partIssues.push(`#lyid=${layer.lyid}「${layer.name}」存在 ${razorEdgePx}px 未羽化轴向硬切直边`);
      }
      if (!isHeldPropCoupled && !isWingLayer && openNotchDepthPx >= minNotchDepth) {
        partIssues.push(`#lyid=${layer.lyid}「${layer.name}」外轮廓存在 ${openNotchDepthPx}px 锐利内凹缺角`);
      }
      if (interiorSeamBarPx >= 14) {
        partIssues.push(
          `#lyid=${layer.lyid}「${layer.name}」内部存在贯穿式暗色拼接线（跨度 ${interiorSeamBarPx}px，疑似残留邻层切口描边或克隆叠贴）；严禁复制平移合并，请用 decompose_inpaint_layer(occluder_lyids + roi_rect) 清除切口暗边后重绘连续根部`,
        );
      }
    }

    allIssues.push(...partIssues);
    entries.push({
      item: {
        lyid: layer.lyid,
        name: layer.name,
        width: tight.width,
        height: tight.height,
        flatPatchRatio,
        razorEdgePx,
        openNotchDepthPx,
        interiorSeamBarPx,
        issues: partIssues,
      },
      tight,
    });
  }

  await mkdir(outDir, { recursive: true });
  const artifactPath = join(outDir, "joints-audit.png");
  const sheetPng = renderJointsAuditSheet(entries);
  await writeFileAtomic(artifactPath, sheetPng);

  return {
    passed: allIssues.length === 0,
    issues: allIssues,
    parts: entries.map((e) => e.item),
    artifactPath,
  };
}

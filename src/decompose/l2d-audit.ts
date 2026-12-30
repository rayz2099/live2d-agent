/**
 * Clean-Room Live2D 拆层质量审计与自愈引擎。
 *
 * 覆盖 5 项核心防穿帮能力：
 * 1. 假透明棋盘格检测（拦截把棋盘底画进 RGB 的假透明图，豁免白蕾丝/单向条纹）；
 * 2. 跨层双影重叠巡检（基于 sharp 256 网格投影，发现重复绘制的肢体/羽翼/发束 lyid 对）；
 * 3. 脸后后发覆盖专检 + 条件暗面衬底 + 移位诊断 4 联图（复用 OpenCV connectedComponentsWithStats / erode / dilate）；
 * 4. 蒙版层（眼白/口腔内底）封闭针孔分档自愈（<=2% 向内波前修补且位级冻结外缘 AA，>2% 撕裂拒修）；
 * 5. 结构化带真实 lyid 枚举的修复建议（remediations）。
 */
import { createCanvas, ImageData } from "@napi-rs/canvas";
import { cvDilateMask, cvLargestComponentCoreMask } from "./cv-register";
import { fastDownsampleToGrid } from "./fast-image";
import { compositeSourceOver } from "./rgba-utils";
import type { PreBackfillDriftFinding, RgbaBuffer, SelfHealRecord } from "./types";

export interface FakeCheckerboardResult {
  detected: boolean;
  confidence: number;
  cellSizePx?: number;
  reason?: string;
}

export interface L2dAuditLayerInput {
  lyid: number;
  name: string;
  left: number;
  top: number;
  rgba: RgbaBuffer;
  hidden: boolean;
  variantRole?: string;
  clipping?: boolean;
  tags?: string[];
}

export interface DuplicateOverlapPair {
  upperLyid: number;
  lowerLyid: number;
  upperName: string;
  lowerName: string;
  overlapRatio: number;
  meanRgbDiff: number;
}

export interface RearHairCoverageReport {
  backHairLyid: number;
  faceBaseLyid: number;
  faceCorePixels: number;
  missingPixels: number;
  missingRatio: number;
  passed: boolean;
  faceBbox: [number, number, number, number] | null;
  coreSharpness?: number;
  outerSharpness?: number;
  sharpnessRatio?: number;
  blurryFillDetected?: boolean;
}

export interface PinholeHealResult {
  status: "clean" | "healed" | "tear_exceeds_limit";
  changed: boolean;
  holeCount: number;
  holeRatio: number;
  rgba: RgbaBuffer;
}

export interface MaskPinholeFinding {
  lyid: number;
  name: string;
  holeCount: number;
  holeRatio: number;
  status: "clean" | "pinhole" | "tear_exceeds_limit";
}

export interface L2dRemediationItem {
  lyid: number;
  secondaryLyid?: number;
  defectKind: "duplicate_overlap" | "rear_hair_hole" | "blurry_inpaint_smear" | "mask_pinhole" | "mask_tear";
  severity: "warn" | "error";
  suggestedAction: "reassign_mask_deduplicate" | "smart_inpaint" | "heal_pinholes" | "regenerate_layer";
  summary: string;
}

export interface L2dAuditReport {
  passed: boolean;
  duplicatePairs: DuplicateOverlapPair[];
  rearHair: RearHairCoverageReport | null;
  maskPinholes: MaskPinholeFinding[];
  remediations: L2dRemediationItem[];
  driftFindings?: PreBackfillDriftFinding[];
  selfHeals?: SelfHealRecord[];
}

const BACKDROP_RE = /(?:^|[\s_-])(bg|background|backdrop)(?:$|[\s_-])|背景|底色|底图|幕布/i;
const FX_SHADOW_RE = /(?:shadow|glow|highlight|sparkle|effect|blush|crease|starry)|阴影|高光|光效|腮红|星屑|双眼皮|投影/i;
const MASK_LAYER_RE = /(?:sclera|eye_?white|mouth_?cavity)|眼白|巩膜|口腔内|嘴内/i;
const BACK_HAIR_RE = /(?:back_?hair|hair_?back|rear_?hair)|后发|背发/i;
const FACE_BASE_RE = /(?:face_?base|head_?base)|脸底|面底|素脸|^face$|^脸$/i;

function isNeutralPixel(r: number, g: number, b: number): boolean {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  return mx - mn <= 22 && mn >= 135;
}

function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * 检测图像是否把假透明灰白棋盘格画进了 RGB 像素：
 * 在四边环带统计中性高亮度像素，搜索 6..32px 方格周期；必须同时满足水平与垂直双轴交替跳变。
 */
export function detectFakeCheckerboard(rgba: RgbaBuffer): FakeCheckerboardResult {
  const { width: w, height: h, data } = rgba;
  if (w < 32 || h < 32) return { detected: false, confidence: 0 };

  let transparentCount = 0;
  let borderCount = 0;
  let neutralBorderCount = 0;
  const band = Math.max(6, Math.min(24, Math.floor(Math.min(w, h) * 0.12)));

  // 若已有大量真实透明像素，则不太可能是假棋盘格底图。
  const sampleStep = Math.max(1, Math.floor((w * h) / 16000));
  let sampled = 0;
  for (let i = 0; i < w * h; i += sampleStep) {
    sampled++;
    if (data[i * 4 + 3]! < 240) transparentCount++;
  }
  if (sampled > 0 && transparentCount / sampled > 0.15) {
    return { detected: false, confidence: 0 };
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (y >= band && y < h - band && x >= band && x < w - band) continue;
      const o = (y * w + x) * 4;
      borderCount++;
      if (data[o + 3]! >= 245 && isNeutralPixel(data[o]!, data[o + 1]!, data[o + 2]!)) {
        neutralBorderCount++;
      }
    }
  }
  if (borderCount === 0 || neutralBorderCount / borderCount < 0.72) {
    return { detected: false, confidence: 0 };
  }

  // 在顶部与左侧边界条带上搜索二维交替灰白方格周期（排除单向条纹）。
  let bestScore = 0;
  let bestPeriod = 0;
  for (let cell = 6; cell <= 32; cell++) {
    if (cell * 4 > w || cell * 4 > h) break;
    let hHits = 0;
    let hTotal = 0;
    let vHits = 0;
    let vTotal = 0;
    let diagSame = 0;
    let diagTotal = 0;

    for (let y = 2; y < Math.min(h - cell - 2, Math.max(cell * 3, band * 2)); y += Math.max(2, Math.floor(cell / 2))) {
      for (let x = 2; x < w - cell - 2; x += Math.max(2, Math.floor(cell / 2))) {
        const o0 = (y * w + x) * 4;
        const ox = (y * w + x + cell) * 4;
        const oy = ((y + cell) * w + x) * 4;
        const od = ((y + cell) * w + x + cell) * 4;
        if (
          !isNeutralPixel(data[o0]!, data[o0 + 1]!, data[o0 + 2]!) ||
          !isNeutralPixel(data[ox]!, data[ox + 1]!, data[ox + 2]!) ||
          !isNeutralPixel(data[oy]!, data[oy + 1]!, data[oy + 2]!) ||
          !isNeutralPixel(data[od]!, data[od + 1]!, data[od + 2]!)
        ) {
          continue;
        }
        const l0 = luma(data[o0]!, data[o0 + 1]!, data[o0 + 2]!);
        const lx = luma(data[ox]!, data[ox + 1]!, data[ox + 2]!);
        const ly = luma(data[oy]!, data[oy + 1]!, data[oy + 2]!);
        const ld = luma(data[od]!, data[od + 1]!, data[od + 2]!);
        const dx = Math.abs(l0 - lx);
        const dy = Math.abs(l0 - ly);
        const dd = Math.abs(l0 - ld);
        hTotal++;
        vTotal++;
        diagTotal++;
        if (dx >= 18 && dx <= 95) hHits++;
        if (dy >= 18 && dy <= 95) vHits++;
        if (dd <= 12) diagSame++;
      }
    }
    if (hTotal < 24 || vTotal < 24) continue;
    const hRate = hHits / hTotal;
    const vRate = vHits / vTotal;
    const dRate = diagSame / diagTotal;
    const score = Math.min(hRate, vRate) * dRate;
    if (score > bestScore) {
      bestScore = score;
      bestPeriod = cell;
    }
  }

  const detected = bestScore >= 0.42;
  return {
    detected,
    confidence: Math.round(Math.min(1, bestScore) * 1000) / 1000,
    ...(bestPeriod > 0 ? { cellSizePx: bestPeriod } : {}),
    ...(detected ? { reason: `边界检测到周期性约 ${bestPeriod}px 的灰白假棋盘格纹理（置信度 ${(bestScore * 100).toFixed(0)}%）` } : {}),
  };
}

function expandToCanvas(layer: L2dAuditLayerInput, cw: number, ch: number): RgbaBuffer {
  const out = new Uint8ClampedArray(cw * ch * 4);
  const { width: lw, height: lh, data: sd } = layer.rgba;
  const ox = Math.round(layer.left);
  const oy = Math.round(layer.top);
  const sx0 = Math.max(0, -ox);
  const sy0 = Math.max(0, -oy);
  const sx1 = Math.min(lw, cw - ox);
  const sy1 = Math.min(lh, ch - oy);
  for (let ly = sy0; ly < sy1; ly++) {
    const dy = (ly + oy) * cw;
    const sy = ly * lw;
    for (let lx = sx0; lx < sx1; lx++) {
      const si = (sy + lx) * 4;
      const di = (dy + lx + ox) * 4;
      out[di] = sd[si]!;
      out[di + 1] = sd[si + 1]!;
      out[di + 2] = sd[si + 2]!;
      out[di + 3] = sd[si + 3]!;
    }
  }
  return { width: cw, height: ch, data: out };
}

const FACIAL_UPPER_RE = /(?:eye|sclera|iris|pupil|lash|brow|mouth|lip|nose|cheek|blush)|眼|瞳|睫|眉|嘴|唇|口|鼻|腮/i;
const HAIR_UPPER_RE = /(?:front_?hair|side_?hair|bang|ahoge)|前发|侧发|刘海|鬓发|呆毛/i;
const TORSO_BACKING_RE = /(?:torso|body|chest|shirt|dress|skirt)|躯干|身体|上衣|衣裙/i;
const GARMENT_ACC_RE = /(?:collar|tie|bow|ribbon|key|necklace|brooch)|领|领结|飘带|丝带|钥匙|项链|胸针/i;

/**
 * 识别商业拆图中合理的完整衬底层对，防止双影告警引导 Agent 挖空脸底或后发；
 * 同时要求上层局部面积显著小于下层衬底（<= 65%），防止 1:1 克隆重复层借衬底名称逃过检查。
 */
function isIntentionalBackingPair(lowerName: string, upperName: string, lowerArea: number, upperArea: number): boolean {
  if (lowerArea <= 0 || upperArea > lowerArea * 0.65) return false;
  if (FACE_BASE_RE.test(lowerName) && FACIAL_UPPER_RE.test(upperName)) return true;
  if (BACK_HAIR_RE.test(lowerName) && HAIR_UPPER_RE.test(upperName)) return true;
  if (TORSO_BACKING_RE.test(lowerName) && GARMENT_ACC_RE.test(upperName)) return true;
  return false;
}

function isExcludedFromDupCheck(layer: L2dAuditLayerInput): boolean {
  if (layer.hidden || layer.clipping) return true;
  if (layer.variantRole === "variant" || layer.variantRole === "prop" || layer.variantRole === "reference") return true;
  return BACKDROP_RE.test(layer.name) || FX_SHADOW_RE.test(layer.name);
}

/** 投影到 256 宽网格检测跨层双影重复绘制（入参 layers 须按自底向上顺序排列）。 */
export async function detectDuplicateOverlapPairs(
  layers: L2dAuditLayerInput[],
  canvas: { width: number; height: number },
  opts?: { gridWidth?: number; minOverlapRatio?: number; maxRgbDiff?: number },
): Promise<DuplicateOverlapPair[]> {
  const gridWidth = opts?.gridWidth ?? 256;
  const minOverlapRatio = opts?.minOverlapRatio ?? 0.45;
  const maxRgbDiff = opts?.maxRgbDiff ?? 28;
  const candidates = layers.filter((l) => !isExcludedFromDupCheck(l) && l.rgba.width > 0 && l.rgba.height > 0);
  if (candidates.length < 2) return [];

  const grids = await Promise.all(
    candidates.map(async (layer) => {
      const full = expandToCanvas(layer, canvas.width, canvas.height);
      const small = await fastDownsampleToGrid(full, gridWidth);
      let area = 0;
      for (let i = 3; i < small.data.length; i += 4) {
        if (small.data[i]! >= 128) area++;
      }
      return { layer, small, area };
    }),
  );

  const pairs: DuplicateOverlapPair[] = [];
  for (let i = 0; i < grids.length; i++) {
    const a = grids[i]!;
    if (a.area < 24) continue;
    for (let j = i + 1; j < grids.length; j++) {
      const b = grids[j]!;
      if (b.area < 24) continue;
      let inter = 0;
      let diffSum = 0;
      const ad = a.small.data;
      const bd = b.small.data;
      for (let p = 0; p < ad.length; p += 4) {
        if (ad[p + 3]! < 128 || bd[p + 3]! < 128) continue;
        inter++;
        diffSum +=
          (Math.abs(ad[p]! - bd[p]!) +
            Math.abs(ad[p + 1]! - bd[p + 1]!) +
            Math.abs(ad[p + 2]! - bd[p + 2]!)) / 3;
      }
      if (isIntentionalBackingPair(a.layer.name, b.layer.name, a.area, b.area)) continue;
      const ratio = inter / Math.min(a.area, b.area);
      if (ratio < minOverlapRatio || inter < 20) continue;
      const meanRgbDiff = diffSum / inter;
      if (meanRgbDiff >= maxRgbDiff) continue;
      pairs.push({
        lowerLyid: a.layer.lyid,
        upperLyid: b.layer.lyid,
        lowerName: a.layer.name,
        upperName: b.layer.name,
        overlapRatio: Math.round(ratio * 1000) / 1000,
        meanRgbDiff: Math.round(meanRgbDiff * 100) / 100,
      });
    }
  }
  return pairs;
}

/** 对蒙版层（眼白/口腔内底）检测并分档自愈严格封闭小针孔（<=2% 自愈且冻结外缘 AA，>2% 撕裂拒修）。 */
export function healEnclosedPinholes(
  rgba: RgbaBuffer,
  opts?: { alphaThreshold?: number; maxHoleRatio?: number },
): PinholeHealResult {
  const { width: w, height: h, data } = rgba;
  const total = w * h;
  const alphaThresh = opts?.alphaThreshold ?? 200;
  const maxHoleRatio = opts?.maxHoleRatio ?? 0.02;

  // 4 连通边界 BFS 标记全部外部透空区，其余 alpha < alphaThresh 像素均为严格封闭内孔。
  const exterior = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const push = (idx: number) => {
    if (exterior[idx] === 1 || data[idx * 4 + 3]! >= alphaThresh) return;
    exterior[idx] = 1;
    queue[tail++] = idx;
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    push(y * w);
    push(y * w + (w - 1));
  }
  while (head < tail) {
    const idx = queue[head++]!;
    const x = idx % w;
    const y = (idx - x) / w;
    if (x > 0) push(idx - 1);
    if (x + 1 < w) push(idx + 1);
    if (y > 0) push(idx - w);
    if (y + 1 < h) push(idx + w);
  }

  let opaqueCount = 0;
  const holeIndices: number[] = [];
  for (let i = 0; i < total; i++) {
    if (data[i * 4 + 3]! >= alphaThresh) {
      opaqueCount++;
    } else if (exterior[i] === 0) {
      holeIndices.push(i);
    }
  }
  if (holeIndices.length === 0) {
    return { status: "clean", changed: false, holeCount: 0, holeRatio: 0, rgba };
  }
  const denom = opaqueCount + holeIndices.length;
  const holeRatio = denom > 0 ? holeIndices.length / denom : 1;
  if (holeRatio > maxHoleRatio) {
    return {
      status: "tear_exceeds_limit",
      changed: false,
      holeCount: holeIndices.length,
      holeRatio: Math.round(holeRatio * 10000) / 10000,
      rgba,
    };
  }

  const out = new Uint8ClampedArray(data);
  const filled = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (data[i * 4 + 3]! >= alphaThresh) filled[i] = 1;
  }
  let remaining = holeIndices;
  for (let pass = 0; pass < 32 && remaining.length > 0; pass++) {
    const nextRemaining: number[] = [];
    const updates: Array<[number, number, number, number]> = [];
    for (const idx of remaining) {
      const x = idx % w;
      const y = (idx - x) / w;
      let rs = 0;
      let gs = 0;
      let bs = 0;
      let cnt = 0;
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = ny * w + nx;
        if (filled[ni] !== 1) continue;
        rs += out[ni * 4]!;
        gs += out[ni * 4 + 1]!;
        bs += out[ni * 4 + 2]!;
        cnt++;
      }
      if (cnt === 0) {
        nextRemaining.push(idx);
      } else {
        updates.push([idx, Math.round(rs / cnt), Math.round(gs / cnt), Math.round(bs / cnt)]);
      }
    }
    if (updates.length === 0) break;
    for (const [idx, r, g, b] of updates) {
      const o = idx * 4;
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = 255;
      filled[idx] = 1;
    }
    remaining = nextRemaining;
  }

  return {
    status: "healed",
    changed: true,
    holeCount: holeIndices.length,
    holeRatio: Math.round(holeRatio * 10000) / 10000,
    rgba: { width: w, height: h, data: out },
  };
}

/** 计算掩码内完全不透明内部像素的 4 邻域拉普拉斯绝对梯度均值，用于检出模糊拉伸涂抹补丁。 */
export function measureMaskLaplacianSharpness(
  rgba: RgbaBuffer,
  mask: Uint8Array,
): { pixels: number; meanLaplacian: number } {
  const { width: w, height: h, data } = rgba;
  const lumaAt = (idx: number): number => {
    const o = idx * 4;
    return 0.299 * data[o]! + 0.587 * data[o + 1]! + 0.114 * data[o + 2]!;
  };
  let sum = 0;
  let pixels = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      if (mask[idx]! === 0) continue;
      if (
        data[idx * 4 + 3]! < 180 ||
        data[(idx - 1) * 4 + 3]! < 180 ||
        data[(idx + 1) * 4 + 3]! < 180 ||
        data[(idx - w) * 4 + 3]! < 180 ||
        data[(idx + w) * 4 + 3]! < 180
      ) {
        continue;
      }
      const lap = Math.abs(
        4 * lumaAt(idx) - lumaAt(idx - 1) - lumaAt(idx + 1) - lumaAt(idx - w) - lumaAt(idx + w),
      );
      sum += lap;
      pixels++;
    }
  }
  return {
    pixels,
    meanLaplacian: pixels > 0 ? Math.round((sum / pixels) * 100) / 100 : 0,
  };
}

/** 专检脸底核心腐蚀区后的后发覆盖缺口与模糊色块涂抹，避免转头/呼吸露底或显露色泥。 */
export async function auditRearHairCoverage(
  backHair: L2dAuditLayerInput,
  faceBase: L2dAuditLayerInput,
  canvas: { width: number; height: number },
): Promise<RearHairCoverageReport> {
  const cw = canvas.width;
  const ch = canvas.height;
  const faceFull = expandToCanvas(faceBase, cw, ch);
  const backFull = expandToCanvas(backHair, cw, ch);
  const faceBin = new Uint8Array(cw * ch);
  for (let i = 0; i < cw * ch; i++) {
    if (faceFull.data[i * 4 + 3]! > 128) faceBin[i] = 255;
  }
  // 先估计脸部大致尺寸用于腐蚀半径（短边 5%）。
  let minX = cw, minY = ch, maxX = -1, maxY = -1;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      if (faceBin[y * cw + x]! === 0) continue;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX) {
    return {
      backHairLyid: backHair.lyid,
      faceBaseLyid: faceBase.lyid,
      faceCorePixels: 0,
      missingPixels: 0,
      missingRatio: 0,
      passed: true,
      faceBbox: null,
    };
  }
  const erodeR = Math.max(2, Math.round(Math.min(maxX - minX + 1, maxY - minY + 1) * 0.05));
  const { core, bbox } = await cvLargestComponentCoreMask(faceBin, cw, ch, erodeR);
  let corePixels = 0;
  let missingPixels = 0;
  for (let i = 0; i < cw * ch; i++) {
    if (core[i] === 0) continue;
    corePixels++;
    if (backFull.data[i * 4 + 3]! < 128) missingPixels++;
  }
  const missingRatio = corePixels > 0 ? missingPixels / corePixels : 0;
  let passed = missingRatio <= 0.02;
  let coreSharpness: number | undefined;
  let outerSharpness: number | undefined;
  let sharpnessRatio: number | undefined;
  let blurryFillDetected = false;

  if (passed && corePixels >= 2000) {
    const coreDilated = await cvDilateMask(core, cw, ch, 8);
    const outerMask = new Uint8Array(cw * ch);
    for (let i = 0; i < cw * ch; i++) {
      if (coreDilated[i] === 0 && backFull.data[i * 4 + 3]! >= 180) outerMask[i] = 255;
    }
    const coreSharp = measureMaskLaplacianSharpness(backFull, core);
    const outerSharp = measureMaskLaplacianSharpness(backFull, outerMask);
    coreSharpness = coreSharp.meanLaplacian;
    outerSharpness = outerSharp.meanLaplacian;
    if (outerSharp.pixels >= 2000 && outerSharp.meanLaplacian >= 4.0 && coreSharp.pixels >= 2000) {
      sharpnessRatio = Math.round((coreSharp.meanLaplacian / outerSharp.meanLaplacian) * 1000) / 1000;
      if (sharpnessRatio < 0.30 && coreSharp.meanLaplacian < 3.0) {
        blurryFillDetected = true;
        passed = false;
      }
    }
  }

  return {
    backHairLyid: backHair.lyid,
    faceBaseLyid: faceBase.lyid,
    faceCorePixels: corePixels,
    missingPixels,
    missingRatio: Math.round(missingRatio * 10000) / 10000,
    passed,
    faceBbox: bbox,
    ...(coreSharpness !== undefined ? { coreSharpness } : {}),
    ...(outerSharpness !== undefined ? { outerSharpness } : {}),
    ...(sharpnessRatio !== undefined ? { sharpnessRatio } : {}),
    ...(blurryFillDetected ? { blurryFillDetected: true } : {}),
  };
}

/** 仅在脸部+运动裕度范围内将暗面衬底发片垫于原后发下方，100% 保留原后发外轮廓与已画像素。 */
export async function compositeRearHairUnderlay(
  backHair: RgbaBuffer,
  underlay: RgbaBuffer,
  faceBase: RgbaBuffer,
): Promise<RgbaBuffer> {
  const cw = backHair.width;
  const ch = backHair.height;
  const faceBin = new Uint8Array(cw * ch);
  for (let i = 0; i < cw * ch; i++) {
    if (faceBase.data[i * 4 + 3]! > 128) faceBin[i] = 255;
  }
  const { core, bbox } = await cvLargestComponentCoreMask(faceBin, cw, ch, 0);
  if (!bbox) return backHair;
  const marginR = Math.max(8, Math.round(Math.min(bbox[2], bbox[3]) * 0.2));
  const motionMask = await cvDilateMask(core, cw, ch, marginR);
  const clippedUnderlay = new Uint8ClampedArray(cw * ch * 4);
  for (let i = 0; i < cw * ch; i++) {
    if (motionMask[i] === 0) continue;
    const o = i * 4;
    clippedUnderlay[o] = underlay.data[o]!;
    clippedUnderlay[o + 1] = underlay.data[o + 1]!;
    clippedUnderlay[o + 2] = underlay.data[o + 2]!;
    clippedUnderlay[o + 3] = underlay.data[o + 3]!;
  }
  return compositeSourceOver(backHair, { width: cw, height: ch, data: clippedUnderlay });
}

/** 渲染青绿底（#438984）4 联后发覆盖移位诊断图：后发单独 / 脸左移 -13% / 正位 / 脸右移 +13%。 */
export function renderRearHairShiftDiagnostic(
  backHair: L2dAuditLayerInput,
  faceBase: L2dAuditLayerInput,
  canvas: { width: number; height: number },
): Buffer {
  const cw = canvas.width;
  const ch = canvas.height;
  const backFull = expandToCanvas(backHair, cw, ch);
  const faceFull = expandToCanvas(faceBase, cw, ch);

  const panelW = 240;
  const panelH = Math.max(180, Math.round((panelW * ch) / Math.max(1, cw)));
  const headerH = 26;
  const out = createCanvas(panelW * 4, panelH + headerH);
  const ctx = out.getContext("2d");

  const mkImgCanvas = (buf: RgbaBuffer) => {
    const c = createCanvas(buf.width, buf.height);
    c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(buf.data), buf.width, buf.height), 0, 0);
    return c;
  };
  const backC = mkImgCanvas(backFull);
  const faceC = mkImgCanvas(faceFull);
  const labels = ["后发单独", "脸左移 -13%", "正位合成", "脸右移 +13%"];
  const shifts = [null, -0.13, 0, 0.13];

  for (let i = 0; i < 4; i++) {
    const ox = i * panelW;
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(ox, 0, panelW, headerH);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 12px sans-serif";
    ctx.fillText(labels[i]!, ox + 8, 17);

    ctx.fillStyle = "#438984";
    ctx.fillRect(ox, headerH, panelW, panelH);
    ctx.drawImage(backC, ox, headerH, panelW, panelH);
    const shift = shifts[i];
    if (typeof shift === "number") {
      ctx.drawImage(faceC, ox + Math.round(panelW * shift), headerH, panelW, panelH);
    }
  }
  return out.toBuffer("image/png");
}

/** 运行完整 L2D 静态拆层审计并生成结构化带真实 lyid 的修复建议。 */
export async function runL2dLayerAudit(
  layers: L2dAuditLayerInput[],
  canvas: { width: number; height: number },
): Promise<L2dAuditReport> {
  const duplicatePairs = await detectDuplicateOverlapPairs(layers, canvas);
  const remediations: L2dRemediationItem[] = [];

  for (const pair of duplicatePairs) {
    remediations.push({
      lyid: pair.lowerLyid,
      secondaryLyid: pair.upperLyid,
      defectKind: "duplicate_overlap",
      severity: "warn",
      suggestedAction: "reassign_mask_deduplicate",
      summary: `图层 #${pair.lowerLyid}(${pair.lowerName}) 与 #${pair.upperLyid}(${pair.upperName}) 重叠率 ${(pair.overlapRatio * 100).toFixed(0)}% 且色差仅 ${pair.meanRgbDiff.toFixed(1)}，建议排他去重`,
    });
  }

  let rearHair: RearHairCoverageReport | null = null;
  const backNode = layers.find((l) => !l.hidden && BACK_HAIR_RE.test(l.name));
  const faceNode = layers.find((l) => !l.hidden && FACE_BASE_RE.test(l.name));
  if (backNode && faceNode) {
    rearHair = await auditRearHairCoverage(backNode, faceNode, canvas);
    if (rearHair.blurryFillDetected) {
      remediations.push({
        lyid: backNode.lyid,
        secondaryLyid: faceNode.lyid,
        defectKind: "blurry_inpaint_smear",
        severity: "error",
        suggestedAction: "regenerate_layer",
        summary: `后发 #${backNode.lyid}(${backNode.name}) 脸后补底区锐度异常偏低（核心 ${rearHair.coreSharpness} vs 原画发丝 ${rearHair.outerSharpness}，比值 ${rearHair.sharpnessRatio}），疑似离线延拓糊成色块；严禁使用 local_bleed 涂抹，请改用生成式重补`,
      });
    } else if (!rearHair.passed) {
      remediations.push({
        lyid: backNode.lyid,
        secondaryLyid: faceNode.lyid,
        defectKind: "rear_hair_hole",
        severity: "error",
        suggestedAction: "smart_inpaint",
        summary: `后发 #${backNode.lyid}(${backNode.name}) 在脸底核心区缺失 ${rearHair.missingPixels}px (${(rearHair.missingRatio * 100).toFixed(1)}%)，转头会露底`,
      });
    }
  }

  const maskPinholes: MaskPinholeFinding[] = [];
  for (const layer of layers) {
    if (!MASK_LAYER_RE.test(layer.name)) continue;
    const res = healEnclosedPinholes(layer.rgba);
    const status =
      res.status === "clean" ? "clean" : res.status === "tear_exceeds_limit" ? "tear_exceeds_limit" : "pinhole";
    maskPinholes.push({
      lyid: layer.lyid,
      name: layer.name,
      holeCount: res.holeCount,
      holeRatio: res.holeRatio,
      status,
    });
    if (status === "pinhole") {
      remediations.push({
        lyid: layer.lyid,
        defectKind: "mask_pinhole",
        severity: "warn",
        suggestedAction: "heal_pinholes",
        summary: `蒙版层 #${layer.lyid}(${layer.name}) 检出 ${res.holeCount}px 封闭小针孔 (${(res.holeRatio * 100).toFixed(2)}%)，可一键安全自愈`,
      });
    } else if (status === "tear_exceeds_limit") {
      remediations.push({
        lyid: layer.lyid,
        defectKind: "mask_tear",
        severity: "error",
        suggestedAction: "regenerate_layer",
        summary: `蒙版层 #${layer.lyid}(${layer.name}) 存在大面积封闭撕裂 (${(res.holeRatio * 100).toFixed(2)}% > 2%)，拒绝自动填补，请重拆`,
      });
    }
  }

  const hasError = remediations.some((r) => r.severity === "error");
  return {
    passed: !hasError && duplicatePairs.length === 0,
    duplicatePairs,
    rearHair,
    maskPinholes,
    remediations,
  };
}

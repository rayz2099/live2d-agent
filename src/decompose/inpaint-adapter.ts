import type { ImageConfig } from "../config";
import { applyColorBleed } from "../inpaint/color-bleed";
import { RgbaImage } from "../inpaint/image";
import { createImageProvider, type ImageEditProvider } from "../inpaint/provider";
import {
  decodeImageBytes,
  fuseGeneratedPatch,
  nonTransparentBounds,
  resizeImage,
  stripUniformBackdrop,
} from "../inpaint/raster-ops";
import type { Logger } from "../log";
import { assertValidRgba, fromRgbaImage, rgbaBufferToPng, toRgbaImage } from "./rgba-utils";
import type { CanvasRect, RgbaBuffer } from "./types";

const MAX_CANDIDATES = 4;
const MAX_MASK_RADIUS = 64;

export interface RemovedUnderlayInput {
  parentRoi: RgbaBuffer;
  removeMask: Uint8Array;
  partDescription: string;
  characterContext?: RgbaBuffer;
  characterDesc?: string;
  referenceImageDataUrl?: string;
  count?: number;
  quality?: "medium" | "high";
  dilatePx?: number;
  featherPx?: number;
  modelOverride?: string;
}

export interface UnderlayCandidate {
  underlay: RgbaBuffer;
  previewPng: Buffer;
}

export interface RemovedUnderlayResult {
  provider: string;
  model: string;
  candidates: UnderlayCandidate[];
}

export interface InpaintOccludedInput {
  targetLayer: RgbaBuffer;
  editMask: Uint8Array;
  instruction: string;
  context?: RgbaBuffer;
  characterDesc?: string;
  referenceImageDataUrl?: string;
  count?: number;
  quality?: "medium" | "high";
  dilatePx?: number;
  featherPx?: number;
  bleedDepth?: number;
  /** 仅标记从切口剥离出的邻层暗色描边像素，送生图与混合前临时置空，防止旧黑线被模型续写或残留。 */
  erasedCutLineMask?: Uint8Array;
  /** 遮挡驱动模式下的混合上限掩码：把羽化混合严格钳位在遮挡带与<=3px切口带内，防止外溢改写可见原画。 */
  clipEditMask?: Uint8Array;
  modelOverride?: string;
}

export interface InpaintLayerCandidate {
  layer: RgbaBuffer;
  patchOnly: RgbaBuffer;
  previewPng: Buffer;
}

export interface InpaintOccludedResult {
  provider: string;
  model: string;
  candidates: InpaintLayerCandidate[];
}

export interface AttachmentVariantInput {
  characterContext: RgbaBuffer;
  targetRect: CanvasRect;
  description: string;
  characterDesc?: string;
  referenceImageDataUrl?: string;
  count?: number;
  quality?: "medium" | "high";
  bleedDepth?: number;
  modelOverride?: string;
}

export interface VariantCandidate {
  rgba: RgbaBuffer;
  canvasRect: CanvasRect;
  previewPng: Buffer;
}

export interface AttachmentVariantResult {
  provider: string;
  model: string;
  candidates: VariantCandidate[];
}

function assertBoundedInt(val: number | undefined, defVal: number, min: number, max: number, label: string): number {
  if (val === undefined) return defVal;
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new Error(`${label} 必须为 ${min}..${max} 的整数（当前 ${String(val)}）`);
  }
  return val;
}

/** 校验二值/软权重掩码尺寸一致且包含至少一个可编辑像素，防止空遮罩浪费生图配额。 */
function assertNonEmptyMask(mask: Uint8Array, w: number, h: number, label: string): void {
  const expected = w * h;
  if (mask.length !== expected) {
    throw new Error(`${label} 长度不匹配: 期望 ${expected}, 实际 ${mask.length}`);
  }
  let hits = 0;
  for (let i = 0; i < expected; i++) {
    if (mask[i]! > 0) hits++;
  }
  if (hits === 0) {
    throw new Error(`${label} 不包含任何有效编辑像素`);
  }
}

/** 分离式盒形膨胀：适度外扩掩码吞掉抗锯齿残留边。 */
export function dilateByteMask(src: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  if (radius <= 0) return new Uint8Array(src);
  const horiz = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const lo = Math.max(0, x - radius);
      const hi = Math.min(w - 1, x + radius);
      let best = 0;
      for (let k = lo; k <= hi; k++) {
        const cur = src[row + k]!;
        if (cur > best) best = cur;
      }
      horiz[row + x] = best;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const lo = Math.max(0, y - radius);
    const hi = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      let best = 0;
      for (let k = lo; k <= hi; k++) {
        const cur = horiz[k * w + x]!;
        if (cur > best) best = cur;
      }
      out[y * w + x] = best;
    }
  }
  return out;
}

function clampInt(v: number, lo: number, hi: number): number {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

/** 分离式滑动均值羽化：柔化补图接缝权重过渡。 */
export function featherByteMask(src: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  if (radius <= 0) return new Uint8Array(src);
  const temp = new Float32Array(w * h);
  const win = radius * 2 + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      const cx = clampInt(k, 0, w - 1);
      sum += src[row + cx]!;
    }
    for (let x = 0; x < w; x++) {
      temp[row + x] = sum / win;
      const dropX = Math.max(0, x - radius);
      const addX = Math.min(w - 1, x + radius + 1);
      sum += src[row + addX]! - src[row + dropX]!;
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      const cy = clampInt(k, 0, h - 1);
      sum += temp[cy * w + x]!;
    }
    for (let y = 0; y < h; y++) {
      const avg = Math.round(sum / win);
      out[y * w + x] = clampInt(avg, 0, 255);
      const dropY = Math.max(0, y - radius);
      const addY = Math.min(h - 1, y + radius + 1);
      sum += temp[addY * w + x]! - temp[dropY * w + x]!;
    }
  }
  return out;
}

/** 将单通道掩码转为 ImageEditProvider 约定的 RGBA 遮罩（alpha > 0 表示可编辑区）。 */
function byteMaskToRgbaImage(mask: Uint8Array, w: number, h: number): RgbaImage {
  const out = new RgbaImage(w, h);
  const total = w * h;
  for (let i = 0; i < total; i++) {
    const a = mask[i]!;
    if (a === 0) continue;
    const o = i * 4;
    out.data[o] = 255;
    out.data[o + 1] = 64;
    out.data[o + 2] = 96;
    out.data[o + 3] = a;
  }
  return out;
}

/** 解码可选参考图 data URL 为 RgbaImage，格式损坏时直接显式报错。 */
async function decodeOptionalRef(dataUrl?: string): Promise<RgbaImage[]> {
  if (dataUrl === undefined) return [];
  const trimmed = dataUrl.trim();
  if (!trimmed) {
    throw new Error("referenceImageDataUrl 不能为空字符串");
  }
  const comma = trimmed.indexOf(",");
  const b64 = comma >= 0 ? trimmed.slice(comma + 1).trim() : trimmed;
  const bytes = Buffer.from(b64, "base64");
  if (bytes.byteLength === 0) {
    throw new Error("referenceImageDataUrl Base64 解码为空");
  }
  const img = await decodeImageBytes(bytes);
  return [img];
}

/** 裁切直通 Alpha 子矩形，用于从角色全局上下文提取目标变体 ROI 或紧缩非透明边界。 */
function cropRgbaImage(src: RgbaImage, rect: CanvasRect): RgbaImage {
  const out = new RgbaImage(rect.width, rect.height);
  for (let y = 0; y < rect.height; y++) {
    const srcRow = (rect.y + y) * src.width;
    const dstRow = y * rect.width;
    for (let x = 0; x < rect.width; x++) {
      const sIdx = (srcRow + rect.x + x) * 4;
      const dIdx = (dstRow + x) * 4;
      out.data[dIdx] = src.data[sIdx]!;
      out.data[dIdx + 1] = src.data[sIdx + 1]!;
      out.data[dIdx + 2] = src.data[sIdx + 2]!;
      out.data[dIdx + 3] = src.data[sIdx + 3]!;
    }
  }
  return out;
}

/**
 * 算子 1：生成「移除目标部件后的底图候选」，直接喂给 peelMaterial() 执行材质级精确剥离。
 * 绝不直接修改 PSD，仅返回对齐父 ROI 尺寸的候选底图与预览 PNG。
 */
export async function generateRemovedUnderlay(
  provider: ImageEditProvider,
  input: RemovedUnderlayInput,
  signal?: AbortSignal,
): Promise<RemovedUnderlayResult> {
  assertValidRgba(input.parentRoi, "parentRoi");
  const w = input.parentRoi.width;
  const h = input.parentRoi.height;
  assertNonEmptyMask(input.removeMask, w, h, "removeMask");
  const partDesc = input.partDescription.trim();
  if (!partDesc) {
    throw new Error("partDescription 不能为空");
  }
  const count = assertBoundedInt(input.count, 2, 1, MAX_CANDIDATES, "count");
  const dilatePx = assertBoundedInt(input.dilatePx, 6, 0, MAX_MASK_RADIUS, "dilatePx");
  const featherPx = assertBoundedInt(input.featherPx, 4, 0, MAX_MASK_RADIUS, "featherPx");
  const quality = input.quality === "high" ? "high" : "medium";

  const dilated = dilateByteMask(input.removeMask, w, h, dilatePx);
  const feathered = featherByteMask(dilated, w, h, featherPx);
  const maskImg = byteMaskToRgbaImage(feathered, w, h);
  const targetImg = toRgbaImage(input.parentRoi);
  const contextImg = input.characterContext ? toRgbaImage(input.characterContext) : undefined;
  const refs = await decodeOptionalRef(input.referenceImageDataUrl);

  const charDesc = input.characterDesc?.trim() ?? "";
  const charHint = charDesc ? `Character style: ${charDesc}.\n` : "";
  const prompt = [
    charHint,
    `Cleanly remove ONLY the foreground part (${partDesc}) inside the masked region, revealing a cleanly continuous underlying surface behind it.`,
    "Reconstruct continuous underlying color, shading, and texture with NO hollow rings, NO cut halos, and NO ghost outline artifacts.",
    "Preserve the exact art style, line weight, crayon/brush texture, palette, and lighting.",
    "Keep every pixel outside the masked region strictly identical in position, color, and alpha.",
  ]
    .filter((s) => s.length > 0)
    .join(" ");

  const res = await provider.edit(
    {
      target: targetImg,
      editMask: maskImg,
      context: contextImg,
      exemplars: [],
      references: refs,
      prompt,
      count,
      quality,
      modelOverride: input.modelOverride,
    },
    signal,
  );

  if (res.candidates.length === 0) {
    throw new Error("生图网关未返回任何去部件底图候选");
  }

  const candidates: UnderlayCandidate[] = [];
  for (const rawCand of res.candidates) {
    const aligned = rawCand.width === w && rawCand.height === h ? rawCand : resizeImage(rawCand, w, h);
    const underlay = fromRgbaImage(aligned);
    const previewPng = rgbaBufferToPng(underlay);
    candidates.push({ underlay, previewPng });
  }
  return { provider: res.provider, model: res.model, candidates };
}

/**
 * 基于遮罩外未编辑不透明锚点检测生图候选是否发生整图平移漂移；
 * 若在容限范围内存在显著降低锚点误差的全局刚性平移（>=3px 且误差降幅 >=28%），
 * 则先将候选图反向拉回原画坐标再执行融合，防止生图网关整体偏移引发下颌重影或切口错位。
 */
export function alignCandidateToUnmaskedAnchors(
  target: RgbaImage,
  rawCand: RgbaImage,
  feathered: Uint8Array,
): RgbaImage {
  const w = target.width;
  const h = target.height;
  const cand = rawCand.width === w && rawCand.height === h ? rawCand : resizeImage(rawCand, w, h);
  if (w < 8 || h < 8 || feathered.length !== w * h) return cand;

  const step = Math.max(2, Math.floor(Math.max(w, h) / 72));
  const rawAnchors: number[] = [];
  for (let y = 0; y < h; y += step) {
    const row = y * w;
    for (let x = 0; x < w; x += step) {
      const idx = row + x;
      if (feathered[idx]! === 0 && target.data[idx * 4 + 3]! >= 200) {
        rawAnchors.push(x, y);
      }
    }
  }
  const totalRaw = rawAnchors.length / 2;
  if (totalRaw < 36) return cand;

  const anchors: number[] = [];
  if (totalRaw <= 1000) {
    anchors.push(...rawAnchors);
  } else {
    const pickStride = Math.ceil(totalRaw / 1000);
    for (let i = 0; i < totalRaw && anchors.length < 2000; i += pickStride) {
      anchors.push(rawAnchors[i * 2]!, rawAnchors[i * 2 + 1]!);
    }
  }
  const anchorCount = anchors.length / 2;

  const tData = target.data;
  const cData = cand.data;
  const scoreShift = (dx: number, dy: number): number => {
    let errSum = 0;
    for (let k = 0; k < anchors.length; k += 2) {
      const x = anchors[k]!;
      const y = anchors[k + 1]!;
      const tIdx = (y * w + x) * 4;
      const tr = tData[tIdx]!;
      const tg = tData[tIdx + 1]!;
      const tb = tData[tIdx + 2]!;
      const ta = tData[tIdx + 3]!;
      const sx = x + dx;
      const sy = y + dy;
      let cr = 0;
      let cg = 0;
      let cb = 0;
      let ca = 0;
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
        const cIdx = (sy * w + sx) * 4;
        cr = cData[cIdx]!;
        cg = cData[cIdx + 1]!;
        cb = cData[cIdx + 2]!;
        ca = cData[cIdx + 3]!;
      }
      errSum += (Math.abs(tr - cr) + Math.abs(tg - cg) + Math.abs(tb - cb)) / 3 + 1.5 * Math.abs(ta - ca);
    }
    return errSum / anchorCount;
  };

  const baseErr = scoreShift(0, 0);
  if (baseErr <= 14) return cand;

  const maxShift = Math.min(96, Math.floor(Math.max(w, h) * 0.25));
  if (maxShift < 3) return cand;

  let coarseDx = 0;
  let coarseDy = 0;
  let coarseErr = baseErr;
  for (let dy = -maxShift; dy <= maxShift; dy += 4) {
    for (let dx = -maxShift; dx <= maxShift; dx += 4) {
      const err = scoreShift(dx, dy);
      if (err < coarseErr) {
        coarseErr = err;
        coarseDx = dx;
        coarseDy = dy;
      }
    }
  }

  let bestDx = coarseDx;
  let bestDy = coarseDy;
  let bestErr = coarseErr;
  const fLoX = Math.max(-maxShift, coarseDx - 4);
  const fHiX = Math.min(maxShift, coarseDx + 4);
  const fLoY = Math.max(-maxShift, coarseDy - 4);
  const fHiY = Math.min(maxShift, coarseDy + 4);
  for (let dy = fLoY; dy <= fHiY; dy++) {
    for (let dx = fLoX; dx <= fHiX; dx++) {
      const err = scoreShift(dx, dy);
      if (err < bestErr) {
        bestErr = err;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  if (Math.abs(bestDx) + Math.abs(bestDy) < 3 || bestErr >= baseErr * 0.72) {
    return cand;
  }

  const shifted = new RgbaImage(w, h);
  const sData = shifted.data;
  for (let y = 0; y < h; y++) {
    const sy = y + bestDy;
    if (sy < 0 || sy >= h) continue;
    const dstRow = y * w;
    const srcRow = sy * w;
    for (let x = 0; x < w; x++) {
      const sx = x + bestDx;
      if (sx < 0 || sx >= w) continue;
      const dIdx = (dstRow + x) * 4;
      const sIdx = (srcRow + sx) * 4;
      sData[dIdx] = cData[sIdx]!;
      sData[dIdx + 1] = cData[sIdx + 1]!;
      sData[dIdx + 2] = cData[sIdx + 2]!;
      sData[dIdx + 3] = cData[sIdx + 3]!;
    }
  }
  return shifted;
}

/**
 * 算子 2：局部遮挡原位补全（用于 replace_layer_pixels）：
 * 100% 硬冻结 editMask 外原图层的每个像素字节，并对补全区域施加 Color Bleed 消除透明杂边。
 */
export async function inpaintOccludedLayer(
  provider: ImageEditProvider,
  input: InpaintOccludedInput,
  signal?: AbortSignal,
): Promise<InpaintOccludedResult> {
  assertValidRgba(input.targetLayer, "targetLayer");
  const w = input.targetLayer.width;
  const h = input.targetLayer.height;
  assertNonEmptyMask(input.editMask, w, h, "editMask");
  const instruction = input.instruction.trim();
  if (!instruction) {
    throw new Error("instruction 不能为空");
  }
  const count = assertBoundedInt(input.count, 2, 1, MAX_CANDIDATES, "count");
  const dilatePx = assertBoundedInt(input.dilatePx, 0, 0, MAX_MASK_RADIUS, "dilatePx");
  const featherPx = assertBoundedInt(input.featherPx, 0, 0, MAX_MASK_RADIUS, "featherPx");
  const bleedDepth = assertBoundedInt(input.bleedDepth, 24, 0, MAX_MASK_RADIUS, "bleedDepth");
  const quality = input.quality === "high" ? "high" : "medium";

  const dilated = dilateByteMask(input.editMask, w, h, dilatePx);
  const feathered = featherByteMask(dilated, w, h, featherPx);
  const total = w * h;
  const hasCutLine = Boolean(input.erasedCutLineMask && input.erasedCutLineMask.length === total);
  if (hasCutLine && input.erasedCutLineMask) {
    for (let i = 0; i < total; i++) {
      if (input.erasedCutLineMask[i]! > 0) feathered[i] = 255;
    }
  }
  if (input.clipEditMask && input.clipEditMask.length === total) {
    for (let i = 0; i < total; i++) {
      if (feathered[i]! > input.clipEditMask[i]!) {
        feathered[i] = input.clipEditMask[i]!;
      }
    }
  }
  const maskImg = byteMaskToRgbaImage(feathered, w, h);
  const targetImg = toRgbaImage(input.targetLayer);
  const cleanTargetImg = targetImg.clone();
  if (hasCutLine && input.erasedCutLineMask) {
    for (let i = 0; i < total; i++) {
      if (input.erasedCutLineMask[i]! === 0) continue;
      const o = i * 4;
      cleanTargetImg.data[o] = 0;
      cleanTargetImg.data[o + 1] = 0;
      cleanTargetImg.data[o + 2] = 0;
      cleanTargetImg.data[o + 3] = 0;
    }
  }
  const contextImg = input.context ? toRgbaImage(input.context) : undefined;
  const refs = await decodeOptionalRef(input.referenceImageDataUrl);

  const charDesc = input.characterDesc?.trim() ?? "";
  const charHint = charDesc ? `Character style: ${charDesc}.\n` : "";
  const prompt = [
    charHint,
    `Reconstruct the occluded underlying area inside the masked region for motion-ready 2D rigging: ${instruction}.`,
    "Paint a continuous 25-45px joint-tuck overpaint margin behind joints, necks, collars, sleeves, cuffs, skirts, ankles, and ear roots so extreme rotation or bending never exposes gaps.",
    "Completely erase any leftover dark neighbor contour line along the joint cut seam, and do NOT draw any horizontal or transverse closing outline cap across the hidden tucked root end.",
    "NEVER copy pixels, clothing fabric, or shadows from occluding foreground layers into the masked area; keep unmasked pixels strictly anchored with zero positional shift, and NEVER duplicate or shift facial features (eyes, cheeks, beak, mouth).",
    "Match surrounding stroke weight, texture, and color palette seamlessly with zero dark cut-line halo and zero interior transparent holes, while keeping exterior background outside the part silhouette transparent.",
  ]
    .filter((s) => s.length > 0)
    .join(" ");

  const res = await provider.edit(
    {
      target: cleanTargetImg,
      editMask: maskImg,
      context: contextImg,
      exemplars: [],
      references: refs,
      prompt,
      count,
      quality,
      modelOverride: input.modelOverride,
    },
    signal,
  );

  if (res.candidates.length === 0) {
    throw new Error("生图网关未返回任何遮挡补全候选");
  }

  const origData = input.targetLayer.data;
  const candidates: InpaintLayerCandidate[] = [];

  for (const rawCand of res.candidates) {
    const alignedCand = alignCandidateToUnmaskedAnchors(cleanTargetImg, rawCand, feathered);
    const fused = fuseGeneratedPatch(cleanTargetImg, alignedCand, maskImg, bleedDepth);
    const bledFull = bleedDepth > 0 ? applyColorBleed(fused.fusedPreview, bleedDepth) : fused.fusedPreview;
    const layer = fromRgbaImage(bledFull);
    // 严格回写原遮罩外像素原始字节，确保 Color Bleed 与生图波动零侵入未编辑区。
    for (let i = 0; i < total; i++) {
      if (feathered[i]! > 0) continue;
      const o = i * 4;
      layer.data[o] = origData[o]!;
      layer.data[o + 1] = origData[o + 1]!;
      layer.data[o + 2] = origData[o + 2]!;
      layer.data[o + 3] = origData[o + 3]!;
    }
    const patchOnly = fromRgbaImage(fused.patchOnly);
    const previewPng = rgbaBufferToPng(layer);
    candidates.push({ layer, patchOnly, previewPng });
  }

  return { provider: res.provider, model: res.model, candidates };
}

/**
 * 算子 3：透明底附件/变体部件生成（表情替换、飘带、悬浮灯泡等道具）：
 * 自动剥除残留纯色背景、紧缩非透明边界并执行 Color Bleed，精确返回对齐主画布的矩形定位。
 */
export async function generateAttachmentVariant(
  provider: ImageEditProvider,
  input: AttachmentVariantInput,
  signal?: AbortSignal,
): Promise<AttachmentVariantResult> {
  assertValidRgba(input.characterContext, "characterContext");
  const rect = input.targetRect;
  const rectVals = [rect.x, rect.y, rect.width, rect.height];
  if (!rectVals.every((v) => Number.isInteger(v)) || rect.width <= 0 || rect.height <= 0) {
    throw new Error(`targetRect 必须为正宽高整数矩形（当前 ${JSON.stringify(rect)}）`);
  }
  const cw = input.characterContext.width;
  const ch = input.characterContext.height;
  if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > cw || rect.y + rect.height > ch) {
    throw new Error(
      `targetRect (${rect.x}, ${rect.y}, ${rect.width}x${rect.height}) 超出角色上下文尺寸 ${cw}x${ch}`,
    );
  }
  const desc = input.description.trim();
  if (!desc) {
    throw new Error("description 不能为空");
  }
  const count = assertBoundedInt(input.count, 2, 1, MAX_CANDIDATES, "count");
  const bleedDepth = assertBoundedInt(input.bleedDepth, 24, 0, MAX_MASK_RADIUS, "bleedDepth");
  const quality = input.quality === "high" ? "high" : "medium";

  const fullCtxImg = toRgbaImage(input.characterContext);
  const ctxRoi = cropRgbaImage(fullCtxImg, rect);
  const blankTarget = new RgbaImage(rect.width, rect.height);
  const fullMaskBytes = new Uint8Array(rect.width * rect.height).fill(255);
  const fullMask = byteMaskToRgbaImage(fullMaskBytes, rect.width, rect.height);
  const refs = await decodeOptionalRef(input.referenceImageDataUrl);

  const charDesc = input.characterDesc?.trim() ?? "";
  const charHint = charDesc ? `Character style: ${charDesc}.\n` : "";
  const prompt = [
    charHint,
    `Synthesize an isolated, transparent-background 2D rig attachment layer: ${desc}.`,
    "Align proportions and placement to the provided context ROI and artist reference.",
    "Draw ONLY the requested part with crisp edges and keep all surrounding background 100% transparent.",
  ]
    .filter((s) => s.length > 0)
    .join(" ");

  const res = await provider.edit(
    {
      target: blankTarget,
      editMask: fullMask,
      context: ctxRoi,
      exemplars: [],
      references: refs,
      prompt,
      count,
      quality,
      modelOverride: input.modelOverride,
    },
    signal,
  );

  if (res.candidates.length === 0) {
    throw new Error("生图网关未返回任何变体附件候选");
  }

  const candidates: VariantCandidate[] = [];
  for (let i = 0; i < res.candidates.length; i++) {
    const rawCand = res.candidates[i]!;
    const aligned =
      rawCand.width === rect.width && rawCand.height === rect.height
        ? rawCand
        : resizeImage(rawCand, rect.width, rect.height);
    const stripped = stripUniformBackdrop(aligned);
    const bounds = nonTransparentBounds(stripped);
    if (!bounds) {
      throw new Error(`第 ${i + 1} 张变体候选图抠除底色后全透明，无法生成有效附件图层`);
    }
    const trimmed = cropRgbaImage(stripped, bounds);
    const bled = bleedDepth > 0 ? applyColorBleed(trimmed, bleedDepth) : trimmed;
    const rgba = fromRgbaImage(bled);
    const canvasRect: CanvasRect = {
      x: rect.x + bounds.x,
      y: rect.y + bounds.y,
      width: bounds.width,
      height: bounds.height,
    };
    const previewPng = rgbaBufferToPng(rgba);
    candidates.push({ rgba, canvasRect, previewPng });
  }

  return { provider: res.provider, model: res.model, candidates };
}

/**
 * 引擎无关的拆图生图适配器门面：
 * 绑定已配置的 ImageEditProvider，统一暴露去部件底图生成、局部遮挡补全与独立变体附件生成三个纯候选算子。
 */
export class DecomposeInpaintAdapter {
  constructor(readonly provider: ImageEditProvider) {}

  /** 生成去部件底图候选，供 peelMaterial() 精确分离前景与底图。 */
  generateRemovedUnderlay(input: RemovedUnderlayInput, signal?: AbortSignal): Promise<RemovedUnderlayResult> {
    return generateRemovedUnderlay(this.provider, input, signal);
  }

  /** 生成遮挡补全后的整层像素候选，遮罩外 100% 原始字节冻结。 */
  inpaintOccludedLayer(input: InpaintOccludedInput, signal?: AbortSignal): Promise<InpaintOccludedResult> {
    return inpaintOccludedLayer(this.provider, input, signal);
  }

  /** 生成去底、紧缩并对齐主画布坐标的透明附件变体候选。 */
  generateAttachmentVariant(input: AttachmentVariantInput, signal?: AbortSignal): Promise<AttachmentVariantResult> {
    return generateAttachmentVariant(this.provider, input, signal);
  }
}

/** 基于项目生图配置直接构建拆图生图适配器，严格遵循配置与协议一一对应。 */
export function createDecomposeInpaintAdapter(cfg: ImageConfig, log: Logger): DecomposeInpaintAdapter {
  const provider = createImageProvider(cfg, log);
  return new DecomposeInpaintAdapter(provider);
}

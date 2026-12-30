/**
 * TS/JS 拆图脚本确定性 SDK：运行于 `@anthropic-ai/sandbox-runtime` 沙箱子进程内，
 * 零序列化复用 C 层自愈、掩码重分配、去晕、接缝精修、OpenCV 与 sharp 原语。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { applyColorBleed } from "../inpaint/color-bleed";
import { extractChromaKey } from "./chroma-key";
import { loadOpenCv } from "./cv-register";
import { fastCropRgba, fastDecodeImage, fastPngEncode, fastResizeRgba } from "./fast-image";
import { healEnclosedPinholes } from "./l2d-audit";
import {
  analyzeLayerIslands,
  defringeLayerEdge,
  eraseLayerRegion,
  inspectLayerArtifacts,
  restoreLayerFromSource,
} from "./layer-cleanup";
import {
  applyAcceleratorPostProcess,
  buildSelectionMask,
  computeMaskReassignment,
} from "./layer-postprocess";
import { computeLocalBleedFill } from "./local-bleed-inpaint";
import { compositeSourceOver, fromRgbaImage, toRgbaImage } from "./rgba-utils";
import { featherSeamEdge, matchGrainAndTone, measureTextureGrain } from "./seam-polish";
import { applyAffineClonePatch, fillClosedInteriorHoles } from "./texture-patch";
import {
  auditPreBackfillDrift,
  diffMatteFromUnderlay,
  extractResidualAccessories,
} from "./self-heal";
import type { RgbaBuffer } from "./types";

export interface ScriptLayerManifestItem {
  lyid: number;
  name: string;
  left: number;
  top: number;
  width: number;
  height: number;
  opacity: number;
  hidden: boolean;
  blendMode: string;
  clipping: boolean;
  file: string;
  groupPath?: string[];
  parentGroupLyid?: number | null;
  variantRole?: string;
  tags?: string[];
}

export interface ScriptGroupManifestItem {
  lyid: number;
  name: string;
  path: string[];
  parentGroupLyid: number | null;
  hidden: boolean;
}

export interface ScriptManifest {
  revId: string;
  canvas: { width: number; height: number };
  originalFile: string;
  layers: ScriptLayerManifestItem[];
  groups?: ScriptGroupManifestItem[];
}

export type ScriptAction =
  | {
      type: "replace";
      lyid: number;
      file: string;
      left: number;
      top: number;
      width: number;
      height: number;
    }
  | {
      type: "add";
      name: string;
      file: string;
      left: number;
      top: number;
      width: number;
      height: number;
      group?: string;
      index?: number;
      hidden?: boolean;
      variantRole?: "base" | "variant" | "prop" | "reference";
      tags?: string[];
    }
  | { type: "delete"; lyids: number[] }
  | { type: "rename"; lyid: number; newName: string }
  | {
      type: "createGroup";
      name: string;
      parentGroup?: string | null;
      index?: number;
      hidden?: boolean;
    }
  | {
      type: "move";
      refs: Array<number | string>;
      targetGroup: string | null;
      index?: number;
    }
  | {
      type: "props";
      lyid: number;
      hidden?: boolean;
      opacity?: number;
      blendMode?: string;
      clipping?: boolean;
      left?: number;
      top?: number;
      tags?: string[];
      variantRole?: "base" | "variant" | "prop" | "reference";
    };

export interface ScriptPreviewRecord {
  label: string;
  file: string;
  width: number;
  height: number;
}

export interface ScriptOutputResult {
  committed: boolean;
  summary?: string;
  actions: ScriptAction[];
  previews: ScriptPreviewRecord[];
}

/** 裁切直通 Alpha RGBA 到紧致非透明包围盒（保留 >= minAlpha 像素），并可选施加 color bleed。 */
export function tightCrop(
  rgba: RgbaBuffer,
  opts?: { minAlpha?: number; bleedDepth?: number },
): { rgba: RgbaBuffer; left: number; top: number } | null {
  const minA = opts?.minAlpha ?? 1;
  const { width: w, height: h, data } = rgba;
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (data[(row + x) * 4 + 3]! < minA) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < x0 || y1 < y0) return null;
  const outW = x1 - x0 + 1;
  const outH = y1 - y0 + 1;
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const srcOff = ((y0 + y) * w + x0) * 4;
    const dstOff = y * outW * 4;
    out.set(data.subarray(srcOff, srcOff + outW * 4), dstOff);
  }
  let res: RgbaBuffer = { width: outW, height: outH, data: out };
  if (opts?.bleedDepth && opts.bleedDepth > 0) {
    res = fromRgbaImage(applyColorBleed(toRgbaImage(res), opts.bleedDepth));
  }
  return { rgba: res, left: x0, top: y0 };
}

function expandToCanvas(rgba: RgbaBuffer, left: number, top: number, cw: number, ch: number): RgbaBuffer {
  const out = new Uint8ClampedArray(cw * ch * 4);
  const { width: lw, height: lh, data: sd } = rgba;
  const ox = Math.round(left);
  const oy = Math.round(top);
  for (let y = 0; y < lh; y++) {
    const dy = y + oy;
    if (dy < 0 || dy >= ch) continue;
    const sRow = y * lw;
    const dRow = dy * cw;
    for (let x = 0; x < lw; x++) {
      const dx = x + ox;
      if (dx < 0 || dx >= cw) continue;
      const si = (sRow + x) * 4;
      const di = (dRow + dx) * 4;
      out[di] = sd[si]!;
      out[di + 1] = sd[si + 1]!;
      out[di + 2] = sd[si + 2]!;
      out[di + 3] = sd[si + 3]!;
    }
  }
  return { width: cw, height: ch, data: out };
}

/** 仅在交集 ROI 原地执行直通 Alpha Source-Over 合成，避免 4K 画布逐层扩图分配。 */
function compositeRegionOverInPlace(dst: RgbaBuffer, src: RgbaBuffer, left: number, top: number): void {
  const cw = dst.width;
  const ch = dst.height;
  const lw = src.width;
  const lh = src.height;
  const ox = Math.round(left);
  const oy = Math.round(top);
  const sx0 = Math.max(0, -ox);
  const sy0 = Math.max(0, -oy);
  const sx1 = Math.min(lw, cw - ox);
  const sy1 = Math.min(lh, ch - oy);
  if (sx1 <= sx0 || sy1 <= sy0) return;
  const dd = dst.data;
  const sd = src.data;
  for (let y = sy0; y < sy1; y++) {
    const sRow = y * lw;
    const dRow = (y + oy) * cw;
    for (let x = sx0; x < sx1; x++) {
      const si = (sRow + x) * 4;
      const aByte = sd[si + 3]!;
      if (aByte === 0) continue;
      const di = (dRow + x + ox) * 4;
      if (aByte === 255) {
        dd[di] = sd[si]!;
        dd[di + 1] = sd[si + 1]!;
        dd[di + 2] = sd[si + 2]!;
        dd[di + 3] = 255;
        continue;
      }
      const ta = aByte / 255;
      const ba = dd[di + 3]! / 255;
      const invTa = 1 - ta;
      const outA = ta + ba * invTa;
      if (outA <= 1e-6) continue;
      const factor = ba * invTa;
      dd[di] = Math.round((sd[si]! * ta + dd[di]! * factor) / outA);
      dd[di + 1] = Math.round((sd[si + 1]! * ta + dd[di + 1]! * factor) / outA);
      dd[di + 2] = Math.round((sd[si + 2]! * ta + dd[di + 2]! * factor) / outA);
      dd[di + 3] = Math.round(outA * 255);
    }
  }
}

function isRgbaBuffer(v: RgbaBuffer | Buffer | Uint8Array): v is RgbaBuffer {
  return typeof v === "object" && v !== null && "width" in v && "height" in v && "data" in v;
}

/** 创建沙箱脚本运行上下文：所有写入先暂存在 out/ 目录，仅显式 commit 后由宿主原子入库。 */
export function createScriptContext(workDir = process.env.LIVE2D_WORK_DIR ?? process.cwd()) {
  const manifestPath = join(workDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ScriptManifest;
  const outDir = join(workDir, "out");
  mkdirSync(outDir, { recursive: true });

  const layerById = new Map<number, ScriptLayerManifestItem>();
  const layerByName = new Map<string, ScriptLayerManifestItem>();
  for (const l of manifest.layers) {
    layerById.set(l.lyid, l);
    layerByName.set(l.name, l);
  }

  const actions: ScriptAction[] = [];
  const previews: ScriptPreviewRecord[] = [];
  let committed = false;
  let commitSummary: string | undefined;
  let fileSeq = 0;
  let previewSeq = 0;
  let origCache: RgbaBuffer | null = null;

  const findMeta = (ref: number | string): ScriptLayerManifestItem => {
    const hit = typeof ref === "number" ? layerById.get(ref) : layerByName.get(ref);
    if (!hit) throw new Error(`未找到图层: ${String(ref)}`);
    return hit;
  };

  const writeRgbaOut = async (rgba: RgbaBuffer, prefix: string): Promise<string> => {
    const fname = `${prefix}-${++fileSeq}.png`;
    const png = await fastPngEncode(rgba);
    writeFileSync(join(outDir, fname), png);
    return fname;
  };

  const loadOriginal = async (): Promise<RgbaBuffer> => {
    if (!origCache) {
      const bytes = readFileSync(join(workDir, manifest.originalFile));
      origCache = await fastDecodeImage(bytes);
    }
    return {
      width: origCache.width,
      height: origCache.height,
      data: new Uint8ClampedArray(origCache.data),
    };
  };

  const loadLayer = async (ref: number | string): Promise<{ meta: ScriptLayerManifestItem; rgba: RgbaBuffer }> => {
    const meta = findMeta(ref);
    const rgba = await fastDecodeImage(readFileSync(join(workDir, meta.file)));
    return { meta, rgba };
  };

  const loadLayerFull = async (ref: number | string): Promise<{ meta: ScriptLayerManifestItem; rgba: RgbaBuffer }> => {
    const { meta, rgba } = await loadLayer(ref);
    return {
      meta,
      rgba: expandToCanvas(rgba, meta.left, meta.top, manifest.canvas.width, manifest.canvas.height),
    };
  };

  const composite = async (lyids?: number[]): Promise<RgbaBuffer> => {
    const cw = manifest.canvas.width;
    const ch = manifest.canvas.height;
    const allow = lyids ? new Set(lyids) : null;
    const acc: RgbaBuffer = { width: cw, height: ch, data: new Uint8ClampedArray(cw * ch * 4) };
    for (const meta of manifest.layers) {
      if (allow ? !allow.has(meta.lyid) : meta.hidden) continue;
      const { rgba } = await loadLayer(meta.lyid);
      compositeRegionOverInPlace(acc, rgba, meta.left, meta.top);
    }
    return acc;
  };

  const replaceLayer = async (
    lyidOrName: number | string,
    rgba: RgbaBuffer,
    opts?: { left?: number; top?: number; trim?: boolean; bleedDepth?: number },
  ): Promise<void> => {
    const meta = findMeta(lyidOrName);
    let saveRgba = rgba;
    let left = opts?.left ?? meta.left;
    let top = opts?.top ?? meta.top;
    if (opts?.trim) {
      const cropped = tightCrop(rgba, { bleedDepth: opts.bleedDepth });
      if (!cropped) throw new Error(`replaceLayer(${meta.lyid}) 裁切后为空图层，请改用 deleteLayers`);
      // 若传入全画布尺寸缓冲且未显式指定偏移，默认按原点 (0,0) 叠加裁切偏移；否则保留局部层原有 (meta.left, meta.top)。
      const isFullCanvas = rgba.width === manifest.canvas.width && rgba.height === manifest.canvas.height;
      const baseLeft = opts.left ?? (isFullCanvas ? 0 : meta.left);
      const baseTop = opts.top ?? (isFullCanvas ? 0 : meta.top);
      saveRgba = cropped.rgba;
      left = baseLeft + cropped.left;
      top = baseTop + cropped.top;
    }
    const file = await writeRgbaOut(saveRgba, `replace-${meta.lyid}`);
    actions.push({
      type: "replace",
      lyid: meta.lyid,
      file,
      left: Math.round(left),
      top: Math.round(top),
      width: saveRgba.width,
      height: saveRgba.height,
    });
  };

  const addLayer = async (
    name: string,
    rgba: RgbaBuffer,
    opts?: {
      left?: number;
      top?: number;
      group?: string;
      index?: number;
      hidden?: boolean;
      trim?: boolean;
      bleedDepth?: number;
      variantRole?: "base" | "variant" | "prop" | "reference";
      tags?: string[];
    },
  ): Promise<void> => {
    let saveRgba = rgba;
    let left = opts?.left ?? 0;
    let top = opts?.top ?? 0;
    if (opts?.trim) {
      const cropped = tightCrop(rgba, { bleedDepth: opts.bleedDepth });
      if (!cropped) throw new Error(`addLayer(${name}) 裁切后为空图层`);
      saveRgba = cropped.rgba;
      left = (opts.left ?? 0) + cropped.left;
      top = (opts.top ?? 0) + cropped.top;
    }
    const file = await writeRgbaOut(saveRgba, "add");
    actions.push({
      type: "add",
      name,
      file,
      left: Math.round(left),
      top: Math.round(top),
      width: saveRgba.width,
      height: saveRgba.height,
      ...(opts?.group !== undefined ? { group: opts.group } : {}),
      ...(opts?.index !== undefined ? { index: opts.index } : {}),
      ...(opts?.hidden !== undefined ? { hidden: opts.hidden } : {}),
      ...(opts?.variantRole ? { variantRole: opts.variantRole } : {}),
      ...(opts?.tags ? { tags: opts.tags } : {}),
    });
  };

  /** 在当前批处理修订内幂等创建 PSD 分组文件夹（parentGroup 支持 "/" 嵌套路径）。 */
  const createGroup = (
    name: string,
    opts?: { parentGroup?: string | null; index?: number; hidden?: boolean },
  ): void => {
    actions.push({
      type: "createGroup",
      name,
      ...(opts?.parentGroup !== undefined ? { parentGroup: opts.parentGroup } : {}),
      ...(opts?.index !== undefined ? { index: opts.index } : {}),
      ...(opts?.hidden !== undefined ? { hidden: opts.hidden } : {}),
    });
  };

  /** 将已有或同脚本刚新增的图层移入目标 PSD 分组（传 null 移回根目录）。 */
  const moveLayers = (
    refs: Array<number | string>,
    targetGroup: string | null,
    opts?: { index?: number },
  ): void => {
    if (refs.length === 0) return;
    actions.push({
      type: "move",
      refs: [...refs],
      targetGroup,
      ...(opts?.index !== undefined ? { index: opts.index } : {}),
    });
  };

  const deleteLayers = (refs: Array<number | string>): void => {
    const lyids = refs.map((r) => findMeta(r).lyid);
    if (lyids.length > 0) actions.push({ type: "delete", lyids });
  };

  const renameLayer = (ref: number | string, newName: string): void => {
    const meta = findMeta(ref);
    actions.push({ type: "rename", lyid: meta.lyid, newName });
  };

  const setLayerProps = (
    ref: number | string,
    props: {
      hidden?: boolean;
      opacity?: number;
      blendMode?: string;
      clipping?: boolean;
      left?: number;
      top?: number;
      tags?: string[];
      variantRole?: "base" | "variant" | "prop" | "reference";
    },
  ): void => {
    const meta = findMeta(ref);
    actions.push({ type: "props", lyid: meta.lyid, ...props });
  };

  const preview = async (img: RgbaBuffer | Buffer | Uint8Array, label = "preview"): Promise<void> => {
    const fname = `preview-${++previewSeq}.png`;
    let png: Buffer;
    let w: number;
    let h: number;
    if (isRgbaBuffer(img)) {
      png = await fastPngEncode(img);
      w = img.width;
      h = img.height;
    } else {
      const rawBuf = Buffer.from(img);
      const meta = await sharp(rawBuf).metadata();
      if (meta.format === "png") {
        png = rawBuf;
        w = meta.width ?? 0;
        h = meta.height ?? 0;
      } else {
        const conv = await sharp(rawBuf).png().toBuffer({ resolveWithObject: true });
        png = conv.data;
        w = conv.info.width;
        h = conv.info.height;
      }
    }
    writeFileSync(join(outDir, fname), png);
    previews.push({ label, file: fname, width: w, height: h });
  };

  const flush = (): void => {
    const result: ScriptOutputResult = {
      committed,
      ...(commitSummary ? { summary: commitSummary } : {}),
      actions,
      previews,
    };
    writeFileSync(join(outDir, "result.json"), JSON.stringify(result, null, 2));
  };

  const commit = (summary: string): void => {
    committed = true;
    commitSummary = summary.trim() || "script-edit";
    flush();
  };

  return {
    workDir,
    revId: manifest.revId,
    canvas: manifest.canvas,
    layers: manifest.layers,
    groups: manifest.groups ?? [],
    loadOriginal,
    loadLayer,
    loadLayerFull,
    composite,
    replaceLayer,
    addLayer,
    createGroup,
    moveLayers,
    deleteLayers,
    renameLayer,
    setLayerProps,
    preview,
    commit,
    flush,
    ops: {
      diffMatteFromUnderlay,
      extractResidualAccessories,
      auditPreBackfillDrift,
      computeMaskReassignment,
      buildSelectionMask,
      applyAcceleratorPostProcess,
      healEnclosedPinholes,
      computeLocalBleedFill,
      eraseLayerRegion,
      restoreLayerFromSource,
      defringeRgba: defringeLayerEdge,
      inspectArtifacts: inspectLayerArtifacts,
      analyzeLayerIslands,
      polishSeam: featherSeamEdge,
      measureTextureGrain,
      matchGrainAndTone,
      applyAffineClonePatch,
      fillClosedInteriorHoles,
      chromaKey: extractChromaKey,
      fastCropRgba,
      fastResizeRgba,
      fastPngEncode,
      fastDecodeImage,
      compositeSourceOver,
      expandToCanvas,
      tightCrop,
      loadOpenCv,
      sharp,
    },
  };
}

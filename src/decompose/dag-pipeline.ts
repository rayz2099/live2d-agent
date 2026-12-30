/**
 * Clean-Room Live2D 分级 DAG 拆层编排器。
 *
 * 特点：
 * 1. 全分辨率原图直传（严禁上传前缩略），通过 SHA-256 原子磁盘缓存与 600s 超时保护慢网速；
 * 2. 双后端可插拔：支持 `ming-image`（本地 GPU 宏观+ROI）、`gemini-interactions`（云端原生 RGBA 并发 `P2 ∥ P3`）及 `hybrid`（P1 走本地 Ming-Image，P2/P3/P4 走云端并发）；
 * 3. 自动执行特征相似变换预配准、长鬓发框外接续、后发覆盖条件衬底、眼部左右最小 Alpha 列劈分、眼白针孔分档自愈与全分辨率原画回填；
 * 4. 完成后写入单条干净 PSD 修订并返回结构化质检摘要，绝不越权触发 `l2d_auto_rig`。
 */
import { join } from "node:path";
import { rm } from "node:fs/promises";
import type { ImageConfig } from "../config";
import type { Logger } from "../log";
import { importPsdInWorker, indexNodes, type PsdDocEditOp, type PsdDocLayerNode, type PsdDocNode, type PsdDocStore } from "../psd-doc";
import { createImageProvider } from "../inpaint/provider";
import { isMultiLayerImageProvider, type GeminiInteractionsProvider } from "../inpaint/gemini-interactions";
import { estimateSimilarityTransform, warpRgbaPremultiplied, type SimilarityTransform } from "./cv-register";
import { DecomposeDiskCache, type CachedLayerEntry } from "./dag-cache";
import {
  buildBodyPassSpec,
  buildClosedEyesPassSpec,
  buildEyesPassSpec,
  buildFacePassSpec,
  buildHairPassSpec,
  buildMouthRefPassSpec,
  buildMouthSplitPassSpec,
  type DagPassSpec,
  type PipelineBackend,
  type PipelineTier,
} from "./dag-presets";
import { fastCropRgba, fastDecodeImage, fastPngEncode, fitFullFrameToInput, hasTransparentCanvasBorder } from "./fast-image";
import {
  auditRearHairCoverage,
  compositeRearHairUnderlay,
  healEnclosedPinholes,
  runL2dLayerAudit,
  type L2dAuditLayerInput,
  type L2dAuditReport,
} from "./l2d-audit";
import { runDagSelfHealAndPostProcess } from "./self-heal";
import { compositeSourceOver, writeFileAtomic } from "./rgba-utils";
import { loadOriginalCanvasRgba } from "./service-accel-ops";
import { DecomposeServiceError, UniqueNameRegistry } from "./service-helpers";
import type {
  AcceleratorConfig,
  AcceleratorOutput,
  CanvasRect,
  DecomposeAcceleratorPort,
  RgbaBuffer,
} from "./types";

export interface PipelineJobView {
  jobId: string;
  sessionId: string;
  tier: PipelineTier;
  backendRequested: PipelineBackend;
  backendUsed?: "ming-image" | "gemini-interactions" | "hybrid";
  status: "queued" | "running" | "done" | "error" | "cancelled";
  phase:
    | "queued"
    | "p1_body"
    | "p2_p3_head"
    | "rear_hair_check"
    | "p4_eyes"
    | "commercial_parts"
    | "postprocess_audit"
    | "committing"
    | "done"
    | "error"
    | "cancelled";
  elapsedSec: number;
  stageTimings: Record<string, number>;
  cacheHits: string[];
  notes: string[];
  revId?: string;
  layerCount?: number;
  l2dAudit?: L2dAuditReport;
  error?: string;
  createdAt: string;
  finishedAt?: string;
}

export interface RunDagPipelineInput {
  tier?: PipelineTier;
  backend?: PipelineBackend;
  acceleratorName?: string;
  customParts?: string[];
  bypassCache?: boolean;
  preserveSourcePixels?: boolean;
  preserveSourceAlpha?: boolean;
  autoOrderLayers?: boolean;
  autoSelfHeal?: boolean;
}

export interface DagPipelineDeps {
  sessionId: string;
  psdDoc: PsdDocStore;
  decomposeDir: string;
  cache?: DecomposeDiskCache;
  imageConfig?: ImageConfig;
  accelerators?: Record<string, AcceleratorConfig>;
  acceleratorFactory?: (cfg: AcceleratorConfig) => DecomposeAcceleratorPort;
  log?: Logger;
  onProgress?: (patch: Partial<PipelineJobView>) => void;
}

export interface DagPipelineResult {
  revId: string;
  tier: PipelineTier;
  backendUsed: "ming-image" | "gemini-interactions" | "hybrid";
  layerCount: number;
  stageTimings: Record<string, number>;
  cacheHits: string[];
  notes: string[];
  l2dAudit: L2dAuditReport;
}

interface InternalPipelineJob {
  view: PipelineJobView;
  startedMs: number;
  ctrl: AbortController;
}

const SILENT_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() { return SILENT_LOG; },
} as unknown as Logger;

/** 进程级 DAG 拆层异步任务仓储。 */
export class DecomposePipelineJobStore {
  private readonly jobs = new Map<string, InternalPipelineJob>();

  create(params: {
    sessionId: string;
    tier: PipelineTier;
    backend: PipelineBackend;
  }): { job: PipelineJobView; signal: AbortSignal } {
    const jobId = `dag-${crypto.randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const ctrl = new AbortController();
    const view: PipelineJobView = {
      jobId,
      sessionId: params.sessionId,
      tier: params.tier,
      backendRequested: params.backend,
      status: "queued",
      phase: "queued",
      elapsedSec: 0,
      stageTimings: {},
      cacheHits: [],
      notes: [],
      createdAt: new Date(now).toISOString(),
    };
    this.jobs.set(jobId, { view, startedMs: now, ctrl });
    // 淘汰过旧已完成记录，限制内存驻留。
    if (this.jobs.size > 24) {
      const doneList = [...this.jobs.values()]
        .filter((j) => j.view.status === "done" || j.view.status === "error" || j.view.status === "cancelled")
        .sort((a, b) => a.startedMs - b.startedMs);
      while (this.jobs.size > 24 && doneList.length > 0) {
        this.jobs.delete(doneList.shift()!.view.jobId);
      }
    }
    return { job: structuredClone(view), signal: ctrl.signal };
  }

  update(jobId: string, patch: Partial<PipelineJobView>): PipelineJobView | null {
    const rec = this.jobs.get(jobId);
    if (!rec) return null;
    if (rec.view.status === "cancelled" && patch.status && patch.status !== "cancelled") {
      return structuredClone(rec.view);
    }
    Object.assign(rec.view, patch);
    if (patch.status === "done" || patch.status === "error" || patch.status === "cancelled") {
      rec.view.finishedAt = rec.view.finishedAt ?? new Date().toISOString();
    }
    rec.view.elapsedSec = Math.max(0, Math.round(((Date.now() - rec.startedMs) / 1000) * 100) / 100);
    return structuredClone(rec.view);
  }

  get(sessionId: string, jobId: string): PipelineJobView | null {
    const rec = this.jobs.get(jobId);
    if (!rec || rec.view.sessionId !== sessionId) return null;
    if (rec.view.status === "queued" || rec.view.status === "running") {
      rec.view.elapsedSec = Math.max(0, Math.round(((Date.now() - rec.startedMs) / 1000) * 100) / 100);
    }
    return structuredClone(rec.view);
  }

  getActiveForSession(sessionId: string): PipelineJobView | null {
    let best: InternalPipelineJob | null = null;
    for (const rec of this.jobs.values()) {
      if (rec.view.sessionId !== sessionId) continue;
      if (rec.view.status !== "queued" && rec.view.status !== "running") continue;
      if (!best || rec.startedMs > best.startedMs) best = rec;
    }
    if (!best) return null;
    best.view.elapsedSec = Math.max(0, Math.round(((Date.now() - best.startedMs) / 1000) * 100) / 100);
    return structuredClone(best.view);
  }

  cancel(sessionId: string, jobId: string): PipelineJobView | null {
    const rec = this.jobs.get(jobId);
    if (!rec || rec.view.sessionId !== sessionId) return null;
    if (rec.view.status === "done" || rec.view.status === "error" || rec.view.status === "cancelled") {
      return structuredClone(rec.view);
    }
    rec.ctrl.abort();
    rec.view.status = "cancelled";
    rec.view.phase = "cancelled";
    rec.view.finishedAt = new Date().toISOString();
    rec.view.elapsedSec = Math.max(0, Math.round(((Date.now() - rec.startedMs) / 1000) * 100) / 100);
    return structuredClone(rec.view);
  }
}

export const globalDecomposePipelineJobs = new DecomposePipelineJobStore();

interface PositionedLayer {
  name: string;
  rgba: RgbaBuffer;
  left: number;
  top: number;
  hidden?: boolean;
  variantRole?: "base" | "variant" | "prop" | "reference";
  tags?: string[];
}

function tightAlphaBox(rgba: RgbaBuffer, thresh = 16): CanvasRect | null {
  const { width: w, height: h, data } = rgba;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (data[(row + x) * 4 + 3]! < thresh) continue;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  if (x1 < x0 || y1 < y0) return null;
  return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

function squareCropInCanvas(box: CanvasRect, cw: number, ch: number, expand = 1.15, clampHeightFactor?: number): CanvasRect {
  const effH = clampHeightFactor ? Math.min(box.height, Math.round(box.width * clampHeightFactor)) : box.height;
  const side = Math.min(Math.max(cw, ch), Math.max(64, Math.round(Math.max(box.width, effH) * expand)));
  const cx = box.x + box.width / 2;
  const cy = box.y + effH / 2;
  const w = Math.min(side, cw);
  const h = Math.min(side, ch);
  const x = Math.max(0, Math.min(cw - w, Math.round(cx - w / 2)));
  const y = Math.max(0, Math.min(ch - h, Math.round(cy - h / 2)));
  return { x, y, width: w, height: h };
}

function expandToCanvas(layer: PositionedLayer, cw: number, ch: number): RgbaBuffer {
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

/** 在眼对中心 ±20% 范围内寻找 alpha>=16 像素最少的列，将对称双侧部件切分为 _R（画面左）与 _L（画面右）。 */
export function splitLeftRight(rgba: RgbaBuffer, baseName: string): PositionedLayer[] {
  const box = tightAlphaBox(rgba, 16);
  if (!box || box.width < 12) return [{ name: baseName, rgba, left: 0, top: 0 }];
  const cx = Math.round(box.x + box.width / 2);
  const halfWin = Math.max(2, Math.round(box.width * 0.2));
  const lo = Math.max(box.x + 1, cx - halfWin);
  const hi = Math.min(box.x + box.width - 2, cx + halfWin);
  let bestCol = cx;
  let bestCount = Infinity;
  let bestDist = Infinity;
  for (let x = lo; x <= hi; x++) {
    let cnt = 0;
    for (let y = box.y; y < box.y + box.height; y++) {
      if (rgba.data[(y * rgba.width + x) * 4 + 3]! >= 16) cnt++;
    }
    const dist = Math.abs(x - cx);
    if (cnt < bestCount || (cnt === bestCount && dist < bestDist)) {
      bestCount = cnt;
      bestDist = dist;
      bestCol = x;
    }
  }
  const makeHalf = (xStart: number, xEnd: number, name: string): PositionedLayer | null => {
    const out = new Uint8ClampedArray(rgba.width * rgba.height * 4);
    let opaque = 0;
    for (let y = box.y; y < box.y + box.height; y++) {
      const ro = y * rgba.width;
      for (let x = xStart; x < xEnd; x++) {
        const o = (ro + x) * 4;
        if (rgba.data[o + 3]! >= 16) opaque++;
        out[o] = rgba.data[o]!;
        out[o + 1] = rgba.data[o + 1]!;
        out[o + 2] = rgba.data[o + 2]!;
        out[o + 3] = rgba.data[o + 3]!;
      }
    }
    if (opaque < 8) return null;
    return { name, rgba: { width: rgba.width, height: rgba.height, data: out }, left: 0, top: 0 };
  };
  const rPart = makeHalf(0, bestCol, `${baseName}_R`);
  const lPart = makeHalf(bestCol, rgba.width, `${baseName}_L`);
  return [rPart, lPart].filter((x): x is PositionedLayer => x !== null);
}

function cropLayerToTight(layer: PositionedLayer): PositionedLayer | null {
  const box = tightAlphaBox(layer.rgba, 4);
  if (!box) return null;
  const out = new Uint8ClampedArray(box.width * box.height * 4);
  const sw = layer.rgba.width;
  for (let y = 0; y < box.height; y++) {
    const srcOff = ((box.y + y) * sw + box.x) * 4;
    const dstOff = y * box.width * 4;
    out.set(layer.rgba.data.subarray(srcOff, srcOff + box.width * 4), dstOff);
  }
  return {
    ...layer,
    rgba: { width: box.width, height: box.height, data: out },
    left: layer.left + box.x,
    top: layer.top + box.y,
  };
}

function resolvePipelineBackend(
  requested: PipelineBackend,
  deps: DagPipelineDeps,
  preferredAccName?: string,
): {
  backendUsed: "ming-image" | "gemini-interactions" | "hybrid";
  accCfg?: AcceleratorConfig;
  geminiProvider?: GeminiInteractionsProvider;
} {
  const accMap = deps.accelerators ?? {};
  const accCfg = preferredAccName
    ? accMap[preferredAccName]
    : accMap["ming-image"] ?? Object.values(accMap)[0];
  if (preferredAccName && !accCfg) {
    throw new DecomposeServiceError(`未找到指定的拆图加速器 "${preferredAccName}"`, 400);
  }
  const hasMing = Boolean(accCfg);
  const candidateImg = deps.imageConfig ? createImageProvider(deps.imageConfig, deps.log ?? SILENT_LOG) : null;
  const geminiProvider = candidateImg && isMultiLayerImageProvider(candidateImg) ? candidateImg : undefined;
  const hasGemini = Boolean(geminiProvider);

  if (requested === "auto") {
    // 若已配置云端原生 RGBA 接口则直接走 gemini-interactions，避免被粗粒度本地加速器降级 P1。
    if (hasGemini) return { backendUsed: "gemini-interactions", geminiProvider };
    if (hasMing) return { backendUsed: "ming-image", accCfg };
    throw new DecomposeServiceError("未配置可用的拆图后端（优先配置 decompose.image gemini-interactions / Nano Banana，或启用 ming-image 加速器）", 400);
  }
  if (requested === "ming-image") {
    if (!hasMing) throw new DecomposeServiceError("未配置 ming-image 加速器 MCP", 400);
    return { backendUsed: "ming-image", accCfg };
  }
  if (requested === "gemini-interactions") {
    if (!hasGemini) throw new DecomposeServiceError("未配置 gemini-interactions 原生 RGBA 接口", 400);
    return { backendUsed: "gemini-interactions", geminiProvider };
  }
  if (!hasMing || !hasGemini) {
    throw new DecomposeServiceError("hybrid 混合轨需要同时配置 ming-image 加速器与 gemini-interactions 接口", 400);
  }
  return { backendUsed: "hybrid", accCfg, geminiProvider };
}

/** 运行单个 Pass（严格保留全分辨率输入 PNG，优先命中 SHA-256 原子磁盘缓存）。 */
async function executeCachedPass(params: {
  pass: DagPassSpec;
  inputRgba: RgbaBuffer;
  extraRefs?: Buffer[];
  runner: "ming-image" | "gemini-interactions";
  deps: DagPipelineDeps;
  accCfg?: AcceleratorConfig;
  geminiProvider?: GeminiInteractionsProvider;
  bypassCache: boolean;
  cacheHits: string[];
  stageTimings: Record<string, number>;
  signal?: AbortSignal;
}): Promise<PositionedLayer[]> {
  const { pass, inputRgba, extraRefs, runner, deps, accCfg, geminiProvider, bypassCache, cacheHits, stageTimings, signal } = params;
  const t0 = performance.now();
  const inputPng = await fastPngEncode(inputRgba);
  const modelLabel = runner === "gemini-interactions" ? deps.imageConfig?.model ?? "gemini" : accCfg?.engine ?? "ming-image";
  const cacheKey = deps.cache
    ? await deps.cache.buildKey({
        engine: runner,
        model: modelLabel,
        apiRevision: deps.imageConfig?.apiRevision,
        prompt: pass.prompt,
        options: { expectedLayers: pass.expectedLayers, passId: pass.id },
        inputPng,
        extraRefs,
      })
    : null;

  let rawEntries: CachedLayerEntry[] | null = null;
  if (deps.cache && cacheKey && !bypassCache) {
    const hit = await deps.cache.get(cacheKey);
    if (hit) {
      rawEntries = hit.layers;
      cacheHits.push(pass.id);
    }
  }

  if (!rawEntries) {
    if (runner === "gemini-interactions") {
      const res = await geminiProvider!.decomposeLayers(
        {
          imagePng: inputPng,
          extraRefs,
          prompt: pass.prompt,
          expectedLayers: pass.expectedLayers,
          imageSize: "2K",
        },
        signal,
      );
      rawEntries = res.layersPng.map((png, idx) => ({
        name: pass.layerNames[idx] ?? `layer_${idx + 1}`,
        left: 0,
        top: 0,
        png,
      }));
    } else {
      const factory = deps.acceleratorFactory;
      if (!accCfg) throw new DecomposeServiceError("缺少加速器配置", 400);
      const port = factory
        ? factory(accCfg)
        : (await import("./mcp-accelerator")).createDecomposeAccelerator(accCfg);
      const out: AcceleratorOutput = await port.decompose({
        imagePng: inputPng,
        width: inputRgba.width,
        height: inputRgba.height,
        engine: accCfg.engine ?? "ming-image",
        prompt: pass.prompt,
        options: { num_layers: pass.expectedLayers, resolution: 1024, dit_quant: "int8", reuse_embeds: true },
        signal,
      });
      // 加速器返回的 PSD/layers 画布尺寸可能大于输入裁剪图（如 resolution=1024），须先还原到其自身画布再等比缩回 inputRgba，防偏移越界丢层。
      const fitLayerToInput = async (rgba: RgbaBuffer, left: number, top: number, srcW: number, srcH: number) => {
        if (srcW > 0 && srcH > 0 && (srcW !== inputRgba.width || srcH !== inputRgba.height)) {
          const fullSrc = left === 0 && top === 0 && rgba.width === srcW && rgba.height === srcH
            ? rgba
            : expandToCanvas({ name: "", rgba, left, top }, srcW, srcH);
          return { left: 0, top: 0, png: await fastPngEncode(await fitFullFrameToInput(fullSrc, inputRgba.width, inputRgba.height)) };
        }
        return { left, top, png: await fastPngEncode(rgba) };
      };
      if (out.kind === "layers") {
        const resampled: CachedLayerEntry[] = [];
        for (let idx = 0; idx < out.layers.length; idx++) {
          const l = out.layers[idx]!;
          const usePlan = (!l.name || /^layer_?\d+$/i.test(l.name.trim())) && out.layers.length === pass.layerNames.length && Boolean(pass.layerNames[idx]);
          const name = usePlan ? pass.layerNames[idx]! : l.name || pass.layerNames[idx] || `layer_${idx + 1}`;
          const geom = out.canvas.width !== inputRgba.width || out.canvas.height !== inputRgba.height
            ? await fitLayerToInput(await fastDecodeImage(l.png), l.left, l.top, out.canvas.width, out.canvas.height)
            : { left: l.left, top: l.top, png: l.png };
          resampled.push({ name, ...geom });
        }
        rawEntries = resampled;
      } else {
        const tmpPsd = join(deps.decomposeDir, `dag-${crypto.randomUUID()}.psd`);
        try {
          await writeFileAtomic(tmpPsd, out.psdBuffer);
          const imported = await importPsdInWorker(tmpPsd, deps.psdDoc.blobsDir);
          const { width: psdW, height: psdH } = imported.manifest.canvas;
          const extracted: CachedLayerEntry[] = [];
          const walk = async (nodes: PsdDocNode[]): Promise<void> => {
            for (const n of nodes) {
              if (n.kind === "group") await walk(n.children);
              else if (n.width >= 1 && n.height >= 1 && n.blobHash) {
                const geom = await fitLayerToInput(await deps.psdDoc.blobs.getRgba(n.blobHash), n.left, n.top, psdW, psdH);
                extracted.push({ name: n.name || pass.layerNames[extracted.length] || `layer_${extracted.length + 1}`, ...geom });
              }
            }
          };
          await walk(imported.manifest.nodes);
          if (extracted.length === pass.layerNames.length && extracted.every((e) => /^layer_?\d+$/i.test(e.name.trim()))) {
            const nums = extracted.map((e) => Number(e.name.replace(/\D+/g, "")));
            const desc = nums.length >= 2 && nums[0]! > nums[nums.length - 1]!;
            extracted.forEach((e, i) => { e.name = pass.layerNames[desc ? extracted.length - 1 - i : i] ?? e.name; });
          }
          rawEntries = extracted;
        } finally {
          await rm(tmpPsd, { force: true }).catch(() => undefined);
        }
      }
    }
    const entriesToSave = rawEntries ?? [];
    if (deps.cache && cacheKey && entriesToSave.length > 0) {
      await deps.cache.set(cacheKey, {
        canvas: { width: inputRgba.width, height: inputRgba.height },
        layers: entriesToSave,
      });
    }
  }

  // 两阶段预配准：先等比反解信箱并估计各层相似变换，再挑选前景最高内点变换兜底稀疏层。
  const finalEntries: CachedLayerEntry[] = rawEntries ?? [];
  const prepared: Array<{ name: string; full: RgbaBuffer; est: SimilarityTransform | null }> = [];
  for (const entry of finalEntries) {
    const rgba = await fastDecodeImage(entry.png);
    const full =
      entry.left === 0 && entry.top === 0
        ? await fitFullFrameToInput(rgba, inputRgba.width, inputRgba.height)
        : expandToCanvas({ name: entry.name, rgba, left: entry.left, top: entry.top }, inputRgba.width, inputRgba.height);
    prepared.push({ name: entry.name, full, est: await estimateSimilarityTransform(inputRgba, full) });
  }
  const bgOrFillerRe = /^(?:bg|background|backdrop|背景|remainder|bare_skin)$/i;
  const pickBest = (candidates: typeof prepared): SimilarityTransform | null => {
    let best: SimilarityTransform | null = null;
    for (const item of candidates) {
      if (item.est && !item.est.skipped && item.est.inliers >= 12) {
        if (!best || item.est.inliers > best.inliers) best = item.est;
      }
    }
    return best;
  };
  const bestTransform = pickBest(prepared.filter((p) => !bgOrFillerRe.test(p.name))) ?? pickBest(prepared);
  const decoded: PositionedLayer[] = [];
  for (const item of prepared) {
    const applied = item.est ?? bestTransform;
    const rgba =
      applied && !applied.skipped
        ? await warpRgbaPremultiplied(item.full, applied, inputRgba.width, inputRgba.height)
        : item.full;
    decoded.push({ name: item.name, rgba, left: 0, top: 0 });
  }
  stageTimings[pass.id] = Math.round(performance.now() - t0);
  return decoded;
}

/** 从 P1 整头层截取头部裁切框之外的像素（保留 3% 底边重叠防缝），左右劈分垫入 P3 hair_side_R/L。 */
function continueLongSideHairTails(
  headWhole: RgbaBuffer,
  headCrop: CanvasRect,
  hairSideR: PositionedLayer | undefined,
  hairSideL: PositionedLayer | undefined,
  cw: number,
  ch: number,
): void {
  const overlapY = Math.round(headCrop.height * 0.03);
  const cutoffY = Math.max(0, headCrop.y + headCrop.height - overlapY);
  const cx = headCrop.x + Math.floor(headCrop.width / 2);
  let tailPixelsR = 0;
  let tailPixelsL = 0;
  const tailR = new Uint8ClampedArray(cw * ch * 4);
  const tailL = new Uint8ClampedArray(cw * ch * 4);
  for (let y = cutoffY; y < ch; y++) {
    const ro = y * cw;
    for (let x = 0; x < cw; x++) {
      const o = (ro + x) * 4;
      if (headWhole.data[o + 3]! < 16) continue;
      if (x < cx) {
        tailR[o] = headWhole.data[o]!;
        tailR[o + 1] = headWhole.data[o + 1]!;
        tailR[o + 2] = headWhole.data[o + 2]!;
        tailR[o + 3] = headWhole.data[o + 3]!;
        tailPixelsR++;
      } else {
        tailL[o] = headWhole.data[o]!;
        tailL[o + 1] = headWhole.data[o + 1]!;
        tailL[o + 2] = headWhole.data[o + 2]!;
        tailL[o + 3] = headWhole.data[o + 3]!;
        tailPixelsL++;
      }
    }
  }
  if (tailPixelsR > 24 && hairSideR) {
    hairSideR.rgba = compositeSourceOver(hairSideR.rgba, { width: cw, height: ch, data: tailR });
  }
  if (tailPixelsL > 24 && hairSideL) {
    hairSideL.rgba = compositeSourceOver(hairSideL.rgba, { width: cw, height: ch, data: tailL });
  }
}

function findLayerByName(list: PositionedLayer[], re: RegExp): PositionedLayer | undefined {
  return list.find((l) => re.test(l.name));
}

function clampRectToCanvas(x: number, y: number, w: number, h: number, cw: number, ch: number): CanvasRect {
  const x0 = Math.max(0, Math.min(cw - 1, Math.round(x)));
  const y0 = Math.max(0, Math.min(ch - 1, Math.round(y)));
  const x1 = Math.max(x0 + 1, Math.min(cw, Math.round(x + w)));
  const y1 = Math.max(y0 + 1, Math.min(ch, Math.round(y + h)));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** 从 Pass 1 输出或原画前景自动推导头部包围盒，兼容通用层名（如 layer_01..04）。 */
function inferHeadBoxFromP1(
  p1Layers: PositionedLayer[],
  origFull: RgbaBuffer,
  cw: number,
  ch: number,
): { headLayer?: PositionedLayer; headBox: CanvasRect | null; source: "named" | "upper_layer" | "inferred_body_top" | "none" } {
  const named = findLayerByName(p1Layers, /head_whole|整头/i);
  if (named) {
    const nb = tightAlphaBox(named.rgba, 16);
    if (nb && nb.y <= ch * 0.55 && nb.width <= cw * 0.85) {
      return { headLayer: named, headBox: nb, source: "named" };
    }
  }
  const origBox = tightAlphaBox(origFull, 16);
  const origArea = origBox ? Math.max(1, origBox.width * origBox.height) : cw * ch;
  for (const l of p1Layers) {
    if (/^(?:bg|background|backdrop|背景)/i.test(l.name)) continue;
    const b = tightAlphaBox(l.rgba, 16);
    if (!b) continue;
    const cy = b.y + b.height / 2;
    const areaRatio = (b.width * b.height) / origArea;
    if (cy < ch * 0.45 && b.height <= ch * 0.5 && b.width <= cw * 0.55 && areaRatio >= 0.015) {
      return { headLayer: l, headBox: b, source: "upper_layer" };
    }
  }
  if (origBox && origBox.height >= ch * 0.35) {
    const inferred = clampRectToCanvas(
      origBox.x + origBox.width * 0.25,
      origBox.y + origBox.height * 0.04,
      origBox.width * 0.5,
      origBox.height * 0.32,
      cw,
      ch,
    );
    return { headBox: inferred, source: "inferred_body_top" };
  }
  return { headBox: null, source: "none" };
}

/** 执行完整 Clean-Room L2D 分级 DAG 拆层流水线并在单一修订中原子落盘（绝不触碰建模工具）。 */
export async function runTieredDagPipeline(
  deps: DagPipelineDeps,
  input: RunDagPipelineInput,
  signal?: AbortSignal,
): Promise<DagPipelineResult> {
  const tier: PipelineTier = input.tier ?? "standard";
  const backendReq: PipelineBackend = input.backend ?? "auto";
  const { backendUsed, accCfg, geminiProvider } = resolvePipelineBackend(backendReq, deps, input.acceleratorName);
  const bypassCache = Boolean(input.bypassCache);
  const stageTimings: Record<string, number> = {};
  const cacheHits: string[] = [];
  const notes: string[] = [];

  const head = await deps.psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  const origFull = await loadOriginalCanvasRgba(deps.psdDoc, deps.decomposeDir, cw, ch);

  const p1Runner = backendUsed === "gemini-interactions" ? "gemini-interactions" : "ming-image";
  const subRunner = backendUsed === "ming-image" ? "ming-image" : "gemini-interactions";

  // 1) Pass 1 全身宏观拆分（全分辨率直传，绝不缩略）
  deps.onProgress?.({ status: "running", phase: "p1_body", backendUsed });
  const p1Spec = buildBodyPassSpec(input.customParts);
  const p1Layers = await executeCachedPass({
    pass: p1Spec,
    inputRgba: origFull,
    runner: p1Runner,
    deps,
    accCfg,
    geminiProvider,
    bypassCache,
    cacheHits,
    stageTimings,
    signal,
  });

  const collected: PositionedLayer[] = [];
  const isCustom = Boolean(input.customParts && input.customParts.length > 0);
  const headInfo = isCustom
    ? { headLayer: undefined, headBox: null, source: "none" as const }
    : inferHeadBoxFromP1(p1Layers, origFull, cw, ch);
  const headWholeLayer = headInfo.headLayer;
  const headBox = headInfo.headBox;
  const shouldRunHeadPasses =
    Boolean(headBox) && (headInfo.source !== "inferred_body_top" || subRunner === "gemini-interactions");

  const transparentInput = hasTransparentCanvasBorder(origFull);
  // 仅当 Pass 1 明确产出独立整头层且即将被 P2-P4 替换时才剔除该层；推导模式保留全部 P1 图层。
  for (const layer of p1Layers) {
    if (!isCustom && transparentInput && /^(?:bg|background|backdrop|背景)$/i.test(layer.name)) {
      notes.push("原画为透明背景，已自动跳过 Pass 1 占位背景层");
      continue;
    }
    if (!isCustom && shouldRunHeadPasses && headInfo.source === "named" && layer === headWholeLayer) continue;
    if (!isCustom && /^(?:back_wings)$/i.test(layer.name)) {
      const wb = tightAlphaBox(layer.rgba, 16);
      if (wb && wb.width >= cw * 0.35) {
        collected.push(...splitLeftRight(layer.rgba, "back_wings"));
        continue;
      }
    }
    collected.push(layer);
  }

  if (shouldRunHeadPasses && headBox) {
    if (headInfo.source === "inferred_body_top") {
      notes.push(`Pass 1 未产出独立整头层，已从原画上身推导头部框 [${headBox.x},${headBox.y},${headBox.width},${headBox.height}] 并进入 P2-P4 精拆`);
    } else if (headInfo.source === "upper_layer" && headWholeLayer) {
      notes.push(`Pass 1 通过上部区域启发式识别到头部层 ${headWholeLayer.name}，继续进入 P2-P4 精拆`);
    }
    const headCrop = squareCropInCanvas(headBox, cw, ch, 1.15, 1.25);
    const headCropRgba = await fastCropRgba(origFull, headCrop);

    // 2) Pass 2（五官）与 Pass 3（头发）：云端原生 RGBA / 混合轨真正并发 Promise.all，单卡 GPU 串行
    deps.onProgress?.({ status: "running", phase: "p2_p3_head", backendUsed });
    const faceSpec = buildFacePassSpec();
    const hairSpec = buildHairPassSpec();
    let p2Layers: PositionedLayer[];
    let p3Layers: PositionedLayer[];
    if (subRunner === "gemini-interactions") {
      [p2Layers, p3Layers] = await Promise.all([
        executeCachedPass({ pass: faceSpec, inputRgba: headCropRgba, runner: subRunner, deps, accCfg, geminiProvider, bypassCache, cacheHits, stageTimings, signal }),
        executeCachedPass({ pass: hairSpec, inputRgba: headCropRgba, runner: subRunner, deps, accCfg, geminiProvider, bypassCache, cacheHits, stageTimings, signal }),
      ]);
    } else {
      p2Layers = await executeCachedPass({ pass: faceSpec, inputRgba: headCropRgba, runner: subRunner, deps, accCfg, geminiProvider, bypassCache, cacheHits, stageTimings, signal });
      p3Layers = await executeCachedPass({ pass: hairSpec, inputRgba: headCropRgba, runner: subRunner, deps, accCfg, geminiProvider, bypassCache, cacheHits, stageTimings, signal });
    }

    const toCanvasLayer = (l: PositionedLayer, name?: string): PositionedLayer => ({
      name: name ?? l.name,
      rgba: expandToCanvas({ ...l, left: headCrop.x, top: headCrop.y }, cw, ch),
      left: 0,
      top: 0,
    });

    const faceBase = findLayerByName(p2Layers, /face_base|脸底/i);
    const browsPair = findLayerByName(p2Layers, /brows_pair|眉/i);
    const eyesWhole = findLayerByName(p2Layers, /eyes_whole|整眼|双眼/i);
    const noseMouth = findLayerByName(p2Layers, /nose_mouth|鼻|嘴/i);
    const bangs = findLayerByName(p3Layers, /hair_bangs|刘海/i);
    const hairSideR = findLayerByName(p3Layers, /hair_side_R|右鬓/i);
    const hairSideL = findLayerByName(p3Layers, /hair_side_L|左鬓/i);
    const rearUnderlay = findLayerByName(p3Layers, /rear_hair_underlay|暗面发片/i);

    const sideRCanvas = hairSideR ? toCanvasLayer(hairSideR, "hair_side_R") : undefined;
    const sideLCanvas = hairSideL ? toCanvasLayer(hairSideL, "hair_side_L") : undefined;
    if (headWholeLayer) {
      continueLongSideHairTails(headWholeLayer.rgba, headCrop, sideRCanvas, sideLCanvas, cw, ch);
    }

    // 3) 后发脸后覆盖专检 + 条件暗面衬底（仅留洞时垫于原后发下方）
    deps.onProgress?.({ status: "running", phase: "rear_hair_check", backendUsed });
    const backHair = findLayerByName(collected, /back_hair|后发/i);
    const faceCanvas = faceBase ? toCanvasLayer(faceBase, "face_base") : undefined;
    if (backHair && faceCanvas && rearUnderlay) {
      const cov = await auditRearHairCoverage(
        { lyid: 0, name: backHair.name, left: 0, top: 0, rgba: backHair.rgba, hidden: false },
        { lyid: 1, name: "face_base", left: 0, top: 0, rgba: faceCanvas.rgba, hidden: false },
        { width: cw, height: ch },
      );
      if (!cov.passed) {
        const underlayCanvas = toCanvasLayer(rearUnderlay, "rear_hair_underlay");
        backHair.rgba = await compositeRearHairUnderlay(backHair.rgba, underlayCanvas.rgba, faceCanvas.rgba);
        notes.push(`检测到脸后后发缺口 ${cov.missingPixels}px，已条件垫入 P3 暗面发片衬底`);
      }
    }

    if (faceCanvas) collected.push(faceCanvas);
    if (noseMouth) collected.push(toCanvasLayer(noseMouth, "nose_mouth"));
    if (browsPair) collected.push(...splitLeftRight(expandToCanvas({ ...browsPair, left: headCrop.x, top: headCrop.y }, cw, ch), "brow"));
    if (sideRCanvas) collected.push(sideRCanvas);
    if (sideLCanvas) collected.push(sideLCanvas);
    if (bangs) collected.push(toCanvasLayer(bangs, "hair_bangs"));

    // 4) Pass 4 眼部精拆 + 眼白针孔分档自愈 + 左右劈分
    const eyesBox = eyesWhole ? tightAlphaBox(expandToCanvas({ ...eyesWhole, left: headCrop.x, top: headCrop.y }, cw, ch), 16) : null;
    if (eyesBox) {
      deps.onProgress?.({ status: "running", phase: "p4_eyes", backendUsed });
      const eyeCrop = squareCropInCanvas(eyesBox, cw, ch, 1.4);
      const eyeCropRgba = await fastCropRgba(origFull, eyeCrop);
      const p4Layers = await executeCachedPass({
        pass: buildEyesPassSpec(),
        inputRgba: eyeCropRgba,
        runner: subRunner,
        deps,
        accCfg,
        geminiProvider,
        bypassCache,
        cacheHits,
        stageTimings,
        signal,
      });
      const eyeParts: Array<[RegExp, string]> = [
        [/sclera/i, "eye_sclera"],
        [/iris/i, "eye_iris"],
        [/highlight/i, "eye_highlight"],
        [/lashes_upper/i, "eye_lashes_upper"],
        [/lashes_lower/i, "eye_lashes_lower"],
      ];
      for (const [re, baseNm] of eyeParts) {
        const hit = findLayerByName(p4Layers, re);
        if (!hit) continue;
        let full = expandToCanvas({ ...hit, left: eyeCrop.x, top: eyeCrop.y }, cw, ch);
        if (baseNm === "eye_sclera") {
          const healed = healEnclosedPinholes(full);
          if (healed.changed) {
            full = healed.rgba;
            notes.push(`眼白蒙版自动修复封闭小针孔 ${healed.holeCount}px`);
          } else if (healed.status === "tear_exceeds_limit") {
            notes.push(`眼白蒙版存在 >2% 大撕裂 (${(healed.holeRatio * 100).toFixed(1)}%)，已保持原样待重拆`);
          }
        }
        collected.push(...splitLeftRight(full, baseNm));
      }

      // 5) 商业精修档（云端并发跑口腔两步链与闭眼变体，缩短总耗时；单卡加速器保持串行）
      if (tier === "commercial") {
        deps.onProgress?.({ status: "running", phase: "commercial_parts", backendUsed });
        const runMouthChain = async (): Promise<PositionedLayer[]> => {
          const out: PositionedLayer[] = [];
          const mouthRefLayers = await executeCachedPass({ pass: buildMouthRefPassSpec(), inputRgba: headCropRgba, runner: subRunner, deps, accCfg, geminiProvider, bypassCache, cacheHits, stageTimings, signal });
          if (!mouthRefLayers[0]) return out;
          const refPng = await fastPngEncode(mouthRefLayers[0].rgba);
          const mouthSplit = await executeCachedPass({ pass: buildMouthSplitPassSpec(), inputRgba: headCropRgba, extraRefs: [refPng], runner: subRunner, deps, accCfg, geminiProvider, bypassCache, cacheHits, stageTimings, signal });
          for (const nm of ["mouth_cavity", "mouth_teeth", "mouth_tongue", "mouth_lip_open"]) {
            const ml = findLayerByName(mouthSplit, new RegExp(nm, "i"));
            if (!ml) continue;
            out.push({ name: nm, rgba: expandToCanvas({ ...ml, left: headCrop.x, top: headCrop.y }, cw, ch), left: 0, top: 0, hidden: true, variantRole: "variant" });
          }
          return out;
        };
        const runClosedEyes = async (): Promise<PositionedLayer[]> => {
          const out: PositionedLayer[] = [];
          const closedEyes = await executeCachedPass({ pass: buildClosedEyesPassSpec(), inputRgba: eyeCropRgba, runner: subRunner, deps, accCfg, geminiProvider, bypassCache, cacheHits, stageTimings, signal });
          const closedPair = findLayerByName(closedEyes, /eyes_closed_pair/i);
          if (!closedPair) return out;
          for (const part of splitLeftRight(expandToCanvas({ ...closedPair, left: eyeCrop.x, top: eyeCrop.y }, cw, ch), "eye_closed")) {
            out.push({ ...part, hidden: true, variantRole: "variant" });
          }
          return out;
        };
        const [mouthOut, closedOut] =
          subRunner === "gemini-interactions"
            ? await Promise.all([runMouthChain(), runClosedEyes()])
            : [await runMouthChain(), await runClosedEyes()];
        collected.push(...mouthOut, ...closedOut);
      }
    } else if (eyesWhole) {
      collected.push(toCanvasLayer(eyesWhole, "eyes_whole"));
    }
  } else if (!isCustom && headInfo.source === "inferred_body_top" && headBox) {
    notes.push(
      `Pass 1 (${p1Runner}) 未产出独立整头层，已推导上身头部框 [${headBox.x},${headBox.y},${headBox.width},${headBox.height}]；因单卡 ming-image 多轮耗时较高，仅在 hybrid / gemini-interactions 模式下自动执行 P2-P4 头部精拆`,
    );
  } else if (!isCustom) {
    notes.push("Pass 1 未检出标准人体头部包围盒，已完成宏观分层并跳过 P2-P4 精拆");
  }

  // 6) C 层确定性自愈 + 全分辨率后处理（漂移审计 / 鼻口差分重抠 / 原画回填 / 假描边抑制 / 保守去重 / 残差打捞）
  deps.onProgress?.({ status: "running", phase: "postprocess_audit", backendUsed });
  const nonEmpty = collected.map(cropLayerToTight).filter((x): x is PositionedLayer => x !== null);
  const baseLayers = nonEmpty.filter((l) => !l.hidden && l.variantRole !== "variant");
  const variantLayers = nonEmpty.filter((l) => l.hidden || l.variantRole === "variant");

  const healRes = runDagSelfHealAndPostProcess({
    layers: baseLayers.map((l) => ({ name: l.name, left: l.left, top: l.top, rgba: l.rgba })),
    origFull,
    autoSelfHeal: input.autoSelfHeal ?? true,
    preserveSourcePixels: input.preserveSourcePixels ?? true,
    preserveSourceAlpha: input.preserveSourceAlpha ?? true,
    autoOrderLayers: input.autoOrderLayers ?? true,
  });
  // 尽早释放前置全分辨率图层引用，压低 30 层 4K 收尾期峰值 RSS。
  collected.length = 0;
  nonEmpty.length = 0;
  baseLayers.length = 0;
  notes.push(...healRes.notes);

  const finalLayers: PositionedLayer[] = [
    ...healRes.layers.map((l) => ({ name: l.name, rgba: l.rgba, left: l.left, top: l.top })),
    ...variantLayers,
  ];

  // 7) 原子提交单条清晰修订（严禁跨阶段调用 l2d_auto_rig），再以真实分配的 lyid 运行 L2D 静态质检
  deps.onProgress?.({ status: "running", phase: "committing", backendUsed });
  const existingIds = head.manifest.nodes.map((n) => n.lyid);
  const nameReg = new UniqueNameRegistry(head.manifest.nodes, existingIds);
  const ops: PsdDocEditOp[] = [];
  if (existingIds.length > 0) ops.push({ op: "delete_nodes", lyids: existingIds });

  for (let i = 0; i < finalLayers.length; i++) {
    const l = finalLayers[i]!;
    const name = nameReg.claim(l.name);
    ops.push({
      op: "add_layer",
      parentGroupLyid: null,
      index: i,
      name,
      pixels: l.rgba,
      left: l.left,
      top: l.top,
      ...(l.hidden ? { hidden: true } : {}),
      ...(l.variantRole ? { variantRole: l.variantRole } : {}),
    });
  }

  const summary = `pipeline(${tier}/${backendUsed}, ${finalLayers.length} layers${cacheHits.length ? `, cache=${cacheHits.length}` : ""})`;
  const layerCount = finalLayers.length;
  const rev = await deps.psdDoc.applyOps(ops, summary);
  ops.length = 0;
  finalLayers.length = 0;
  healRes.layers.length = 0;
  variantLayers.length = 0;
  const afterHead = await deps.psdDoc.getHead();
  const afterLeaves = [...indexNodes(afterHead.manifest.nodes).values()]
    .filter((loc) => loc.node.kind === "layer")
    .map((loc) => loc.node as PsdDocLayerNode);
  // 顺序逐层读取审计输入，避免 30 层 4K PNG 同时并行解码叠加堆外峰值内存。
  const auditInputs: L2dAuditLayerInput[] = [];
  for (const node of afterLeaves) {
    const rgba = await deps.psdDoc.loadLayerRgba(node.lyid, afterHead.revId);
    auditInputs.push({
      lyid: node.lyid,
      name: node.name,
      left: node.left,
      top: node.top,
      rgba,
      hidden: node.hidden,
      variantRole: node.variantRole,
      clipping: node.clipping,
    });
  }
  const l2dAudit = await runL2dLayerAudit(auditInputs, { width: cw, height: ch });
  l2dAudit.driftFindings = healRes.driftFindings;
  l2dAudit.selfHeals = healRes.selfHeals;
  for (const df of healRes.driftFindings) {
    const healed = healRes.selfHeals.some(
      (sh) =>
        sh.kind === "diff_matte_from_underlay" &&
        sh.layerName === df.layerName &&
        sh.afterRmse !== undefined &&
        sh.afterRmse < 25,
    );
    if (!healed && df.severity === "error") {
      const matched = afterLeaves.find((n) => n.name === df.layerName);
      l2dAudit.remediations.push({
        lyid: matched?.lyid ?? 0,
        defectKind: "blurry_inpaint_smear",
        severity: "error",
        suggestedAction: "regenerate_layer",
        summary: df.summary,
      });
      l2dAudit.passed = false;
    }
  }

  return {
    revId: rev.revId,
    tier,
    backendUsed,
    layerCount,
    stageTimings,
    cacheHits,
    notes,
    l2dAudit,
  };
}

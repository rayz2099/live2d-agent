/**
 * 生图剥离、原位遮挡补底、透明变体与候选批次原子提交编排（从 service.ts 拆出）。
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { RgbaImage } from "../inpaint/image";
import type { PixelRect } from "../inpaint/raster-ops";
import {
  decodePngRgba,
  indexNodes,
  type PsdDocEditOp,
  type PsdDocLayerNode,
  type PsdDocManifest,
  type PsdDocStore,
} from "../psd-doc";
import { convertBbox1000ToCanvasRect } from "./accel-jobs";
import { registerImageToReference } from "./cv-register";
import { rasterizeGeometryMask } from "./layer-cleanup";
import { applyOccluderLockMerge, computeUpperLayersAlphaInRect } from "./occluder-lock";
import {
  dilateByteMask,
  featherByteMask,
  type DecomposeInpaintAdapter,
} from "./inpaint-adapter";
import { peelMaterial } from "./material-peel";
import { rgbaBufferToPng, toRgbaImage, writeFileAtomic } from "./rgba-utils";
import { renderStripComparison } from "./rsi";
import {
  clipOccludersToRect,
  collectLeafDrawOrder,
  cropContextToRect,
  detectSeamCutOutlineMask,
} from "./service-bleed-ops";
import {
  assertRect,
  blitRgbaInto,
  buildByteMask,
  clampRect,
  DecomposeServiceError,
  findMaskBounds,
  LyidAllocator,
  newBatchId,
  sliceMask,
  sliceRgba,
  strokesBounds,
  unionRects,
  validateStrokes,
  type ApplyBatchInput,
  type DecomposeBatch,
  type DecomposeStateView,
  type GenerateVariantInput,
  type InpaintLayerInput,
  type PeelPartInput,
  type PersistedState,
  type StoredBatch,
  type StoredCandidate,
} from "./service-helpers";
import { applyInpaintGrainToCandidate, resolveInpaintGrainProfile } from "./service-quality";
import type { CanvasRect, PeelOptions, RgbaBuffer } from "./types";

/** 并发批量原位补底入参：一次并发补齐 1..6 个高遮挡层，默认原子提交为单条修订。 */
export interface BatchInpaintLayersInput {
  items: Array<InpaintLayerInput & { preserveExposedPixels?: boolean }>;
  autoApply?: boolean;
  concurrency?: number;
  summary?: string;
}

/** 批量补底单项执行回执。 */
export interface BatchInpaintItemResult {
  targetLyid: number;
  name: string;
  ok: boolean;
  batchId?: string;
  applied?: boolean;
  error?: string;
  previewFile?: string;
}

/** 并发批量原位补底汇总结果。 */
export interface BatchInpaintLayersResult {
  revId: string | null;
  appliedCount: number;
  failedCount: number;
  items: BatchInpaintItemResult[];
  state: DecomposeStateView;
}

interface InpaintSnapshot {
  revId: string;
  manifest: PsdDocManifest;
  drawOrder: Map<number, number>;
  curState: PersistedState;
  origFull: RgbaBuffer | null;
  origAlphaPromise?: Promise<RgbaBuffer>;
}

interface PreparedInpaintOutput {
  storedBatch: StoredBatch;
  targetName: string;
  appliedFull: RgbaBuffer;
  appliedRect: CanvasRect;
}

function assertOptionalBoundedInt(val: number | undefined, min: number, max: number, label: string): number | undefined {
  if (val === undefined) return undefined;
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new DecomposeServiceError(`${label} 必须是 ${min}..${max} 的整数（收到 ${val}）`, 400);
  }
  return val;
}

export interface GenOpsDeps {
  psdDoc: PsdDocStore;
  batchesDir: string;
  requireInpaintAdapter(): DecomposeInpaintAdapter;
  requireInitialized(): Promise<void>;
  requireLeafNode(manifest: PsdDocManifest, lyid: number, label: string): PsdDocLayerNode;
  readState(): Promise<PersistedState>;
  writeState(state: PersistedState): Promise<void>;
  recordBatch(stored: StoredBatch): Promise<{ batch: DecomposeBatch; state: DecomposeStateView }>;
  resolveRefDataUrl(imageId?: string, crop?: CanvasRect): Promise<string | undefined>;
  resolveBatchFilePath(batchId: string, file: string): string;
  inspect(): Promise<DecomposeStateView>;
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
}

  /** 材质级剥离前景部件并产出可逆 part/base 候选批次，仅在 applyBatch 时改动 PSD。 */
export async function peelPartOp(deps: GenOpsDeps, input: PeelPartInput, signal?: AbortSignal): Promise<{ batch: DecomposeBatch; state: DecomposeStateView }> {
    const partName = input.partName.trim();
    const prompt = input.prompt.trim();
    if (!partName || !prompt) throw new DecomposeServiceError("partName 与 prompt 不能为空", 400);
    const strokes = validateStrokes(input.maskStrokes);
    if (input.regionRect && input.bbox1000) {
      throw new DecomposeServiceError("regionRect 与 bbox1000 互斥，请仅传入其中之一", 400);
    }
    let regionRect = input.regionRect ? assertRect(input.regionRect, "regionRect") : undefined;
    const dilatePx = assertOptionalBoundedInt(input.dilatePx, 0, 64, "dilatePx");
    const featherPx = assertOptionalBoundedInt(input.featherPx, 0, 64, "featherPx");
    const adapter = deps.requireInpaintAdapter();

    await deps.requireInitialized();
    const head = await deps.psdDoc.getHead();
    if (input.bbox1000) {
      try {
        regionRect = convertBbox1000ToCanvasRect(input.bbox1000, head.manifest.canvas.width, head.manifest.canvas.height);
      } catch (err) {
        throw new DecomposeServiceError(err instanceof Error ? err.message : String(err), 400);
      }
    }
    const target = deps.requireLeafNode(head.manifest, input.targetLyid, "目标图层");
    const targetRgba = await deps.psdDoc.loadLayerRgba(target.lyid);
    const targetRect: CanvasRect = { x: target.left, y: target.top, width: target.width, height: target.height };

    const hasRegion = regionRect !== undefined || strokes.length > 0;
    let localRoi: CanvasRect;
    let parentRoi: RgbaBuffer;
    let roiMask: Uint8Array;
    if (hasRegion) {
      const fullMask = buildByteMask({ workRect: targetRect, regionRect, strokes });
      const mb = findMaskBounds(fullMask, targetRect.width, targetRect.height);
      if (!mb) throw new DecomposeServiceError("剥离选区或遮罩笔迹与目标图层无有效交集", 400);
      const pad = Math.min(128, Math.max(32, Math.round(Math.max(mb.width, mb.height) * 0.25)));
      const x0 = Math.max(0, mb.x - pad);
      const y0 = Math.max(0, mb.y - pad);
      const x1 = Math.min(targetRect.width, mb.x + mb.width + pad);
      const y1 = Math.min(targetRect.height, mb.y + mb.height + pad);
      localRoi = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
      parentRoi = sliceRgba(targetRgba, localRoi);
      roiMask = sliceMask(fullMask, targetRect.width, localRoi);
    } else {
      localRoi = { x: 0, y: 0, width: targetRect.width, height: targetRect.height };
      parentRoi = targetRgba;
      roiMask = new Uint8Array(targetRect.width * targetRect.height);
      for (let i = 0; i < roiMask.length; i++) if (targetRgba.data[i * 4 + 3]! > 0) roiMask[i] = 255;
    }

    const roiCanvasX = targetRect.x + localRoi.x;
    const roiCanvasY = targetRect.y + localRoi.y;
    let localSeeds: Array<[number, number]> | undefined;
    if (input.keepSeeds && input.keepSeeds.length > 0) {
      localSeeds = input.keepSeeds
        .map(([sx, sy]) => [Math.round(sx - roiCanvasX), Math.round(sy - roiCanvasY)] as [number, number])
        .filter(([lx, ly]) => lx >= 0 && ly >= 0 && lx < localRoi.width && ly < localRoi.height);
      if (localSeeds.length === 0) throw new DecomposeServiceError("keepSeeds 坐标全部落在剥离 ROI 之外", 400);
    }

    const curState = await deps.readState();
    const charCtx = await deps.psdDoc.renderComposite();
    const roiContext = cropContextToRect(charCtx, {
      x: roiCanvasX,
      y: roiCanvasY,
      width: localRoi.width,
      height: localRoi.height,
    });
    const refDataUrl = await deps.resolveRefDataUrl(input.referenceImageId, input.referenceCrop);
    const genRes = await adapter.generateRemovedUnderlay(
      {
        parentRoi,
        removeMask: roiMask,
        partDescription: prompt,
        characterContext: roiContext,
        characterDesc: curState.plan?.characterDesc,
        referenceImageDataUrl: refDataUrl,
        count: input.candidateCount,
        quality: input.quality,
        dilatePx,
        featherPx,
      },
      signal,
    );

    const batchId = newBatchId();
    const batchDir = join(deps.batchesDir, batchId);
    await mkdir(batchDir, { recursive: true });
    const storedCands: StoredCandidate[] = [];

    for (let i = 0; i < genRes.candidates.length; i++) {
      const peelOpts: PeelOptions = {
        ...(input.peelOptions ?? {}),
        ...(hasRegion ? { regionMask: roiMask } : {}),
        ...(localSeeds ? { keepSeeds: localSeeds } : {}),
      };
      const rawRevealed = genRes.candidates[i]!.underlay;
      const alignedRevealed = await registerImageToReference(parentRoi, rawRevealed).catch(() => ({
        rgba: rawRevealed,
        transform: null,
        warped: false,
      }));
      const peeled = peelMaterial({ before: parentRoi, revealed: alignedRevealed.rgba, options: peelOpts });
      const baseData = new Uint8ClampedArray(targetRgba.data);
      const fullBase: RgbaBuffer = { width: targetRgba.width, height: targetRgba.height, data: baseData };
      blitRgbaInto(fullBase, peeled.base, localRoi.x, localRoi.y);

      const partFile = `cand-${i}-part.png`;
      const baseFile = `cand-${i}-base.png`;
      const previewFile = `cand-${i}-preview.png`;
      const partPng = rgbaBufferToPng(peeled.part);
      const basePng = rgbaBufferToPng(fullBase);
      const previewPng = renderStripComparison([
        { label: "剥离前景", rgba: peeled.part },
        { label: "修补底图", rgba: peeled.base },
      ]);
      await Promise.all([
        writeFileAtomic(join(batchDir, partFile), partPng),
        writeFileAtomic(join(batchDir, baseFile), basePng),
        writeFileAtomic(join(batchDir, previewFile), previewPng),
      ]);
      storedCands.push({
        index: i,
        previewFile,
        partFile,
        baseFile,
        left: targetRect.x,
        top: targetRect.y,
        width: targetRect.width,
        height: targetRect.height,
        partLeft: roiCanvasX,
        partTop: roiCanvasY,
        baseLeft: targetRect.x,
        baseTop: targetRect.y,
        metrics: {
          maxReconErr: peeled.metrics.maxReconErr,
          rmseRecon: peeled.metrics.rmseRecon,
          touchedPixels: peeled.metrics.touchedPixels,
          coverage: peeled.metrics.coverage,
        },
      });
    }

    return deps.recordBatch({
      batchId,
      kind: "peel",
      targetLyid: target.lyid,
      name: partName,
      ...(input.groupName?.trim() ? { groupName: input.groupName.trim() } : {}),
      prompt,
      createdAt: new Date().toISOString(),
      candidates: storedCands,
    });
  }

/** 校验单层原位补底静态参数，确保并发批处理在发出任何生图请求前完成快速失败。 */
function validateInpaintInput(input: InpaintLayerInput): {
  prompt: string;
  strokes: ReturnType<typeof validateStrokes>;
  roiRect?: CanvasRect;
  polyPts?: Array<[number, number]>;
  occIds: number[];
  explicitDilatePx?: number;
  explicitFeatherPx?: number;
  bleedDepth?: number;
  explicitStripCutPx?: number;
} {
  const prompt = input.prompt.trim();
  if (!prompt) throw new DecomposeServiceError("prompt 不能为空", 400);
  const strokes = validateStrokes(input.maskStrokes);
  const roiRect = input.roiRect ? assertRect(input.roiRect, "roiRect") : undefined;
  const polyPts = input.polygon && input.polygon.length >= 3 ? input.polygon : undefined;
  const occIds = input.occluderLyids ?? [];
  if (occIds.length === 0 && strokes.length === 0 && !roiRect && !polyPts) {
    throw new DecomposeServiceError("原位补底至少需要提供 occluderLyids、maskStrokes、roiRect 或 polygon 之一", 400);
  }
  return {
    prompt,
    strokes,
    roiRect,
    polyPts,
    occIds,
    explicitDilatePx: assertOptionalBoundedInt(input.dilatePx, 0, 64, "dilatePx"),
    explicitFeatherPx: assertOptionalBoundedInt(input.featherPx, 0, 64, "featherPx"),
    bleedDepth: assertOptionalBoundedInt(input.bleedDepth, 0, 64, "bleedDepth"),
    explicitStripCutPx: assertOptionalBoundedInt(input.stripCutOutlinePx, 0, 24, "stripCutOutlinePx"),
  };
}

/** 单源执行单层原位遮挡补底（ROI/切口去黑边/生图/ORB配准/颗粒对齐/Occluder-Lock），供单层与批量并发共享。 */
async function prepareAndRunInpaint(
  deps: GenOpsDeps,
  adapter: DecomposeInpaintAdapter,
  snapshot: InpaintSnapshot,
  input: InpaintLayerInput & { preserveExposedPixels?: boolean },
  signal?: AbortSignal,
): Promise<PreparedInpaintOutput> {
  const {
    prompt,
    strokes,
    roiRect,
    polyPts,
    occIds,
    explicitDilatePx,
    explicitFeatherPx,
    bleedDepth,
    explicitStripCutPx,
  } = validateInpaintInput(input);
  const { revId, manifest, drawOrder, curState } = snapshot;
  const target = deps.requireLeafNode(manifest, input.targetLyid, "目标图层");
  const targetRgba = await deps.psdDoc.loadLayerRgba(target.lyid, revId);
  const targetRect: CanvasRect = { x: target.left, y: target.top, width: target.width, height: target.height };

  let workRect = targetRect;
  const occluders: Array<{ img: RgbaImage; box: PixelRect }> = [];
  for (const occId of occIds) {
    const occ = deps.requireLeafNode(manifest, occId, "遮挡图层");
    const occRgba = await deps.psdDoc.loadLayerRgba(occ.lyid, revId);
    const box: PixelRect = { x: occ.left, y: occ.top, width: occ.width, height: occ.height };
    occluders.push({ img: toRgbaImage(occRgba), box });
    // 同时传入 roiRect 时工作窗只围绕 target ∪ roiRect，不再把整张大躯干外扩进局部工作区
    if (!roiRect) workRect = unionRects(workRect, box);
  }
  if (roiRect) workRect = unionRects(workRect, roiRect);
  if (polyPts) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [px, py] of polyPts) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const x0 = Math.floor(minX), y0 = Math.floor(minY), x1 = Math.ceil(maxX), y1 = Math.ceil(maxY);
    if (x1 > x0 && y1 > y0) {
      workRect = unionRects(workRect, { x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
    }
  }
  const sb = strokesBounds(strokes);
  if (sb) workRect = unionRects(workRect, sb);

  const canvasMax = Math.max(manifest.canvas.width, manifest.canvas.height);
  const autoJointTuck = occIds.length > 0 && canvasMax >= 512;
  const resolvedDilatePx = explicitDilatePx ?? (autoJointTuck ? 12 : 0);
  const resolvedFeatherPx = explicitFeatherPx ?? (autoJointTuck ? 4 : 0);
  const maskPad = Math.min(64, resolvedDilatePx + resolvedFeatherPx);
  if (maskPad > 0) {
    workRect = {
      x: workRect.x - maskPad,
      y: workRect.y - maskPad,
      width: workRect.width + maskPad * 2,
      height: workRect.height + maskPad * 2,
    };
  }
  workRect = clampRect(workRect, manifest.canvas.width, manifest.canvas.height);

  const workRgba: RgbaBuffer = {
    width: workRect.width,
    height: workRect.height,
    data: new Uint8ClampedArray(workRect.width * workRect.height * 4),
  };
  blitRgbaInto(workRgba, targetRgba, targetRect.x - workRect.x, targetRect.y - workRect.y);

  const targetOrder = drawOrder.get(target.lyid) ?? -1;
  const allOccludersAboveTarget =
    occIds.length > 0 && occIds.every((id) => (drawOrder.get(id) ?? -1) > targetOrder);

  let rawEditMask: Uint8Array;
  if (occluders.length > 0) {
    const effectiveOccluders = roiRect ? clipOccludersToRect(occluders, roiRect) : occluders;
    if (roiRect && effectiveOccluders.length === 0 && strokes.length === 0) {
      throw new DecomposeServiceError("遮挡图层与 roiRect 无有效交集，请扩大 roiRect 覆盖关节遮挡带", 400);
    }
    if (allOccludersAboveTarget && strokes.length > 0) {
      const occOnlyMask = buildByteMask({ workRect, occluders: effectiveOccluders, strokes: [] });
      const combined = buildByteMask({ workRect, occluders: effectiveOccluders, strokes });
      if (findMaskBounds(occOnlyMask, workRect.width, workRect.height)) {
        const occAllowed = dilateByteMask(occOnlyMask, workRect.width, workRect.height, 2);
        const inter = new Uint8Array(combined.length);
        for (let i = 0; i < combined.length; i++) {
          inter[i] = combined[i]! > 0 && occAllowed[i]! > 0 ? 255 : 0;
        }
        rawEditMask = findMaskBounds(inter, workRect.width, workRect.height) ? inter : occOnlyMask;
      } else {
        rawEditMask = combined;
      }
    } else {
      rawEditMask = buildByteMask({ workRect, occluders: effectiveOccluders, strokes });
    }
    if (!findMaskBounds(rawEditMask, workRect.width, workRect.height)) {
      throw new DecomposeServiceError(
        roiRect
          ? "遮挡图层与 roiRect 无有效交集，请扩大 roiRect 覆盖关节遮挡带"
          : "补全遮罩为空，请确认遮挡层或笔迹覆盖有效画布区域",
        400,
      );
    }
  } else {
    const regionFill = strokes.length === 0 && !polyPts ? roiRect : undefined;
    rawEditMask = buildByteMask({ workRect, regionRect: regionFill, occluders, strokes });
    if (polyPts) {
      const polyMask = rasterizeGeometryMask(workRect.width, workRect.height, workRect.x, workRect.y, {
        polygon: polyPts,
      });
      if (polyMask) {
        const hasBase = strokes.length > 0;
        for (let i = 0; i < rawEditMask.length; i++) {
          if (polyMask[i]! > 0 || (hasBase && rawEditMask[i]! > 0)) rawEditMask[i] = 255;
        }
      }
      if (roiRect) {
        for (let y = 0; y < workRect.height; y++) {
          const cy = workRect.y + y;
          for (let x = 0; x < workRect.width; x++) {
            const cx = workRect.x + x;
            const inRoi =
              cx >= roiRect.x && cx < roiRect.x + roiRect.width && cy >= roiRect.y && cy < roiRect.y + roiRect.height;
            if (!inRoi) rawEditMask[y * workRect.width + x] = 0;
          }
        }
      }
    }
    if (!findMaskBounds(rawEditMask, workRect.width, workRect.height)) {
      throw new DecomposeServiceError("补全遮罩为空，请确认遮挡层、多边形或笔迹覆盖有效画布区域", 400);
    }
  }

  const stripRadius = explicitStripCutPx ?? (resolvedDilatePx > 0 ? Math.min(resolvedDilatePx, 10) : 0);
  const { cutLineMask, hasCutLine } = detectSeamCutOutlineMask(workRgba, rawEditMask, stripRadius);

  // 仅由遮挡层驱动（含遮挡层+笔迹组合）且需外扩时，将大半径扩边限制在遮挡区与透明外部空间内，
  // 对已曝光的目标不透明像素最多外扩 3px 吞除切割暗边并生成 clipEditMask 钳制羽化外溢。
  let editMask = rawEditMask;
  let adapterDilatePx = resolvedDilatePx;
  let clipEditMask: Uint8Array | undefined;
  if (occluders.length > 0 && resolvedDilatePx > 0) {
    const total = workRect.width * workRect.height;
    const fullDilated = dilateByteMask(rawEditMask, workRect.width, workRect.height, resolvedDilatePx);
    const seamDilated = dilateByteMask(rawEditMask, workRect.width, workRect.height, Math.min(resolvedDilatePx, 3));
    const preDilatedMask = new Uint8Array(total);
    clipEditMask = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      const inOccOrEmptyOrCut = rawEditMask[i]! > 0 || workRgba.data[i * 4 + 3]! < 16 || cutLineMask[i]! > 0;
      preDilatedMask[i] = inOccOrEmptyOrCut ? Math.max(fullDilated[i]!, cutLineMask[i]!) : seamDilated[i]!;
      clipEditMask[i] = inOccOrEmptyOrCut ? 255 : seamDilated[i]!;
    }
    editMask = preDilatedMask;
    adapterDilatePx = 0;
  } else if (hasCutLine) {
    const combined = new Uint8Array(rawEditMask);
    for (let i = 0; i < combined.length; i++) {
      if (cutLineMask[i]! > 0) combined[i] = 255;
    }
    editMask = combined;
  }

  const grainProfile = await resolveInpaintGrainProfile({
    psdDoc: deps.psdDoc,
    manifest,
    targetRgba,
    matchGrain: input.matchGrain,
    grainRefLyid: input.grainRefLyid,
    requireLeafNode: (m, id, lbl) => deps.requireLeafNode(m, id, lbl),
  });
  const effectiveMask = grainProfile
    ? featherByteMask(
        adapterDilatePx > 0 ? dilateByteMask(editMask, workRect.width, workRect.height, adapterDilatePx) : editMask,
        workRect.width,
        workRect.height,
        resolvedFeatherPx,
      )
    : null;
  if (effectiveMask && hasCutLine) {
    for (let i = 0; i < effectiveMask.length; i++) {
      if (cutLineMask[i]! > 0) effectiveMask[i] = 255;
    }
  }
  if (effectiveMask && clipEditMask) {
    for (let i = 0; i < effectiveMask.length; i++) {
      if (effectiveMask[i]! > clipEditMask[i]!) effectiveMask[i] = clipEditMask[i]!;
    }
  }
  const occSet = new Set(occIds);
  const contextLyids = new Set<number>();
  for (const lyid of drawOrder.keys()) {
    if (!occSet.has(lyid)) contextLyids.add(lyid);
  }
  const charCtx =
    occIds.length > 0 && contextLyids.size > 0
      ? await deps.psdDoc.renderComposite(revId, { onlyLyids: contextLyids })
      : await deps.psdDoc.renderComposite(revId);
  const roiContext = cropContextToRect(charCtx, workRect);
  const refDataUrl = await deps.resolveRefDataUrl(input.referenceImageId, input.referenceCrop);
  const genRes = await adapter.inpaintOccludedLayer(
    {
      targetLayer: workRgba,
      editMask,
      instruction: prompt,
      context: roiContext,
      characterDesc: curState.plan?.characterDesc,
      referenceImageDataUrl: refDataUrl,
      count: input.candidateCount,
      quality: input.quality,
      dilatePx: adapterDilatePx,
      featherPx: resolvedFeatherPx,
      bleedDepth,
      ...(hasCutLine ? { erasedCutLineMask: cutLineMask } : {}),
      ...(clipEditMask ? { clipEditMask } : {}),
    },
    signal,
  );

  const useOccluderLock = input.preserveExposedPixels !== false;
  const upperLock = useOccluderLock
    ? await computeUpperLayersAlphaInRect(deps.psdDoc, manifest, revId, target.lyid, workRect)
    : null;
  let origAlphaSlice: Uint8Array | null = null;
  if (upperLock && upperLock.hasUpperLayers && upperLock.coveredPixels > 0) {
    let origFull = snapshot.origFull;
    if (!origFull) {
      if (!snapshot.origAlphaPromise) {
        const baseRevId = curState.baselineRevId ?? "rev-0001";
        snapshot.origAlphaPromise = deps.psdDoc.renderComposite(baseRevId).catch((err) => {
          snapshot.origAlphaPromise = undefined;
          throw err;
        });
      }
      origFull = await snapshot.origAlphaPromise;
      snapshot.origFull = origFull;
    }
    const origRoi = cropContextToRect(origFull, workRect);
    origAlphaSlice = new Uint8Array(workRect.width * workRect.height);
    for (let p = 0; p < origAlphaSlice.length; p++) origAlphaSlice[p] = origRoi.data[p * 4 + 3]!;
  }

  const batchId = newBatchId();
  const batchDir = join(deps.batchesDir, batchId);
  await mkdir(batchDir, { recursive: true });
  const storedCands: StoredCandidate[] = [];
  let firstLayer: RgbaBuffer | null = null;
  for (let i = 0; i < genRes.candidates.length; i++) {
    const cand = genRes.candidates[i]!;
    const regCand = await registerImageToReference(workRgba, cand.layer).catch(() => ({
      rgba: cand.layer,
      transform: null,
      warped: false,
    }));
    const grained =
      grainProfile && effectiveMask
        ? applyInpaintGrainToCandidate(workRgba, regCand.rgba, effectiveMask, grainProfile)
        : { layer: regCand.rgba, previewPng: cand.previewPng };
    const finalCand =
      upperLock && origAlphaSlice
        ? (() => {
            const locked = applyOccluderLockMerge({
              oldRgba: workRgba,
              newRgba: grained.layer,
              upperAlpha: upperLock.upperAlpha,
              origAlpha: origAlphaSlice,
            });
            return {
              layer: locked.rgba,
              previewPng: renderStripComparison([
                { label: "原图层", rgba: workRgba },
                { label: "补底+遮挡门控", rgba: locked.rgba },
              ]),
            };
          })()
        : grained;
    if (i === 0) firstLayer = finalCand.layer;
    const fullFile = `cand-${i}-full.png`;
    const previewFile = `cand-${i}-preview.png`;
    const fullPng = rgbaBufferToPng(finalCand.layer);
    await Promise.all([
      writeFileAtomic(join(batchDir, fullFile), fullPng),
      writeFileAtomic(join(batchDir, previewFile), finalCand.previewPng),
    ]);
    storedCands.push({
      index: i,
      previewFile,
      fullFile,
      left: workRect.x,
      top: workRect.y,
      width: workRect.width,
      height: workRect.height,
    });
  }
  if (!firstLayer) {
    throw new DecomposeServiceError(`目标图层 lyid=${target.lyid} 未产出有效补底候选`, 502);
  }
  return {
    storedBatch: {
      batchId,
      kind: "inpaint",
      targetLyid: target.lyid,
      name: target.name,
      prompt,
      createdAt: new Date().toISOString(),
      candidates: storedCands,
    },
    targetName: target.name,
    appliedFull: firstLayer,
    appliedRect: workRect,
  };
}

/** 生成遮挡底层原位补全候选，遮罩外像素逐字节冻结并在采纳时保留目标 lyid。 */
export async function inpaintLayerOp(
  deps: GenOpsDeps,
  input: InpaintLayerInput & { preserveExposedPixels?: boolean },
  signal?: AbortSignal,
): Promise<{ batch: DecomposeBatch; state: DecomposeStateView }> {
  validateInpaintInput(input);
  const adapter = deps.requireInpaintAdapter();
  await deps.requireInitialized();
  const head = await deps.psdDoc.getHead();
  const curState = await deps.readState();
  const snapshot: InpaintSnapshot = {
    revId: head.revId,
    manifest: head.manifest,
    drawOrder: collectLeafDrawOrder(head.manifest.nodes),
    curState,
    origFull: null,
  };
  const out = await prepareAndRunInpaint(deps, adapter, snapshot, input, signal);
  return deps.recordBatch(out.storedBatch);
}

/**
 * 并发批量生成式补底：一次快照读取、最多 6 项并发调用生图网关，
 * 并以乐观并发校验（snapshotRevId）将全部成功项原子提交为 1 条不可变修订。
 */
export async function batchInpaintLayersOp(
  deps: GenOpsDeps,
  input: BatchInpaintLayersInput,
  signal?: AbortSignal,
): Promise<BatchInpaintLayersResult> {
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 6) {
    throw new DecomposeServiceError("items 必须包含 1..6 个补底任务", 400);
  }
  if (signal?.aborted) throw new DecomposeServiceError("批量补底任务已取消", 499);
  const rawConc = input.concurrency ?? 4;
  if (!Number.isFinite(rawConc)) {
    throw new DecomposeServiceError(`concurrency 必须是有限数字（收到 ${String(rawConc)}）`, 400);
  }
  const concurrency = Math.max(1, Math.min(6, Math.round(rawConc)));
  const seenTargets = new Set<number>();
  for (const item of input.items) {
    if (seenTargets.has(item.targetLyid)) {
      throw new DecomposeServiceError(`batchInpaintLayers 存在重复 targetLyid=${item.targetLyid}，请合并后重试`, 400);
    }
    seenTargets.add(item.targetLyid);
    validateInpaintInput(item);
  }

  const adapter = deps.requireInpaintAdapter();
  await deps.requireInitialized();
  const head = await deps.psdDoc.getHead();
  const curState = await deps.readState();
  const targetNames = new Map<number, string>();
  for (const item of input.items) {
    const t = deps.requireLeafNode(head.manifest, item.targetLyid, "目标图层");
    targetNames.set(item.targetLyid, t.name);
    for (const occId of item.occluderLyids ?? []) {
      deps.requireLeafNode(head.manifest, occId, "遮挡图层");
    }
  }

  const snapshot: InpaintSnapshot = {
    revId: head.revId,
    manifest: head.manifest,
    drawOrder: collectLeafDrawOrder(head.manifest.nodes),
    curState,
    origFull: null,
  };

  // 有界并发池：严格限制并发数避免同时压垮代理或上游生图网关。
  const settled: Array<PromiseSettledResult<PreparedInpaintOutput>> = new Array(input.items.length);
  let cursor = 0;
  const workerCount = Math.min(concurrency, input.items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < input.items.length) {
        const idx = cursor++;
        try {
          const val = await prepareAndRunInpaint(deps, adapter, snapshot, input.items[idx]!, signal);
          settled[idx] = { status: "fulfilled", value: val };
        } catch (reason) {
          settled[idx] = { status: "rejected", reason };
        }
      }
    }),
  );

  const succeeded: Array<{ index: number; out: PreparedInpaintOutput }> = [];
  const failedMsgs: string[] = [];
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i]!;
    if (res.status === "fulfilled") {
      succeeded.push({ index: i, out: res.value });
    } else {
      const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
      failedMsgs.push(`lyid=${input.items[i]!.targetLyid}: ${msg}`);
    }
  }
  if (succeeded.length === 0) {
    throw new DecomposeServiceError(`批量补底全部失败（${failedMsgs.length} 项）：${failedMsgs.join("；")}`, 502);
  }

  const autoApply = input.autoApply !== false;
  return deps.runExclusive(async () => {
    const state = await deps.readState();
    const recordUnappliedBatches = async (): Promise<void> => {
      for (const { out } of succeeded) {
        state.batches.unshift(out.storedBatch);
      }
      await deps.writeState(state);
    };

    let revId: string | null = null;
    if (autoApply) {
      const latestHead = await deps.psdDoc.getHead();
      if (latestHead.revId !== snapshot.revId) {
        await recordUnappliedBatches();
        throw new DecomposeServiceError(
          `并发冲突：批量补底期间文档已从 ${snapshot.revId} 变更为 ${latestHead.revId}，已拒绝覆盖（成功批次已暂存，请手工复核采纳）`,
          409,
        );
      }
      const ops: PsdDocEditOp[] = succeeded.map(({ out }) => ({
        op: "replace_layer_pixels",
        lyid: out.storedBatch.targetLyid!,
        pixels: out.appliedFull,
        left: out.appliedRect.x,
        top: out.appliedRect.y,
      }));
      try {
        const rev = await deps.psdDoc.applyOps(
          ops,
          input.summary?.trim() || `batch-inpaint(${succeeded.length} layers)`,
        );
        revId = rev.revId;
      } catch (err) {
        await recordUnappliedBatches();
        throw err;
      }
    }

    const items: BatchInpaintItemResult[] = [];
    for (let i = 0; i < settled.length; i++) {
      const res = settled[i]!;
      const req = input.items[i]!;
      if (res.status === "fulfilled") {
        const stored = res.value.storedBatch;
        if (autoApply) stored.appliedIndex = 0;
        state.batches.unshift(stored);
        items.push({
          targetLyid: req.targetLyid,
          name: res.value.targetName,
          ok: true,
          batchId: stored.batchId,
          applied: autoApply,
          previewFile: stored.candidates[0]?.previewFile,
        });
      } else {
        const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
        items.push({
          targetLyid: req.targetLyid,
          name: targetNames.get(req.targetLyid) ?? `lyid:${req.targetLyid}`,
          ok: false,
          applied: false,
          error: msg,
        });
      }
    }
    await deps.writeState(state);
    return {
      revId,
      appliedCount: autoApply ? succeeded.length : 0,
      failedCount: failedMsgs.length,
      items,
      state: await deps.inspect(),
    };
  });
}

  /** 生成透明底变体或道具附件候选，采纳时默认作为隐藏变体层入库。 */
export async function generateVariantOp(
  deps: GenOpsDeps,
  input: GenerateVariantInput,
  signal?: AbortSignal,
): Promise<{ batch: DecomposeBatch; state: DecomposeStateView }> {
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    if (!name || !prompt) throw new DecomposeServiceError("name 与 prompt 不能为空", 400);
    if (input.variantRole !== "variant" && input.variantRole !== "prop") {
      throw new DecomposeServiceError("variantRole 必须是 variant 或 prop", 400);
    }
    const roiRect = assertRect(input.roiRect, "roiRect");
    const adapter = deps.requireInpaintAdapter();

    await deps.requireInitialized();
    const head = await deps.psdDoc.getHead();
    const ctxOpts = input.contextLyids?.length
      ? { onlyLyids: new Set(input.contextLyids), includeHiddenLyids: new Set(input.contextLyids) }
      : undefined;
    const charCtx = await deps.psdDoc.renderComposite(head.revId, ctxOpts);
    const curState = await deps.readState();
    const refDataUrl = await deps.resolveRefDataUrl(input.referenceImageId, input.referenceCrop);
    const genRes = await adapter.generateAttachmentVariant(
      {
        characterContext: charCtx,
        targetRect: roiRect,
        description: prompt,
        characterDesc: curState.plan?.characterDesc,
        referenceImageDataUrl: refDataUrl,
        count: input.candidateCount,
        quality: input.quality,
        bleedDepth: input.bleedDepth,
      },
      signal,
    );

    const batchId = newBatchId();
    const batchDir = join(deps.batchesDir, batchId);
    await mkdir(batchDir, { recursive: true });
    const storedCands: StoredCandidate[] = [];
    for (let i = 0; i < genRes.candidates.length; i++) {
      const cand = genRes.candidates[i]!;
      const fullFile = `cand-${i}-full.png`;
      const previewFile = `cand-${i}-preview.png`;
      const fullPng = rgbaBufferToPng(cand.rgba);
      await Promise.all([
        writeFileAtomic(join(batchDir, fullFile), fullPng),
        writeFileAtomic(join(batchDir, previewFile), cand.previewPng),
      ]);
      storedCands.push({
        index: i,
        previewFile,
        fullFile,
        left: cand.canvasRect.x,
        top: cand.canvasRect.y,
        width: cand.canvasRect.width,
        height: cand.canvasRect.height,
      });
    }

    return deps.recordBatch({
      batchId,
      kind: "variant",
      name,
      variantRole: input.variantRole,
      prompt,
      createdAt: new Date().toISOString(),
      candidates: storedCands,
    });
  }

  /** 并行探测全部已配置外部拆图加速器的可达性与状态（只读不持锁，默认 5s 超时）。 */

  /** 将选定候选原子提交进 PsdDocStore（peel 替换底图+叠加前景，inpaint 保留 lyid 原位替换，variant 隐藏新增）。 */
export async function applyBatchOp(deps: GenOpsDeps, input: ApplyBatchInput): Promise<{ revId: string; state: DecomposeStateView }> {
    return deps.runExclusive(async () => {
      await deps.requireInitialized();
      const state = await deps.readState();
      const batch = state.batches.find((b) => b.batchId === input.batchId);
      if (!batch) throw new DecomposeServiceError(`候选批次不存在: ${input.batchId}`, 404);
      const cand = batch.candidates.find((c) => c.index === input.candidateIndex);
      if (!cand) throw new DecomposeServiceError(`候选索引无效: ${input.candidateIndex}`, 400);

      const head = await deps.psdDoc.getHead();
      const ops: PsdDocEditOp[] = [];
      let summary = "";

      if (batch.kind === "peel") {
        if (batch.targetLyid === undefined || !cand.partFile || !cand.baseFile) {
          throw new DecomposeServiceError("剥离批次缺少目标图层或前景/底图产物", 500);
        }
        const loc = indexNodes(head.manifest.nodes).get(batch.targetLyid);
        if (!loc || loc.node.kind !== "layer") {
          throw new DecomposeServiceError(`目标图层 lyid=${batch.targetLyid} 在当前修订中不存在`, 409);
        }
        const partPath = deps.resolveBatchFilePath(batch.batchId, cand.partFile);
        const basePath = deps.resolveBatchFilePath(batch.batchId, cand.baseFile);
        const [partBytes, baseBytes] = await Promise.all([Bun.file(partPath).bytes(), Bun.file(basePath).bytes()]);
        ops.push({
          op: "replace_layer_pixels",
          lyid: batch.targetLyid,
          pixels: decodePngRgba(baseBytes),
          left: cand.baseLeft ?? cand.left,
          top: cand.baseTop ?? cand.top,
        });

        let partParent: number | null;
        let partIdx: number | undefined;
        if (input.parentGroupLyid !== undefined) {
          partParent = input.parentGroupLyid;
        } else if (batch.groupName) {
          const siblings = loc.parent ? loc.parent.children : head.manifest.nodes;
          const existing = siblings.find((n) => n.kind === "group" && n.name === batch.groupName);
          if (existing) {
            partParent = existing.lyid;
          } else {
            partParent = new LyidAllocator(head.manifest).alloc();
            ops.push({
              op: "create_group",
              name: batch.groupName,
              parentGroupLyid: loc.parent ? loc.parent.lyid : null,
              index: loc.index + 1,
            });
          }
        } else {
          partParent = loc.parent ? loc.parent.lyid : null;
          partIdx = loc.index + 1;
        }
        ops.push({
          op: "add_layer",
          pixels: decodePngRgba(partBytes),
          left: cand.partLeft ?? cand.left,
          top: cand.partTop ?? cand.top,
          name: batch.name,
          parentGroupLyid: partParent,
          ...(partIdx !== undefined ? { index: partIdx } : {}),
          hidden: input.hidden ?? false,
          tags: input.tags,
          variantRole: "base",
        });
        summary = `apply peel ${batch.name} (${batch.batchId}#${cand.index})`;
      } else if (batch.kind === "inpaint") {
        if (batch.targetLyid === undefined || !cand.fullFile) {
          throw new DecomposeServiceError("补底批次缺少目标图层或补全图像产物", 500);
        }
        const fullPath = deps.resolveBatchFilePath(batch.batchId, cand.fullFile);
        const fullRgba = decodePngRgba(await Bun.file(fullPath).bytes());
        ops.push({ op: "replace_layer_pixels", lyid: batch.targetLyid, pixels: fullRgba, left: cand.left, top: cand.top });
        if (input.hidden !== undefined || input.tags !== undefined) {
          ops.push({
            op: "set_layer_props",
            lyid: batch.targetLyid,
            ...(input.hidden !== undefined ? { hidden: input.hidden } : {}),
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
          });
        }
        summary = `apply inpaint lyid=${batch.targetLyid} (${batch.batchId}#${cand.index})`;
      } else {
        if (!cand.fullFile) throw new DecomposeServiceError("变体批次缺少透明附件产物", 500);
        const fullPath = deps.resolveBatchFilePath(batch.batchId, cand.fullFile);
        const fullRgba = decodePngRgba(await Bun.file(fullPath).bytes());
        ops.push({
          op: "add_layer",
          pixels: fullRgba,
          left: cand.left,
          top: cand.top,
          name: batch.name,
          parentGroupLyid: input.parentGroupLyid ?? null,
          hidden: input.hidden ?? true,
          tags: input.tags,
          variantRole: batch.variantRole ?? "variant",
        });
        summary = `apply variant ${batch.name} (${batch.batchId}#${cand.index})`;
      }

      const rev = await deps.psdDoc.applyOps(ops, summary);
      batch.appliedIndex = cand.index;
      await deps.writeState(state);
      return { revId: rev.revId, state: await deps.inspect() };
    });
  }


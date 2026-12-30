/**
 * 拆图加速高级编排层（P0/P1）：
 * 1. ROI / BBox 局部高密推理（绝不误删整画布，优先提取第一代无损 original.png 作高清回填基线）；
 * 2. 全分辨率后处理接线（像素回填 / 仅遮罩 / 原 Alpha 保护 / 去重归属 / 自动前后层序）；
 * 3. 多层遮罩归属修正（transfer / subtract / deduplicate）；
 * 4. 单层局部重新生成（按包围盒外扩裁切并按最高 Alpha IoU 原位替换，不重推整张角色）。
 */

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  importPsdInWorker,
  indexNodes,
  type PsdDocEditOp,
  type PsdDocLayerNode,
  type PsdDocManifest,
  type PsdDocNode,
  type PsdDocStore,
} from "../psd-doc";
import { convertBbox1000ToCanvasRect } from "./accel-jobs";
import { evaluateColorFilterMask } from "./color-matte";
import { featherByteMask } from "./inpaint-adapter";
import { auditRearHairCoverage, detectFakeCheckerboard, healEnclosedPinholes } from "./l2d-audit";
import { analyzeLayerIslands, rasterizeGeometryMask } from "./layer-cleanup";
import {
  applyAcceleratorPostProcess,
  assertValidPostProcessOptions,
  buildSelectionMask,
  computeLayerAlphaIou,
  computeMaskReassignment,
  type PostProcessLayerInput,
} from "./layer-postprocess";
import { pngToRgbaBuffer, rgbaBufferToPng, writeFileAtomic } from "./rgba-utils";
import {
  assertCompatibleCanvasScale,
  assertRect,
  clampRect,
  DecomposeServiceError,
  isMarkedOpaquePaperLayer,
  LyidAllocator,
  registerLayerPixels,
  sliceRgba,
  UniqueNameRegistry,
  type NodeStyleMeta,
  type RunAcceleratorInput,
} from "./service-helpers";
import type {
  AcceleratorOutput,
  AcceleratorPostProcessMetrics,
  AcceleratorPostProcessOptions,
  CanvasRect,
  DecomposeAcceleratorPort,
  LayerOrderMove,
  ReassignMaskInput,
  RegenerateLayerInput,
  RgbaBuffer,
} from "./types";

const LOCAL_ONLY_OPT_KEYS = new Set([
  "preserveSourcePixels",
  "preserve_source_pixels",
  "maskOnly",
  "mask_only",
  "preserveSourceAlpha",
  "preserve_source_alpha",
  "exclusiveOwnership",
  "exclusive_ownership",
  "autoOrderLayers",
  "auto_order_layers",
  "bleedDepth",
  "bleed_depth",
]);

/** 剥离仅由本地高清后处理消费的选项键，防止远端低分辨率端重复后处理损失精度。 */
function stripLocalPostProcessKeys(raw?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (LOCAL_ONLY_OPT_KEYS.has(k)) continue;
    cleaned[k] = v;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/** 从 options 与顶层字段合并读取本地后处理开关，显式拒绝相互矛盾的配置。 */
export function extractPostProcessOptions(input: RunAcceleratorInput): AcceleratorPostProcessOptions {
  const o = input.options ?? {};
  const boolPick = (topVal: boolean | undefined, camelKey: string, snakeKey: string): boolean | undefined => {
    if (topVal !== undefined) return topVal;
    if (typeof o[camelKey] === "boolean") return o[camelKey] as boolean;
    if (typeof o[snakeKey] === "boolean") return o[snakeKey] as boolean;
    return undefined;
  };
  const merged: AcceleratorPostProcessOptions = {
    preserveSourcePixels: boolPick(input.preserveSourcePixels, "preserveSourcePixels", "preserve_source_pixels"),
    maskOnly: boolPick(input.maskOnly, "maskOnly", "mask_only"),
    preserveSourceAlpha: boolPick(input.preserveSourceAlpha, "preserveSourceAlpha", "preserve_source_alpha"),
    exclusiveOwnership: boolPick(input.exclusiveOwnership, "exclusiveOwnership", "exclusive_ownership"),
    autoOrderLayers: boolPick(input.autoOrderLayers, "autoOrderLayers", "auto_order_layers"),
    bleedDepth:
      input.bleedDepth ??
      (typeof o.bleedDepth === "number" ? o.bleedDepth : typeof o.bleed_depth === "number" ? o.bleed_depth : undefined),
  };
  assertValidPostProcessOptions(merged);
  return merged;
}

/** 读取会话第一代无损原画画布像素（优先 decompose/original.png，其次最早修订合成图）。 */
export async function loadOriginalCanvasRgba(
  psdDoc: PsdDocStore,
  decomposeDir: string,
  expectedW: number,
  expectedH: number,
): Promise<RgbaBuffer> {
  const origPath = join(decomposeDir, "original.png");
  if (await Bun.file(origPath).exists()) {
    const buf = Buffer.from(await Bun.file(origPath).bytes());
    const decoded = await pngToRgbaBuffer(buf);
    if (decoded.width === expectedW && decoded.height === expectedH) {
      return decoded;
    }
  }
  const revs = await psdDoc.listRevisions();
  const baseRev = revs[0];
  if (baseRev) {
    return psdDoc.renderComposite(baseRev.revId);
  }
  return psdDoc.renderComposite();
}

/** 从全画布图层节点展开为局部 ROI 内的像素块，保持像素坐标系严格对齐。 */
function extractLayerInCanvasRect(
  layerRgba: RgbaBuffer,
  layerLeft: number,
  layerTop: number,
  rect: CanvasRect,
): RgbaBuffer {
  const out = new Uint8ClampedArray(rect.width * rect.height * 4);
  for (let y = 0; y < layerRgba.height; y++) {
    const dy = layerTop + y - rect.y;
    if (dy < 0 || dy >= rect.height) continue;
    for (let x = 0; x < layerRgba.width; x++) {
      const dx = layerLeft + x - rect.x;
      if (dx < 0 || dx >= rect.width) continue;
      const si = (y * layerRgba.width + x) * 4;
      const di = (dy * rect.width + dx) * 4;
      out[di] = layerRgba.data[si]!;
      out[di + 1] = layerRgba.data[si + 1]!;
      out[di + 2] = layerRgba.data[si + 2]!;
      out[di + 3] = layerRgba.data[si + 3]!;
    }
  }
  return { width: rect.width, height: rect.height, data: out };
}

/** 校验并解析可选 ROI（regionRect 与 bbox1000 互斥），并按 padPx 适度外扩但钳位在画布内。 */
function resolveOptionalCanvasRoi(
  cw: number,
  ch: number,
  roiRect?: CanvasRect,
  bbox1000?: [number, number, number, number],
  padPx = 0,
): CanvasRect | null {
  if (roiRect && bbox1000) {
    throw new DecomposeServiceError("roiRect 与 bbox1000 互斥，请仅传入其中之一", 400);
  }
  if (!roiRect && !bbox1000) return null;
  if (!Number.isInteger(padPx) || padPx < 0 || padPx > 256) {
    throw new DecomposeServiceError(`roiPadPx 必须为 0..256 的整数（当前 ${String(padPx)}）`, 400);
  }
  let base: CanvasRect;
  try {
    base = roiRect ? assertRect(roiRect, "roiRect") : convertBbox1000ToCanvasRect(bbox1000!, cw, ch);
  } catch (err) {
    throw new DecomposeServiceError(err instanceof Error ? err.message : String(err), 400);
  }
  const expanded: CanvasRect = {
    x: base.x - padPx,
    y: base.y - padPx,
    width: base.width + padPx * 2,
    height: base.height + padPx * 2,
  };
  const clamped = clampRect(expanded, cw, ch);
  if (!clamped) {
    throw new DecomposeServiceError("指定 ROI 与当前画布无有效交集", 400);
  }
  return clamped;
}

/** 将加速器返回载荷解码并等比配准为底到顶扁平列表，方便执行统一后处理。 */
async function decodeAcceleratorLayers(params: {
  psdDoc: PsdDocStore;
  decomposeDir: string;
  output: AcceleratorOutput;
  targetWidth: number;
  targetHeight: number;
  stripBg: boolean;
}): Promise<{
  layers: Array<PostProcessLayerInput<NodeStyleMeta>>;
  strippedCount: number;
  registeredFrom?: { width: number; height: number };
}> {
  const { psdDoc, decomposeDir, output, targetWidth, targetHeight, stripBg } = params;
  const layers: Array<PostProcessLayerInput<NodeStyleMeta>> = [];
  let strippedCount = 0;
  let registeredFrom: { width: number; height: number } | undefined;

  if (output.kind === "layers") {
    const accW = output.canvas.width;
    const accH = output.canvas.height;
    const scale = assertCompatibleCanvasScale(accW, accH, targetWidth, targetHeight);
    if (scale.needScale) registeredFrom = { width: accW, height: accH };
    for (const layer of output.layers) {
      const decoded = await pngToRgbaBuffer(layer.png);
      const srcLeft = Math.round(layer.left);
      const srcTop = Math.round(layer.top);
      const paperOpts = { name: layer.name, tags: layer.tags, rgba: decoded, left: srcLeft, top: srcTop, accW, accH, stripBg };
      if (isMarkedOpaquePaperLayer(paperOpts)) {
        strippedCount++;
        continue;
      }
      const reg = registerLayerPixels(decoded, layer.left, layer.top, scale);
      if (!reg) continue;
      layers.push({
        name: layer.name,
        ...(layer.group ? { group: layer.group } : {}),
        rgba: reg.rgba,
        left: reg.left,
        top: reg.top,
        meta: { hidden: layer.hidden, tags: layer.tags },
      });
    }
    return { layers, strippedCount, registeredFrom };
  }

  await mkdir(decomposeDir, { recursive: true });
  const tmpPsd = join(decomposeDir, `acc-${crypto.randomUUID()}.psd`);
  try {
    await writeFileAtomic(tmpPsd, output.psdBuffer);
    const imported = await importPsdInWorker(tmpPsd, psdDoc.blobsDir);
    const accW = imported.manifest.canvas.width;
    const accH = imported.manifest.canvas.height;
    const scale = assertCompatibleCanvasScale(accW, accH, targetWidth, targetHeight);
    if (scale.needScale) registeredFrom = { width: accW, height: accH };

    const walk = async (nodes: PsdDocNode[], groupName?: string): Promise<void> => {
      for (const n of nodes) {
        if (n.kind === "group") {
          await walk(n.children, n.name);
        } else if (n.width >= 1 && n.height >= 1 && n.blobHash) {
          const rgba = await psdDoc.blobs.getRgba(n.blobHash);
          const paperOpts = { name: n.name, tags: n.tags, rgba, left: n.left, top: n.top, accW, accH, stripBg };
          if (isMarkedOpaquePaperLayer(paperOpts)) {
            strippedCount++;
            continue;
          }
          const reg = registerLayerPixels(rgba, n.left, n.top, scale);
          if (!reg) continue;
          layers.push({
            name: n.name,
            ...(groupName ? { group: groupName } : {}),
            rgba: reg.rgba,
            left: reg.left,
            top: reg.top,
            meta: {
              blendMode: n.blendMode,
              hidden: n.hidden,
              opacity: n.opacity,
              clipping: n.clipping,
              tags: n.tags,
              variantRole: n.variantRole,
            },
          });
        }
      }
    };
    await walk(imported.manifest.nodes);
    return { layers, strippedCount, registeredFrom };
  } finally {
    await rm(tmpPsd, { force: true }).catch(() => undefined);
  }
}

/** 扣除图层中指定全画布矩形内的像素，供 ROI 局部替换模式无损保留原层其余部分。 */
function punchHoleInLayer(
  layerRgba: RgbaBuffer,
  layerLeft: number,
  layerTop: number,
  holeRect: CanvasRect,
): RgbaBuffer | null {
  const out = new Uint8ClampedArray(layerRgba.data);
  let hasRemaining = false;
  for (let y = 0; y < layerRgba.height; y++) {
    const cy = layerTop + y;
    const inY = cy >= holeRect.y && cy < holeRect.y + holeRect.height;
    for (let x = 0; x < layerRgba.width; x++) {
      const cx = layerLeft + x;
      const oi = (y * layerRgba.width + x) * 4;
      if (inY && cx >= holeRect.x && cx < holeRect.x + holeRect.width) {
        out[oi] = 0;
        out[oi + 1] = 0;
        out[oi + 2] = 0;
        out[oi + 3] = 0;
      } else if (out[oi + 3]! > 0) {
        hasRemaining = true;
      }
    }
  }
  return hasRemaining ? { width: layerRgba.width, height: layerRgba.height, data: out } : null;
}

function requireLeaf(manifest: PsdDocManifest, lyid: number, label: string): PsdDocLayerNode {
  const loc = indexNodes(manifest.nodes).get(lyid);
  if (!loc) throw new DecomposeServiceError(`${label}不存在: lyid=${lyid}`, 404);
  if (loc.node.kind !== "layer") throw new DecomposeServiceError(`${label}不能为分组节点: lyid=${lyid}`, 400);
  if (loc.node.width < 1 || loc.node.height < 1 || !loc.node.blobHash) {
    throw new DecomposeServiceError(`${label}无有效像素: lyid=${lyid}`, 400);
  }
  return loc.node;
}

/** 执行增强型外部 MCP 拆图：支持 ROI 局部高密推理、高清原画回填、纯遮罩、原 Alpha 与自动层序。 */
export async function runAcceleratorEnhanced(params: {
  psdDoc: PsdDocStore;
  decomposeDir: string;
  port: DecomposeAcceleratorPort;
  defaultEngine?: string;
  input: RunAcceleratorInput;
}): Promise<{
  revId: string;
  postProcessMetrics: AcceleratorPostProcessMetrics;
  orderMoves: LayerOrderMove[];
  layerCount: number;
  roi?: CanvasRect;
}> {
  const { psdDoc, decomposeDir, port, input } = params;
  const postOpts = extractPostProcessOptions(input);
  const head = await psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  const roi = resolveOptionalCanvasRoi(cw, ch, input.roiRect, input.bbox1000, input.roiPadPx ?? 24);

  let sendRgba: RgbaBuffer;
  let sourceRgbaForPost: RgbaBuffer;
  let offsetX = 0;
  let offsetY = 0;
  let targetParent: number | null = null;
  let targetIdx: number | undefined;
  let removeLyids: number[] = [];
  let punchedTargetOp: PsdDocEditOp | null = null;
  const targetNode = input.targetLyid !== undefined ? requireLeaf(head.manifest, input.targetLyid, "目标图层") : null;
  const targetLoc = targetNode ? indexNodes(head.manifest.nodes).get(targetNode.lyid)! : null;

  if (roi) {
    // ROI 局部模式绝不删除整画布；默认将局部拆出图层放入新分组置于目标上方。
    if (targetNode && targetLoc) {
      const layerFull = await psdDoc.loadLayerRgba(targetNode.lyid);
      sendRgba = extractLayerInCanvasRect(layerFull, targetNode.left, targetNode.top, roi);
      targetParent = targetLoc.parent ? targetLoc.parent.lyid : null;
      targetIdx = targetLoc.index + 1;
      if (input.roiReplaceTarget) {
        const punched = punchHoleInLayer(layerFull, targetNode.left, targetNode.top, roi);
        if (punched) {
          punchedTargetOp = { op: "replace_layer_pixels", lyid: targetNode.lyid, pixels: punched, left: targetNode.left, top: targetNode.top };
        } else {
          removeLyids = [targetNode.lyid];
        }
      }
    } else {
      const comp = await psdDoc.renderComposite();
      sendRgba = sliceRgba(comp, roi);
    }
    const origFull = await loadOriginalCanvasRgba(psdDoc, decomposeDir, cw, ch);
    sourceRgbaForPost = sliceRgba(origFull, roi);
    offsetX = roi.x;
    offsetY = roi.y;
  } else if (targetNode && targetLoc) {
    sendRgba = await psdDoc.loadLayerRgba(targetNode.lyid);
    const origFull = await loadOriginalCanvasRgba(psdDoc, decomposeDir, cw, ch);
    sourceRgbaForPost = sliceRgba(origFull, { x: targetNode.left, y: targetNode.top, width: targetNode.width, height: targetNode.height });
    offsetX = targetNode.left;
    offsetY = targetNode.top;
    targetParent = targetLoc.parent ? targetLoc.parent.lyid : null;
    targetIdx = targetLoc.index;
    removeLyids = [targetNode.lyid];
  } else {
    sendRgba = await psdDoc.renderComposite();
    sourceRgbaForPost = await loadOriginalCanvasRgba(psdDoc, decomposeDir, cw, ch);
    removeLyids = head.manifest.nodes.map((n) => n.lyid);
  }

  const imagePng = rgbaBufferToPng(sendRgba);
  const t0 = performance.now();
  const output = await port.decompose({
    imagePng,
    width: sendRgba.width,
    height: sendRgba.height,
    engine: input.engine ?? params.defaultEngine,
    prompt: input.prompt,
    options: stripLocalPostProcessKeys(input.options),
    signal: input.signal,
    onProgress: input.onProgress,
  });
  const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
  input.onProgress?.({ status: "running", phase: "importing" });

  const decoded = await decodeAcceleratorLayers({
    psdDoc,
    decomposeDir,
    output,
    targetWidth: sendRgba.width,
    targetHeight: sendRgba.height,
    stripBg: input.options?.stripOpaqueBackground === true,
  });

  const processed = applyAcceleratorPostProcess(decoded.layers, sourceRgbaForPost, postOpts);
  if (processed.layers.length === 0) {
    throw new DecomposeServiceError("拆图后处理未保留任何有效非空图层", 502);
  }

  const ops: PsdDocEditOp[] = [];
  const alloc = new LyidAllocator(head.manifest);
  const names = new UniqueNameRegistry(head.manifest.nodes, removeLyids);
  if (punchedTargetOp) ops.push(punchedTargetOp);

  let effectiveParent = targetParent;
  let cursor = targetIdx;
  if (roi) {
    const grpId = alloc.alloc();
    ops.push({
      op: "create_group",
      name: names.claim(targetNode ? `局部拆层_${targetNode.name}` : `局部拆层_${roi.x}_${roi.y}`),
      parentGroupLyid: targetParent,
      ...(cursor !== undefined ? { index: cursor } : {}),
    });
    effectiveParent = grpId;
    cursor = undefined;
  }

  const createdGroups = new Map<string, number>();
  for (const layer of processed.layers) {
    let parentId = effectiveParent;
    let idxOpt = cursor !== undefined ? cursor++ : undefined;
    if (layer.group) {
      let gid = createdGroups.get(layer.group);
      if (gid === undefined) {
        gid = alloc.alloc();
        ops.push({
          op: "create_group",
          name: names.claim(layer.group),
          parentGroupLyid: effectiveParent,
          ...(idxOpt !== undefined ? { index: idxOpt } : {}),
        });
        createdGroups.set(layer.group, gid);
      }
      parentId = gid;
      idxOpt = undefined;
    }
    alloc.alloc();
    ops.push({
      op: "add_layer",
      pixels: layer.rgba,
      left: layer.left + offsetX,
      top: layer.top + offsetY,
      name: names.claim(layer.name),
      parentGroupLyid: parentId,
      ...(idxOpt !== undefined ? { index: idxOpt } : {}),
      ...layer.meta,
    });
  }
  if (removeLyids.length > 0) ops.push({ op: "delete_nodes", lyids: removeLyids });

  const tags: string[] = [`${processed.layers.length} layers`, `${elapsedMs}ms`];
  if (roi) tags.push(`roi=${roi.x},${roi.y},${roi.width}x${roi.height}`);
  if (postOpts.maskOnly) tags.push("mask_only");
  else if (postOpts.preserveSourcePixels) tags.push("preserve_src");
  if (postOpts.preserveSourceAlpha) tags.push("preserve_alpha");
  if (processed.orderMoves.length > 0) tags.push(`reordered=${processed.orderMoves.length}`);
  if (decoded.registeredFrom) tags.push(`${decoded.registeredFrom.width}x${decoded.registeredFrom.height}->${sendRgba.width}x${sendRgba.height}`);

  const rev = await psdDoc.applyOps(ops, `accelerate(${input.acceleratorName}, ${tags.join(", ")})`);
  return {
    revId: rev.revId,
    postProcessMetrics: processed.metrics,
    orderMoves: processed.orderMoves,
    layerCount: processed.layers.length,
    ...(roi ? { roi } : {}),
  };
}

/** P0 多层遮罩归属修正：原子修改受影响的源/目标图层像素。 */
export async function reassignLayerMaskOp(
  psdDoc: PsdDocStore,
  decomposeDir: string,
  input: ReassignMaskInput,
): Promise<{ revId: string; affectedPixels: number; deletedLyids: number[] }> {
  const head = await psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  if (input.regionRect && input.bbox1000) {
    throw new DecomposeServiceError("regionRect 与 bbox1000 互斥，请仅传入其中之一", 400);
  }
  const rect = input.regionRect
    ? assertRect(input.regionRect, "regionRect")
    : input.bbox1000
      ? convertBbox1000ToCanvasRect(input.bbox1000, cw, ch)
      : undefined;
  let selMask: Uint8Array;
  if (input.maskStrokes && input.maskStrokes.length > 0) {
    const binMask = rasterizeGeometryMask(cw, ch, 0, 0, {
      regionRect: rect,
      polygon: input.polygon,
      maskStrokes: input.maskStrokes,
    });
    const byteMask = new Uint8Array(cw * ch);
    if (binMask) {
      for (let i = 0; i < binMask.length; i++) byteMask[i] = binMask[i] ? 255 : 0;
    }
    selMask = (input.featherPx ?? 0) > 0 ? featherByteMask(byteMask, cw, ch, input.featherPx!) : byteMask;
  } else {
    selMask = buildSelectionMask(cw, ch, rect, input.polygon, input.featherPx ?? 0);
  }
  const sourceRgba = input.preserveSourcePixels ? await loadOriginalCanvasRgba(psdDoc, decomposeDir, cw, ch) : undefined;

  const loadEntry = async (lyid: number, label: string) => {
    const node = requireLeaf(head.manifest, lyid, label);
    const rgba = await psdDoc.loadLayerRgba(lyid);
    return { lyid, rgba, left: node.left, top: node.top };
  };
  const blitLayerCanvas = (entry: { rgba: RgbaBuffer; left: number; top: number }): RgbaBuffer => {
    const buf = new Uint8ClampedArray(cw * ch * 4);
    for (let y = 0; y < entry.rgba.height; y++) {
      const dy = entry.top + y;
      if (dy < 0 || dy >= ch) continue;
      for (let x = 0; x < entry.rgba.width; x++) {
        const dx = entry.left + x;
        if (dx < 0 || dx >= cw) continue;
        const si = (y * entry.rgba.width + x) * 4;
        const di = (dy * cw + dx) * 4;
        buf[di] = entry.rgba.data[si]!;
        buf[di + 1] = entry.rgba.data[si + 1]!;
        buf[di + 2] = entry.rgba.data[si + 2]!;
        buf[di + 3] = entry.rgba.data[si + 3]!;
      }
    }
    return { width: cw, height: ch, data: buf };
  };

  let res: { updates: Array<{ lyid: number; rgba: RgbaBuffer | null; left: number; top: number }>; affectedPixels: number };
  if (input.mode === "transfer") {
    if (!input.fromLyid || !input.toLyid) throw new DecomposeServiceError("transfer 模式必须提供 fromLyid 与 toLyid", 400);
    if (input.fromLyid === input.toLyid) throw new DecomposeServiceError("fromLyid 与 toLyid 不能相同", 400);
    const [fromLayer, toLayer] = await Promise.all([loadEntry(input.fromLyid, "源图层"), loadEntry(input.toLyid, "目标图层")]);
    if (input.islandIds && input.islandIds.length > 0) {
      const analyzed = analyzeLayerIslands(fromLayer.rgba, fromLayer.left, fromLayer.top, {
        canvasWidth: cw,
        canvasHeight: ch,
      });
      const validIds = new Set(analyzed.islands.map((isl) => isl.id));
      for (const id of input.islandIds) {
        if (!validIds.has(id)) {
          throw new DecomposeServiceError(`孤岛 ID #${id} 在源图层 #${fromLayer.lyid} 中不存在`, 400);
        }
      }
      const wanted = new Set(input.islandIds);
      const islandMask = new Uint8Array(cw * ch);
      for (let y = 0; y < fromLayer.rgba.height; y++) {
        const dy = fromLayer.top + y;
        if (dy < 0 || dy >= ch) continue;
        for (let x = 0; x < fromLayer.rgba.width; x++) {
          const dx = fromLayer.left + x;
          if (dx < 0 || dx >= cw) continue;
          const lbl = analyzed.labels[y * fromLayer.rgba.width + x]!;
          if (lbl > 0 && wanted.has(lbl)) islandMask[dy * cw + dx] = 1;
        }
      }
      for (let i = 0; i < selMask.length; i++) {
        if (!islandMask[i]) selMask[i] = 0;
      }
    }
    const colorWeights = input.colorFilter
      ? evaluateColorFilterMask(sourceRgba ?? blitLayerCanvas(fromLayer), input.colorFilter)
      : undefined;
    const findLeafDrawOrder = (nodes: PsdDocNode[], targetId: number): number => {
      let idx = 0;
      const walk = (list: PsdDocNode[]): number => {
        for (const n of list) {
          if (n.kind === "group") {
            const hit = walk(n.children);
            if (hit >= 0) return hit;
          } else {
            if (n.lyid === targetId) return idx;
            idx++;
          }
        }
        return -1;
      };
      return walk(nodes);
    };
    const toAboveFrom =
      findLeafDrawOrder(head.manifest.nodes, input.toLyid) >
      findLeafDrawOrder(head.manifest.nodes, input.fromLyid);
    res = computeMaskReassignment({
      mode: "transfer",
      canvasWidth: cw,
      canvasHeight: ch,
      sourceRgba,
      selectionMask: selMask,
      colorWeights,
      toAboveFrom,
      fromLayer,
      toLayer,
      keepInSource: input.keepInSource,
      preserveSourcePixels: input.preserveSourcePixels,
    });
  } else if (input.mode === "subtract") {
    if (input.islandIds && input.islandIds.length > 0) {
      throw new DecomposeServiceError("islandIds 仅支持 transfer 模式", 400);
    }
    if (!input.targetLyid || !input.maskLyids || input.maskLyids.length === 0) {
      throw new DecomposeServiceError("subtract 模式必须提供 targetLyid 与非空 maskLyids", 400);
    }
    const targetLayer = await loadEntry(input.targetLyid, "目标图层");
    const maskLayers = await Promise.all(input.maskLyids.map((id) => loadEntry(id, "遮罩图层")));
    const colorWeights = input.colorFilter
      ? evaluateColorFilterMask(sourceRgba ?? blitLayerCanvas(targetLayer), input.colorFilter)
      : undefined;
    res = computeMaskReassignment({
      mode: "subtract",
      canvasWidth: cw,
      canvasHeight: ch,
      selectionMask: selMask,
      colorWeights,
      targetLayer,
      maskLayers,
      erodePx: input.erodePx,
      featherPx: input.featherPx,
    });
  } else if (input.mode === "deduplicate") {
    if (input.islandIds && input.islandIds.length > 0) {
      throw new DecomposeServiceError("islandIds 仅支持 transfer 模式", 400);
    }
    if (!input.layers || input.layers.length < 2) {
      throw new DecomposeServiceError("deduplicate 模式至少需要传入 2 个优先序图层", 400);
    }
    const priorityLayers = await Promise.all(input.layers.map((id) => loadEntry(id, "去重图层")));
    res = computeMaskReassignment({
      mode: "deduplicate",
      canvasWidth: cw,
      canvasHeight: ch,
      selectionMask: selMask,
      priorityLayers,
    });
  } else {
    throw new DecomposeServiceError(`不支持的 reassignMask 模式: ${String(input.mode)}`, 400);
  }

  const ops: PsdDocEditOp[] = [];
  const deletedLyids: number[] = [];
  for (const upd of res.updates) {
    if (upd.rgba) {
      ops.push({ op: "replace_layer_pixels", lyid: upd.lyid, pixels: upd.rgba, left: upd.left, top: upd.top });
    } else {
      ops.push({ op: "delete_nodes", lyids: [upd.lyid] });
      deletedLyids.push(upd.lyid);
    }
  }
  const rev = await psdDoc.applyOps(ops, `reassign_mask(${input.mode}, ${res.affectedPixels}px)`);
  return { revId: rev.revId, affectedPixels: res.affectedPixels, deletedLyids };
}

/** P1 单层局部重拆：按原层包围盒外扩裁切重新调用 MCP，并按最高 Alpha IoU 或指定索引原位替换。 */
export async function regenerateSingleLayerOp(params: {
  psdDoc: PsdDocStore;
  decomposeDir: string;
  port: DecomposeAcceleratorPort;
  defaultEngine?: string;
  input: RegenerateLayerInput;
  signal?: AbortSignal;
}): Promise<{ revId: string; matchedLayerName: string; matchedIou: number }> {
  const { psdDoc, decomposeDir, port, input, signal } = params;
  const head = await psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  const target = requireLeaf(head.manifest, input.targetLyid, "目标图层");
  const targetRgba = await psdDoc.loadLayerRgba(target.lyid);
  const padPx = input.padPx ?? 48;
  if (!Number.isInteger(padPx) || padPx < 0 || padPx > 256) {
    throw new DecomposeServiceError(`padPx 必须为 0..256 的整数（当前 ${String(padPx)}）`, 400);
  }
  const roi = clampRect(
    { x: target.left - padPx, y: target.top - padPx, width: target.width + padPx * 2, height: target.height + padPx * 2 },
    cw,
    ch,
  );
  if (!roi) throw new DecomposeServiceError("目标图层包围盒超出画布", 400);

  const srcMode = input.sourceMode ?? "original";
  const origFull = await loadOriginalCanvasRgba(psdDoc, decomposeDir, cw, ch);
  const origRoi = sliceRgba(origFull, roi);
  let sendRoi: RgbaBuffer;
  if (srcMode === "original") {
    sendRoi = origRoi;
  } else if (srcMode === "composite") {
    sendRoi = sliceRgba(await psdDoc.renderComposite(), roi);
  } else {
    sendRoi = extractLayerInCanvasRect(targetRgba, target.left, target.top, roi);
  }

  const output = await port.decompose({
    imagePng: rgbaBufferToPng(sendRoi),
    width: sendRoi.width,
    height: sendRoi.height,
    engine: input.engine ?? params.defaultEngine,
    prompt: input.prompt,
    options: stripLocalPostProcessKeys(input.options),
    signal,
  });

  const decoded = await decodeAcceleratorLayers({
    psdDoc,
    decomposeDir,
    output,
    targetWidth: sendRoi.width,
    targetHeight: sendRoi.height,
    stripBg: input.options?.stripOpaqueBackground === true,
  });
  if (decoded.layers.length === 0) {
    throw new DecomposeServiceError("单层重拆未返回任何有效候选层", 502);
  }

  const postOpts = input.postProcess ?? {};
  assertValidPostProcessOptions(postOpts);
  const processed = applyAcceleratorPostProcess(decoded.layers, origRoi, postOpts);

  let chosenIdx = 0;
  let bestIou = 0;
  if (input.layerIndex !== undefined) {
    if (!Number.isInteger(input.layerIndex) || input.layerIndex < 1 || input.layerIndex > processed.layers.length) {
      throw new DecomposeServiceError(`layerIndex 超出范围 1..${processed.layers.length}（当前 ${input.layerIndex}）`, 400);
    }
    chosenIdx = input.layerIndex - 1;
    bestIou = computeLayerAlphaIou(
      { rgba: targetRgba, left: target.left - roi.x, top: target.top - roi.y },
      processed.layers[chosenIdx]!,
      roi.width,
      roi.height,
    );
  } else {
    for (let i = 0; i < processed.layers.length; i++) {
      const iou = computeLayerAlphaIou(
        { rgba: targetRgba, left: target.left - roi.x, top: target.top - roi.y },
        processed.layers[i]!,
        roi.width,
        roi.height,
      );
      if (iou > bestIou) {
        bestIou = iou;
        chosenIdx = i;
      }
    }
  }

  const chosen = processed.layers[chosenIdx]!;
  let committedPixels = chosen.rgba;
  // 事务性质量保护：候选不达标时拒绝覆写盘上原有合格图层。
  const checker = detectFakeCheckerboard(committedPixels);
  if (checker.detected) {
    throw new DecomposeServiceError(`单层重拆候选被拒收（保留原图层）：${checker.reason}`, 422);
  }
  if (/(?:sclera|eye_?white|mouth_?cavity)|眼白|巩膜|口腔内|嘴内/i.test(target.name)) {
    const origCheck = healEnclosedPinholes(targetRgba);
    const candCheck = healEnclosedPinholes(committedPixels);
    if (candCheck.status === "tear_exceeds_limit" && origCheck.status !== "tear_exceeds_limit") {
      throw new DecomposeServiceError(
        `单层重拆候选蒙版撕裂 (${(candCheck.holeRatio * 100).toFixed(2)}% > 2%)，已拒绝覆写原图层 #${target.lyid}`,
        422,
      );
    }
    if (candCheck.changed) {
      committedPixels = candCheck.rgba;
    }
  }
  if (/(?:back_?hair|hair_?back|rear_?hair)|后发|背发/i.test(target.name)) {
    const allLeaves = [...indexNodes(head.manifest.nodes).values()].filter((loc) => loc.node.kind === "layer");
    const faceLoc = allLeaves.find((loc) => /(?:face_?base|head_?base)|脸底|面底|素脸|^face$|^脸$/i.test(loc.node.name));
    if (faceLoc && faceLoc.node.kind === "layer") {
      const faceRgba = await psdDoc.loadLayerRgba(faceLoc.node.lyid);
      const faceInput = { lyid: faceLoc.node.lyid, name: faceLoc.node.name, left: faceLoc.node.left, top: faceLoc.node.top, rgba: faceRgba, hidden: false };
      const origCov = await auditRearHairCoverage(
        { lyid: target.lyid, name: target.name, left: target.left, top: target.top, rgba: targetRgba, hidden: false },
        faceInput,
        { width: cw, height: ch },
      );
      const candCov = await auditRearHairCoverage(
        { lyid: target.lyid, name: target.name, left: chosen.left + roi.x, top: chosen.top + roi.y, rgba: committedPixels, hidden: false },
        faceInput,
        { width: cw, height: ch },
      );
      if (origCov.missingRatio < 0.01 && candCov.missingRatio > 0.05) {
        throw new DecomposeServiceError(
          `单层重拆后发候选在脸底核心区出现退化缺口 (${(candCov.missingRatio * 100).toFixed(1)}%)，已拒绝覆写原图层 #${target.lyid}`,
          422,
        );
      }
    }
  }

  const rev = await psdDoc.applyOps(
    [
      {
        op: "replace_layer_pixels",
        lyid: target.lyid,
        pixels: committedPixels,
        left: chosen.left + roi.x,
        top: chosen.top + roi.y,
      },
    ],
    `regenerate_layer(lyid=${target.lyid}, matched=${chosen.name}, iou=${bestIou.toFixed(3)})`,
  );
  return { revId: rev.revId, matchedLayerName: chosen.name, matchedIou: Math.round(bestIou * 1000) / 1000 };
}

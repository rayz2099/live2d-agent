/**
 * 拆图 PS 级污点巡检与像素清理服务编排层。
 *
 * 为何独立成模块：避免 src/decompose/service.ts 逼近 2000 行上限，
 * 同时统一封装 bbox1000 换算、原子审视图落盘、防整层误清空门禁与 original.png 校验。
 */

import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { indexNodes, type PsdDocLayerNode, type PsdDocManifest, type PsdDocStore } from "../psd-doc";
import { convertBbox1000ToCanvasRect } from "./accel-jobs";
import { loadOriginalCanvasRgba } from "./service-accel-ops";
import {
  defringeLayerEdge,
  eraseLayerRegion,
  inspectLayerArtifacts,
  restoreLayerFromSource,
} from "./layer-cleanup";
import { pngToRgbaBuffer, writeFileAtomic } from "./rgba-utils";
import { assertRect, clampRect, DecomposeServiceError } from "./service-helpers";
import type {
  CanvasRect,
  CleanupEditResult,
  DefringeLayerEdgeInput,
  EraseLayerRegionInput,
  InspectArtifactsInput,
  InspectArtifactsResult,
  LocalBleedLayerInput,
} from "./types";
import type { RestoreSourceRegionInput } from "./types";

const CLEANUP_PREVIEW_RE = /^inspect-\d+-rev-\d+-[a-f0-9]{8}\.png$/;

function requireLeaf(manifest: PsdDocManifest, lyid: number, label: string): PsdDocLayerNode {
  const loc = indexNodes(manifest.nodes).get(lyid);
  if (!loc) throw new DecomposeServiceError(`${label}不存在: lyid=${lyid}`, 404);
  if (loc.node.kind !== "layer") throw new DecomposeServiceError(`${label}必须是叶子像素图层: lyid=${lyid}`, 400);
  return loc.node;
}

/** 统一解析可选的画布矩形或 0..1000 归一化框，互斥报错防止静默忽略参数。 */
function resolveOptionalRect(
  regionRect: CanvasRect | undefined,
  bbox1000: [number, number, number, number] | undefined,
  cw: number,
  ch: number,
): CanvasRect | undefined {
  if (regionRect && bbox1000) {
    throw new DecomposeServiceError("regionRect 与 bbox1000 不能同时传递", 400);
  }
  if (bbox1000) return convertBbox1000ToCanvasRect(bbox1000, cw, ch);
  if (regionRect) return clampRect(assertRect(regionRect, "regionRect"), cw, ch);
  return undefined;
}

/** 校验并解析清理巡检放大图路径，阻断非法文件名与目录穿越。 */
export function resolveCleanupArtifactPath(decomposeDir: string, file: string): string {
  if (basename(file) !== file || !CLEANUP_PREVIEW_RE.test(file)) {
    throw new DecomposeServiceError(`非法清理审视图文件名: ${file}`, 400);
  }
  const baseDir = resolve(decomposeDir, "artifacts", "cleanup");
  const full = resolve(baseDir, file);
  if (!full.startsWith(`${baseDir}${sep}`)) {
    throw new DecomposeServiceError("非法清理审视图路径", 403);
  }
  return full;
}

/** 扫描单层离群连通岛与外缘色晕，并将棋盘格放大审视图原子落盘。 */
export async function inspectLayerArtifactsOp(
  sessionId: string,
  psdDoc: PsdDocStore,
  decomposeDir: string,
  input: InspectArtifactsInput,
): Promise<InspectArtifactsResult> {
  const head = await psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  const target = requireLeaf(head.manifest, input.targetLyid, "巡检目标图层");
  const roiRect = resolveOptionalRect(input.regionRect, input.bbox1000, cw, ch);
  const rgba = await psdDoc.loadLayerRgba(target.lyid, head.revId);

  const rendered = inspectLayerArtifacts(rgba, target.left, target.top, {
    alphaThreshold: input.alphaThreshold,
    maxDustArea: input.maxDustArea,
    maxSuspiciousArea: input.maxSuspiciousArea,
    maxCrops: input.maxCrops,
    roiRect,
    canvasWidth: cw,
    canvasHeight: ch,
  });

  const digest = createHash("sha1")
    .update(
      JSON.stringify({
        revId: head.revId,
        lyid: target.lyid,
        blobHash: target.blobHash,
        alphaThreshold: input.alphaThreshold,
        maxDustArea: input.maxDustArea,
        maxSuspiciousArea: input.maxSuspiciousArea,
        maxCrops: input.maxCrops,
        roiRect,
      }),
    )
    .digest("hex")
    .slice(0, 8);
  const artifactDir = join(decomposeDir, "artifacts", "cleanup");
  await mkdir(artifactDir, { recursive: true });
  const artifactFile = `inspect-${target.lyid}-${head.revId}-${digest}.png`;
  const artifactPath = join(artifactDir, artifactFile);
  await writeFileAtomic(artifactPath, rendered.sheetPng);

  return {
    revId: head.revId,
    targetLyid: target.lyid,
    layerName: target.name,
    canvas: { width: cw, height: ch },
    layerBounds: { x: target.left, y: target.top, width: target.width, height: target.height },
    mainComponent: rendered.mainComponent,
    totalIslands: rendered.islands.length,
    dustCount: rendered.dustCount,
    suspiciousCount: rendered.suspiciousCount,
    secondaryPartCount: rendered.secondaryPartCount,
    edgeHaloPixels: rendered.edgeHaloPixels,
    islands: rendered.islands,
    haloClusters: rendered.haloClusters,
    artifactFile,
    artifactPath,
    previewUrl: `/api/sessions/${encodeURIComponent(sessionId)}/decompose/cleanup/preview/${encodeURIComponent(artifactFile)}`,
  };
}

/** 智能橡皮擦编排：校验目标有效性与防整层清空，原位写回不可变 psd-doc 修订。 */
export async function eraseLayerRegionOp(
  psdDoc: PsdDocStore,
  input: EraseLayerRegionInput,
): Promise<CleanupEditResult> {
  const head = await psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  const target = requireLeaf(head.manifest, input.targetLyid, "擦除目标图层");
  const regionRect = resolveOptionalRect(input.regionRect, input.bbox1000, cw, ch);
  const rgba = await psdDoc.loadLayerRgba(target.lyid, head.revId);

  let res: ReturnType<typeof eraseLayerRegion>;
  try {
    res = eraseLayerRegion(rgba, target.left, target.top, {
      autoDust: input.autoDust,
      alphaThreshold: input.alphaThreshold,
      maxDustArea: input.maxDustArea,
      islandIds: input.islandIds,
      regionRect,
      polygon: input.polygon,
      maskStrokes: input.maskStrokes,
      magicWand: input.magicWand,
      colorFilter: input.colorFilter,
      featherPx: input.featherPx,
      opacity: input.opacity,
      canvasWidth: cw,
      canvasHeight: ch,
    });
  } catch (err) {
    throw new DecomposeServiceError(err instanceof Error ? err.message : String(err), 400);
  }

  if (res.remainingOpaquePixels === 0) {
    throw new DecomposeServiceError("本次擦除将清空整张图层，请缩小擦除范围或改用删层算子", 400);
  }
  if (res.erasedPixels === 0) {
    return {
      changed: false,
      revId: head.revId,
      affectedPixels: 0,
      removedIslandIds: res.removedIslandIds,
      remainingOpaquePixels: res.remainingOpaquePixels,
    };
  }

  const tags: string[] = [];
  if (input.autoDust) tags.push("autoDust");
  if (res.removedIslandIds.length > 0) tags.push(`islands=${res.removedIslandIds.length}`);
  if (regionRect || input.polygon?.length || input.maskStrokes?.length) tags.push("region");
  if (input.magicWand) tags.push("magicWand");
  if (input.colorFilter) tags.push("color");
  const rev = await psdDoc.applyOps(
    [{ op: "replace_layer_pixels", lyid: target.lyid, pixels: res.rgba, left: target.left, top: target.top }],
    `cleanup-erase lyid=${target.lyid} (${tags.join("+")}, ${res.erasedPixels}px)`,
  );
  return {
    changed: true,
    revId: rev.revId,
    affectedPixels: res.erasedPixels,
    removedIslandIds: res.removedIslandIds,
    remainingOpaquePixels: res.remainingOpaquePixels,
  };
}

/** 历史画笔原画还原编排：优先读取 fromRevId 或无损 original.png，PSD 工程无原图时回退读取 rev-0001 合成图。 */
export async function restoreLayerSourceOp(
  psdDoc: PsdDocStore,
  decomposeDir: string,
  input: RestoreSourceRegionInput,
): Promise<CleanupEditResult> {
  const head = await psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  const target = requireLeaf(head.manifest, input.targetLyid, "还原目标图层");
  const regionRect = resolveOptionalRect(input.regionRect, input.bbox1000, cw, ch);

  const loadSource = async (): Promise<ReturnType<typeof pngToRgbaBuffer>> => {
    if (input.fromRevId) {
      const revs = await psdDoc.listRevisions();
      if (!revs.some((r) => r.revId === input.fromRevId)) {
        throw new DecomposeServiceError(`指定的历史修订不存在: ${input.fromRevId}`, 404);
      }
      return psdDoc.renderComposite(input.fromRevId);
    }
    const originalPath = join(decomposeDir, "original.png");
    const origFile = Bun.file(originalPath);
    if (await origFile.exists()) {
      const decoded = await pngToRgbaBuffer(Buffer.from(await origFile.bytes()));
      if (decoded.width !== cw || decoded.height !== ch) {
        throw new DecomposeServiceError(
          `original.png 尺寸 (${decoded.width}×${decoded.height}) 与当前画布 (${cw}×${ch}) 不一致，拒绝错位还原`,
          409,
        );
      }
      return decoded;
    }
    // 兼容直接导入 PSD 的工程（无独立 original.png，读取最早修订合成图作基线）。
    return loadOriginalCanvasRgba(psdDoc, decomposeDir, cw, ch);
  };

  const [layerRgba, sourceRgba] = await Promise.all([
    psdDoc.loadLayerRgba(target.lyid, head.revId),
    loadSource(),
  ]);
  if (sourceRgba.width !== cw || sourceRgba.height !== ch) {
    throw new DecomposeServiceError(
      `还原源尺寸 (${sourceRgba.width}×${sourceRgba.height}) 与当前画布 (${cw}×${ch}) 不一致，拒绝错位还原`,
      409,
    );
  }

  let res: ReturnType<typeof restoreLayerFromSource>;
  try {
    res = restoreLayerFromSource(layerRgba, target.left, target.top, sourceRgba, {
      regionRect,
      polygon: input.polygon,
      maskStrokes: input.maskStrokes,
      colorFilter: input.colorFilter,
      featherPx: input.featherPx,
      strength: input.strength,
    });
  } catch (err) {
    throw new DecomposeServiceError(err instanceof Error ? err.message : String(err), 400);
  }

  if (res.restoredPixels === 0) {
    return { changed: false, revId: head.revId, affectedPixels: 0 };
  }
  const rev = await psdDoc.applyOps(
    [{ op: "replace_layer_pixels", lyid: target.lyid, pixels: res.rgba, left: res.left, top: res.top }],
    `cleanup-restore lyid=${target.lyid} (${res.restoredPixels}px)`,
  );
  return { changed: true, revId: rev.revId, affectedPixels: res.restoredPixels };
}

/** 边缘去色晕与收边编排：支持整层或局部 ROI，写回时阻断整层清空。 */
export async function defringeLayerEdgeOp(
  psdDoc: PsdDocStore,
  input: DefringeLayerEdgeInput,
): Promise<CleanupEditResult> {
  const head = await psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  const target = requireLeaf(head.manifest, input.targetLyid, "去晕目标图层");
  const regionRect = resolveOptionalRect(input.regionRect, input.bbox1000, cw, ch);
  const rgba = await psdDoc.loadLayerRgba(target.lyid, head.revId);

  let res: ReturnType<typeof defringeLayerEdge>;
  try {
    res = defringeLayerEdge(rgba, target.left, target.top, {
      chokePx: input.chokePx,
      decontaminatePx: input.decontaminatePx,
      alphaCutoff: input.alphaCutoff,
      featherPx: input.featherPx,
      regionRect,
      polygon: input.polygon,
      maskStrokes: input.maskStrokes,
    });
  } catch (err) {
    throw new DecomposeServiceError(err instanceof Error ? err.message : String(err), 400);
  }

  if (res.remainingOpaquePixels === 0) {
    throw new DecomposeServiceError("本次去晕收边将清空整张图层，请减小 chokePx 或 alphaCutoff", 400);
  }
  const affected = res.defringedPixels + res.chokedPixels;
  if (affected === 0) {
    return {
      changed: false,
      revId: head.revId,
      affectedPixels: 0,
      defringedPixels: 0,
      chokedPixels: 0,
      remainingOpaquePixels: res.remainingOpaquePixels,
    };
  }
  const rev = await psdDoc.applyOps(
    [{ op: "replace_layer_pixels", lyid: target.lyid, pixels: res.rgba, left: target.left, top: target.top }],
    `cleanup-defringe lyid=${target.lyid} (defringe=${res.defringedPixels}, choke=${res.chokedPixels})`,
  );
  return {
    changed: true,
    revId: rev.revId,
    affectedPixels: affected,
    defringedPixels: res.defringedPixels,
    chokedPixels: res.chokedPixels,
    remainingOpaquePixels: res.remainingOpaquePixels,
  };
}

/** 从 LocalBleedLayerInput 计算需纳入 ROI 的笔迹外包框，用于扩展局部补底工作区。 */
export function expandBoundsWithMaskStrokes(
  strokes: LocalBleedLayerInput["maskStrokes"],
  cur: { x0: number; y0: number; x1: number; y1: number },
): { x0: number; y0: number; x1: number; y1: number } {
  if (!strokes || strokes.length === 0) return cur;
  let { x0, y0, x1, y1 } = cur;
  for (const st of strokes) {
    if (st.shape === "rect" && st.points.length >= 4) {
      x0 = Math.min(x0, Math.floor(st.points[0]!) - 16);
      y0 = Math.min(y0, Math.floor(st.points[1]!) - 16);
      x1 = Math.max(x1, Math.ceil(st.points[0]! + st.points[2]!) + 16);
      y1 = Math.max(y1, Math.ceil(st.points[1]! + st.points[3]!) + 16);
    } else if (st.shape === "brush") {
      const pad = Math.max(16, Math.ceil(st.radius ?? 16) + 16);
      for (let k = 0; k + 1 < st.points.length; k += 2) {
        x0 = Math.min(x0, Math.floor(st.points[k]!) - pad);
        y0 = Math.min(y0, Math.floor(st.points[k + 1]!) - pad);
        x1 = Math.max(x1, Math.ceil(st.points[k]!) + pad);
        y1 = Math.max(y1, Math.ceil(st.points[k + 1]!) + pad);
      }
    }
  }
  return { x0, y0, x1, y1 };
}

/**
 * 单层高清视检与仿射纹理克隆修补服务编排层。
 *
 * 为何独立成模块：避免 src/decompose/service.ts 逼近 1000 行上限，
 * 并统一处理 bbox1000 互斥校验、安全工件落盘与不可变 psd-doc 修订写回。
 */
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { indexNodes, type PsdDocLayerNode, type PsdDocManifest, type PsdDocNode, type PsdDocStore } from "../psd-doc";
import { convertBbox1000ToCanvasRect } from "./accel-jobs";
import { renderLayerVisionInspection, type LayerVisionPeer } from "./layer-vision";
import { writeFileAtomic } from "./rgba-utils";
import { loadOriginalCanvasRgba } from "./service-accel-ops";
import { assertRect, clampRect, DecomposeServiceError } from "./service-helpers";
import { applyAffineClonePatch, fillClosedInteriorHoles } from "./texture-patch";
import type {
  CanvasRect,
  ClonePatchLayerInput,
  InspectLayerVisionInput,
  InspectLayerVisionResult,
} from "./types";

const VISION_PREVIEW_RE = /^vision-\d+-rev-\d+-[a-f0-9]{8}\.png$/;

function requireLeaf(manifest: PsdDocManifest, lyid: number, label: string): PsdDocLayerNode {
  const loc = indexNodes(manifest.nodes).get(lyid);
  if (!loc) throw new DecomposeServiceError(`${label}不存在: lyid=${lyid}`, 404);
  if (loc.node.kind !== "layer") throw new DecomposeServiceError(`${label}必须是叶子像素图层: lyid=${lyid}`, 400);
  if (loc.node.width < 1 || loc.node.height < 1 || !loc.node.blobHash) {
    throw new DecomposeServiceError(`${label}无有效像素: lyid=${lyid}`, 400);
  }
  return loc.node;
}

function resolveOptionalRect(
  rect: CanvasRect | undefined,
  bbox1000: [number, number, number, number] | undefined,
  cw: number,
  ch: number,
  label: string,
): CanvasRect | undefined {
  if (rect && bbox1000) {
    throw new DecomposeServiceError(`${label}Rect 与 ${label}Bbox1000 不能同时传递`, 400);
  }
  if (bbox1000) return convertBbox1000ToCanvasRect(bbox1000, cw, ch);
  if (rect) return clampRect(assertRect(rect, `${label}Rect`), cw, ch) ?? undefined;
  return undefined;
}

function collectVisiblePeers(nodes: PsdDocNode[], excludeLyid: number): PsdDocLayerNode[] {
  const out: PsdDocLayerNode[] = [];
  const walk = (list: PsdDocNode[]): void => {
    for (const n of list) {
      if (n.kind === "group") {
        if (!n.hidden) walk(n.children);
      } else if (!n.hidden && n.lyid !== excludeLyid && n.variantRole !== "reference" && n.blobHash) {
        out.push(n);
      }
    }
  };
  walk(nodes);
  return out;
}

/** 校验并解析高清视检图 PNG 路径，阻断非法文件名与目录穿越。 */
export function resolveVisionArtifactPath(decomposeDir: string, file: string): string {
  if (basename(file) !== file || !VISION_PREVIEW_RE.test(file)) {
    throw new DecomposeServiceError(`非法视检图文件名: ${file}`, 400);
  }
  const baseDir = resolve(decomposeDir, "artifacts", "cleanup");
  const full = resolve(baseDir, file);
  if (!full.startsWith(`${baseDir}${sep}`)) {
    throw new DecomposeServiceError("非法视检图路径", 403);
  }
  return full;
}

/** 渲染带坐标网格的高清单层视检图（rgba/alpha/overlap/composite_diff）并原子落盘。 */
export async function inspectLayerVisionOp(
  sessionId: string,
  psdDoc: PsdDocStore,
  decomposeDir: string,
  input: InspectLayerVisionInput,
): Promise<InspectLayerVisionResult> {
  const head = await psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  const target = requireLeaf(head.manifest, input.targetLyid, "视检目标图层");
  const roiRect = resolveOptionalRect(input.regionRect, input.bbox1000, cw, ch, "region");
  const targetRgba = await psdDoc.loadLayerRgba(target.lyid, head.revId);

  let comparePeers: LayerVisionPeer[] | undefined;
  let originalCanvas: Awaited<ReturnType<typeof loadOriginalCanvasRgba>> | undefined;
  let compositeCanvas: Awaited<ReturnType<typeof psdDoc.renderComposite>> | undefined;

  if (input.view === "overlap") {
    const peerNodes =
      input.compareLyids && input.compareLyids.length > 0
        ? input.compareLyids
            .filter((id) => id !== target.lyid)
            .map((id) => requireLeaf(head.manifest, id, "对比图层"))
        : collectVisiblePeers(head.manifest.nodes, target.lyid);
    comparePeers = await Promise.all(
      peerNodes.map(async (node) => ({
        lyid: node.lyid,
        name: node.name,
        left: node.left,
        top: node.top,
        rgba: await psdDoc.loadLayerRgba(node.lyid, head.revId),
      })),
    );
  } else if (input.view === "composite_diff") {
    [originalCanvas, compositeCanvas] = await Promise.all([
      loadOriginalCanvasRgba(psdDoc, decomposeDir, cw, ch),
      psdDoc.renderComposite(head.revId),
    ]);
  }

  const rendered = renderLayerVisionInspection({
    view: input.view,
    canvasWidth: cw,
    canvasHeight: ch,
    target: { lyid: target.lyid, name: target.name, left: target.left, top: target.top, rgba: targetRgba },
    roiRect,
    comparePeers,
    originalCanvas,
    compositeCanvas,
    maxEdge: input.maxEdge,
    gridStepPx: input.gridStepPx,
  });

  const digest = createHash("sha1")
    .update(
      JSON.stringify({
        revId: head.revId,
        lyid: target.lyid,
        blobHash: target.blobHash,
        view: input.view,
        roi: rendered.roi,
        compareLyids: input.compareLyids,
        maxEdge: input.maxEdge,
        gridStepPx: input.gridStepPx,
      }),
    )
    .digest("hex")
    .slice(0, 8);
  const artifactDir = join(decomposeDir, "artifacts", "cleanup");
  await mkdir(artifactDir, { recursive: true });
  const artifactFile = `vision-${target.lyid}-${head.revId}-${digest}.png`;
  const artifactPath = join(artifactDir, artifactFile);
  await writeFileAtomic(artifactPath, rendered.png);

  return {
    revId: head.revId,
    targetLyid: target.lyid,
    layerName: target.name,
    view: input.view,
    roi: rendered.roi,
    gridStepPx: rendered.gridStepPx,
    layerBounds: { x: target.left, y: target.top, width: target.width, height: target.height },
    opaquePixels: rendered.opaquePixels,
    semiTransparentPixels: rendered.semiTransparentPixels,
    enclosedHolePixels: rendered.enclosedHolePixels,
    rgbQuantiles: rendered.rgbQuantiles,
    ...(rendered.overlapPixels !== undefined
      ? {
          overlapPixels: rendered.overlapPixels,
          overlapBbox: rendered.overlapBbox,
          overlapBbox1000: rendered.overlapBbox1000,
          overlappingLayers: rendered.overlappingLayers,
        }
      : {}),
    artifactFile,
    artifactPath,
    previewUrl: `/api/sessions/${encodeURIComponent(sessionId)}/decompose/cleanup/preview/${encodeURIComponent(artifactFile)}`,
  };
}

/** 同层/跨层干净纹理仿射克隆补底：保留原 lyid，可选同步填补封闭透明小孔。 */
export async function clonePatchLayerOp(
  psdDoc: PsdDocStore,
  input: ClonePatchLayerInput,
): Promise<{
  changed: boolean;
  revId: string;
  patchedPixels: number;
  holesFilled: number;
  toneShift: [number, number, number];
}> {
  const head = await psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  const target = requireLeaf(head.manifest, input.targetLyid, "目标图层");
  const sourceLyid = input.sourceLyid ?? target.lyid;
  const source = sourceLyid === target.lyid ? target : requireLeaf(head.manifest, sourceLyid, "源纹理图层");

  const sourceRect = resolveOptionalRect(input.sourceRect, input.sourceBbox1000, cw, ch, "source");
  const destRect = resolveOptionalRect(input.destRect, input.destBbox1000, cw, ch, "dest");

  const targetRgba = await psdDoc.loadLayerRgba(target.lyid, head.revId);
  const sourceRgba = sourceLyid === target.lyid ? targetRgba : await psdDoc.loadLayerRgba(source.lyid, head.revId);

  let patched: ReturnType<typeof applyAffineClonePatch>;
  try {
    patched = applyAffineClonePatch(targetRgba, target.left, target.top, sourceRgba, source.left, source.top, {
      sourceRect,
      sourcePolygon: input.sourcePolygon,
      destRect,
      destPolygon: input.destPolygon,
      destMaskStrokes: input.destMaskStrokes,
      offsetX: input.offsetX,
      offsetY: input.offsetY,
      rotationDeg: input.rotationDeg,
      scaleX: input.scaleX,
      scaleY: input.scaleY,
      flipX: input.flipX,
      flipY: input.flipY,
      featherPx: input.featherPx,
      erodeSourcePx: input.erodeSourcePx,
      onlyFillTransparent: input.onlyFillTransparent,
      matchTone: input.matchTone,
    });
  } catch (err) {
    throw new DecomposeServiceError(err instanceof Error ? err.message : String(err), 400);
  }

  let finalRgba = patched.rgba;
  let holesFilled = 0;
  if (input.fillHoles) {
    const holeRes = fillClosedInteriorHoles(finalRgba);
    finalRgba = holeRes.rgba;
    holesFilled = holeRes.filledPixels;
  }

  if (patched.patchedPixels === 0 && holesFilled === 0) {
    return { changed: false, revId: head.revId, patchedPixels: 0, holesFilled: 0, toneShift: patched.toneShift };
  }

  const rev = await psdDoc.applyOps(
    [{ op: "replace_layer_pixels", lyid: target.lyid, pixels: finalRgba, left: patched.left, top: patched.top }],
    `clone-patch lyid=${target.lyid} src=${sourceLyid} (${patched.patchedPixels}px, holes=${holesFilled}px)`,
  );
  return {
    changed: true,
    revId: rev.revId,
    patchedPixels: patched.patchedPixels,
    holesFilled,
    toneShift: patched.toneShift,
  };
}

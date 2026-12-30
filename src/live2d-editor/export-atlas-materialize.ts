/**
 * 导出期 4K 图集物化器（CQRS 读投影）：
 * - 编辑态与动画态直连 psd-doc 单一真相源（uvsAddressPages=false），零拷贝、秒级热刷；
 * - 仅在导出 Cubism .cmo3 / .moc3 时将克隆工程的源图层实时装箱为 4K 图集并重映射 UV，
 *   绝不污染编辑态 project.json 或落盘冗余 page-*.png。
 */
import { realpath } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import type { ArtMesh, Live2dProject } from "../../packages/live2d-editor/src/core/model";
import { decodePngRgba, flattenPsdDocLayers, type PsdDocStore, type RgbaBuffer } from "../psd-doc";
import { resolveMeshExplicitLyid } from "./atlas-hot-refresh";
import { mapSlotUv, packLayersToAtlases, type AtlasLayerInput, type PackedAtlasPage } from "./atlas-packer";
import { Live2dEditorError, type Live2dAssetEntry } from "./types";

const MAX_UV_PAD_PX = 512;

export interface MaterializeExportAtlasesOptions {
  psdDoc?: PsdDocStore;
  imagesDir: string;
  maxPageSize?: number;
  padding?: number;
  extrude?: number;
  allowRotate?: boolean;
}

export interface MaterializeExportAtlasesResult {
  project: Live2dProject;
  pages: PackedAtlasPage[];
  materialized: boolean;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

async function tryReadLocalImage(realImages: string | null, rawRef: string): Promise<RgbaBuffer | null> {
  if (!realImages) return null;
  const clean = rawRef.replace(/\\/g, "/").trim();
  if (!clean || clean.startsWith("/") || clean.includes("..") || clean.includes("\0")) return null;
  const base = basename(clean);
  const cands = [
    resolve(realImages, clean),
    resolve(realImages, clean.replace(/^images\//i, "")),
    resolve(realImages, base),
    ...(base.toLowerCase().endsWith(".png") ? [] : [resolve(realImages, `${base}.png`)]),
  ];
  for (const cand of cands) {
    if (!cand.startsWith(`${realImages}${sep}`)) continue;
    const resolved = await realpath(cand).catch(() => null);
    if (!resolved || !resolved.startsWith(`${realImages}${sep}`)) continue;
    const file = Bun.file(resolved);
    if (!(await file.exists())) continue;
    return decodePngRgba(await file.bytes());
  }
  return null;
}

/**
 * 为存在越界 UV（如 outerMargin: 16 或擦边缩框）的网格补透明边距，
 * 确保装箱后的 UV 严格落在 [0, 1] 内，杜绝跨槽位串色与拉伸。
 */
function padRgbaForOutOfBoundsUvs(
  src: RgbaBuffer,
  uvs: readonly number[],
): { rgba: RgbaBuffer; remappedUvs: number[] } {
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i + 1 < uvs.length; i += 2) {
    const u = uvs[i]!;
    const v = uvs[i + 1]!;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  if (!Number.isFinite(minU) || (minU >= 0 && maxU <= 1 && minV >= 0 && maxV <= 1)) {
    return { rgba: src, remappedUvs: [...uvs] };
  }

  const w = src.width;
  const h = src.height;
  const padLeft = Math.max(0, Math.min(MAX_UV_PAD_PX, Math.ceil(-minU * w)));
  const padRight = Math.max(0, Math.min(MAX_UV_PAD_PX, Math.ceil((maxU - 1) * w)));
  const padTop = Math.max(0, Math.min(MAX_UV_PAD_PX, Math.ceil(-minV * h)));
  const padBottom = Math.max(0, Math.min(MAX_UV_PAD_PX, Math.ceil((maxV - 1) * h)));
  const newW = w + padLeft + padRight;
  const newH = h + padTop + padBottom;
  const data = new Uint8ClampedArray(newW * newH * 4);
  for (let y = 0; y < h; y++) {
    const srcOff = y * w * 4;
    const dstOff = ((y + padTop) * newW + padLeft) * 4;
    data.set(src.data.subarray(srcOff, srcOff + w * 4), dstOff);
  }
  const remappedUvs = new Array<number>(uvs.length);
  for (let i = 0; i + 1 < uvs.length; i += 2) {
    remappedUvs[i] = clamp01((uvs[i]! * w + padLeft) / newW);
    remappedUvs[i + 1] = clamp01((uvs[i + 1]! * h + padTop) / newH);
  }
  return { rgba: { width: newW, height: newH, data }, remappedUvs };
}

/**
 * 若工程处于单源模式（uvsAddressPages=false 或 pages 为空），
 * 在导出克隆副本上临时执行 4K MaxRects 装箱并重映射 UV。
 */
export async function materializeExportAtlasesForCubism(
  project: Live2dProject,
  opts: MaterializeExportAtlasesOptions,
): Promise<MaterializeExportAtlasesResult> {
  if (project.textures.pages.length > 0 || project.meshes.length === 0) {
    return { project, pages: [], materialized: false };
  }

  const nextProject: Live2dProject = structuredClone(project);
  const psdDoc = opts.psdDoc;
  const hasPsdDoc = psdDoc ? await psdDoc.exists() : false;
  const psdByLyid = new Map<number, { blobHash: string }>();
  if (hasPsdDoc && psdDoc) {
    const head = await psdDoc.getHead();
    for (const layer of flattenPsdDocLayers(head.manifest, { includeHidden: true })) {
      psdByLyid.set(layer.lyid, { blobHash: layer.blobHash });
    }
  }

  const realImages = await realpath(opts.imagesDir).catch(() => null);
  const assetsArr = (Array.isArray(nextProject.assets) ? nextProject.assets : []) as Live2dAssetEntry[];
  const assetByKey = new Map<string, Live2dAssetEntry>();
  const assetByLyid = new Map<number, Live2dAssetEntry>();
  for (const a of assetsArr) {
    if (a.assetId) assetByKey.set(a.assetId, a);
    if (a.filename) assetByKey.set(a.filename, a);
    if (typeof a.lyid === "number") assetByLyid.set(a.lyid, a);
  }

  const blobCache = new Map<string, RgbaBuffer>();
  const loadBlob = async (blobHash: string): Promise<RgbaBuffer | null> => {
    if (!psdDoc || !hasPsdDoc) return null;
    const hit = blobCache.get(blobHash);
    if (hit) return hit;
    const rgba = await psdDoc.blobs.getRgba(blobHash);
    blobCache.set(blobHash, rgba);
    return rgba;
  };

  const resolveMeshSourceRgba = async (mesh: ArtMesh): Promise<RgbaBuffer> => {
    const targetMesh = mesh.textureSource
      ? nextProject.meshes.find((m) => m.id === mesh.textureSource) ?? mesh
      : mesh;
    const key = targetMesh.tile || "";
    const assetEntry = key ? assetByKey.get(key) ?? assetByKey.get(`${key}.png`) : undefined;
    const explicitLyid = resolveMeshExplicitLyid(targetMesh, nextProject);

    // 优先直读 psd-doc 内容寻址 Blob，确保与编辑器及动画态逐像素一致。
    if (assetEntry?.blobHash) {
      const hit = await loadBlob(assetEntry.blobHash);
      if (hit) return hit;
    }
    if (explicitLyid !== null) {
      const psdLayer = psdByLyid.get(explicitLyid);
      if (psdLayer) {
        const hit = await loadBlob(psdLayer.blobHash);
        if (hit) return hit;
      }
      const byLyidAsset = assetByLyid.get(explicitLyid);
      if (byLyidAsset?.blobHash) {
        const hit = await loadBlob(byLyidAsset.blobHash);
        if (hit) return hit;
      }
    }

    // 兼容非 psd-doc 散图工程或 tileArt 引用。
    const refs: string[] = [];
    if (assetEntry?.filename) refs.push(assetEntry.filename);
    if (key) refs.push(key);
    const tileArt = nextProject.textures.tileArt.find((t) => t.tile === key);
    if (tileArt?.pngFile) refs.push(tileArt.pngFile);
    refs.push(targetMesh.id);
    for (const ref of refs) {
      const img = await tryReadLocalImage(realImages, ref);
      if (img) return img;
    }

    throw new Live2dEditorError(
      `导出 4K 图集失败：找不到网格 ${mesh.id}（${mesh.name}）对应的源图层像素`,
      400,
      "SOURCE_TEXTURE_MISSING",
    );
  };

  const layerInputs: AtlasLayerInput[] = [];
  const preparedByMeshId = new Map<string, number[]>();
  for (const mesh of nextProject.meshes) {
    if (!mesh.geometry || mesh.geometry.positions.length < 6) continue;
    const srcRgba = await resolveMeshSourceRgba(mesh);
    const padded = padRgbaForOutOfBoundsUvs(srcRgba, mesh.geometry.uvs);
    preparedByMeshId.set(mesh.id, padded.remappedUvs);
    layerInputs.push({ id: mesh.id, rgba: padded.rgba });
  }

  const packed = packLayersToAtlases(layerInputs, {
    maxPageSize: opts.maxPageSize ?? 4096,
    padding: opts.padding ?? 4,
    extrude: opts.extrude ?? 2,
    allowRotate: opts.allowRotate !== false,
  });

  nextProject.textures.uvsAddressPages = true;
  nextProject.textures.pages = packed.pages.map((p) => ({
    width: p.width,
    height: p.height,
    pngFile: `images/page-${p.index}.png`,
  }));
  nextProject.textures.tilePages = packed.pages.map((p) => ({ width: p.width, height: p.height }));
  nextProject.textures.bindings = {};
  nextProject.authoring.rendersFromSourceLayers = false;

  for (const mesh of nextProject.meshes) {
    const slot = packed.slots[mesh.id];
    const baseUvs = preparedByMeshId.get(mesh.id);
    if (!slot || !baseUvs || !mesh.geometry) continue;
    const nextUvs = new Array<number>(baseUvs.length);
    for (let i = 0; i + 1 < baseUvs.length; i += 2) {
      const [u, v] = mapSlotUv(slot, baseUvs[i]!, baseUvs[i + 1]!);
      nextUvs[i] = u;
      nextUvs[i + 1] = v;
    }
    mesh.geometry.uvs = nextUvs;
    mesh.page = slot.page;
    mesh.tile = null;
    mesh.textureSource = null;
    nextProject.textures.bindings[mesh.id] = slot.page;
  }

  return { project: nextProject, pages: packed.pages, materialized: true };
}

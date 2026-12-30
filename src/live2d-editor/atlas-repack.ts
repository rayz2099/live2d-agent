import { mkdir, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Live2dProject } from "../../packages/live2d-editor/src/core/model";
import { decodePngRgba, type RgbaBuffer } from "../psd-doc";
import { mapSlotUv, packLayersToAtlases, type AtlasLayerInput, type PackedAtlasPage } from "./atlas-packer";
import { Live2dEditorError, type Live2dAssetEntry } from "./types";

export interface AtlasRepackOptions {
  /** 单页图集最大边长（px），默认 4096。 */
  maxPageSize?: number;
  /** 槽位透明间距（px），默认 4。 */
  padding?: number;
  /** 四边复制外扩像素（px），默认 2。 */
  extrude?: number;
  /** 是否允许顺时针 90° 旋转装箱，默认 true。 */
  allowRotate?: boolean;
  /** 仅在总像素或页数确有下降时才落盘应用，默认 true。 */
  onlyIfSmaller?: boolean;
}

export interface AtlasRepackStats {
  oldPages: number;
  newPages: number;
  oldPixels: number;
  newPixels: number;
  savedPct: number;
  rotatedSlots: number;
  meshCount: number;
  uniqueCrops: number;
}

export interface AtlasRepackResult {
  changed: boolean;
  project: Live2dProject;
  pages: PackedAtlasPage[];
  stats: AtlasRepackStats;
}

export interface AtlasRepackDiskResult extends AtlasRepackResult {
  assetMapEntries: Record<string, Live2dAssetEntry>;
}

interface MeshCropRef {
  meshId: string;
  pageIdx: number;
  oldPageW: number;
  oldPageH: number;
  px0: number;
  py0: number;
  pw: number;
  ph: number;
  cropKey: string;
}

function cropRgba(src: RgbaBuffer, px0: number, py0: number, pw: number, ph: number): RgbaBuffer {
  const data = new Uint8ClampedArray(pw * ph * 4);
  const sw = src.width;
  for (let y = 0; y < ph; y++) {
    const srcStart = ((py0 + y) * sw + px0) * 4;
    data.set(src.data.subarray(srcStart, srcStart + pw * 4), y * pw * 4);
  }
  return { width: pw, height: ph, data };
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

async function writeFileAtomic(targetPath: string, content: Uint8Array): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${crypto.randomUUID()}`;
  try {
    await Bun.write(tmp, content);
    await rename(tmp, targetPath);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

async function resolveSafePagePath(realImages: string, rawRef: string): Promise<string> {
  const cleanRel = rawRef.replace(/\\/g, "/").trim();
  if (!cleanRel || cleanRel.startsWith("/") || cleanRel.includes("..") || cleanRel.includes("\0")) {
    throw new Live2dEditorError(`图集路径包含非法越界片段: "${rawRef}"`, 400, "INVALID_TEXTURE_PATH");
  }
  const baseName = basename(cleanRel);
  const cands = [
    resolve(realImages, cleanRel),
    resolve(realImages, cleanRel.replace(/^images\//i, "")),
    resolve(realImages, baseName),
  ];
  for (const cand of cands) {
    if (!cand.startsWith(`${realImages}${sep}`)) continue;
    const realCand = await realpath(cand).catch(() => null);
    if (realCand && realCand.startsWith(`${realImages}${sep}`)) return realCand;
  }
  throw new Live2dEditorError(`找不到图集文件: "${rawRef}"`, 404, "TEXTURE_NOT_FOUND");
}

/**
 * 纯内存无损重排工程图集（MaxRects-BSSF + 90° 顺时针旋转）。
 * 共享同一源像素区域的网格自动去重裁切，重映射 UV 时不钳制亚像素外扩坐标，保证双线性采样零接缝。
 */
export function repackProjectAtlases(
  project: Live2dProject,
  pageRgbas: readonly RgbaBuffer[],
  opts: AtlasRepackOptions = {},
): AtlasRepackResult {
  const oldPages = pageRgbas.length;
  const oldPixels = pageRgbas.reduce((acc, p) => acc + p.width * p.height, 0);
  const emptyStats: AtlasRepackStats = {
    oldPages,
    newPages: oldPages,
    oldPixels,
    newPixels: oldPixels,
    savedPct: 0,
    rotatedSlots: 0,
    meshCount: 0,
    uniqueCrops: 0,
  };
  if (oldPages === 0 || project.meshes.length === 0) {
    return { changed: false, project, pages: [], stats: emptyStats };
  }

  const cropsByKey = new Map<string, AtlasLayerInput>();
  const meshRefs: MeshCropRef[] = [];

  for (const mesh of project.meshes) {
    const uvs = mesh.geometry?.uvs;
    if (!uvs || uvs.length < 2) continue;
    const boundPage = project.textures.bindings[mesh.id];
    const pageIdx = boundPage !== undefined ? boundPage : mesh.page;
    const srcPage = pageRgbas[pageIdx];
    if (!srcPage) continue;

    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let i = 0; i + 1 < uvs.length; i += 2) {
      const u = uvs[i]!;
      const v = uvs[i + 1]!;
      if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    if (!Number.isFinite(uMin) || !Number.isFinite(vMin)) continue;

    const oldPageW = srcPage.width;
    const oldPageH = srcPage.height;
    const px0 = Math.max(0, Math.min(oldPageW - 1, Math.floor(uMin * oldPageW)));
    const py0 = Math.max(0, Math.min(oldPageH - 1, Math.floor(vMin * oldPageH)));
    const px1 = Math.max(px0 + 1, Math.min(oldPageW, Math.ceil(uMax * oldPageW)));
    const py1 = Math.max(py0 + 1, Math.min(oldPageH, Math.ceil(vMax * oldPageH)));
    const pw = Math.max(1, px1 - px0);
    const ph = Math.max(1, py1 - py0);
    const cropKey = `${pageIdx}:${px0},${py0},${pw}x${ph}`;

    if (!cropsByKey.has(cropKey)) {
      cropsByKey.set(cropKey, { id: cropKey, rgba: cropRgba(srcPage, px0, py0, pw, ph) });
    }
    meshRefs.push({ meshId: mesh.id, pageIdx, oldPageW, oldPageH, px0, py0, pw, ph, cropKey });
  }

  if (meshRefs.length === 0) {
    return { changed: false, project, pages: [], stats: emptyStats };
  }

  const packed = packLayersToAtlases([...cropsByKey.values()], {
    maxPageSize: opts.maxPageSize ?? 4096,
    padding: opts.padding ?? 4,
    extrude: opts.extrude ?? 2,
    allowRotate: opts.allowRotate !== false,
  });

  const newPages = packed.pages.length;
  const newPixels = packed.pages.reduce((acc, p) => acc + p.width * p.height, 0);
  const rotatedSlots = Object.values(packed.slots).filter((s) => s.rotated).length;
  const savedPct = oldPixels > 0 ? round1((1 - newPixels / oldPixels) * 100) : 0;
  const stats: AtlasRepackStats = {
    oldPages,
    newPages,
    oldPixels,
    newPixels,
    savedPct,
    rotatedSlots,
    meshCount: meshRefs.length,
    uniqueCrops: cropsByKey.size,
  };

  if (opts.onlyIfSmaller !== false && newPixels >= oldPixels && newPages >= oldPages) {
    return { changed: false, project, pages: [], stats };
  }

  const nextProject = structuredClone(project);
  const meshById = new Map(nextProject.meshes.map((m) => [m.id, m]));

  for (const ref of meshRefs) {
    const slot = packed.slots[ref.cropKey];
    const mesh = meshById.get(ref.meshId);
    if (!slot || !mesh?.geometry) continue;
    const uvs = mesh.geometry.uvs;
    const nextUvs = new Array<number>(uvs.length);
    for (let i = 0; i + 1 < uvs.length; i += 2) {
      // 保留外扩边距范围内的亚像素比例，避免强行 clamp 导致边缘像素缩放偏移。
      const nx = (uvs[i]! * ref.oldPageW - ref.px0) / ref.pw;
      const ny = (uvs[i + 1]! * ref.oldPageH - ref.py0) / ref.ph;
      const [nu, nv] = mapSlotUv(slot, nx, ny);
      nextUvs[i] = nu;
      nextUvs[i + 1] = nv;
    }
    mesh.page = slot.page;
    mesh.geometry.uvs = nextUvs;
    if (ref.meshId in nextProject.textures.bindings) {
      nextProject.textures.bindings[ref.meshId] = slot.page;
    }
  }

  nextProject.textures.pages = packed.pages.map((p) => ({
    width: p.width,
    height: p.height,
    pngFile: `page-${p.index}.png`,
  }));
  nextProject.textures.tilePages = packed.pages.map((p) => ({ width: p.width, height: p.height }));

  return { changed: true, project: nextProject, pages: packed.pages, stats };
}

/**
 * 读取磁盘 `imagesDir` 中的旧图集页并执行无损 MaxRects 重排：
 * 先原子写完所有新页 `page-0..page-(N-1).png`，全部成功后才清理多余旧页，避免中途失败损坏工程。
 */
export async function repackProjectAtlasesOnDisk(
  project: Live2dProject,
  imagesDir: string,
  opts: AtlasRepackOptions = {},
): Promise<AtlasRepackDiskResult> {
  const realImages = await realpath(imagesDir).catch(() => {
    throw new Live2dEditorError(`图集目录不存在: ${imagesDir}`, 404, "IMAGES_DIR_MISSING");
  });

  const oldPageFiles: string[] = [];
  const pageRgbas: RgbaBuffer[] = [];
  for (let i = 0; i < project.textures.pages.length; i++) {
    const page = project.textures.pages[i]!;
    const rawRef = page.pngFile?.trim() || `page-${i}.png`;
    const fullPath = await resolveSafePagePath(realImages, rawRef);
    oldPageFiles.push(fullPath);
    const bytes = await Bun.file(fullPath).bytes();
    pageRgbas.push(decodePngRgba(bytes));
  }

  const res = repackProjectAtlases(project, pageRgbas, opts);
  const assetMapEntries: Record<string, Live2dAssetEntry> = {};
  if (!res.changed) {
    return { ...res, assetMapEntries };
  }

  const writtenPaths = new Set<string>();
  for (const page of res.pages) {
    const filename = `page-${page.index}.png`;
    const outPath = join(realImages, filename);
    await writeFileAtomic(outPath, page.png);
    writtenPaths.add(outPath);
    const assetId = `page-${page.index}`;
    assetMapEntries[assetId] = { assetId, filename, width: page.width, height: page.height };
  }

  const tilePngRefs = new Set<string>();
  for (const ta of res.project.textures.tileArt) {
    if (ta.pngFile) tilePngRefs.add(basename(ta.pngFile));
  }
  for (const oldPath of oldPageFiles) {
    if (!writtenPaths.has(oldPath) && oldPath.startsWith(`${realImages}${sep}`) && !tilePngRefs.has(basename(oldPath))) {
      await unlink(oldPath).catch(() => undefined);
    }
  }

  return { ...res, assetMapEntries };
}

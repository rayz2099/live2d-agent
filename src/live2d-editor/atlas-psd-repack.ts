/**
 * 基于最新编辑态 PSD 的 4K 图集无损扩边与增层重排器。
 *
 * 为何独立于 atlas-repack.ts 与 atlas-hot-refresh.ts：
 * - atlas-hot-refresh.ts 仅在原 UV 槽位内覆写像素，一旦翅膀补底扩大或新增图层就会静默裁切；
 * - 本模块以完整新 PSD 图层像素重新 MaxRects 装箱并按 mapSlotUv 重映射 UV，
 *   100% 保留已有变形器、参数、关键形、BlendShape、物理与动作曲线。
 */
import { mkdir, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { evaluateProject, worldToParentLocal } from "../../packages/live2d-editor/src/core/eval";
import { generateMeshFromAlpha } from "../../packages/live2d-editor/src/core/meshGen";
import {
  createDefaultComposite,
  mapPsdBlendToCubismBlend,
  RGB_BLACK,
  RGB_WHITE,
  type ArtMesh,
  type Live2dProject,
  type Part,
} from "../../packages/live2d-editor/src/core/model";
import { deriveRenderRoot } from "../../packages/live2d-editor/src/core/renderRoot";
import { decodePngRgba, type PsdDocNode, type PsdDocStore, type RgbaBuffer } from "../psd-doc";
import { resolveMeshExplicitLyid } from "./atlas-hot-refresh";
import { mapSlotUv, packLayersToAtlases, type AtlasLayerInput, type PackedAtlasPage } from "./atlas-packer";
import { Live2dEditorError, type Live2dAssetEntry } from "./types";

export interface PsdAtlasRepackOptions {
  maxPageSize?: number;
  padding?: number;
  extrude?: number;
  allowRotate?: boolean;
  createMeshesForNew?: boolean;
  includeHidden?: boolean;
  /** 为 true 时对所有扩边网格强制重建贴合轮廓的新网格（会清空其旧 shapes/offsets 并在返回中标记 needsShapeRebuild）。 */
  remeshExpanded?: boolean;
  /** 显式指定需重建新网格的 meshId 列表（允许覆盖已绑定变形器/shapes 的网格）。 */
  remeshMeshIds?: string[];
  assetMap?: Record<string, Live2dAssetEntry>;
}

export interface PsdExpandedMeshNotice {
  meshId: string;
  name: string;
  lyid: number;
  layerBox: { x: number; y: number; width: number; height: number };
  geometryRegenerated: boolean;
  /** 重建前该网格存在 offsets/shapes，提示调用方需重跑 apply_hinge_projection / apply_wave_field 等绑定。 */
  needsShapeRebuild?: boolean;
}

export interface PsdAtlasRepackDiskResult {
  revision: string;
  project: Live2dProject;
  pages: PackedAtlasPage[];
  updatedPageIndices: number[];
  assetMapEntries: Record<string, Live2dAssetEntry>;
  expandedMeshes: PsdExpandedMeshNotice[];
  addedMeshes: string[];
  stats: {
    oldPages: number;
    newPages: number;
    matchedCount: number;
    unmatchedMeshCount: number;
    addedCount: number;
    rotatedSlots: number;
  };
}

interface FlatPsdLayer {
  lyid: number;
  name: string;
  left: number;
  top: number;
  opacity: number;
  hidden: boolean;
  blendMode?: string;
  groupPath: string[];
  orderIndex: number;
  rgba: RgbaBuffer;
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

function cropRgba(src: RgbaBuffer, px0: number, py0: number, pw: number, ph: number): RgbaBuffer {
  const data = new Uint8ClampedArray(pw * ph * 4);
  for (let y = 0; y < ph; y++) {
    const start = ((py0 + y) * src.width + px0) * 4;
    data.set(src.data.subarray(start, start + pw * 4), y * pw * 4);
  }
  return { width: pw, height: ph, data };
}

function isMeshSafeToRegenerate(project: Live2dProject, mesh: ArtMesh): boolean {
  if (mesh.offsets && Object.keys(mesh.offsets).length > 0) return false;
  if (mesh.channels && Object.keys(mesh.channels).length > 0) return false;
  if (mesh.shapes && mesh.shapes.length > 0) return false;
  const hasGlue = (project.glues ?? []).some((g) => g.meshA === mesh.id || g.meshB === mesh.id);
  return !hasGlue;
}

function ensureGroupPart(project: Live2dProject, groupPath: readonly string[], existingIds: Set<string>): Part | null {
  if (groupPath.length === 0) return null;
  let parentChildren = project.rootChildren;
  let current: Part | null = null;
  let seq = 1;
  for (const raw of groupPath) {
    const name = raw.trim();
    if (!name) continue;
    let hit: Part | undefined;
    for (const ref of parentChildren) {
      if (ref.kind !== "part") continue;
      const cand = project.parts.find((p) => p.id === ref.id && p.name === name);
      if (cand) {
        hit = cand;
        break;
      }
    }
    if (!hit) {
      let pid = `Part_psd_${seq++}`;
      while (existingIds.has(pid)) pid = `Part_psd_${seq++}`;
      existingIds.add(pid);
      hit = {
        id: pid,
        name,
        children: [],
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: "PASS_THROUGH",
        drawOrder: 500,
        channels: {},
        composite: { ...createDefaultComposite(), opacity: 1 },
        shapes: [],
      };
      project.parts.push(hit);
      parentChildren.push({ kind: "part", id: pid });
    }
    current = hit;
    parentChildren = hit.children;
  }
  return current;
}

/**
 * 收集 PSD HEAD 扁平图层并连同旧图集未匹配裁剪块一起无损重排为 4K 图集。
 */
export async function repackProjectAtlasesFromPsdDisk(
  project: Live2dProject,
  assetMap: Record<string, Live2dAssetEntry>,
  imagesDir: string,
  psdDoc: PsdDocStore,
  opts: PsdAtlasRepackOptions = {},
): Promise<PsdAtlasRepackDiskResult> {
  if (!(await psdDoc.exists())) {
    throw new Live2dEditorError("当前工程尚未初始化编辑态 PSD（psd-doc），无法重排图集", 404, "PSD_SOURCE_MISSING");
  }
  const realImages = await realpath(imagesDir).catch(() => {
    throw new Live2dEditorError(`图集目录不存在: ${imagesDir}`, 404, "IMAGES_DIR_MISSING");
  });

  const includeHidden = opts.includeHidden !== false;
  const createMeshesForNew = opts.createMeshesForNew === true;
  const head = await psdDoc.getHead();

  const psdLayers: FlatPsdLayer[] = [];
  let orderCursor = 0;
  const walk = async (nodes: PsdDocNode[], groupPath: string[], parentHidden: boolean, parentOpacity: number): Promise<void> => {
    for (const node of nodes) {
      const hidden = parentHidden || node.hidden;
      const opacity = Math.max(0, Math.min(1, parentOpacity * node.opacity));
      if (node.kind === "group") {
        await walk(node.children, [...groupPath, node.name], hidden, opacity);
        continue;
      }
      if (!includeHidden && hidden) continue;
      if (node.width < 1 || node.height < 1 || !node.blobHash) continue;
      const rgba = await psdDoc.loadLayerRgba(node.lyid, head.revId);
      psdLayers.push({
        lyid: node.lyid,
        name: node.name,
        left: node.left,
        top: node.top,
        opacity,
        hidden,
        blendMode: node.blendMode,
        groupPath,
        orderIndex: orderCursor++,
        rgba,
      });
    }
  };
  await walk(head.manifest.nodes, [], false, 1);

  const oldPages: RgbaBuffer[] = [];
  for (let i = 0; i < project.textures.pages.length; i++) {
    const rawRef = project.textures.pages[i]!.pngFile?.trim() || `page-${i}.png`;
    const fullPath = await resolveSafePagePath(realImages, rawRef);
    oldPages.push(decodePngRgba(await Bun.file(fullPath).bytes()));
  }

  const nextProject: Live2dProject = structuredClone(project);
  const defaults: Record<string, number> = {};
  for (const param of nextProject.parameters) defaults[param.id] = param.default;
  const scene = evaluateProject(nextProject, defaults);

  const layerByLyid = new Map(psdLayers.map((l) => [l.lyid, l]));
  const layersByName = new Map<string, FlatPsdLayer[]>();
  for (const l of psdLayers) {
    const key = l.name.trim();
    if (!key) continue;
    const arr = layersByName.get(key) ?? [];
    arr.push(l);
    layersByName.set(key, arr);
  }
  const meshesByName = new Map<string, number>();
  for (const m of nextProject.meshes) {
    const key = m.name.trim();
    if (key) meshesByName.set(key, (meshesByName.get(key) ?? 0) + 1);
  }

  const layerInputs: AtlasLayerInput[] = [];
  const addedInputKeys = new Set<string>();
  const matchedLyids = new Set<number>();
  const meshPlans: Array<
    | { kind: "psd"; mesh: ArtMesh; layer: FlatPsdLayer; inputKey: string }
    | { kind: "crop"; mesh: ArtMesh; inputKey: string; oldPageW: number; oldPageH: number; px0: number; py0: number; pw: number; ph: number }
  > = [];

  for (const mesh of nextProject.meshes) {
    const explicit = resolveMeshExplicitLyid(mesh, nextProject, opts.assetMap ?? assetMap);
    let layer: FlatPsdLayer | undefined;
    if (explicit !== null) {
      layer = layerByLyid.get(explicit);
    } else {
      const key = mesh.name.trim();
      const hits = key ? layersByName.get(key) : undefined;
      if (hits && hits.length === 1 && (meshesByName.get(key) ?? 0) === 1) {
        layer = hits[0];
      }
    }
    if (layer) {
      const inputKey = `psd:${layer.lyid}`;
      if (!addedInputKeys.has(inputKey)) {
        layerInputs.push({ id: inputKey, rgba: layer.rgba });
        addedInputKeys.add(inputKey);
      }
      matchedLyids.add(layer.lyid);
      meshPlans.push({ kind: "psd", mesh, layer, inputKey });
      continue;
    }

    const uvs = mesh.geometry?.uvs;
    const boundPage = nextProject.textures.bindings[mesh.id];
    const pageIdx = boundPage !== undefined ? boundPage : mesh.page;
    const srcPage = oldPages[pageIdx];
    if (!uvs || uvs.length < 2 || !srcPage) continue;
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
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
    const px0 = Math.max(0, Math.min(srcPage.width - 1, Math.floor(uMin * srcPage.width)));
    const py0 = Math.max(0, Math.min(srcPage.height - 1, Math.floor(vMin * srcPage.height)));
    const px1 = Math.max(px0 + 1, Math.min(srcPage.width, Math.ceil(uMax * srcPage.width)));
    const py1 = Math.max(py0 + 1, Math.min(srcPage.height, Math.ceil(vMax * srcPage.height)));
    const pw = Math.max(1, px1 - px0);
    const ph = Math.max(1, py1 - py0);
    const inputKey = `crop:${pageIdx}:${px0},${py0},${pw}x${ph}`;
    if (!addedInputKeys.has(inputKey)) {
      layerInputs.push({ id: inputKey, rgba: cropRgba(srcPage, px0, py0, pw, ph) });
      addedInputKeys.add(inputKey);
    }
    meshPlans.push({ kind: "crop", mesh, inputKey, oldPageW: srcPage.width, oldPageH: srcPage.height, px0, py0, pw, ph });
  }

  const newLayers = createMeshesForNew ? psdLayers.filter((l) => !matchedLyids.has(l.lyid)) : [];
  for (const nl of newLayers) {
    const inputKey = `psd:${nl.lyid}`;
    if (!addedInputKeys.has(inputKey)) {
      layerInputs.push({ id: inputKey, rgba: nl.rgba });
      addedInputKeys.add(inputKey);
    }
  }

  const packed = packLayersToAtlases(layerInputs, {
    maxPageSize: opts.maxPageSize ?? 4096,
    padding: opts.padding ?? 4,
    extrude: opts.extrude ?? 2,
    allowRotate: opts.allowRotate !== false,
  });

  const expandedMeshes: PsdExpandedMeshNotice[] = [];
  let unmatchedMeshCount = 0;
  for (const plan of meshPlans) {
    const slot = packed.slots[plan.inputKey];
    if (!slot) continue;
    const mesh = plan.mesh;
    mesh.page = slot.page;
    nextProject.textures.bindings[mesh.id] = slot.page;
    if (plan.kind === "crop") {
      unmatchedMeshCount++;
      const uvs = mesh.geometry?.uvs;
      if (!uvs) continue;
      for (let i = 0; i + 1 < uvs.length; i += 2) {
        const nx = (uvs[i]! * plan.oldPageW - plan.px0) / plan.pw;
        const ny = (uvs[i + 1]! * plan.oldPageH - plan.py0) / plan.ph;
        const [nu, nv] = mapSlotUv(slot, nx, ny);
        uvs[i] = nu;
        uvs[i + 1] = nv;
      }
      continue;
    }

    const layer = plan.layer;
    const lw = Math.max(1, layer.rgba.width);
    const lh = Math.max(1, layer.rgba.height);
    const em = scene.meshes[mesh.id];
    let wx0 = Infinity, wy0 = Infinity, wx1 = -Infinity, wy1 = -Infinity;
    if (em) {
      for (let i = 0; i + 1 < em.positions.length; i += 2) {
        const vx = em.positions[i]!;
        const vy = em.positions[i + 1]!;
        if (vx < wx0) wx0 = vx;
        if (vx > wx1) wx1 = vx;
        if (vy < wy0) wy0 = vy;
        if (vy > wy1) wy1 = vy;
      }
    }
    const expanded =
      Number.isFinite(wx0) &&
      (layer.left < wx0 - 2 || layer.top < wy0 - 2 || layer.left + lw > wx1 + 2 || layer.top + lh > wy1 + 2);
    const explicitRemesh = Boolean(opts.remeshMeshIds?.includes(mesh.id));
    const hadShapes = Boolean(
      (mesh.offsets && Object.keys(mesh.offsets).length > 0) ||
        (mesh.shapes && mesh.shapes.length > 0),
    );
    const regen =
      explicitRemesh ||
      (expanded && (opts.remeshExpanded === true || isMeshSafeToRegenerate(nextProject, mesh)));
    if (regen) {
      const geom = generateMeshFromAlpha(layer.rgba.data, layer.rgba.width, layer.rgba.height, {
        offsetX: layer.left,
        offsetY: layer.top,
        uvRect: { u0: slot.u0, v0: slot.v0, u1: slot.u1, v1: slot.v1, rotated: slot.rotated },
      });
      // 父级为 Warp/Rotation 时将新世界像素顶点转换到父变形器局部空间（如 Warp [0,1] 域）。
      if (mesh.parent !== null) {
        for (let i = 0; i + 1 < geom.positions.length; i += 2) {
          const [lx, ly] = worldToParentLocal(
            nextProject,
            scene,
            mesh.parent,
            geom.positions[i]!,
            geom.positions[i + 1]!,
          );
          geom.positions[i] = lx;
          geom.positions[i + 1] = ly;
        }
      }
      mesh.geometry = geom;
      if (hadShapes) {
        mesh.offsets = null;
        mesh.shapes = [];
      }
    } else if (em && mesh.geometry?.uvs) {
      const uvs = mesh.geometry.uvs;
      const n = Math.min(uvs.length, em.positions.length);
      for (let i = 0; i + 1 < n; i += 2) {
        const nx = (em.positions[i]! - layer.left) / lw;
        const ny = (em.positions[i + 1]! - layer.top) / lh;
        const [nu, nv] = mapSlotUv(slot, nx, ny);
        uvs[i] = nu;
        uvs[i + 1] = nv;
      }
    }
    if (!mesh.userData?.includes(`psdLyid:${layer.lyid}`)) {
      mesh.userData = mesh.userData ? `${mesh.userData};psdLyid:${layer.lyid}` : `psdLyid:${layer.lyid}`;
    }
    if (expanded || explicitRemesh) {
      expandedMeshes.push({
        meshId: mesh.id,
        name: mesh.name,
        lyid: layer.lyid,
        layerBox: { x: layer.left, y: layer.top, width: lw, height: lh },
        geometryRegenerated: regen,
        ...(regen && hadShapes ? { needsShapeRebuild: true } : {}),
      });
    }
  }

  const addedMeshes: string[] = [];
  const existingPartIds = new Set(nextProject.parts.map((p) => p.id));
  const totalPsd = Math.max(1, psdLayers.length);
  for (let i = newLayers.length - 1; i >= 0; i--) {
    const nl = newLayers[i]!;
    const slot = packed.slots[`psd:${nl.lyid}`];
    if (!slot) continue;
    const meshId = `ArtMesh_${nl.lyid}`;
    if (nextProject.meshes.some((m) => m.id === meshId)) continue;
    const mappedBlend = mapPsdBlendToCubismBlend(nl.blendMode);
    const drawOrder = Math.round(100 + (nl.orderIndex / Math.max(1, totalPsd - 1)) * 800);
    const mesh: ArtMesh = {
      id: meshId,
      name: nl.name,
      parent: null,
      blend: mappedBlend.colorBlend,
      alphaBlend: "OVER",
      maskedBy: [],
      invertMask: false,
      geometry: generateMeshFromAlpha(nl.rgba.data, nl.rgba.width, nl.rgba.height, {
        offsetX: nl.left,
        offsetY: nl.top,
        uvRect: { u0: slot.u0, v0: slot.v0, u1: slot.u1, v1: slot.v1, rotated: slot.rotated },
      }),
      offsets: null,
      channels: {},
      drawOrder,
      opacity: nl.opacity,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
      culling: false,
      visible: !nl.hidden,
      selectable: true,
      textureSource: null,
      page: slot.page,
      tile: null,
      shapes: [],
      userData: `psdLyid:${nl.lyid}`,
    };
    nextProject.meshes.push(mesh);
    nextProject.textures.bindings[mesh.id] = slot.page;
    const part = ensureGroupPart(nextProject, nl.groupPath, existingPartIds);
    if (part) part.children.push({ kind: "mesh", id: mesh.id });
    else nextProject.rootChildren.unshift({ kind: "mesh", id: mesh.id });
    addedMeshes.push(meshId);
  }

  nextProject.textures.uvsAddressPages = true;
  nextProject.textures.pages = [];
  nextProject.textures.tilePages = packed.pages.map((p) => ({ width: p.width, height: p.height }));
  const assetMapEntries: Record<string, Live2dAssetEntry> = {};
  const updatedPageIndices: number[] = [];
  for (const page of packed.pages) {
    const fname = `page-${page.index}.png`;
    await writeFileAtomic(join(realImages, fname), page.png);
    nextProject.textures.pages.push({ width: page.width, height: page.height, pngFile: `images/${fname}` });
    assetMapEntries[`page-${page.index}`] = {
      assetId: fname,
      filename: fname,
      width: page.width,
      height: page.height,
    };
    updatedPageIndices.push(page.index);
  }
  if (addedMeshes.length > 0) {
    nextProject.renderRoot = deriveRenderRoot(nextProject);
  }

  const rotatedSlots = Object.values(packed.slots).filter((s) => s.rotated).length;
  return {
    revision: head.revId,
    project: nextProject,
    pages: packed.pages,
    updatedPageIndices,
    assetMapEntries,
    expandedMeshes,
    addedMeshes,
    stats: {
      oldPages: oldPages.length,
      newPages: packed.pages.length,
      matchedCount: meshPlans.length - unmatchedMeshCount,
      unmatchedMeshCount,
      addedCount: addedMeshes.length,
      rotatedSlots,
    },
  };
}

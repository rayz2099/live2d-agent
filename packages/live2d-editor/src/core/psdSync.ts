/**
 * PSD 非破坏性同步（基于 Photoshop 图层 lyid 稳定匹配）。
 *
 * 更新对应贴图切片尺寸、素材清单与未绑定几何的新增边界；
 * 严格保留已有 Deformer、Mesh 权重、offsets 关键形与通道动画。
 */

import { clonePlain } from './clone';
import { createDefaultComposite, mapPsdBlendToCubismBlend, RGB_BLACK, RGB_WHITE, type ArtMesh, type AssetEntry, type Live2dProject, type Part, type TextureTile } from './model';
import { deriveRenderRoot } from './renderRoot';

export interface PsdLayerEntry {
  lyid: number;
  name: string;
  assetId: string;
  filename: string;
  width: number;
  height: number;
  left: number;
  top: number;
  groupPath?: string;
  visible?: boolean;
  hash?: string;
  blobHash?: string;
  imageUrl?: string;
}

export interface PsdSyncManifest {
  sourceId: string;
  layers: PsdLayerEntry[];
}

export interface PsdSyncOptions {
  /** 是否清理在当前 PSD 中已不存在的废弃旧图层网格、引用胶水与残留资产（默认 false）。 */
  pruneMissing?: boolean;
}

export interface PsdSyncResult {
  project: Live2dProject;
  updatedAssets: string[];
  addedAssets: string[];
  missingAssets: string[];
  prunedMeshes: string[];
}

/** 按 lyid 对项目执行非破坏性 PSD 素材同步，返回新项目副本与变更摘要。 */
export function applyPsdSync(
  project: Live2dProject,
  manifest: PsdSyncManifest,
  opts?: PsdSyncOptions,
): PsdSyncResult {
  const next = clonePlain(project);
  const pruneMissing = opts?.pruneMissing === true;
  const byLyid = new Map<number, PsdLayerEntry>();
  for (let i = 0; i < manifest.layers.length; i++) {
    const layer = manifest.layers[i]!;
    byLyid.set(layer.lyid, layer);
  }

  // 在改写资产 ID 前快照旧键映射，便于 pruneMissing 准确反查废弃旧网格的 lyid。
  const prevAssetByKey = new Map<string, AssetEntry>();
  const removedAssetIds = new Set<string>();
  if (pruneMissing) {
    for (const a of next.assets) {
      if (a.assetId) prevAssetByKey.set(a.assetId, a);
      if (a.filename) prevAssetByKey.set(a.filename, a);
    }
  }

  const matchedLyids = new Set<number>();
  const updatedAssets: string[] = [];
  const addedAssets: string[] = [];
  const missingAssets: string[] = [];
  const prunedMeshes: string[] = [];
  const assetByTileId = new Map<string, PsdLayerEntry>();
  const renamedAssetIds = new Map<string, string>();

  for (let i = 0; i < next.assets.length; i++) {
    const asset = next.assets[i]!;
    if (asset.lyid === undefined) continue;
    const hit = byLyid.get(asset.lyid);
    if (!hit) {
      missingAssets.push(asset.assetId);
      if (pruneMissing) {
        if (asset.assetId) removedAssetIds.add(asset.assetId);
        if (asset.filename) removedAssetIds.add(asset.filename);
      }
      continue;
    }
    matchedLyids.add(asset.lyid);
    const prevId = asset.assetId;
    const changed =
      prevId !== hit.assetId ||
      asset.filename !== hit.filename ||
      asset.width !== hit.width ||
      asset.height !== hit.height ||
      asset.left !== hit.left ||
      asset.top !== hit.top ||
      (hit.blobHash !== undefined && asset.blobHash !== hit.blobHash) ||
      (hit.imageUrl !== undefined && asset.imageUrl !== hit.imageUrl);
    if (changed) {
      if (prevId !== hit.assetId) {
        renamedAssetIds.set(prevId, hit.assetId);
        asset.assetId = hit.assetId;
      }
      asset.filename = hit.filename;
      asset.width = hit.width;
      asset.height = hit.height;
      asset.left = hit.left;
      asset.top = hit.top;
      if (hit.blobHash !== undefined) asset.blobHash = hit.blobHash;
      if (hit.imageUrl !== undefined) asset.imageUrl = hit.imageUrl;
      updatedAssets.push(asset.assetId);
    }
    assetByTileId.set(prevId, hit);
    assetByTileId.set(asset.assetId, hit);
  }

  // 非图集模式下若同一 lyid 生成了新 revision assetId，同步更新引用它的 mesh.textureSource / tile 指针，防前端渲染旧位图缓存。
  if (renamedAssetIds.size > 0) {
    for (const mesh of next.meshes) {
      if (mesh.textureSource && renamedAssetIds.has(mesh.textureSource)) {
        mesh.textureSource = renamedAssetIds.get(mesh.textureSource)!;
      }
      if (mesh.tile && renamedAssetIds.has(mesh.tile)) {
        mesh.tile = renamedAssetIds.get(mesh.tile)!;
      }
    }
  }

  for (let i = 0; i < manifest.layers.length; i++) {
    const layer = manifest.layers[i]!;
    if (matchedLyids.has(layer.lyid)) continue;
    const entry: AssetEntry = {
      assetId: layer.assetId,
      filename: layer.filename,
      lyid: layer.lyid,
      ...(layer.blobHash ? { blobHash: layer.blobHash } : {}),
      ...(layer.imageUrl ? { imageUrl: layer.imageUrl } : {}),
      width: layer.width,
      height: layer.height,
      left: layer.left,
      top: layer.top,
    };
    next.assets.push(entry);
    addedAssets.push(layer.assetId);
    assetByTileId.set(layer.assetId, layer);
  }

  // 同步已有 tile 的像素宽高与来源引用；绝不删除或重置绑定它的 mesh/deformer/keyform。
  const tileById = new Map<string, TextureTile>();
  const renamedTileIds = new Map<string, string>();
  for (let i = 0; i < next.textures.tiles.length; i++) {
    const tile = next.textures.tiles[i]!;
    const prevTileId = tile.id;
    const match = assetByTileId.get(prevTileId);
    if (match) {
      const nextTileId = renamedAssetIds.get(prevTileId) ?? prevTileId;
      if (nextTileId !== prevTileId) {
        renamedTileIds.set(prevTileId, nextTileId);
        tile.id = nextTileId;
      }
      tile.width = match.width;
      tile.height = match.height;
      tile.name = match.name;
      tile.source = {
        source: manifest.sourceId,
        layer: String(match.lyid),
        stableKey: true,
      };
    }
    tileById.set(prevTileId, tile);
    tileById.set(tile.id, tile);
  }

  // 仅当某网格关联 tile 的宽高或 id 变化时，更新对应 tileArt 元数据（保留既有 UV/顶点/关键形）。
  for (let i = 0; i < next.textures.tileArt.length; i++) {
    const art = next.textures.tileArt[i]!;
    const renamed = renamedTileIds.get(art.tile);
    if (renamed) art.tile = renamed;
    const tile = tileById.get(art.tile);
    if (!tile) continue;
    art.width = tile.width;
    art.height = tile.height;
  }

  // 可选清理在当前 PSD 中已不存在的废弃旧图层网格、胶水引用与残留资产，避免新旧两套网格混叠。
  if (pruneMissing) {
    const prunedMeshIds = new Set<string>();
    for (const mesh of next.meshes) {
      const lyid = extractMeshLyid(mesh, prevAssetByKey);
      const staleLyid = lyid !== null && !byLyid.has(lyid);
      const staleAsset =
        (mesh.tile !== null && removedAssetIds.has(mesh.tile)) ||
        (mesh.textureSource !== null && removedAssetIds.has(mesh.textureSource));
      if (staleLyid || staleAsset) {
        prunedMeshIds.add(mesh.id);
        prunedMeshes.push(mesh.id);
      }
    }
    if (prunedMeshIds.size > 0) {
      next.meshes = next.meshes.filter((m) => !prunedMeshIds.has(m.id));
      for (const id of prunedMeshIds) removeMeshRef(next, id);
      next.glues = (next.glues ?? []).filter((g) => !prunedMeshIds.has(g.meshA) && !prunedMeshIds.has(g.meshB));
      next.renderRoot = deriveRenderRoot(next);
    }
    if (removedAssetIds.size > 0) {
      const liveRefs = new Set<string>();
      for (const m of next.meshes) {
        if (m.tile) liveRefs.add(m.tile);
        if (m.textureSource) liveRefs.add(m.textureSource);
      }
      next.assets = next.assets.filter((a) => a.lyid === undefined || byLyid.has(a.lyid));
      next.textures.tiles = next.textures.tiles.filter((t) => !removedAssetIds.has(t.id) || liveRefs.has(t.id));
      next.textures.tileArt = next.textures.tileArt.filter((art) => !removedAssetIds.has(art.tile) || liveRefs.has(art.tile));
    }
  }

  return {
    project: next,
    updatedAssets,
    addedAssets,
    missingAssets,
    prunedMeshes,
  };
}

/** 单源图层实时清单条目（对应 psd-doc 的扁平叶子节点）。 */
export interface SourceLayerEntry {
  lyid: number;
  name: string;
  blobHash: string;
  assetId?: string;
  imageUrl?: string;
  left: number;
  top: number;
  width: number;
  height: number;
  opacity: number;
  visible: boolean;
  blendMode?: string;
  groupPath?: string[];
  orderIndex: number;
}

export interface SourceLayerManifest {
  revision: string;
  canvas: { width: number; height: number };
  layers: SourceLayerEntry[];
  /** 新增图层自动建网时的透明外扩缓冲像素（默认 16）。 */
  outerMargin?: number;
}

export interface ProtectedRemovedMesh {
  meshId: string;
  name: string;
  lyid: number;
}

export interface ReconcileSourceLayersResult {
  updatedLyids: number[];
  addedLyids: number[];
  removedLyids: number[];
  replacedTileKeys: string[];
  expandedBeyondMesh: string[];
  protectedRemovedMeshes: ProtectedRemovedMesh[];
  changed: boolean;
}

const USERDATA_LYID_RE = /(?:^|[\s;,])psdLyid:(\d+)(?:$|[\s;,])/;
const ARTMESH_LYID_RE = /^ArtMesh_(\d+)$/;

function extractMeshLyid(mesh: ArtMesh, assetByKey: ReadonlyMap<string, AssetEntry>): number | null {
  if (typeof mesh.userData === 'string' && mesh.userData) {
    const m = USERDATA_LYID_RE.exec(mesh.userData);
    if (m) return Number(m[1]);
  }
  const idMatch = ARTMESH_LYID_RE.exec(mesh.id);
  if (idMatch) return Number(idMatch[1]);
  const key = mesh.textureSource || mesh.tile || '';
  const asset = key ? assetByKey.get(key) : undefined;
  return asset && typeof asset.lyid === 'number' ? asset.lyid : null;
}

function isMeshRiggedProtected(project: Live2dProject, mesh: ArtMesh): boolean {
  if (mesh.parent !== null) return true;
  if (mesh.offsets && mesh.offsets.cells.length > 0) return true;
  if (mesh.channels && Object.keys(mesh.channels).length > 0) return true;
  if (mesh.shapes && mesh.shapes.length > 0) return true;
  return (project.glues ?? []).some((g) => g.meshA === mesh.id || g.meshB === mesh.id);
}

function removeMeshRef(project: Live2dProject, meshId: string): void {
  project.rootChildren = project.rootChildren.filter((c) => !(c.kind === 'mesh' && c.id === meshId));
  for (const part of project.parts) {
    part.children = part.children.filter((c) => !(c.kind === 'mesh' && c.id === meshId));
  }
  delete project.textures.bindings[meshId];
}

function resolveInsertPart(project: Live2dProject, groupPath: readonly string[] | undefined): Part | null {
  if (groupPath && groupPath.length > 0) {
    let parentChildren = project.rootChildren;
    let current: Part | null = null;
    for (const rawName of groupPath) {
      const name = rawName.trim();
      if (!name) continue;
      let hit: Part | undefined;
      for (const ref of parentChildren) {
        if (ref.kind !== 'part') continue;
        const cand = project.parts.find((p) => p.id === ref.id && p.name === name);
        if (cand) {
          hit = cand;
          break;
        }
      }
      if (!hit) {
        let seq = 1;
        let pid = `Part_psd_${seq++}`;
        while (project.parts.some((p) => p.id === pid)) pid = `Part_psd_${seq++}`;
        hit = {
          id: pid,
          name,
          children: [],
          visible: true,
          sketch: false,
          selectable: true,
          groupMode: 'PASS_THROUGH',
          drawOrder: 500,
          channels: {},
          composite: { ...createDefaultComposite(), opacity: 1 },
          shapes: [],
        };
        project.parts.push(hit);
        parentChildren.push({ kind: 'part', id: pid });
      }
      current = hit;
      parentChildren = hit.children;
    }
    return current;
  }
  // 单根文件夹结构下默认把新图层归入根部件，避免与既有图层列表割裂。
  if (project.rootChildren.length === 1 && project.rootChildren[0]!.kind === 'part') {
    return project.parts.find((p) => p.id === project.rootChildren[0]!.id) ?? null;
  }
  return null;
}

/**
 * 原地增量协调单源图层清单与 Live2dProject（兼容 Immer Draft，零撤销栈污染）：
 * - Level 1/2（修图缩框/缓冲内扩边）：以画布世界坐标线性重投影 UV，零几何重建、零绑骨改动；
 * - Level 3（大幅扩边越出网格 > 4px）：保留绑定并报告 expandedBeyondMesh 供按需重剖；
 * - 新增 lyid：按层序自动创建带 outerMargin 缓冲框的 ArtMesh；
 * - 删除 lyid：未绑骨自动清理，已绑骨严格保留并报告 protectedRemovedMeshes。
 */
export function reconcileSourceLayersInPlace(
  project: Live2dProject,
  manifest: SourceLayerManifest,
): ReconcileSourceLayersResult {
  const outerMargin = Math.max(0, Math.round(manifest.outerMargin ?? 16));
  const updatedLyids: number[] = [];
  const addedLyids: number[] = [];
  const removedLyids: number[] = [];
  const replacedTileKeys: string[] = [];
  const expandedBeyondMesh: string[] = [];
  const protectedRemovedMeshes: ProtectedRemovedMesh[] = [];
  let structureChanged = false;
  let changed = false;

  const assetByKey = new Map<string, AssetEntry>();
  const assetByLyid = new Map<number, AssetEntry>();
  for (const a of project.assets) {
    if (a.assetId) assetByKey.set(a.assetId, a);
    if (a.filename) assetByKey.set(a.filename, a);
    if (typeof a.lyid === 'number') assetByLyid.set(a.lyid, a);
  }

  const incomingByLyid = new Map<number, SourceLayerEntry>();
  for (const layer of manifest.layers) {
    incomingByLyid.set(layer.lyid, layer);
  }

  const matchedLyids = new Set<number>();
  const meshDrawByLyid = new Map<number, number>();
  const meshIdsToRemove = new Set<string>();

  for (const mesh of project.meshes) {
    const lyid = extractMeshLyid(mesh, assetByKey);
    if (lyid === null) continue;
    const incoming = incomingByLyid.get(lyid);
    if (!incoming) {
      if (isMeshRiggedProtected(project, mesh)) {
        protectedRemovedMeshes.push({ meshId: mesh.id, name: mesh.name, lyid });
      } else {
        meshIdsToRemove.add(mesh.id);
        removedLyids.push(lyid);
        if (mesh.tile) replacedTileKeys.push(mesh.tile);
        structureChanged = true;
        changed = true;
      }
      continue;
    }

    matchedLyids.add(lyid);
    meshDrawByLyid.set(lyid, mesh.drawOrder);
    const nextAssetId = incoming.assetId ?? `lyid_${incoming.lyid}_${incoming.blobHash.slice(0, 8)}`;
    const prevAsset = assetByLyid.get(lyid);
    const prevBox =
      prevAsset &&
      typeof prevAsset.left === 'number' &&
      typeof prevAsset.top === 'number' &&
      prevAsset.width > 0 &&
      prevAsset.height > 0
        ? { left: prevAsset.left, top: prevAsset.top, width: prevAsset.width, height: prevAsset.height }
        : null;
    const boxChanged =
      !prevBox ||
      prevBox.left !== incoming.left ||
      prevBox.top !== incoming.top ||
      prevBox.width !== incoming.width ||
      prevBox.height !== incoming.height;
    const blobChanged = !prevAsset || prevAsset.blobHash !== incoming.blobHash || mesh.tile !== nextAssetId;

    // 仅在单源模式下重投影单层 UV；避免误改未迁移 4K 图集工程的槽位 UV。
    if (!project.textures.uvsAddressPages && boxChanged && prevBox && mesh.geometry && incoming.width > 0 && incoming.height > 0) {
      const invW = 1 / incoming.width;
      const invH = 1 / incoming.height;
      const uvs = mesh.geometry.uvs;
      let minU = Infinity;
      let maxU = -Infinity;
      let minV = Infinity;
      let maxV = -Infinity;
      for (let i = 0; i + 1 < uvs.length; i += 2) {
        const wx = prevBox.left + uvs[i]! * prevBox.width;
        const wy = prevBox.top + uvs[i + 1]! * prevBox.height;
        const nu = (wx - incoming.left) * invW;
        const nv = (wy - incoming.top) * invH;
        uvs[i] = nu;
        uvs[i + 1] = nv;
        if (nu < minU) minU = nu;
        if (nu > maxU) maxU = nu;
        if (nv < minV) minV = nv;
        if (nv > maxV) maxV = nv;
      }
      if (
        Number.isFinite(minU) &&
        (minU * incoming.width > 4 ||
          (1 - maxU) * incoming.width > 4 ||
          minV * incoming.height > 4 ||
          (1 - maxV) * incoming.height > 4)
      ) {
        expandedBeyondMesh.push(mesh.id);
      }
      changed = true;
    }

    if (!project.textures.uvsAddressPages && mesh.tile !== nextAssetId) {
      if (mesh.tile) replacedTileKeys.push(mesh.tile);
      mesh.tile = nextAssetId;
      mesh.page = -1;
      mesh.textureSource = null;
      changed = true;
    }

    if (mesh.visible !== incoming.visible) {
      mesh.visible = incoming.visible;
      changed = true;
    }
    if (!mesh.channels?.OPACITY && Math.abs(mesh.opacity - incoming.opacity) > 1e-4) {
      mesh.opacity = incoming.opacity;
      changed = true;
    }
    if (mesh.name !== incoming.name && incoming.name.trim()) {
      mesh.name = incoming.name;
      changed = true;
    }
    if (typeof mesh.userData !== 'string' || !USERDATA_LYID_RE.test(mesh.userData)) {
      mesh.userData = `psdLyid:${lyid}`;
      changed = true;
    }

    if (blobChanged || boxChanged) {
      updatedLyids.push(lyid);
      changed = true;
    }
  }

  if (meshIdsToRemove.size > 0) {
    project.meshes = project.meshes.filter((m) => !meshIdsToRemove.has(m.id));
    for (const id of meshIdsToRemove) removeMeshRef(project, id);
  }

  // 更新 project.assets 同步记录最新 blobHash / bbox，确保下次修图能按精确 prevBox 补偿 UV。
  if (!project.textures.uvsAddressPages) {
    const nextAssets: AssetEntry[] = project.assets.filter(
      (a) => typeof a.lyid !== 'number' || incomingByLyid.has(a.lyid) || protectedRemovedMeshes.some((p) => p.lyid === a.lyid),
    );
    const nextIdxByLyid = new Map<number, number>();
    for (let i = 0; i < nextAssets.length; i++) {
      const lyid = nextAssets[i]!.lyid;
      if (typeof lyid === 'number') nextIdxByLyid.set(lyid, i);
    }
    for (const layer of manifest.layers) {
      const assetId = layer.assetId ?? `lyid_${layer.lyid}_${layer.blobHash.slice(0, 8)}`;
      const entry: AssetEntry = {
        assetId,
        filename: `${assetId}.png`,
        lyid: layer.lyid,
        blobHash: layer.blobHash,
        ...(layer.imageUrl ? { imageUrl: layer.imageUrl } : {}),
        width: layer.width,
        height: layer.height,
        left: layer.left,
        top: layer.top,
      };
      const idx = nextIdxByLyid.get(layer.lyid);
      if (idx !== undefined) {
        nextAssets[idx] = entry;
      } else {
        nextIdxByLyid.set(layer.lyid, nextAssets.length);
        nextAssets.push(entry);
      }
    }
    project.assets = nextAssets;

    // 新增图层自动建网并挂载到对应部件（带 outerMargin 透明缓冲框）。
    const sorted = [...manifest.layers].sort((a, b) => a.orderIndex - b.orderIndex);
    for (let i = 0; i < sorted.length; i++) {
      const layer = sorted[i]!;
      if (matchedLyids.has(layer.lyid)) continue;
      if (layer.width < 1 || layer.height < 1) continue;
      const meshId = `ArtMesh_${layer.lyid}`;
      if (project.meshes.some((m) => m.id === meshId)) continue;

      let prevDraw: number | undefined;
      let nextDraw: number | undefined;
      for (let j = i - 1; j >= 0; j--) {
        const hit = meshDrawByLyid.get(sorted[j]!.lyid);
        if (hit !== undefined) { prevDraw = hit; break; }
      }
      for (let j = i + 1; j < sorted.length; j++) {
        const hit = meshDrawByLyid.get(sorted[j]!.lyid);
        if (hit !== undefined) { nextDraw = hit; break; }
      }
      const drawOrder =
        prevDraw !== undefined && nextDraw !== undefined
          ? Math.round((prevDraw + nextDraw) / 2)
          : prevDraw !== undefined
            ? Math.min(1000, prevDraw + 1)
            : nextDraw !== undefined
              ? Math.max(0, nextDraw - 1)
              : 500;
      const pad = outerMargin;
      const x0 = layer.left - pad;
      const y0 = layer.top - pad;
      const x1 = layer.left + layer.width + pad;
      const y1 = layer.top + layer.height + pad;
      const u0 = -pad / layer.width;
      const v0 = -pad / layer.height;
      const u1 = 1 + pad / layer.width;
      const v1 = 1 + pad / layer.height;
      const assetId = layer.assetId ?? `lyid_${layer.lyid}_${layer.blobHash.slice(0, 8)}`;
      const mapped = mapPsdBlendToCubismBlend(layer.blendMode);

      const created: ArtMesh = {
        id: meshId,
        name: layer.name || meshId,
        parent: null,
        blend: mapped.colorBlend,
        alphaBlend: 'OVER',
        maskedBy: [],
        invertMask: false,
        geometry: {
          positions: [x0, y0, x1, y0, x1, y1, x0, y1],
          uvs: [u0, v0, u1, v0, u1, v1, u0, v1],
          indices: [0, 1, 2, 0, 2, 3],
        },
        offsets: null,
        channels: {},
        drawOrder,
        opacity: layer.opacity,
        multiply: { ...RGB_WHITE },
        screen: { ...RGB_BLACK },
        culling: false,
        visible: layer.visible,
        selectable: true,
        textureSource: null,
        page: -1,
        tile: assetId,
        shapes: [],
        userData: `psdLyid:${layer.lyid}`,
      };
      project.meshes.push(created);
      const part = resolveInsertPart(project, layer.groupPath);
      if (part) part.children.push({ kind: 'mesh', id: meshId });
      else project.rootChildren.push({ kind: 'mesh', id: meshId });
      meshDrawByLyid.set(layer.lyid, drawOrder);
      addedLyids.push(layer.lyid);
      structureChanged = true;
      changed = true;
    }
  }

  if (structureChanged) {
    project.renderRoot = deriveRenderRoot(project);
  }

  return {
    updatedLyids,
    addedLyids,
    removedLyids,
    replacedTileKeys,
    expandedBeyondMesh,
    protectedRemovedMeshes,
    changed,
  };
}

/** 不可变封装版 reconcileSourceLayers，返回新工程副本与变更明细。 */
export function reconcileSourceLayers(
  project: Live2dProject,
  manifest: SourceLayerManifest,
): { project: Live2dProject; result: ReconcileSourceLayersResult } {
  const next = clonePlain(project);
  const result = reconcileSourceLayersInPlace(next, manifest);
  return { project: next, result };
}

import { createDefaultComposite, mapPsdBlendToCubismBlend, RGB_BLACK, RGB_WHITE, type Live2dProject, type Part } from "../../../../packages/live2d-editor/src/core/model";
import { applyPsdSync, type PsdLayerEntry } from "../../../../packages/live2d-editor/src/core/psdSync";
import { deriveRenderRoot } from "../../../../packages/live2d-editor/src/core/renderRoot";
import { rigIrToProject, type RigIrJson } from "../../../../packages/live2d-editor/src/core/rigIr";
import { viewportApi } from "../../../../packages/live2d-editor/src/editor/viewport/Viewport";
import { addParameter } from "../../../../packages/live2d-editor/src/store/actions/parameter";
import { addPhysicsGroup } from "../../../../packages/live2d-editor/src/store/actions/physics";
import { assets } from "../../../../packages/live2d-editor/src/store/assets";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type {
  BackendPsdSyncManifest,
  ImportFileResponse,
  L2dCommandDeps,
  L2dRpcOutput,
  Live2dAssetMapEntry,
} from "../types";

/**
 * 从 4K 合图工程的 textures.pages 解析权威纹理页加载清单：
 * 始终剥离目录前缀取文件名作为 `/images/:name` 的请求名，避免 assetMap 滞留旧 page-0.png 或漏掉后续页。
 */
export interface AtlasPageLoadSpec {
  index: number;
  pageKey: string;
  colonKey: string;
  filename: string;
  rawPngFile: string;
  width: number;
  height: number;
}

export function resolveAtlasPageLoadSpecs(project: Live2dProject): AtlasPageLoadSpec[] {
  if (!project.textures.uvsAddressPages || project.textures.pages.length === 0) return [];
  return project.textures.pages.map((page, index) => {
    const rawPngFile = (page.pngFile ?? "").replace(/\\/g, "/").trim();
    const filename = (rawPngFile ? rawPngFile.split("/").pop() : "") || `page-${index}.png`;
    return {
      index,
      pageKey: `page-${index}`,
      colonKey: `page:${index}`,
      filename,
      rawPngFile,
      width: page.width,
      height: page.height,
    };
  });
}

/**
 * 筛选当前渲染实际需要的资产条目：
 * 图集模式（uvsAddressPages=true 且存在 pages）仅加载被引用图集页，避免拉取数百张未用散图；
 * 散图/tile 模式仅加载被 meshes/tileArt/assets 引用的条目，保留完整 assetMap 供导出无损使用。
 */
export function selectRenderAssetEntries(
  project: Live2dProject,
  assetMap: Record<string, Live2dAssetMapEntry>,
): [string, Live2dAssetMapEntry][] {
  const allEntries = Object.entries(assetMap);
  if (allEntries.length === 0) return allEntries;

  const needed = new Set<string>();
  const addKeyAndStem = (raw: string | null | undefined) => {
    if (!raw) return;
    const base = raw.split("/").pop() ?? raw;
    needed.add(raw);
    needed.add(base);
    needed.add(base.replace(/\.png$/i, ""));
  };

  if (project.textures.uvsAddressPages && project.textures.pages.length > 0) {
    for (let i = 0; i < project.textures.pages.length; i++) {
      const page = project.textures.pages[i]!;
      needed.add(`page-${i}`);
      needed.add(`page:${i}`);
      addKeyAndStem(page.pngFile);
    }
    for (const m of project.meshes) {
      const boundPage = project.textures.bindings[m.id];
      const pageIdx = boundPage !== undefined ? boundPage : m.page;
      if (pageIdx >= 0) {
        needed.add(`page-${pageIdx}`);
        needed.add(`page:${pageIdx}`);
      }
    }
  } else {
    for (const m of project.meshes) {
      addKeyAndStem(m.tile);
      addKeyAndStem(m.id);
      if (m.page >= 0) {
        needed.add(`page-${m.page}`);
        needed.add(`page:${m.page}`);
      }
    }
    for (const ta of project.textures.tileArt) {
      addKeyAndStem(ta.tile);
      addKeyAndStem(ta.pngFile);
    }
    for (const a of project.assets) {
      addKeyAndStem(a.assetId);
      addKeyAndStem(a.filename);
    }
  }

  const picked = allEntries.filter(([key, meta]) => {
    const fnStem = meta.filename?.replace(/\.png$/i, "");
    return (
      needed.has(key) ||
      needed.has(meta.assetId) ||
      needed.has(meta.filename) ||
      (fnStem ? needed.has(fnStem) : false)
    );
  });
  return picked.length > 0 ? picked : allEntries;
}

/** 按受控并发度执行异步任务，避免数十张大图同时解码阻塞主线程。 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
}

/** 将服务端返回的 RigIR 与 images/（或单源 assetMap Blob URL）水合到前端 docStore 与 assets 缓存。 */
export async function hydrateRigIrPayload(
  rigIr: RigIrJson,
  imagesBaseUrl: string,
  imageFiles: string[],
  deps: Pick<L2dCommandDeps, "setAssetMap">,
  undoLabel?: string,
  explicitAssetMap?: Record<string, Live2dAssetMapEntry>,
): Promise<number> {
  const nextProject = rigIrToProject(rigIr, { existing: docStore.get() });
  const nextMap: Record<string, Live2dAssetMapEntry> = {};

  if (explicitAssetMap && Object.keys(explicitAssetMap).length > 0) {
    Object.assign(nextMap, explicitAssetMap);
  } else {
    for (const filename of imageFiles) {
      const stem = filename.replace(/\.png$/i, "");
      nextMap[stem] = {
        assetId: filename,
        filename,
        width: 0,
        height: 0,
      };
    }
    // 兼容单源 RigIR 内置的 project.assets（含 imageUrl/blobHash）。
    if (imageFiles.length === 0 && !nextProject.textures.uvsAddressPages) {
      for (const a of nextProject.assets) {
        if (!a.assetId) continue;
        nextMap[a.assetId] = {
          assetId: a.assetId,
          filename: a.filename || `${a.assetId}.png`,
          ...(typeof a.lyid === "number" ? { lyid: a.lyid } : {}),
          ...(a.blobHash ? { blobHash: a.blobHash } : {}),
          ...(a.imageUrl ? { imageUrl: a.imageUrl } : {}),
          width: a.width,
          height: a.height,
          ...(typeof a.left === "number" ? { left: a.left } : {}),
          ...(typeof a.top === "number" ? { top: a.top } : {}),
        };
      }
    }
  }

  const entriesToLoad = selectRenderAssetEntries(nextProject, nextMap);
  const validPageKeys = new Set<string>();
  for (const [stem, meta] of entriesToLoad) {
    validPageKeys.add(stem);
    validPageKeys.add(meta.assetId);
    validPageKeys.add(meta.filename);
  }
  for (let i = 0; i < nextProject.textures.pages.length; i++) {
    validPageKeys.add(`page-${i}`);
    validPageKeys.add(`page-${i}.png`);
    validPageKeys.add(`page:${i}`);
  }
  // 单源不可变 Blob URL 无需时间戳防缓存；传统 page-*.png 继续追加时间戳确保拿到最新重排页。
  const cacheBust = Date.now();
  let loadedCount = 0;
  await runWithConcurrency(entriesToLoad, 4, async ([stem, meta]) => {
    const isBlob = Boolean(meta.imageUrl?.includes("/psd-doc/blobs/"));
    const url = meta.imageUrl
      ? isBlob
        ? meta.imageUrl
        : `${meta.imageUrl}${meta.imageUrl.includes("?") ? "&" : "?"}v=${cacheBust}`
      : `${imagesBaseUrl}/${encodeURIComponent(meta.filename)}?v=${cacheBust}`;
    const asset = await assets.loadUrl(meta.assetId, url);
    if (stem !== meta.assetId) assets.set(stem, asset.bitmap, url);
    if (meta.filename && meta.filename !== meta.assetId) assets.set(meta.filename, asset.bitmap, url);
    meta.width = asset.width;
    meta.height = asset.height;
    loadedCount++;
  });
  for (const existingKey of assets.keys()) {
    if ((/^page-\d+(\.png)?$/i.test(existingKey) || /^page:\d+$/i.test(existingKey)) && !validPageKeys.has(existingKey)) {
      assets.remove(existingKey);
    }
  }

  // 确保 RigIR 里声明的 tileArt pngFile 也能被材质键命中。
  for (const tileArt of nextProject.textures.tileArt) {
    if (tileArt.pngFile && assets.has(tileArt.pngFile)) {
      const hit = assets.get(tileArt.pngFile)!;
      assets.set(tileArt.tile, hit.bitmap, hit.url);
    }
  }

  // 单源图层模式须把权威 assetMap（含 left/top/lyid/blobHash）回写到 project.assets，
  // 否则首次 psd_doc_changed 缩框时因缺失 prevBox 跳过 UV 重投影，导致贴图被拉伸。
  if (!nextProject.textures.uvsAddressPages && explicitAssetMap && Object.keys(explicitAssetMap).length > 0) {
    nextProject.assets = Object.values(nextMap).map((meta) => ({
      assetId: meta.assetId,
      filename: meta.filename || `${meta.assetId}.png`,
      ...(typeof meta.lyid === "number" ? { lyid: meta.lyid } : {}),
      ...(meta.blobHash ? { blobHash: meta.blobHash } : {}),
      ...(meta.imageUrl ? { imageUrl: meta.imageUrl } : {}),
      width: meta.width,
      height: meta.height,
      ...(typeof meta.left === "number" ? { left: meta.left } : {}),
      ...(typeof meta.top === "number" ? { top: meta.top } : {}),
    }));
  }

  deps.setAssetMap(nextMap);
  docStore.replaceProject(nextProject, undoLabel);
  viewportApi.frame();
  return loadedCount;
}

/** l2d_auto_rig：调用后端 ir-import 自动生成正交父子变形器与基础参数，并可补充眨眼/口型/物理组。 */
export async function execAutoRig(args: Record<string, unknown>, deps: L2dCommandDeps): Promise<L2dRpcOutput> {
  const preset = args.preset === "minimal" || args.preset === "full" ? args.preset : "default";
  // 替换非空工程前自动落盘检查点备份（fromDecompose 时 bridge.syncPsd 已建备份，不重复保存）。
  if (docStore.get().meshes.length > 0 && args.fromDecompose !== true) {
    await deps.flushSnapshot("自动绑骨重建前备份");
  }
  const importHeaders: Record<string, string> = { "Content-Type": "application/json" };
  if (deps.rpcCallId) importHeaders["x-l2d-rpc-call-id"] = deps.rpcCallId;
  const importBody: Record<string, unknown> = { preset };
  if (args.fromDecompose === true) importBody.fromDecompose = true;
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(deps.projectId)}/import`, {
    method: "POST",
    headers: importHeaders,
    body: JSON.stringify(importBody),
    signal: deps.signal,
  });
  const data = (await res.json()) as ImportFileResponse & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `自动绑骨失败 (HTTP ${res.status})`);
  if (!data.rigIr) throw new Error("自动绑骨结果缺少 RigIR 数据");

  const loaded = await hydrateRigIrPayload(
    data.rigIr,
    data.imagesBaseUrl || deps.imagesBaseUrl,
    data.images ?? [],
    deps,
    `AI: 自动绑骨 (${preset})`,
    data.assetMap,
  );
  if (data.psdRevision) deps.setPsdRevision(data.psdRevision);

  const cur = docStore.get();
  if (args.createBlinkLip === true) {
    for (const p of [
      { id: "ParamEyeLOpen", name: "左眼开闭", min: 0, max: 1, default: 1 },
      { id: "ParamEyeROpen", name: "右眼开闭", min: 0, max: 1, default: 1 },
      { id: "ParamMouthOpenY", name: "口型张开", min: 0, max: 1, default: 0 },
    ]) {
      if (!cur.parameters.some((x) => x.id === p.id)) {
        addParameter({ ...p, blend: false, repeat: false, keys: [p.min, p.max] });
      }
    }
  }
  if (args.createPhysics === true && cur.physics.groups.length === 0) {
    addPhysicsGroup("HairPhysics");
  }

  const final = docStore.get();
  return {
    result: {
      ok: true,
      preset,
      ...(data.psdRevision ? { psdRevision: data.psdRevision } : {}),
      imagesLoaded: loaded,
      parts: final.parts.length,
      deformers: final.deformers.length,
      meshes: final.meshes.length,
      parameterGroups: final.parameterTree.filter((n) => n.kind === "group").length,
      parameters: final.parameters.length,
      physicsGroups: final.physics.groups.length,
      summary: data.summary ?? null,
    },
  };
}

/** l2d_sync_psd：按稳定 lyid 非破坏同步 PSD 图层贴图与边界，严格保留既有变形器与关键形。 */
export async function execSyncPsd(args: Record<string, unknown>, deps: L2dCommandDeps): Promise<L2dRpcOutput> {
  const includeHidden = args.includeHidden !== false;
  const createMeshesForNew = args.createMeshesForNew === true;
  const pruneMissing = args.pruneMissing === true;

  // 已打进 4K 合图的工程默认直接走 UV 保持型热刷；扩边或增层时自动触发无损重排并保留全部绑骨与动画。
  const curProj = docStore.get();
  if (curProj.textures.uvsAddressPages && curProj.textures.pages.length > 0) {
    if (pruneMissing) {
      throw new Error(
        '4K 合图工程暂不支持 pruneMissing 直接删网，请改用 l2d_auto_rig(preset="full") 基于当前 PSD 重建干净骨架或先迁移单源图层',
      );
    }
    if (deps.hotRefreshAtlases) {
    const targetLyids = Array.isArray(args.targetLyids)
      ? args.targetLyids.filter((v): v is number => typeof v === "number" && Number.isInteger(v))
      : undefined;
    const repackIfExpanded = args.repackIfExpanded !== false;
    const refreshed = await deps.hotRefreshAtlases(targetLyids, deps.rpcCallId, {
      repackIfExpanded,
      createMeshesForNew,
      includeHidden,
    });
      return {
        result: {
          ok: true,
          mode: refreshed.repacked ? "atlas_psd_repack" : "atlas_hot_refresh",
          repacked: Boolean(refreshed.repacked),
          revision: refreshed.revision,
          updatedPageIndices: refreshed.updatedPageIndices,
          matchedMeshes: refreshed.matchedMeshes.map((m) => m.meshId),
          unmatchedMeshes: refreshed.unmatchedMeshes,
          ambiguousMeshes: refreshed.ambiguousMeshes,
          skippedMeshes: refreshed.skippedMeshes,
          clippedMeshes: refreshed.clippedMeshes ?? [],
          expandedMeshes: refreshed.expandedMeshes ?? [],
          addedMeshes: refreshed.addedMeshes ?? [],
          addedAssets: refreshed.addedMeshes ?? [],
          updatedAssets: refreshed.matchedMeshes.map((m) => m.meshId),
          missingAssets: refreshed.unmatchedMeshes,
        },
      };
    }
  }

  let manifest = args.manifest as BackendPsdSyncManifest | undefined;
  if (!manifest) {
    const syncHeaders: Record<string, string> = { "Content-Type": "application/json" };
    if (deps.rpcCallId) syncHeaders["x-l2d-rpc-call-id"] = deps.rpcCallId;
    const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(deps.projectId)}/sync-psd`, {
      method: "POST",
      headers: syncHeaders,
      body: JSON.stringify({ includeHidden }),
      signal: deps.signal,
    });
    const data = (await res.json()) as BackendPsdSyncManifest & { error?: string };
    if (!res.ok) throw new Error(data.error ?? `同步 PSD 失败 (HTTP ${res.status})`);
    manifest = data;
  }

  const nextAssetMap = { ...deps.getAssetMap() };
  const coreLayers: PsdLayerEntry[] = [];
  for (const layer of manifest.layers) {
    const filename = `${layer.assetId}.png`;
    const url = layer.imageUrl || `${deps.imagesBaseUrl}/${encodeURIComponent(layer.assetId)}`;
    const asset = await assets.loadUrl(layer.assetId, url);
    assets.set(filename, asset.bitmap, url);
    nextAssetMap[layer.assetId] = {
      assetId: layer.assetId,
      filename,
      lyid: layer.lyid,
      ...(layer.blobHash ? { blobHash: layer.blobHash } : {}),
      ...(layer.imageUrl ? { imageUrl: layer.imageUrl } : {}),
      width: layer.width,
      height: layer.height,
      left: layer.left,
      top: layer.top,
    };
    coreLayers.push({
      lyid: layer.lyid,
      name: layer.name,
      assetId: layer.assetId,
      filename,
      ...(layer.blobHash ? { blobHash: layer.blobHash } : {}),
      ...(layer.imageUrl ? { imageUrl: layer.imageUrl } : {}),
      width: layer.width,
      height: layer.height,
      left: layer.left,
      top: layer.top,
      visible: layer.visible,
      groupPath: layer.groupPath?.join("/"),
    });
  }

  const synced = applyPsdSync(
    docStore.get(),
    {
      sourceId: manifest.revision,
      layers: coreLayers,
    },
    { pruneMissing },
  );

  const approximatedBlends: string[] = [];
  const usesAtlasPages = synced.project.textures.uvsAddressPages && synced.project.textures.pages.length > 0;
  const toCreateAssetIds = [...synced.addedAssets];
  // 空工程（meshes=[]）即使 assets 已预先写入 lyid，也应补齐对应初始网格，防止同步后落入空画布。
  if (createMeshesForNew && synced.project.meshes.length === 0) {
    const seen = new Set(toCreateAssetIds);
    for (const layer of manifest.layers) {
      if (seen.has(layer.assetId)) continue;
      seen.add(layer.assetId);
      toCreateAssetIds.push(layer.assetId);
    }
  }
  if (createMeshesForNew && toCreateAssetIds.length > 0) {
    if (usesAtlasPages) {
      throw new Error(
        "当前工程使用 4K 合图图集（uvsAddressPages=true），不支持 createMeshesForNew 直接写入 [0..1] 全页 UV；请先取消 createMeshesForNew 或重新导入/优化图集",
      );
    }
    // 尚无合图页时切回散图 UV 模式，并同步画布尺寸到 PSD 原始宽高。
    synced.project.textures.uvsAddressPages = false;
    if (
      synced.project.meshes.length === 0 &&
      manifest.canvas &&
      manifest.canvas.width > 0 &&
      manifest.canvas.height > 0
    ) {
      synced.project.canvas = {
        width: manifest.canvas.width,
        height: manifest.canvas.height,
        originX: manifest.canvas.width / 2,
        originY: manifest.canvas.height / 2,
        pixelsPerUnit: null,
      };
    }
    const wasEmpty = synced.project.meshes.length === 0;
    const byAsset = new Map(manifest.layers.map((l, idx) => [l.assetId, { layer: l, idx }]));
    // manifest.layers 为底到顶，面板树要求上层在前，故按原始层序逆序挂载。
    const orderedLayers = toCreateAssetIds
      .map((assetId) => byAsset.get(assetId))
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
      .sort((a, b) => b.idx - a.idx)
      .map((item) => item.layer);
    const assignDescendingOrder = wasEmpty && orderedLayers.length > 1;
    let partSeq = 1;
    const existingPartIds = new Set(synced.project.parts.map((p) => p.id));
    const ensureGroupPart = (groupPath: readonly string[]): Part | null => {
      if (groupPath.length === 0) return null;
      let parentChildren = synced.project.rootChildren;
      let currentPart: Part | null = null;
      for (const rawName of groupPath) {
        const cleanName = rawName.trim();
        if (!cleanName) continue;
        let hit: Part | undefined;
        for (const ref of parentChildren) {
          if (ref.kind !== "part") continue;
          const candidate = synced.project.parts.find((p) => p.id === ref.id && p.name === cleanName);
          if (candidate) {
            hit = candidate;
            break;
          }
        }
        if (!hit) {
          let pid = `Part_psd_${partSeq++}`;
          while (existingPartIds.has(pid)) pid = `Part_psd_${partSeq++}`;
          existingPartIds.add(pid);
          hit = {
            id: pid,
            name: cleanName,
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
          synced.project.parts.push(hit);
          parentChildren.push({ kind: "part", id: pid });
        }
        currentPart = hit;
        parentChildren = hit.children;
      }
      return currentPart;
    };

    let addedNewMesh = false;
    for (let i = 0; i < orderedLayers.length; i++) {
      const layer = orderedLayers[i]!;
      const meshId = `ArtMesh_${layer.lyid}`;
      if (synced.project.meshes.some((m) => m.id === meshId)) continue;
      const x0 = layer.left;
      const y0 = layer.top;
      const x1 = x0 + layer.width;
      const y1 = y0 + layer.height;
      const mappedBlend = mapPsdBlendToCubismBlend(layer.blendMode);
      if (mappedBlend.approximated) {
        approximatedBlends.push(`${layer.name || meshId}: ${layer.blendMode} -> ${mappedBlend.colorBlend}`);
      }
      const total = orderedLayers.length;
      const drawOrder = assignDescendingOrder
        ? total <= 500
          ? 500 + Math.floor((total - 1) / 2) - i
          : Math.round(900 - (i / (total - 1)) * 800)
        : 500;
      synced.project.meshes.push({
        id: meshId,
        name: layer.name,
        parent: null,
        blend: mappedBlend.colorBlend,
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: {
          positions: [x0, y0, x1, y0, x1, y1, x0, y1],
          uvs: [0, 0, 1, 0, 1, 1, 0, 1],
          indices: [0, 1, 2, 0, 2, 3],
        },
        offsets: null,
        channels: {},
        drawOrder,
        opacity: layer.opacity ?? 1,
        multiply: { ...RGB_WHITE },
        screen: { ...RGB_BLACK },
        culling: false,
        visible: layer.visible !== false,
        selectable: true,
        textureSource: layer.assetId,
        page: 0,
        tile: layer.assetId,
        shapes: [],
        userData: "",
      });
      const targetPart = ensureGroupPart(Array.isArray(layer.groupPath) ? layer.groupPath : []);
      if (targetPart) targetPart.children.push({ kind: "mesh", id: meshId });
      else synced.project.rootChildren.push({ kind: "mesh", id: meshId });
      addedNewMesh = true;
    }
    if (addedNewMesh) {
      synced.project.renderRoot = deriveRenderRoot(synced.project);
    }
  }

  if (pruneMissing && synced.missingAssets.length > 0) {
    const liveKeys = new Set<string>();
    for (const a of synced.project.assets) {
      if (a.assetId) liveKeys.add(a.assetId);
      if (a.filename) liveKeys.add(a.filename);
    }
    for (const m of synced.project.meshes) {
      if (m.tile) liveKeys.add(m.tile);
      if (m.textureSource) liveKeys.add(m.textureSource);
    }
    for (const oldKey of Object.keys(nextAssetMap)) {
      const meta = nextAssetMap[oldKey];
      if (!liveKeys.has(oldKey) && (!meta || (!liveKeys.has(meta.assetId) && !liveKeys.has(meta.filename)))) {
        delete nextAssetMap[oldKey];
      }
    }
  }

  deps.setAssetMap(nextAssetMap);
  deps.setPsdRevision(manifest.revision);
  docStore.replaceProject(synced.project, "AI: 同步 PSD 图层");
  viewportApi.frame();

  return {
    result: {
      ...(approximatedBlends.length > 0 ? { approximatedBlends } : {}),
      ...(synced.prunedMeshes.length > 0 ? { prunedMeshes: synced.prunedMeshes } : {}),
      ok: true,
      revision: manifest.revision,
      addedAssets: synced.addedAssets,
      updatedAssets: synced.updatedAssets,
      missingAssets: synced.missingAssets,
    },
  };
}

/** l2d_optimize_atlases：复用浏览器权威 Bridge 调用服务端 MaxRects+90° 旋转无损图集重排并刷新纹理。 */
export async function execOptimizeAtlases(
  args: Record<string, unknown>,
  deps: L2dCommandDeps,
): Promise<L2dRpcOutput> {
  if (!deps.optimizeAtlases) {
    throw new Error("当前宿主未注入 optimizeAtlases 能力");
  }
  const res = await deps.optimizeAtlases({
    ...(typeof args.allowRotate === "boolean" ? { allowRotate: args.allowRotate } : {}),
    ...(typeof args.force === "boolean" ? { force: args.force } : {}),
    ...(typeof args.maxPageSize === "number" && Number.isFinite(args.maxPageSize) ? { maxPageSize: args.maxPageSize } : {}),
    ...(deps.rpcCallId ? { rpcCallId: deps.rpcCallId } : {}),
  });
  return {
    result: {
      ok: true,
      changed: res.changed,
      stats: res.stats,
      ...(res.checkpoint ? { checkpoint: res.checkpoint } : {}),
    },
  };
}

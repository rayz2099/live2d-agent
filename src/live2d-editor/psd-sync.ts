import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PsdDocStore } from "../psd-doc";
import { buildPsdDocBlobUrl } from "../psd-doc/routes";
import type { PsdDocNode } from "../psd-doc/types";
import type { SessionStore } from "../session/store";
import { createEmptyLive2dProject, type Live2dEditorStore } from "./store";
import {
  Live2dEditorError,
  type Live2dAssetEntry,
  type Live2dProjectSnapshot,
  type PsdSyncLayerInput,
  type PsdSyncManifest,
} from "./types";

function sanitizePartName(raw: string, fallback: string): string {
  const clean = raw.replace(/[\\/:*?"<>|]+/g, "-").trim();
  return clean || fallback;
}

/** 确保 PsdDocStore 已初始化；缺失时从 source.psd / input.psd / original.png 兼容导入。 */
async function ensurePsdDocInitialized(
  sessionId: string,
  sessions: SessionStore,
  editorStore: Live2dEditorStore,
): Promise<PsdDocStore> {
  const meta = await editorStore.assertEngine(sessionId);
  const sPaths = sessions.paths(sessionId);
  const ePaths = editorStore.paths(sessionId);
  const psdDoc = new PsdDocStore(sPaths.root);
  if (await psdDoc.exists()) {
    return psdDoc;
  }

  if (await Bun.file(ePaths.sourcePsd).exists()) {
    await psdDoc.initFromPsd(ePaths.sourcePsd);
    return psdDoc;
  }

  if ((meta.inputKind ?? "psd") === "psd") {
    const inputPsdPath = sessions.inputPath(meta);
    if (await Bun.file(inputPsdPath).exists()) {
      await mkdir(ePaths.root, { recursive: true });
      await copyFile(inputPsdPath, ePaths.sourcePsd);
      await psdDoc.initFromPsd(inputPsdPath);
      return psdDoc;
    }
  }

  const origPngPath = join(sPaths.root, "decompose", "original.png");
  if (await Bun.file(origPngPath).exists()) {
    await psdDoc.initFromPng(origPngPath, meta.name);
    return psdDoc;
  }

  throw new Live2dEditorError("当前工程未关联编辑态 PSD 或源 PSD 文件，无法执行 PSD 同步", 404, "PSD_SOURCE_MISSING");
}

/**
 * 从 PsdDocStore.getHead() 零拷贝导出全部叶子图层清单，
 * 直接指向内容寻址 immutable Blob URL，不再复制 PNG 至 live2d-editor/images/。
 */
export async function syncPsdToLive2dEditor(
  sessionId: string,
  sessions: SessionStore,
  editorStore: Live2dEditorStore,
  opts?: { includeHidden?: boolean },
): Promise<PsdSyncManifest> {
  const psdDoc = await ensurePsdDocInitialized(sessionId, sessions, editorStore);
  const head = await psdDoc.getHead();
  const includeHidden = opts?.includeHidden !== false;
  const layers: PsdSyncLayerInput[] = [];

  const walk = (
    nodes: PsdDocNode[],
    groupPath: string[],
    parentHidden: boolean,
    parentOpacity: number,
  ): void => {
    for (const node of nodes) {
      const hidden = parentHidden || node.hidden;
      const opacity = Math.max(0, Math.min(1, parentOpacity * node.opacity));
      if (node.kind === "group") {
        const nextGroup = [...groupPath, sanitizePartName(node.name, "group")];
        walk(node.children, nextGroup, hidden, opacity);
        continue;
      }
      if (!includeHidden && hidden) continue;
      if (node.width < 1 || node.height < 1 || !node.blobHash) continue;

      const assetId = `lyid_${node.lyid}_${node.blobHash.slice(0, 8)}`;
      layers.push({
        lyid: node.lyid,
        name: node.name,
        assetId,
        blobHash: node.blobHash,
        imageUrl: buildPsdDocBlobUrl(sessionId, node.blobHash),
        left: node.left,
        top: node.top,
        width: node.width,
        height: node.height,
        opacity,
        visible: !hidden,
        blendMode: node.blendMode,
        groupPath: [...groupPath],
      });
    }
  };

  walk(head.manifest.nodes, [], false, 1);

  return {
    canvas: {
      width: head.manifest.canvas.width,
      height: head.manifest.canvas.height,
    },
    revision: head.revId,
    layers,
  };
}

/**
 * 离线建项或无浏览器连接时，按稳定 lyid 将 PsdSyncManifest 非破坏合并进工程快照：
 * - 命中既有 lyid 时仅更新 assetMap 与 project.assets 的贴图引用及边界，保留已有变形器、权重与关键形；
 * - 未命中时追加为新资源条目（同时保留原始尺寸与左上角偏移供前端建网格或自动绑定使用）。
 */
export function applyPsdManifestOffline(
  existing: Live2dProjectSnapshot | null,
  manifest: PsdSyncManifest,
): Live2dProjectSnapshot {
  const project = existing
    ? structuredClone(existing.project)
    : createEmptyLive2dProject(manifest.canvas.width, manifest.canvas.height);
  const assetMap: Record<string, Live2dAssetEntry> = existing ? { ...existing.assetMap } : {};
  const assetsList: Live2dAssetEntry[] = Array.isArray(project.assets)
    ? structuredClone(project.assets as Live2dAssetEntry[])
    : [];

  const byLyid = new Map<number, string>();
  for (const [assetKey, entry] of Object.entries(assetMap)) {
    if (typeof entry.lyid === "number") {
      byLyid.set(entry.lyid, assetKey);
    }
  }
  const usedNames = new Set<string>(Object.keys(assetMap));

  // 同步更新 canvas 尺寸（仅空工程或尚未有 mesh 时），避免篡改已建模角色的坐标基准。
  const hasMeshes = Array.isArray(project.meshes) && project.meshes.length > 0;
  if (!existing || !hasMeshes) {
    const cw = manifest.canvas.width;
    const ch = manifest.canvas.height;
    project.canvas = {
      width: cw,
      height: ch,
      originX: cw / 2,
      originY: ch / 2,
      pixelsPerUnit: null,
    };
  }

  for (const layer of manifest.layers) {
    const safeName = sanitizePartName(layer.name, `layer_${layer.lyid}`);
    const fullName = layer.groupPath && layer.groupPath.length > 0
      ? `${layer.groupPath.join("/")}/${safeName}`
      : safeName;
    const nextEntry: Live2dAssetEntry = {
      assetId: layer.assetId,
      filename: `${layer.assetId}.png`,
      lyid: layer.lyid,
      ...(layer.blobHash ? { blobHash: layer.blobHash } : {}),
      ...(layer.imageUrl ? { imageUrl: layer.imageUrl } : {}),
      width: layer.width,
      height: layer.height,
      left: layer.left,
      top: layer.top,
    };

    const matchedKey = byLyid.get(layer.lyid);
    if (matchedKey) {
      assetMap[matchedKey] = nextEntry;
      const idx = assetsList.findIndex((a) => a.lyid === layer.lyid);
      if (idx >= 0) {
        assetsList[idx] = nextEntry;
      } else {
        assetsList.push(nextEntry);
      }
      continue;
    }

    let uniqueName = fullName;
    let suffix = 2;
    while (usedNames.has(uniqueName)) {
      uniqueName = `${fullName}_${suffix++}`;
    }
    usedNames.add(uniqueName);
    assetMap[uniqueName] = nextEntry;
    assetsList.push(nextEntry);
  }

  project.assets = assetsList;

  return {
    format: "live2d-editor",
    version: 1,
    runtimeTarget: existing?.runtimeTarget ?? "Cubism53",
    project,
    assetMap,
    psdRevision: manifest.revision,
    updatedAt: new Date().toISOString(),
  };
}

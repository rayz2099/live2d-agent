import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { uid, uniqueName } from "../../packages/bone2d/src/core/ids";
import { layerCenter, blendOf } from "../../packages/bone2d/src/core/import/psd";
import { emptyProject, newSlot, type Project, type RegionAttachment } from "../../packages/bone2d/src/core/model";
import { matchAlternateLayers } from "../../packages/bone2d/src/core/projectSnapshot";
import { PsdDocStore } from "../psd-doc";
import { buildPsdDocBlobUrl } from "../psd-doc/routes";
import type { PsdDocNode } from "../psd-doc/types";
import type { SessionStore } from "../session/store";
import type { SpineEditorStore } from "./store";
import {
  SpineEditorError,
  type ExternalProjectSnapshot,
  type PsdSyncLayerInput,
  type PsdSyncManifest,
  type SpineEditorAssetEntry,
} from "./types";

function sanitizePartName(raw: string, fallback: string): string {
  const clean = raw.replace(/[\\/:*?"<>|]+/g, "-").trim();
  return clean || fallback;
}

/** 确保 PsdDocStore 已初始化；若缺失则从工程关联的 source.psd / input.psd / original.png 兼容导入。 */
async function ensurePsdDocInitialized(
  sessionId: string,
  sessions: SessionStore,
  editorStore: SpineEditorStore,
): Promise<PsdDocStore> {
  const meta = await editorStore.assertEngine(sessionId);
  const sPaths = sessions.paths(sessionId);
  const ePaths = editorStore.paths(sessionId);
  const psdDoc = new PsdDocStore(sPaths.root);
  if (await psdDoc.exists()) {
    return psdDoc;
  }

  const sourcePsdFile = Bun.file(ePaths.sourcePsd);
  if (await sourcePsdFile.exists()) {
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

  throw new SpineEditorError("当前工程未关联编辑态 PSD 或源 PSD 文件，无法执行 PSD 同步", 404, "PSD_SOURCE_MISSING");
}

/**
 * 从 PsdDocStore.getHead() 零拷贝导出全部叶子图层清单，
 * 直接指向内容寻址 immutable Blob URL，不再复制 PNG 至 spine-editor/images/。
 */
export async function syncPsdToEditor(
  sessionId: string,
  sessions: SessionStore,
  editorStore: SpineEditorStore,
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
        walk(node.children, [...groupPath, sanitizePartName(node.name, "group")], hidden, opacity);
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
 * 服务端建项或离线发布时，将 PsdSyncManifest 写入初始或已存在的骨骼工程快照：
 * 优先按稳定 lyid 原地更新已有贴图与区域偏移，未绑定新图层入资源表，不破坏既有骨骼与动作。
 */
export function applyManifestToSnapshotOffline(
  existing: ExternalProjectSnapshot | null,
  projectName: string,
  manifest: PsdSyncManifest,
): ExternalProjectSnapshot {
  const project: Project = existing ? structuredClone(existing.project) : emptyProject(projectName);
  const assetMap: Record<string, SpineEditorAssetEntry> = existing ? { ...existing.assetMap } : {};
  const isInitial = !existing || project.images.length === 0;
  const rootBone = project.skeleton.bones[0];
  const defaultSkin = project.skeleton.skins[0];
  const byLyid = new Map<number, string>();
  for (const [assetKey, entry] of Object.entries(assetMap)) {
    if (typeof entry.lyid === "number") {
      byLyid.set(entry.lyid, assetKey);
    }
  }
  const usedNames = new Set(project.images.map((i) => i.name));
  const visibleLayers = manifest.layers.filter((l) => l.visible !== false);
  const hiddenLayers = manifest.layers.filter((l) => l.visible === false);
  const altMatch = matchAlternateLayers(visibleLayers, hiddenLayers);
  const pendingAltMeta = new Map<PsdSyncLayerInput, { uniqueImageName: string; cx: number; cy: number; layer: PsdSyncLayerInput }>();
  const slotByVisible = new Map<PsdSyncLayerInput, { slotId: string; takenAttNames: Set<string> }>();

  for (const layer of manifest.layers) {
    const [cx, cy] = layerCenter(manifest.canvas, layer);
    const fullName =
      layer.groupPath && layer.groupPath.length > 0
        ? `${layer.groupPath.join("/")}/${sanitizePartName(layer.name, `layer_${layer.lyid}`)}`
        : sanitizePartName(layer.name, `layer_${layer.lyid}`);

    const matchedKey = byLyid.get(layer.lyid);
    if (matchedKey) {
      const ref = project.images.find((r) => r.name === matchedKey || r.id === matchedKey);
      const prevEntry = assetMap[matchedKey];
      if (ref) {
        const prevCx = ref.psd?.[0] ?? cx;
        const prevCy = ref.psd?.[1] ?? cy;
        const dx = cx - prevCx;
        const dy = cy - prevCy;
        const oldW = ref.width;
        const oldH = ref.height;
        ref.width = layer.width;
        ref.height = layer.height;
        ref.psd = [cx, cy];
        ref.rev = (ref.rev ?? 0) + 1;

        for (const skin of project.skeleton.skins) {
          for (const slotAtts of Object.values(skin.attachments)) {
            for (const att of Object.values(slotAtts)) {
              if (att.type === "region" && att.path === ref.name) {
                const sx = oldW > 0 ? layer.width / oldW : 1;
                const sy = oldH > 0 ? layer.height / oldH : 1;
                att.x += dx;
                att.y += dy;
                att.width *= sx;
                att.height *= sy;
              } else if (att.type === "mesh" && att.path === ref.name && prevEntry) {
                const prevLeft = prevEntry.left ?? layer.left;
                const prevTop = prevEntry.top ?? layer.top;
                const nextUvs: number[] = [];
                for (let i = 0; i + 1 < att.uvs.length; i += 2) {
                  const px = prevLeft + att.uvs[i]! * oldW;
                  const py = prevTop + att.uvs[i + 1]! * oldH;
                  nextUvs.push(
                    Math.max(0, Math.min(1, (px - layer.left) / layer.width)),
                    Math.max(0, Math.min(1, (py - layer.top) / layer.height)),
                  );
                }
                att.uvs = nextUvs;
                att.width = layer.width;
                att.height = layer.height;
              }
            }
          }
        }
      }
      assetMap[matchedKey] = {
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
      continue;
    }

    let uniqueName = fullName;
    let suffix = 2;
    while (usedNames.has(uniqueName)) {
      uniqueName = `${fullName}_${suffix++}`;
    }
    usedNames.add(uniqueName);

    const imageId = uid();
    project.images.push({
      id: imageId,
      name: uniqueName,
      width: layer.width,
      height: layer.height,
      psd: [cx, cy],
    });
    assetMap[uniqueName] = {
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

    if (isInitial && rootBone && defaultSkin) {
      if (layer.visible !== false) {
        const slot = newSlot({
          name: uniqueName,
          bone: rootBone.id,
          attachment: uniqueName,
          color: [1, 1, 1, layer.opacity ?? 1],
          blend: blendOf(layer.blendMode),
        });
        project.skeleton.slots.push(slot);
        const attachment: RegionAttachment = {
          type: "region",
          name: uniqueName,
          path: uniqueName,
          x: cx,
          y: cy,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          width: layer.width,
          height: layer.height,
          color: [1, 1, 1, 1],
        };
        defaultSkin.attachments[slot.id] = { [uniqueName]: attachment };
        slotByVisible.set(layer, { slotId: slot.id, takenAttNames: new Set([uniqueName]) });
      } else {
        pendingAltMeta.set(layer, { uniqueImageName: uniqueName, cx, cy, layer });
      }
    }
  }

  if (isInitial && defaultSkin) {
    for (const [owner, alts] of altMatch.entries()) {
      const info = slotByVisible.get(owner);
      if (!info) continue;
      const bag = (defaultSkin.attachments[info.slotId] ??= {});
      for (const alt of alts) {
        const meta = pendingAltMeta.get(alt.layer);
        if (!meta) continue;
        const altName = uniqueName(alt.attachmentName || meta.uniqueImageName, info.takenAttNames);
        info.takenAttNames.add(altName);
        bag[altName] = {
          type: "region",
          name: altName,
          path: meta.uniqueImageName,
          x: meta.cx,
          y: meta.cy,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          width: meta.layer.width,
          height: meta.layer.height,
          color: [1, 1, 1, meta.layer.opacity ?? 1],
        };
      }
    }
  }

  return {
    format: "spine-editor",
    version: 1,
    spineTarget: "4.2",
    project,
    assetMap,
    psdRevision: manifest.revision,
    updatedAt: new Date().toISOString(),
  };
}

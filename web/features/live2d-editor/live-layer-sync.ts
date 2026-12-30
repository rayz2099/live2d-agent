import {
  reconcileSourceLayersInPlace,
  type ReconcileSourceLayersResult,
  type SourceLayerEntry,
  type SourceLayerManifest,
} from "../../../packages/live2d-editor/src/core/psdSync";
import { viewportApi } from "../../../packages/live2d-editor/src/editor/viewport/Viewport";
import { assets } from "../../../packages/live2d-editor/src/store/assets";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import type { Live2dAssetMapEntry } from "./types";

export interface PsdDocChangedEventPayload {
  type: "psd_doc_changed";
  revId: string;
  prevRevId: string | null;
  summary: string;
  canvas: { width: number; height: number };
  changedLyids: number[];
  addedLyids: number[];
  removedLyids: number[];
  layers: SourceLayerEntry[];
}

export interface LiveLayerSyncContext {
  projectId: string;
  getAssetMap: () => Record<string, Live2dAssetMapEntry>;
  setAssetMap: (next: Record<string, Live2dAssetMapEntry>) => void;
  setPsdRevision: (rev: string) => void;
  hasLease: () => boolean;
  scheduleSave: () => void;
  onNotice?: (result: ReconcileSourceLayersResult, revId: string) => void;
}

export interface PsdDocChangedNotice {
  text: string;
  kind: "info";
  nextProtectedSig: string | null;
}

/**
 * 过滤并格式化 psd_doc_changed 提示文案：
 * 仅在当前事件真实删除图层（removedLyids 非空）且与受保护网格匹配时才提示一次，
 * 避免独显（Solo）/显隐/不透明度等操作因历史孤立网格反复弹出整屏长横幅导致视口跳动。
 */
export function formatPsdDocChangedNotice(
  ev: PsdDocChangedEventPayload,
  notice: Pick<ReconcileSourceLayersResult, "protectedRemovedMeshes" | "expandedBeyondMesh"> | null | undefined,
  lastProtectedSig: string | null,
): PsdDocChangedNotice | null {
  if (notice?.protectedRemovedMeshes.length) {
    const removedSet = new Set(ev.removedLyids);
    const newlyProtected =
      removedSet.size > 0
        ? notice.protectedRemovedMeshes.filter((m) => removedSet.has(m.lyid))
        : [];
    if (newlyProtected.length > 0) {
      const sig = newlyProtected
        .map((m) => m.meshId)
        .sort()
        .join(",");
      if (sig !== lastProtectedSig) {
        const head = newlyProtected
          .slice(0, 4)
          .map((m) => m.name)
          .join("、");
        const suffix = newlyProtected.length > 4 ? ` 等 ${newlyProtected.length} 个` : "";
        return {
          text: `图层已删除但网格已绑骨，已保留占位：${head}${suffix}`,
          kind: "info",
          nextProtectedSig: sig,
        };
      }
    }
    return null;
  }

  if (notice?.expandedBeyondMesh.length && (ev.changedLyids.length > 0 || ev.addedLyids.length > 0)) {
    return {
      text: `检测到 ${notice.expandedBeyondMesh.length} 个图层大幅扩边超出网格，建议按需重建网格`,
      kind: "info",
      nextProtectedSig: lastProtectedSig,
    };
  }

  return null;
}

/** 构造统一的内容寻址图层 PNG URL（与服务端 buildPsdDocBlobUrl 对齐）。 */
export function resolveSourceBlobUrl(projectId: string, entry: { imageUrl?: string; blobHash?: string }): string | null {
  if (entry.imageUrl && entry.imageUrl.trim()) return entry.imageUrl.trim();
  if (entry.blobHash && /^[a-f0-9]{64}$/i.test(entry.blobHash)) {
    return `/api/sessions/${encodeURIComponent(projectId)}/psd-doc/blobs/${entry.blobHash.toLowerCase()}.png`;
  }
  return null;
}

/**
 * 响应 psd_doc_changed 实现两阶段原子热更新（零闪烁、不污染 Undo 栈）：
 * 1) 并发预解码 changedLyids / addedLyids 对应的不可变 blobHash PNG；
 * 2) 单次 syncExternal 原子切换 mesh.tile、画布锚定 UV、显隐与新增/安全删除；
 * 3) 释放不再使用的旧 ImageBitmap，触发视口重绘与防抖持久化。
 */
export async function applyLivePsdDocChanged(
  ev: PsdDocChangedEventPayload,
  ctx: LiveLayerSyncContext,
): Promise<ReconcileSourceLayersResult | null> {
  const curProject = docStore.get();
  // 旧 4K 图集工程暂不直接改单层 UV/tile，等待迁移或显式热刷。
  if (curProject.textures.uvsAddressPages && curProject.textures.pages.length > 0) {
    return null;
  }

  const dirtyLyids = new Set<number>([...ev.changedLyids, ...ev.addedLyids]);
  const toPreload = ev.layers.filter((l) => dirtyLyids.has(l.lyid));
  await Promise.all(
    toPreload.map(async (layer) => {
      const tileKey = layer.assetId ?? `lyid_${layer.lyid}_${layer.blobHash.slice(0, 8)}`;
      const url = resolveSourceBlobUrl(ctx.projectId, layer);
      if (!url || assets.has(tileKey)) return;
      try {
        await assets.loadUrl(tileKey, url);
      } catch {
        // 单张预拉取失败时不阻塞其余图层，交由后续重试或用户可见报错。
      }
    }),
  );

  const manifest: SourceLayerManifest = {
    revision: ev.revId,
    canvas: ev.canvas,
    layers: ev.layers,
  };

  let result: ReconcileSourceLayersResult | null = null;
  docStore.syncExternal((draft) => {
    result = reconcileSourceLayersInPlace(draft, manifest);
  }, ctx.hasLease());

  const finalResult = result as ReconcileSourceLayersResult | null;
  if (!finalResult) return null;

  // 同步更新桥层 assetMap 并回收已被替换的旧贴图位图。
  const nextAssetMap: Record<string, Live2dAssetMapEntry> = {};
  const liveTileKeys = new Set<string>();
  for (const layer of ev.layers) {
    const assetId = layer.assetId ?? `lyid_${layer.lyid}_${layer.blobHash.slice(0, 8)}`;
    liveTileKeys.add(assetId);
    nextAssetMap[assetId] = {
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
  }
  for (const oldKey of finalResult.replacedTileKeys) {
    if (!liveTileKeys.has(oldKey)) assets.remove(oldKey);
  }
  ctx.setAssetMap(nextAssetMap);
  ctx.setPsdRevision(ev.revId);

  if (finalResult.changed) {
    viewportApi.invalidate();
    if (ctx.hasLease()) ctx.scheduleSave();
    ctx.onNotice?.(finalResult, ev.revId);
  }
  return finalResult;
}

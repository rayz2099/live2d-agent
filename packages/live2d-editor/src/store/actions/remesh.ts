/**
 * 浏览器侧共享自动重布点动作（供检查器 UI 与 AI `l2d_mesh_ops` 共用同一份 undo 原子管线）。
 */

import {
  remeshProjectBatch,
  type BatchRemeshResult,
  type MeshCropReader,
  type RemeshOptions,
} from '../../core/meshRemesh';
import type { ArtMesh } from '../../core/model';
import { assets, type Live2dImageAsset } from '../assets';
import { docStore } from '../doc';

/**
 * 解析 ArtMesh 对应的浏览器贴图资产：
 * 图集工程优先匹配 `page-${mesh.page}`，避免 `mesh.tile` 指向逻辑槽位名（如 `Tile93`）时 miss。
 */
export function resolveMeshAsset(mesh: ArtMesh): Live2dImageAsset | null {
  const candidates: string[] = [];
  if (mesh.page >= 0) {
    candidates.push(`page-${mesh.page}`, `page:${mesh.page}`);
  }
  if (mesh.textureSource) {
    candidates.push(mesh.textureSource, `${mesh.textureSource}.png`);
  }
  if (mesh.tile) {
    candidates.push(mesh.tile, `${mesh.tile}.png`);
  }
  candidates.push(mesh.id, `${mesh.id}.png`);
  for (const key of candidates) {
    const hit = assets.get(key);
    if (hit) return hit;
  }
  return null;
}

/** 创建仅读取目标 UV 子矩形像素的浏览器读图器，避免每网格复制整张 4K 图集。 */
export function createBrowserMeshCropReader(): MeshCropReader {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('无法创建 2D 上下文读取贴图 Alpha');

  return {
    getTextureSize(mesh) {
      const asset = resolveMeshAsset(mesh);
      if (!asset) return null;
      return [asset.width, asset.height];
    },
    readCrop(mesh, cropX, cropY, cropW, cropH) {
      const asset = resolveMeshAsset(mesh);
      if (!asset) return null;
      canvas.width = cropW;
      canvas.height = cropH;
      ctx.clearRect(0, 0, cropW, cropH);
      ctx.drawImage(asset.bitmap, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
      const imgData = ctx.getImageData(0, 0, cropW, cropH);
      return {
        rgba: imgData.data,
        cropX,
        cropY,
        cropW,
        cropH,
        texW: asset.width,
        texH: asset.height,
      };
    },
  };
}

/**
 * 对单个或多个（或全部）ArtMesh 执行单步可撤销的 SDF+CDT 原地无损重布点。
 */
export function autoRemeshMeshes(
  meshIds: string[] | 'all',
  opts: RemeshOptions = {},
): BatchRemeshResult {
  const reader = createBrowserMeshCropReader();
  let output: BatchRemeshResult | null = null;
  const label =
    meshIds === 'all'
      ? '全模型智能重布点'
      : meshIds.length === 1
        ? '自动重布点网格'
        : `批量重布点 ${meshIds.length} 个网格`;

  docStore.update(label, (draft) => {
    output = remeshProjectBatch(draft, reader, {
      ...opts,
      preserveKeyforms: opts.preserveKeyforms !== false,
      ...(meshIds === 'all' ? {} : { meshIds }),
    });
  });

  if (!output) {
    throw new Error('自动重布点未产生结果');
  }
  const finalOut = output as BatchRemeshResult;
  if (meshIds !== 'all' && meshIds.length === 1 && finalOut.results.length === 0) {
    const reason = finalOut.skipped[0]?.reason ?? '未知错误';
    throw new Error(`网格 ${meshIds[0]} 自动重布点失败：${reason}`);
  }
  return finalOut;
}

/**
 * 存量 4K 合图工程无损迁回 psd-doc 单源图层模式（uvsAddressPages=false）。
 *
 * 100% 保留既有变形器、参数、关键形、BlendShape、物理与动作曲线：
 * - 未指定 remeshMeshIds 的网格按静止态世界坐标重投影单层 UV，零几何重建；
 * - 显式指定 remeshMeshIds 的网格（如大幅扩边的翅膀）在父空间重新生成贴合轮廓的新网格。
 */
import { evaluateProject, worldToParentLocal } from "../../packages/live2d-editor/src/core/eval";
import { generateMeshFromAlpha } from "../../packages/live2d-editor/src/core/meshGen";
import type { Live2dProject } from "../../packages/live2d-editor/src/core/model";
import { flattenPsdDocLayers, type PsdDocFlatLayer, type PsdDocStore } from "../psd-doc";
import { buildPsdDocBlobUrl } from "../psd-doc/routes";
import { resolveMeshExplicitLyid } from "./atlas-hot-refresh";
import { Live2dEditorError, type Live2dAssetEntry } from "./types";

export interface MigrateToSourceLayersOptions {
  sessionId?: string;
  /** 显式需要按最新图层像素重建几何的 meshId 列表（如大幅扩边的双翼或主体）。 */
  remeshMeshIds?: string[];
  /** 重建网格时预留的透明外扩缓冲像素（默认 16px，吸收 Level 2 小幅补底）。 */
  outerMargin?: number;
}

export interface MigrateToSourceLayersResult {
  revision: string;
  project: Live2dProject;
  assetMap: Record<string, Live2dAssetEntry>;
  migratedMeshes: Array<{ meshId: string; name: string; lyid: number; remeshed: boolean }>;
  needsShapeRebuildMeshes: string[];
}

function makeTileAssetId(lyid: number, blobHash: string): string {
  return `lyid_${lyid}_${blobHash.slice(0, 8)}`;
}

/**
 * 将已绑定 4K 合图的 Live2dProject 无损切换为直连 psd-doc 单源图层模式。
 * 若存在无法匹配到任何 psd-doc 图层的网格，显式抛错绝不静默丢弃。
 */
export async function migrateProjectToSourceLayers(
  project: Live2dProject,
  assetMap: Record<string, Live2dAssetEntry>,
  psdDoc: PsdDocStore,
  opts: MigrateToSourceLayersOptions = {},
): Promise<MigrateToSourceLayersResult> {
  if (!(await psdDoc.exists())) {
    throw new Live2dEditorError("当前工程尚未初始化 psd-doc 图层文档，无法迁回单源模式", 404, "PSD_SOURCE_MISSING");
  }

  const head = await psdDoc.getHead();
  const flatLayers = flattenPsdDocLayers(head.manifest, { includeHidden: true });
  const layerByLyid = new Map<number, PsdDocFlatLayer>(flatLayers.map((l) => [l.lyid, l]));
  const layersByName = new Map<string, PsdDocFlatLayer[]>();
  for (const layer of flatLayers) {
    const key = layer.name.trim();
    if (!key) continue;
    const list = layersByName.get(key) ?? [];
    list.push(layer);
    layersByName.set(key, list);
  }
  const meshesByName = new Map<string, number>();
  for (const m of project.meshes) {
    const key = m.name.trim();
    if (key) meshesByName.set(key, (meshesByName.get(key) ?? 0) + 1);
  }

  const nextProject: Live2dProject = structuredClone(project);
  const restParams: Record<string, number> = {};
  for (const param of nextProject.parameters) restParams[param.id] = param.default;
  const scene = evaluateProject(nextProject, restParams, { bypassCache: true });

  const remeshSet = new Set(opts.remeshMeshIds ?? []);
  const outerMargin = Math.max(0, Math.round(opts.outerMargin ?? 16));
  const unmatched: string[] = [];
  const meshToLayer = new Map<string, PsdDocFlatLayer>();

  for (const mesh of nextProject.meshes) {
    const explicit = resolveMeshExplicitLyid(mesh, nextProject, assetMap);
    let matched: PsdDocFlatLayer | undefined;
    if (explicit !== null) {
      matched = layerByLyid.get(explicit);
    }
    if (!matched) {
      const name = mesh.name.trim();
      const nameHits = name ? layersByName.get(name) ?? [] : [];
      if (nameHits.length === 1 && (meshesByName.get(name) ?? 0) === 1) {
        matched = nameHits[0];
      }
    }
    if (!matched) {
      unmatched.push(`${mesh.id}(${mesh.name})`);
      continue;
    }
    meshToLayer.set(mesh.id, matched);
  }

  if (unmatched.length > 0) {
    throw new Live2dEditorError(
      `存在无法匹配到 psd-doc 图层的网格，已拒绝静默丢弃：${unmatched.join(", ")}`,
      409,
      "UNMATCHED_MESHES_FOR_MIGRATION",
    );
  }

  const nextAssetMap: Record<string, Live2dAssetEntry> = {};
  const nextAssets: Live2dAssetEntry[] = [];
  for (const layer of flatLayers) {
    const assetId = makeTileAssetId(layer.lyid, layer.blobHash);
    const entry: Live2dAssetEntry = {
      assetId,
      filename: `${assetId}.png`,
      lyid: layer.lyid,
      blobHash: layer.blobHash,
      ...(opts.sessionId ? { imageUrl: buildPsdDocBlobUrl(opts.sessionId, layer.blobHash) } : {}),
      width: layer.width,
      height: layer.height,
      left: layer.left,
      top: layer.top,
    };
    nextAssetMap[assetId] = entry;
    nextAssets.push(entry);
  }

  const migratedMeshes: MigrateToSourceLayersResult["migratedMeshes"] = [];
  const needsShapeRebuildMeshes: string[] = [];

  for (const mesh of nextProject.meshes) {
    const layer = meshToLayer.get(mesh.id)!;
    const assetId = makeTileAssetId(layer.lyid, layer.blobHash);
    const shouldRemesh = remeshSet.has(mesh.id);

    if (shouldRemesh) {
      const rgba = await psdDoc.blobs.getRgba(layer.blobHash);
      const geom = generateMeshFromAlpha(rgba.data, rgba.width, rgba.height, {
        offsetX: layer.left,
        offsetY: layer.top,
        outerMargin,
        // 保持外扩顶点 UV 在原图层坐标空间（允许超出 [0,1]，由着色器越界透明保护）。
        clampToBounds: false,
      });
      if (mesh.parent) {
        const localPos = new Array<number>(geom.positions.length);
        for (let i = 0; i + 1 < geom.positions.length; i += 2) {
          const [lx, ly] = worldToParentLocal(
            nextProject,
            scene,
            mesh.parent,
            geom.positions[i]!,
            geom.positions[i + 1]!,
          );
          localPos[i] = lx;
          localPos[i + 1] = ly;
        }
        geom.positions = localPos;
      }
      const hadShapes = Boolean(
        (mesh.offsets && mesh.offsets.cells.length > 0) || (mesh.shapes && mesh.shapes.length > 0),
      );
      mesh.geometry = geom;
      mesh.offsets = null;
      mesh.shapes = [];
      if (hadShapes) needsShapeRebuildMeshes.push(mesh.id);
    } else if (mesh.geometry) {
      const evalMesh = scene.meshes[mesh.id];
      if (!evalMesh) {
        throw new Live2dEditorError(`无法求值网格 ${mesh.id} 的静止态世界坐标`, 500, "MESH_EVAL_MISSING");
      }
      const invW = layer.width > 0 ? 1 / layer.width : 0;
      const invH = layer.height > 0 ? 1 / layer.height : 0;
      const n = Math.min(Math.floor(evalMesh.positions.length / 2), Math.floor(mesh.geometry.uvs.length / 2));
      const nextUvs = [...mesh.geometry.uvs];
      for (let i = 0; i < n; i++) {
        nextUvs[i * 2] = (evalMesh.positions[i * 2]! - layer.left) * invW;
        nextUvs[i * 2 + 1] = (evalMesh.positions[i * 2 + 1]! - layer.top) * invH;
      }
      mesh.geometry.uvs = nextUvs;
    }

    mesh.page = -1;
    mesh.tile = assetId;
    mesh.textureSource = null;
    mesh.visible = layer.visible;
    mesh.userData = `psdLyid:${layer.lyid}`;
    migratedMeshes.push({ meshId: mesh.id, name: mesh.name, lyid: layer.lyid, remeshed: shouldRemesh });
  }

  nextProject.textures.uvsAddressPages = false;
  nextProject.textures.pages = [];
  nextProject.textures.tilePages = [];
  nextProject.textures.bindings = {};
  nextProject.authoring.rendersFromSourceLayers = true;
  nextProject.assets = nextAssets;

  return {
    revision: head.revId,
    project: nextProject,
    assetMap: nextAssetMap,
    migratedMeshes,
    needsShapeRebuildMeshes,
  };
}

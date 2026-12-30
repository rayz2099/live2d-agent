/**
 * 浏览器侧 A/B 检查点对比三联图 与 确定性多参数压力测试网格捕获封装。
 *
 * 从 render-capture.ts 拆出以保持单文件 <= 1000 行；与 render-capture.ts 复用 encodeCanvasImage。
 */

import type { Live2dProject } from "../../../packages/live2d-editor/src/core/model";
import { rigIrToProject, type RigIrJson } from "../../../packages/live2d-editor/src/core/rigIr";
import {
  captureAbComparisonSheet,
  captureStressPoseGrid,
  type StressMode,
} from "../../../packages/live2d-editor/src/render/compareCapture";
import {
  captureMotionStoryboard,
  type StoryboardOptions,
} from "../../../packages/live2d-editor/src/render/motionStoryboard";
import {
  captureTrackingPreviewGrid,
  type CaptureTrackingGridOptions,
} from "../../../packages/live2d-editor/src/render/trackingCapture";
import { assets } from "../../../packages/live2d-editor/src/store/assets";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { fetchL2dCheckpoint, fetchL2dCheckpoints } from "./bridge-api";
import { encodeCanvasImage } from "./render-capture";

function hydrateSnapshotProject(rawProject: unknown, fallback: Live2dProject): Live2dProject {
  if (rawProject && typeof rawProject === "object" && (rawProject as { format?: string }).format === "psd2live-rig-ir") {
    return rigIrToProject(rawProject as RigIrJson, { existing: fallback });
  }
  return structuredClone(rawProject as Live2dProject);
}

/** 校验旧检查点与当前工程的纹理页及资产元数据兼容性，严禁跨快照静默套用错位纹理。 */
export function assertCheckpointTexturesCompatible(
  beforeProject: Live2dProject,
  afterProject: Live2dProject,
  target?: string,
  cache: { has(key: string): boolean } = assets,
): void {
  const beforeMeshes = target
    ? beforeProject.meshes.filter((m) => m.id === target || m.name === target)
    : beforeProject.meshes.filter((m) => m.visible);
  const afterPages = afterProject.textures.pages;
  const beforePages = beforeProject.textures.pages;
  const afterAssetsById = new Map(afterProject.assets.map((a) => [a.assetId, a]));
  const beforeAssetsById = new Map(beforeProject.assets.map((a) => [a.assetId, a]));

  const checkedPages = new Set<number>();
  const checkedSources = new Set<string>();
  for (const m of beforeMeshes) {
    if (!m.visible) continue;
    if (m.textureSource && !checkedSources.has(m.textureSource)) {
      checkedSources.add(m.textureSource);
      const ba = beforeAssetsById.get(m.textureSource);
      const aa = afterAssetsById.get(m.textureSource);
      if (ba && aa && (ba.filename !== aa.filename || ba.width !== aa.width || ba.height !== aa.height)) {
        throw new Error(
          `CHECKPOINT_TEXTURE_MISMATCH: 纹理资产 "${m.textureSource}" 已变更（旧 ${ba.filename} ${ba.width}x${ba.height} vs 新 ${aa.filename} ${aa.width}x${aa.height}）`,
        );
      }
      if (!cache.has(m.textureSource) && !(ba && cache.has(ba.filename))) {
        throw new Error(`CHECKPOINT_TEXTURE_MISMATCH: 当前 AssetCache 缺失旧检查点纹理 "${m.textureSource}"`);
      }
    }
    if (m.page >= 0 && !checkedPages.has(m.page)) {
      checkedPages.add(m.page);
      const bp = beforePages[m.page];
      const ap = afterPages[m.page];
      if (bp && (!ap || bp.width !== ap.width || bp.height !== ap.height || (bp.pngFile ?? null) !== (ap.pngFile ?? null))) {
        throw new Error(
          `CHECKPOINT_TEXTURE_MISMATCH: 图集页 page-${m.page} 在检查点与当前工程间不一致（旧 ${bp.width}x${bp.height}/${bp.pngFile ?? ""} vs 新 ${ap ? `${ap.width}x${ap.height}/${ap.pngFile ?? ""}` : "缺失"}）`,
        );
      }
    }
  }
}

/** 渲染检查点或撤销步数的 Old | New | Diff 三联对比图并返回定量指标。 */
export async function captureAbComparisonBase64(
  projectId: string,
  opts: {
    compareCheckpoint?: string;
    compareUndoSteps?: number;
    target?: string;
    roi?: { x: number; y: number; width: number; height: number };
    padding?: number;
    clipId?: string;
    time?: number;
    params?: Record<string, number>;
    width?: number;
    height?: number;
    background?: "dark" | "light";
    showMeshOverlay?: boolean;
    showDeformerOverlay?: boolean;
  },
) {
  const hasCp = typeof opts.compareCheckpoint === "string" && opts.compareCheckpoint.trim().length > 0;
  const hasUndo = opts.compareUndoSteps !== undefined;
  if (hasCp && hasUndo) {
    throw new Error("l2d_render_region 中 compareCheckpoint 与 compareUndoSteps 互斥，请仅指定其中一项");
  }

  const afterProject = docStore.get();
  let beforeProject: Live2dProject;
  let comparedAgainst: string;

  if (hasCp) {
    const requested = opts.compareCheckpoint!.trim();
    let revId = requested;
    if (requested === "latest") {
      const list = await fetchL2dCheckpoints(projectId);
      if (list.length === 0) throw new Error("当前工程尚无已保存检查点，无法执行 compareCheckpoint=\"latest\"");
      revId = list[0]!.revId;
    }
    const snap = await fetchL2dCheckpoint(projectId, revId);
    beforeProject = hydrateSnapshotProject(snap.project, afterProject);
    comparedAgainst = `checkpoint:${revId}`;
  } else if (hasUndo) {
    const steps = opts.compareUndoSteps!;
    if (!Number.isInteger(steps) || steps < 1) {
      throw new Error(`compareUndoSteps 必须是 >=1 的整数（收到 ${String(steps)}）`);
    }
    beforeProject = docStore.peekUndoProject(steps);
    comparedAgainst = `undo:${steps}`;
  } else {
    throw new Error("captureAbComparisonBase64 需要 compareCheckpoint 或 compareUndoSteps");
  }

  const sheet = captureAbComparisonSheet(
    (() => {
      if (hasCp) assertCheckpointTexturesCompatible(beforeProject, afterProject, opts.target);
      return beforeProject;
    })(),
    afterProject,
    assets.asTextureSource(),
    {
    target: opts.target,
    roi: opts.roi,
    padding: opts.padding,
    clipId: opts.clipId,
    time: opts.time,
    params: opts.params,
    width: opts.width,
    height: opts.height,
    background: opts.background,
    showMeshOverlay: opts.showMeshOverlay,
    showDeformerOverlay: opts.showDeformerOverlay,
  });
  const encoded = encodeCanvasImage(sheet.canvas, { transparent: false });
  return {
    comparedAgainst,
    imageBase64: encoded.base64,
    mimeType: encoded.mimeType,
    width: sheet.width,
    height: sheet.height,
    roi: sheet.roi,
    metrics: sheet.metrics,
  };
}

/** 渲染确定性多参数压力测试最差 9 姿态的 3×3 九宫格。 */
export function captureStressPoseGridBase64(opts: {
  stressMode?: StressMode;
  parameterIds?: string[];
  seed?: number;
  count?: number;
  tileSize?: number;
  showMesh?: boolean;
  showDeformers?: boolean;
}) {
  const mode = opts.stressMode ?? "random";
  if (mode !== "random" && mode !== "extremes" && mode !== "corners") {
    throw new Error(`stressMode 仅支持 random/extremes/corners（收到 ${String(mode)}）`);
  }
  const sheet = captureStressPoseGrid(docStore.get(), assets.asTextureSource(), {
    stressMode: mode,
    parameterIds: opts.parameterIds,
    seed: opts.seed,
    count: opts.count,
    tileSize: opts.tileSize,
    showMeshOverlay: opts.showMesh,
    showDeformerOverlay: opts.showDeformers,
  });
  const encoded = encodeCanvasImage(sheet.canvas, { transparent: false });
  return {
    imageBase64: encoded.base64,
    mimeType: encoded.mimeType,
    cols: 3,
    width: sheet.canvas.width,
    height: sheet.canvas.height,
    stressMode: sheet.stressMode,
    seed: sheet.seed,
    testedCount: sheet.testedCount,
    cells: sheet.cells,
    worstPoses: sheet.worstPoses,
    summary: sheet.summary,
  };
}

/** 渲染连续动作分镜接触表（支持异常顿挫/峰值/均匀采样与青→洋红轨迹线叠加）。 */
export function captureStoryboardBase64(opts: StoryboardOptions) {
  const board = captureMotionStoryboard(docStore.get(), assets.asTextureSource(), opts);
  const encoded = encodeCanvasImage(board.canvas, { transparent: false });
  return {
    imageBase64: encoded.base64,
    mimeType: encoded.mimeType,
    width: board.width,
    height: board.height,
    cols: board.cols,
    rows: board.rows,
    clipId: board.clipId,
    clipName: board.clipName,
    focus: board.focus,
    range: board.range,
    fps: board.fps,
    issueCount: board.issueCount,
    roi: board.roi,
    frames: board.frames,
  };
}

/** 将服务端返回的 .cmo3 往返 RigIR 与当前工程在 WebGL2 上渲染为 Original | Roundtripped | Diff 三联对比图。 */
export function captureRoundtripDiffBase64(
  roundtripRigIr: unknown,
  opts: {
    target?: string;
    roi?: { x: number; y: number; width: number; height: number };
    padding?: number;
    params?: Record<string, number>;
    width?: number;
    height?: number;
    background?: "dark" | "light";
  } = {},
) {
  if (!roundtripRigIr || typeof roundtripRigIr !== "object" || (roundtripRigIr as { format?: string }).format !== "psd2live-rig-ir") {
    throw new Error("captureRoundtripDiffBase64 需要合法的 psd2live-rig-ir 对象");
  }
  const origProject = docStore.get();
  const roundtripped = rigIrToProject(roundtripRigIr as RigIrJson, { existing: origProject });
  const sheet = captureAbComparisonSheet(origProject, roundtripped, assets.asTextureSource(), {
    target: opts.target,
    roi: opts.roi,
    padding: opts.padding,
    params: opts.params,
    width: opts.width,
    height: opts.height,
    background: opts.background,
  });
  const encoded = encodeCanvasImage(sheet.canvas, { transparent: false });
  return {
    imageBase64: encoded.base64,
    mimeType: encoded.mimeType,
    width: sheet.width,
    height: sheet.height,
    roi: sheet.roi,
    metrics: sheet.metrics,
  };
}

/** 渲染 3×3 交互式光标追踪与物理响应 HUD 检视矩阵。 */
export function captureTrackingGridBase64(opts: CaptureTrackingGridOptions) {
  const grid = captureTrackingPreviewGrid(docStore.get(), assets.asTextureSource(), opts);
  const encoded = encodeCanvasImage(grid.canvas, { transparent: false });
  return {
    imageBase64: encoded.base64,
    mimeType: encoded.mimeType,
    width: grid.width,
    height: grid.height,
    cols: grid.cols,
    rows: grid.rows,
    tracking: grid.simulation,
  };
}

import { validateWorldRoi } from "../../../../packages/live2d-editor/src/core/camera";
import { projectToRigIr } from "../../../../packages/live2d-editor/src/core/rigIr";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import {
  TRACKING_PRESETS,
  type TrackingMappingRule,
  type TrackingPreset,
} from "../../../../packages/live2d-editor/src/core/runtimePreview";
import {
  STORYBOARD_FOCUS_MODES,
  type StoryboardFocusMode,
} from "../../../../packages/live2d-editor/src/render/motionStoryboard";
import {
  captureAbComparisonBase64,
  captureRoundtripDiffBase64,
  captureStoryboardBase64,
  captureStressPoseGridBase64,
  captureTrackingGridBase64,
} from "../compare-render";
import {
  captureCurrentFrameBase64,
  capturePoseGridBase64,
  captureRegionBase64,
} from "../render-capture";
import { videoJobManager, type VideoRenderJobSnapshot } from "../video-jobs";
import type { L2dCommandDeps, L2dRpcOutput } from "../types";

/** l2d_render_frame：调用 WebGL2 离屏渲染并返回压缩 WebP/JPEG（透明为 PNG）及仅变化参数。 */
export function execRenderFrame(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  const captured = captureCurrentFrameBase64({
    parameterValues: args.parameterValues as Record<string, number> | undefined,
    clip: typeof args.clip === "string" ? args.clip : undefined,
    time: typeof args.time === "number" ? args.time : undefined,
    width: typeof args.width === "number" ? args.width : undefined,
    height: typeof args.height === "number" ? args.height : undefined,
    showMesh: args.showMesh === true,
    showDeformers: args.showDeformers === true,
    transparent: args.transparent === true,
    camera: typeof args.camera === "string" && args.camera.trim() ? args.camera.trim() : undefined,
  });

  return {
    result: {
      ok: true,
      width: captured.width,
      height: captured.height,
      mimeType: captured.mimeType,
      metrics: captured.metrics,
      changedParams: captured.changedParams,
    },
    images: [{ mimeType: captured.mimeType, data: captured.imageBase64 }],
  };
}

function validatePoseGridMapping(raw: unknown): TrackingMappingRule[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("l2d_render_pose_grid.mapping 必须是非空数组");
  }
  return raw.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`l2d_render_pose_grid.mapping[${i}] 必须是对象`);
    }
    const r = item as Record<string, unknown>;
    if (typeof r.parameter !== "string" || !r.parameter.trim()) {
      throw new Error(`l2d_render_pose_grid.mapping[${i}].parameter 必须是非空字符串`);
    }
    if (r.axis !== "x" && r.axis !== "y" && r.axis !== "xy") {
      throw new Error(`l2d_render_pose_grid.mapping[${i}].axis 仅支持 x/y/xy`);
    }
    if (r.scale !== undefined && (typeof r.scale !== "number" || !Number.isFinite(r.scale))) {
      throw new Error(`l2d_render_pose_grid.mapping[${i}].scale 必须是有限数字`);
    }
    if (r.invert !== undefined && typeof r.invert !== "boolean") {
      throw new Error(`l2d_render_pose_grid.mapping[${i}].invert 必须是 boolean`);
    }
    return {
      parameter: r.parameter.trim(),
      axis: r.axis,
      ...(r.scale !== undefined ? { scale: r.scale } : {}),
      ...(r.invert !== undefined ? { invert: r.invert } : {}),
    };
  });
}

function validatePoseList(raw: unknown): Record<string, number>[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 9) {
    throw new Error("l2d_render_pose_grid.poses 必须是长度 1..9 的数组");
  }
  return raw.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`l2d_render_pose_grid.poses[${i}] 必须是非数组对象`);
    }
    const pose: Record<string, number> = {};
    for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error(`l2d_render_pose_grid.poses[${i}]["${k}"] 必须是有限数字`);
      }
      pose[k] = v;
    }
    return pose;
  });
}

/** l2d_render_pose_grid：渲染 3×3 九宫格多姿态 RSI 矩阵（支持 stressMode 压力采样或 trackingPreset 光标追踪预览）。 */
export function execRenderPoseGrid(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  // 入口统一做存在即严格校验与模式隔离，杜绝普通/压力分支静默吞掉非法字段。
  for (const bk of ["includePhysics", "includeBreath", "includeBlink", "showMesh", "showDeformers"] as const) {
    if (args[bk] !== undefined && typeof args[bk] !== "boolean") {
      throw new Error(`l2d_render_pose_grid.${bk} 必须是 boolean`);
    }
  }
  let tileSize: number | undefined;
  if (args.tileSize !== undefined) {
    if (typeof args.tileSize !== "number" || !Number.isInteger(args.tileSize) || args.tileSize < 160 || args.tileSize > 640) {
      throw new Error(`l2d_render_pose_grid.tileSize 必须是 160..640 的整数（收到 ${String(args.tileSize)}）`);
    }
    tileSize = args.tileSize;
  }
  let xParam: string | undefined;
  if (args.xParam !== undefined) {
    if (typeof args.xParam !== "string" || !args.xParam.trim()) {
      throw new Error("l2d_render_pose_grid.xParam 必须是非空字符串");
    }
    xParam = args.xParam.trim();
  }
  let yParam: string | undefined;
  if (args.yParam !== undefined) {
    if (typeof args.yParam !== "string" || !args.yParam.trim()) {
      throw new Error("l2d_render_pose_grid.yParam 必须是非空字符串");
    }
    yParam = args.yParam.trim();
  }
  const poses = args.poses !== undefined ? validatePoseList(args.poses) : undefined;
  let parameterIds: string[] | undefined;
  if (args.parameterIds !== undefined) {
    if (!Array.isArray(args.parameterIds) || !args.parameterIds.every((x) => typeof x === "string" && x.trim().length > 0)) {
      throw new Error("l2d_render_pose_grid.parameterIds 必须是非空字符串数组");
    }
    parameterIds = args.parameterIds.map((x) => x.trim());
  }
  let seed: number | undefined;
  if (args.seed !== undefined) {
    if (typeof args.seed !== "number" || !Number.isInteger(args.seed)) {
      throw new Error(`l2d_render_pose_grid.seed 必须是整数（收到 ${String(args.seed)}）`);
    }
    seed = args.seed;
  }
  let count: number | undefined;
  if (args.count !== undefined) {
    if (typeof args.count !== "number" || !Number.isInteger(args.count) || args.count < 9 || args.count > 64) {
      throw new Error(`l2d_render_pose_grid.count 必须是 9..64 的整数（收到 ${String(args.count)}）`);
    }
    count = args.count;
  }
  for (const nk of ["smoothingSec", "holdSec", "fps"] as const) {
    if (args[nk] !== undefined && (typeof args[nk] !== "number" || !Number.isFinite(args[nk]))) {
      throw new Error(`l2d_render_pose_grid.${nk} 必须是有限数字`);
    }
  }
  const mapping = args.mapping !== undefined ? validatePoseGridMapping(args.mapping) : undefined;
  let cursorPoints: [number, number][] | undefined;
  if (args.cursorPoints !== undefined) {
    if (!Array.isArray(args.cursorPoints) || args.cursorPoints.length === 0 || args.cursorPoints.length > 9) {
      throw new Error("l2d_render_pose_grid.cursorPoints 必须是长度 1..9 的坐标数组");
    }
    cursorPoints = args.cursorPoints.map((pt, i) => {
      if (!Array.isArray(pt) || pt.length !== 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1]) || pt[0] < -1 || pt[0] > 1 || pt[1] < -1 || pt[1] > 1) {
        throw new Error(`l2d_render_pose_grid.cursorPoints[${i}] 必须是 [-1, 1] 内的 [nx, ny]`);
      }
      return [pt[0], pt[1]];
    });
  }

  const hasTrackingOnly = ["cursorPoints", "mapping", "includePhysics", "includeBreath", "includeBlink", "smoothingSec", "holdSec", "fps"].some((k) => args[k] !== undefined);
  const hasStressOnly = ["parameterIds", "seed", "count"].some((k) => args[k] !== undefined);

  if (args.trackingPreset !== undefined) {
    if (args.stressMode !== undefined) {
      throw new Error("l2d_render_pose_grid 中 trackingPreset 与 stressMode 互斥");
    }
    if (args.poses !== undefined) {
      throw new Error("l2d_render_pose_grid 中 trackingPreset 与 poses 互斥");
    }
    if (xParam !== undefined || yParam !== undefined || hasStressOnly) {
      throw new Error("l2d_render_pose_grid trackingPreset 模式不接受 xParam/yParam/parameterIds/seed/count");
    }
    if (typeof args.trackingPreset !== "string" || !TRACKING_PRESETS.includes(args.trackingPreset as TrackingPreset)) {
      throw new Error(`l2d_render_pose_grid.trackingPreset 仅支持 ${TRACKING_PRESETS.join("/")}（收到 ${String(args.trackingPreset)}）`);
    }
    const grid = captureTrackingGridBase64({
      preset: args.trackingPreset as TrackingPreset,
      cursorPoints,
      mapping,
      includePhysics: args.includePhysics as boolean | undefined,
      includeBreath: args.includeBreath as boolean | undefined,
      includeBlink: args.includeBlink as boolean | undefined,
      smoothingSec: args.smoothingSec as number | undefined,
      holdSec: args.holdSec as number | undefined,
      fps: args.fps as number | undefined,
      tileSize,
      showMeshOverlay: args.showMesh === true,
      showDeformerOverlay: args.showDeformers === true,
    });
    return {
      result: {
        ok: true,
        mode: "tracking",
        cols: grid.cols,
        rows: grid.rows,
        width: grid.width,
        height: grid.height,
        mimeType: grid.mimeType,
        ...grid.tracking,
      },
      images: [{ mimeType: grid.mimeType, data: grid.imageBase64 }],
    };
  }

  if (hasTrackingOnly) {
    throw new Error("l2d_render_pose_grid 的 cursorPoints/mapping/includePhysics/includeBreath/includeBlink/smoothingSec/holdSec/fps 仅在 trackingPreset 模式下生效");
  }

  if (args.stressMode !== undefined) {
    if (poses !== undefined) {
      throw new Error("l2d_render_pose_grid 中 stressMode 与 poses 互斥");
    }
    if (xParam !== undefined || yParam !== undefined) {
      throw new Error("l2d_render_pose_grid stressMode 模式不接受 xParam/yParam");
    }
    const mode = String(args.stressMode);
    if (mode !== "random" && mode !== "extremes" && mode !== "corners") {
      throw new Error(`stressMode 仅支持 random/extremes/corners（收到 ${mode}）`);
    }
    const sheet = captureStressPoseGridBase64({
      stressMode: mode,
      parameterIds,
      seed,
      count,
      tileSize,
      showMesh: args.showMesh === true,
      showDeformers: args.showDeformers === true,
    });
    return {
      result: {
        ok: true,
        cols: sheet.cols,
        width: sheet.width,
        height: sheet.height,
        mimeType: sheet.mimeType,
        stressMode: sheet.stressMode,
        seed: sheet.seed,
        testedCount: sheet.testedCount,
        cells: sheet.cells,
        worstPoses: sheet.worstPoses,
        summary: sheet.summary,
      },
      images: [{ mimeType: sheet.mimeType, data: sheet.imageBase64 }],
    };
  }

  if (hasStressOnly) {
    throw new Error("l2d_render_pose_grid 的 parameterIds/seed/count 仅在 stressMode 模式下生效");
  }

  const sheet = capturePoseGridBase64({
    xParam,
    yParam,
    poses,
    tileSize,
    showMesh: args.showMesh === true,
    showDeformers: args.showDeformers === true,
  });

  return {
    result: {
      ok: true,
      cols: sheet.cols,
      width: sheet.width,
      height: sheet.height,
      mimeType: sheet.mimeType,
      cells: sheet.cells,
      summary: sheet.summary,
    },
    images: [{ mimeType: sheet.mimeType, data: sheet.imageBase64 }],
  };
}

function assertOptBool(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new Error(`l2d_render_region.${key} 必须是 boolean`);
  return v;
}

function assertOptFinite(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`l2d_render_region.${key} 必须是有限数字`);
  }
  return v;
}

function assertOptString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new Error(`l2d_render_region.${key} 必须是字符串`);
  return v;
}

/** l2d_render_region：局部特写接触表、storyboard 连续分镜表，或 compareCheckpoint/compareUndoSteps A/B/Diff 三联对比图。 */
export async function execRenderRegion(args: Record<string, unknown>, deps: L2dCommandDeps): Promise<L2dRpcOutput> {
  // 在进入各模式分支前统一执行存在即严格校验，杜绝非 storyboard 路径静默丢弃非法参数。
  const storyboard = assertOptBool(args, "storyboard") === true;
  const motionTrail = assertOptBool(args, "motionTrail");
  const includePhysics = assertOptBool(args, "includePhysics");
  const showNeighbors = assertOptBool(args, "showNeighbors");
  const removeParentMotion = assertOptBool(args, "removeParentMotion");
  const showMeshOverlay = assertOptBool(args, "showMesh") === true;
  const showDeformerOverlay = assertOptBool(args, "showDeformers") === true;
  const startTime = assertOptFinite(args, "startTime");
  const endTime = assertOptFinite(args, "endTime");
  const fps = assertOptFinite(args, "fps");
  const time = assertOptFinite(args, "time");
  const padding = assertOptFinite(args, "padding");
  const width = assertOptFinite(args, "width");
  const height = assertOptFinite(args, "height");
  const clipStr = assertOptString(args, "clip");
  const clipIdStr = assertOptString(args, "clipId");
  const clipQuery = clipStr !== undefined && clipStr.trim() ? clipStr : clipIdStr !== undefined && clipIdStr.trim() ? clipIdStr : undefined;
  const target = assertOptString(args, "target");
  const showWeightMap = assertOptString(args, "showWeightMap");
  const roi = args.roi !== undefined ? validateWorldRoi(args.roi) : undefined;

  let compareCheckpoint: string | undefined;
  if (args.compareCheckpoint !== undefined) {
    if (typeof args.compareCheckpoint !== "string" || !args.compareCheckpoint.trim()) {
      throw new Error("l2d_render_region.compareCheckpoint 必须是非空字符串");
    }
    compareCheckpoint = args.compareCheckpoint.trim();
  }
  let compareUndoSteps: number | undefined;
  if (args.compareUndoSteps !== undefined) {
    if (typeof args.compareUndoSteps !== "number" || !Number.isInteger(args.compareUndoSteps) || args.compareUndoSteps < 1 || args.compareUndoSteps > 300) {
      throw new Error("l2d_render_region.compareUndoSteps 必须是 1..300 的整数");
    }
    compareUndoSteps = args.compareUndoSteps;
  }
  let times: number[] | undefined;
  if (args.times !== undefined) {
    if (!Array.isArray(args.times) || args.times.length === 0 || args.times.length > 9) {
      throw new Error("l2d_render_region.times 必须是长度 1..9 的数组");
    }
    times = args.times.map((x, i) => {
      if (typeof x !== "number" || !Number.isFinite(x)) {
        throw new Error(`l2d_render_region.times[${i}] 必须是有限数字`);
      }
      return x;
    });
  }
  let targets: string[] | undefined;
  if (args.targets !== undefined) {
    if (!Array.isArray(args.targets) || args.targets.some((x) => typeof x !== "string" || !x.trim())) {
      throw new Error("l2d_render_region.targets 必须是非空字符串数组");
    }
    targets = args.targets as string[];
  }
  let isolateTargets: string[] | undefined;
  if (args.isolateTargets !== undefined) {
    if (!Array.isArray(args.isolateTargets) || args.isolateTargets.some((x) => typeof x !== "string")) {
      throw new Error("l2d_render_region.isolateTargets 必须是字符串数组");
    }
    isolateTargets = args.isolateTargets as string[];
  }
  const bg = args.background;
  if (storyboard || compareCheckpoint !== undefined || compareUndoSteps !== undefined) {
    if (bg !== undefined && bg !== "dark" && bg !== "light") {
      throw new Error(`l2d_render_region storyboard/compare 模式 background 仅支持 dark/light（收到 ${String(bg)}）`);
    }
  } else if (bg !== undefined && bg !== "dark" && bg !== "light" && bg !== "checker" && bg !== "transparent") {
    throw new Error(`l2d_render_region.background 仅支持 dark/light/checker/transparent（收到 ${String(bg)}）`);
  }
  let columns: number | undefined;
  if (args.columns !== undefined) {
    const maxCols = storyboard ? 6 : 3;
    if (typeof args.columns !== "number" || !Number.isInteger(args.columns) || args.columns < 1 || args.columns > maxCols) {
      throw new Error(`l2d_render_region.columns 必须是 1..${maxCols} 的整数`);
    }
    columns = args.columns;
  }

  if (storyboard) {
    if (compareCheckpoint !== undefined || compareUndoSteps !== undefined) {
      throw new Error("l2d_render_region 中 storyboard 与 compareCheckpoint/compareUndoSteps 互斥");
    }
    if (times !== undefined) {
      throw new Error("l2d_render_region 中 storyboard 与 times 互斥");
    }
    let focus: StoryboardFocusMode | undefined;
    if (args.focus !== undefined) {
      const f = String(args.focus);
      if (!STORYBOARD_FOCUS_MODES.includes(f as StoryboardFocusMode)) {
        throw new Error(`l2d_render_region.focus 仅支持 ${STORYBOARD_FOCUS_MODES.join("/")}`);
      }
      focus = f as StoryboardFocusMode;
    }
    let count: number | undefined;
    if (args.count !== undefined) {
      if (typeof args.count !== "number" || !Number.isInteger(args.count) || args.count < 2 || args.count > 16) {
        throw new Error(`l2d_render_region.count 必须是 2..16 的整数`);
      }
      count = args.count;
    }
    if (fps !== undefined && (fps <= 0 || fps > 60)) {
      throw new Error(`l2d_render_region.fps 必须在 (0, 60] 范围内`);
    }
    const board = captureStoryboardBase64({
      clipId: clipQuery,
      startTime,
      endTime,
      fps,
      focus,
      count,
      columns,
      target,
      targets,
      roi,
      padding,
      width,
      height,
      motionTrail,
      includePhysics,
      showMeshOverlay,
      showDeformerOverlay,
      background: bg === "light" ? "light" : "dark",
    });
    return {
      result: {
        ok: true,
        mode: "storyboard",
        width: board.width,
        height: board.height,
        cols: board.cols,
        rows: board.rows,
        mimeType: board.mimeType,
        clipId: board.clipId,
        clipName: board.clipName,
        focus: board.focus,
        range: board.range,
        fps: board.fps,
        issueCount: board.issueCount,
        roi: board.roi,
        frames: board.frames,
      },
      images: [{ mimeType: board.mimeType, data: board.imageBase64 }],
    };
  }

  if (compareCheckpoint !== undefined || compareUndoSteps !== undefined) {
    const ab = await captureAbComparisonBase64(deps.projectId, {
      compareCheckpoint,
      compareUndoSteps,
      target,
      roi,
      padding,
      clipId: clipQuery,
      time,
      params: args.parameterValues as Record<string, number> | undefined,
      width,
      height,
      background: bg === "light" ? "light" : "dark",
      showMeshOverlay,
      showDeformerOverlay,
    });
    return {
      result: {
        ok: true,
        mode: "ab_compare",
        comparedAgainst: ab.comparedAgainst,
        width: ab.width,
        height: ab.height,
        mimeType: ab.mimeType,
        roi: ab.roi,
        metrics: ab.metrics,
      },
      images: [{ mimeType: ab.mimeType, data: ab.imageBase64 }],
    };
  }

  const background =
    bg === "light" || bg === "checker" || bg === "transparent" || bg === "dark" ? bg : "dark";
  const out = captureRegionBase64({
    target,
    targets,
    roi,
    padding,
    clipId: clipQuery,
    time,
    times,
    columns,
    width,
    height,
    params: args.parameterValues as Record<string, number> | undefined,
    showNeighbors: showNeighbors ?? true,
    isolateTargets,
    removeParentMotion: removeParentMotion === true,
    showMeshOverlay,
    showDeformerOverlay,
    showWeightMap,
    background,
    includePhysics: includePhysics ?? true,
  });

  return {
    result: {
      ok: true,
      cols: out.cols,
      rows: out.rows,
      width: out.width,
      height: out.height,
      mimeType: out.mimeType,
      roi: out.roi,
      cells: out.cells,
    },
    images: [{ mimeType: out.mimeType, data: out.imageBase64 }],
  };
}

function formatVideoJobOutcome(snap: VideoRenderJobSnapshot, isAsyncHint: boolean): Record<string, unknown> {
  if (snap.status === "completed" && snap.result) {
    return {
      ok: true,
      format: snap.result.target,
      motion: snap.result.motion,
      fileName: snap.result.fileName,
      filePath: snap.result.filePath,
      downloadUrl: snap.result.downloadUrl,
      report: snap.result.report ?? null,
      jobId: snap.jobId,
      status: snap.status,
      phase: snap.phase,
      renderedFrames: snap.renderedFrames,
      totalFrames: snap.totalFrames,
      progressPct: snap.progressPct,
      elapsedMs: snap.elapsedMs,
    };
  }
  if (snap.status === "failed") {
    return { ok: false, ...snap };
  }
  if (snap.status === "cancelled") {
    return { ok: false, ...snap };
  }
  return {
    ok: true,
    ...(isAsyncHint ? { async: true } : {}),
    ...snap,
    hint: `视频仍在后台渲染（${snap.renderedFrames}/${snap.totalFrames} 帧，${snap.progressPct}%），请调用 l2d_render_video({ action: "status", jobId: "${snap.jobId}", waitMs: 25000 }) 继续等待或 action="cancel" 取消。`,
  };
}

/** l2d_render_video：支持异步启动、长轮询进度查询、任务列表与端到端取消的离屏 WebM Alpha / 透明 MOV / MP4 导出。 */
export async function execRenderVideo(args: Record<string, unknown>, deps: L2dCommandDeps): Promise<L2dRpcOutput> {
  const action = args.action === undefined ? "start" : String(args.action).trim();
  if (action !== "start" && action !== "status" && action !== "cancel" && action !== "list") {
    throw new Error(`不支持的 l2d_render_video action：${action}（仅支持 start/status/cancel/list）`);
  }
  if (args.async !== undefined && typeof args.async !== "boolean") {
    throw new Error("l2d_render_video.async 必须是 boolean");
  }
  let waitMs: number | undefined;
  if (args.waitMs !== undefined) {
    if (typeof args.waitMs !== "number" || !Number.isFinite(args.waitMs) || args.waitMs < 0 || args.waitMs > 45_000) {
      throw new Error(`l2d_render_video.waitMs 必须是 0..45000 之间的有限数字，收到：${String(args.waitMs)}`);
    }
    waitMs = Math.round(args.waitMs);
  }

  if (action === "list") {
    return { result: { ok: true, action: "list", jobs: videoJobManager.listJobs(deps.projectId) } };
  }

  if (action === "status") {
    const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
    if (!jobId) throw new Error("l2d_render_video status 缺少 jobId");
    const snap = await videoJobManager.waitJob(deps.projectId, jobId, waitMs ?? 0, deps.signal);
    return { result: formatVideoJobOutcome(snap, snap.status === "running") };
  }

  if (action === "cancel") {
    const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
    if (!jobId) throw new Error("l2d_render_video cancel 缺少 jobId");
    const snap = videoJobManager.cancelJob(deps.projectId, jobId);
    return { result: { ok: true, ...snap } };
  }

  const rawFmt = args.format === undefined ? "webm" : String(args.format).trim().toLowerCase();
  if (rawFmt !== "webm" && rawFmt !== "mov" && rawFmt !== "mp4") {
    throw new Error(`l2d_render_video 仅支持 format="webm"、"mov" 或 "mp4"（收到 "${String(args.format)}"）`);
  }
  const format = rawFmt;
  const clipQuery = typeof args.clipId === "string" ? args.clipId : typeof args.clip === "string" ? args.clip : undefined;
  const project = docStore.get();
  const clip = clipQuery ? project.clips.find((c) => c.id === clipQuery || c.name === clipQuery) : undefined;
  if (clipQuery && !clip) {
    throw new Error(`未找到动作片段：${clipQuery}`);
  }
  const startTime = typeof args.startTime === "number" && Number.isFinite(args.startTime) ? args.startTime : undefined;
  const endTime = typeof args.endTime === "number" && Number.isFinite(args.endTime) ? args.endTime : undefined;
  const durationSec = typeof args.durationSec === "number" && Number.isFinite(args.durationSec)
    ? args.durationSec
    : undefined;
  const fps = typeof args.fps === "number" && Number.isFinite(args.fps) ? args.fps : undefined;
  const width = typeof args.width === "number" && Number.isFinite(args.width) ? args.width : undefined;
  const height = typeof args.height === "number" && Number.isFinite(args.height) ? args.height : undefined;
  if (
    args.background !== undefined &&
    args.background !== "dark" &&
    args.background !== "light" &&
    args.background !== "transparent"
  ) {
    throw new Error(`l2d_render_video.background 仅支持 dark/light/transparent，收到：${String(args.background)}`);
  }
  const background: "dark" | "light" | "transparent" =
    args.background ?? (format === "mp4" ? "dark" : "transparent");
  if (format === "mp4" && background === "transparent") {
    throw new Error('l2d_render_video 中 MP4 不支持 transparent 背景，请改用 format="webm"（透明预览）或 format="mov"（AE 透明母版）');
  }
  const cameraId =
    typeof args.cameraId === "string" && args.cameraId.trim()
      ? args.cameraId.trim()
      : typeof args.camera === "string" && args.camera.trim()
        ? args.camera.trim()
        : undefined;
  if (args.roi !== undefined && cameraId !== undefined) {
    throw new Error("l2d_render_video 中 roi 与 camera/cameraId 互斥，请仅指定其中一项");
  }
  const roi = args.roi !== undefined ? validateWorldRoi(args.roi) : undefined;
  if (args.fitMode !== undefined && args.fitMode !== "cover" && args.fitMode !== "contain") {
    throw new Error(`l2d_render_video.fitMode 仅支持 cover/contain，收到：${String(args.fitMode)}`);
  }
  const fitMode = args.fitMode === "contain" ? "contain" : "cover";

  const initial = videoJobManager.startJob(deps.projectId, {
    format,
    clipId: clip?.id,
    startTime,
    endTime,
    durationSec,
    fps,
    width,
    height,
    includePhysics: typeof args.includePhysics === "boolean" ? args.includePhysics : true,
    background,
    ...(roi ? { roi } : {}),
    ...(cameraId ? { cameraId } : {}),
    fitMode,
  });

  if (args.async === true) {
    return { result: formatVideoJobOutcome(initial, true) };
  }

  const after = await videoJobManager.waitJob(deps.projectId, initial.jobId, waitMs ?? 30_000, deps.signal);
  if (deps.signal.aborted && after.status === "running") {
    const cancelled = videoJobManager.cancelJob(deps.projectId, initial.jobId);
    return { result: { ok: false, ...cancelled } };
  }
  if (after.status === "failed") {
    throw new Error(after.error || "视频渲染失败");
  }
  return { result: formatVideoJobOutcome(after, after.status === "running") };
}

/**
 * l2d_export_cubism53：导出当前浏览器权威工程为 RigIrJson，
 * 交由服务端内置纯 TypeScript Cubism 5.3 编解码器编译打包并校验魔数。
 */
export function execExportCubism53(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  const project = docStore.get();
  const rigIr = projectToRigIr(project);
  const stem = typeof args.stem === "string" && args.stem.trim() ? args.stem.trim() : undefined;
  const runtime = args.runtime === "Cubism50" ? "Cubism50" : "Cubism53";
  const targets = Array.isArray(args.targets) ? (args.targets as string[]) : undefined;
  return {
    result: {
      ok: true,
      rigIr,
      ...(stem ? { stem } : {}),
      runtime,
      ...(targets ? { targets } : {}),
    },
  };
}

/** l2d_roundtrip_compare：纯只读导出 RigIR 快照，或基于服务端回传的往返 RigIR 渲染视觉差分三联图。 */
export function execRoundtripCompare(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  const action = args.action === undefined ? "snapshot" : String(args.action).trim();
  if (action === "snapshot" || action === "verify") {
    return { result: { ok: true, rigIr: projectToRigIr(docStore.get()) } };
  }
  if (action === "visual_diff") {
    if (!args.roundtripRigIr || typeof args.roundtripRigIr !== "object" || Array.isArray(args.roundtripRigIr)) {
      throw new Error("l2d_roundtrip_compare visual_diff 缺少 roundtripRigIr 对象");
    }
    const bg = args.background;
    if (bg !== undefined && bg !== "dark" && bg !== "light") {
      throw new Error(`l2d_roundtrip_compare visual_diff background 仅支持 dark/light（收到 ${String(bg)}）`);
    }
    if (args.target !== undefined && typeof args.target !== "string") {
      throw new Error("l2d_roundtrip_compare visual_diff.target 必须是字符串");
    }
    if (args.padding !== undefined && (typeof args.padding !== "number" || !Number.isFinite(args.padding) || args.padding < 0)) {
      throw new Error("l2d_roundtrip_compare visual_diff.padding 必须是 >= 0 的有限数字");
    }
    for (const dimKey of ["width", "height"] as const) {
      const dv = args[dimKey];
      if (dv !== undefined && (typeof dv !== "number" || !Number.isInteger(dv) || dv < 160 || dv > 1024)) {
        throw new Error(`l2d_roundtrip_compare visual_diff.${dimKey} 必须是 160..1024 的整数`);
      }
    }
    let parameterValues: Record<string, number> | undefined;
    if (args.parameterValues !== undefined) {
      if (!args.parameterValues || typeof args.parameterValues !== "object" || Array.isArray(args.parameterValues)) {
        throw new Error("l2d_roundtrip_compare visual_diff.parameterValues 必须是非数组对象");
      }
      parameterValues = {};
      for (const [k, v] of Object.entries(args.parameterValues as Record<string, unknown>)) {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new Error(`l2d_roundtrip_compare visual_diff.parameterValues["${k}"] 必须是有限数字`);
        }
        parameterValues[k] = v;
      }
    }
    const roi = args.roi !== undefined ? validateWorldRoi(args.roi) : undefined;
    const diff = captureRoundtripDiffBase64(args.roundtripRigIr, {
      target: args.target as string | undefined,
      roi,
      padding: args.padding as number | undefined,
      params: parameterValues,
      width: args.width as number | undefined,
      height: args.height as number | undefined,
      background: bg === "light" ? "light" : "dark",
    });
    return {
      result: {
        ok: true,
        mode: "roundtrip_diff",
        width: diff.width,
        height: diff.height,
        mimeType: diff.mimeType,
        roi: diff.roi,
        visualDiffMetrics: diff.metrics,
      },
      images: [{ mimeType: diff.mimeType, data: diff.imageBase64 }],
    };
  }
  throw new Error(`不支持的 l2d_roundtrip_compare action：${action}（仅支持 verify/snapshot/visual_diff）`);
}

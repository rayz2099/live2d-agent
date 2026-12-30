/**
 * 新增 AI 动态分析、曲线检查/局部平滑与测地权重/表面附着浏览器 RPC 分发器。
 *
 * 所有写操作严格执行字段白名单校验并支持 dryRun（克隆工程试算，零污染 docStore）；
 * 纯只读或 dryRun 调用不开启撤销手势，避免产生空撤销步骤。
 */

import {
  bakeAnimationLayersToClip,
  createAnimationLayer,
  deleteAnimationLayer,
  listAnimationLayers,
  setLayerCurve,
  updateAnimationLayer,
} from "../../../../packages/live2d-editor/src/core/animationLayers";
import { findCameraTrack, validateWorldRoi } from "../../../../packages/live2d-editor/src/core/camera";
import type { Curve, CurveSegment } from "../../../../packages/live2d-editor/src/core/model";
import {
  analyzeClipMotion,
  checkClipLoopContinuity,
  editCurveSegmentHandles,
  inspectClipCurve,
  readFullClipCurve,
  smoothClipCurve,
  type CurveHandleEdit,
} from "../../../../packages/live2d-editor/src/core/motionAnalysis";
import { auditRenderedPixelCoverage } from "../../../../packages/live2d-editor/src/render/pixelCoverage";
import { assets } from "../../../../packages/live2d-editor/src/store/assets";
import {
  createWeightMap,
  deleteWeightMap,
  listWeightMaps,
  mirrorWeightMap,
  smoothWeightMap,
  transferSurfaceDeformation,
  type CreateWeightMapSpec,
  type WeightFalloff,
  type WeightMapMode,
} from "../../../../packages/live2d-editor/src/core/weightMap";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type { L2dCommandDeps, L2dRpcOutput } from "../types";
import { runAtomicBatch } from "./curvature-ops";
import { txManager } from "./transaction-ops";

/** 严格白名单校验：发现未知字段立即报错并列出合法字段，杜绝静默忽略。 */
export function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`${label} 不支持未知字段 "${key}"（允许字段：${[...allowed].join("/")}）`);
    }
  }
}

function validateLayerCurve(raw: unknown): Curve {
  if (!isPlainObject(raw)) throw new Error("layer_set_curve.curve 必须是对象");
  const parameter = typeof raw.parameter === "string" ? raw.parameter.trim() : "";
  if (!parameter) throw new Error("layer_set_curve.curve.parameter 必须是非空字符串");
  if (!docStore.get().parameters.some((p) => p.id === parameter)) {
    throw new Error(`layer_set_curve.curve.parameter 引用了不存在的参数：${parameter}`);
  }
  if (typeof raw.startTime !== "number" || !Number.isFinite(raw.startTime) || raw.startTime < 0) {
    throw new Error("layer_set_curve.curve.startTime 必须是非负有限数字");
  }
  if (typeof raw.startValue !== "number" || !Number.isFinite(raw.startValue)) {
    throw new Error("layer_set_curve.curve.startValue 必须是有限数字");
  }
  const parseFade = (val: unknown, label: string): number | null => {
    if (val === undefined || val === null) return null;
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
      throw new Error(`${label} 必须是非负有限数字或 null`);
    }
    return val;
  };
  const fadeIn = parseFade(raw.fadeIn, "layer_set_curve.curve.fadeIn");
  const fadeOut = parseFade(raw.fadeOut, "layer_set_curve.curve.fadeOut");
  if (!Array.isArray(raw.segments) || raw.segments.length === 0) {
    throw new Error("layer_set_curve.curve.segments 必须是非空数组");
  }
  const segments: CurveSegment[] = [];
  let prevTime = raw.startTime;
  for (let i = 0; i < raw.segments.length; i++) {
    const seg = raw.segments[i];
    if (!isPlainObject(seg)) throw new Error(`layer_set_curve.curve.segments[${i}] 必须是对象`);
    const kind = seg.kind;
    if (kind !== "linear" && kind !== "stepped" && kind !== "inverseStepped" && kind !== "bezier") {
      throw new Error(`layer_set_curve.curve.segments[${i}].kind 不支持 "${String(kind)}"（允许：linear/stepped/inverseStepped/bezier）`);
    }
    if (typeof seg.time !== "number" || !Number.isFinite(seg.time) || seg.time <= prevTime) {
      throw new Error(`layer_set_curve.curve.segments[${i}].time 必须是有限数字且严格大于前一点 (${prevTime})`);
    }
    if (typeof seg.value !== "number" || !Number.isFinite(seg.value)) {
      throw new Error(`layer_set_curve.curve.segments[${i}].value 必须是有限数字`);
    }
    if (kind === "bezier") {
      if (
        typeof seg.c1Time !== "number" || !Number.isFinite(seg.c1Time) ||
        typeof seg.c1Value !== "number" || !Number.isFinite(seg.c1Value) ||
        typeof seg.c2Time !== "number" || !Number.isFinite(seg.c2Time) ||
        typeof seg.c2Value !== "number" || !Number.isFinite(seg.c2Value)
      ) {
        throw new Error(`layer_set_curve.curve.segments[${i}] bezier 必须包含有限数字 c1Time/c1Value/c2Time/c2Value`);
      }
      if (seg.c1Time < prevTime || seg.c1Time > seg.time || seg.c2Time < prevTime || seg.c2Time > seg.time || seg.c1Time > seg.c2Time) {
        throw new Error(`layer_set_curve.curve.segments[${i}] bezier 控制柄时间须满足 ${prevTime} <= c1Time <= c2Time <= ${seg.time}`);
      }
      segments.push({
        kind: "bezier",
        c1Time: seg.c1Time,
        c1Value: seg.c1Value,
        c2Time: seg.c2Time,
        c2Value: seg.c2Value,
        time: seg.time,
        value: seg.value,
      });
    } else {
      segments.push({ kind, time: seg.time, value: seg.value });
    }
    prevTime = seg.time;
  }
  return {
    parameter,
    startTime: raw.startTime,
    startValue: raw.startValue,
    segments,
    fadeIn,
    fadeOut,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function optNum(obj: Record<string, unknown>, key: string, label: string): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`${label}.${key} 必须是有限数字`);
  }
  return v;
}

const ANALYZE_ALLOWED = new Set([
  "clip",
  "clipId",
  "startTime",
  "endTime",
  "fps",
  "targets",
  "includePhysics",
  "checkPixelCoverage",
  "pixelScanMode",
  "pixelSampleCount",
  "pixelWidth",
  "pixelHeight",
  "fitMode",
  "roi",
  "camera",
  "cameraId",
]);

/** l2d_analyze_motion：连续采样动画与物理，定位顿挫时间戳、刚体木板跟随、翻转、循环断点与可选逐帧透明底像素漏边。 */
export function execAnalyzeMotion(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  assertAllowedKeys(args, ANALYZE_ALLOWED, "l2d_analyze_motion");
  const clipId = typeof args.clipId === "string" ? args.clipId : typeof args.clip === "string" ? args.clip : undefined;
  const targets = Array.isArray(args.targets)
    ? args.targets.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : undefined;
  const startTime = optNum(args, "startTime", "l2d_analyze_motion");
  const endTime = optNum(args, "endTime", "l2d_analyze_motion");
  const fps = optNum(args, "fps", "l2d_analyze_motion");
  const includePhysics = typeof args.includePhysics === "boolean" ? args.includePhysics : true;
  const project = docStore.get();
  const report = analyzeClipMotion(project, {
    clipId,
    startTime,
    endTime,
    fps,
    targets,
    includePhysics,
  });
  const checkPixelCoverage = parseOptionalBoolean(args.checkPixelCoverage, "l2d_analyze_motion.checkPixelCoverage");
  let pixelCoverage: ReturnType<typeof auditRenderedPixelCoverage> | undefined;
  if (checkPixelCoverage) {
    const camQuery = typeof args.cameraId === "string" ? args.cameraId : typeof args.camera === "string" ? args.camera : undefined;
    if (args.roi !== undefined && camQuery !== undefined) {
      throw new Error("l2d_analyze_motion 中 roi 与 camera 互斥，请仅指定其中一项");
    }
    if (args.pixelScanMode !== undefined && args.pixelScanMode !== "sampled" && args.pixelScanMode !== "frame_by_frame") {
      throw new Error(`l2d_analyze_motion.pixelScanMode 仅支持 sampled/frame_by_frame，收到：${String(args.pixelScanMode)}`);
    }
    if (args.fitMode !== undefined && args.fitMode !== "cover" && args.fitMode !== "contain") {
      throw new Error(`l2d_analyze_motion.fitMode 仅支持 cover/contain，收到：${String(args.fitMode)}`);
    }
    const pixelSampleCount = optNum(args, "pixelSampleCount", "l2d_analyze_motion");
    const pixelWidth = optNum(args, "pixelWidth", "l2d_analyze_motion");
    const pixelHeight = optNum(args, "pixelHeight", "l2d_analyze_motion");
    const scanMode = (args.pixelScanMode as "sampled" | "frame_by_frame" | undefined) ?? (pixelSampleCount !== undefined ? "sampled" : "frame_by_frame");
    const roi = args.roi !== undefined ? validateWorldRoi(args.roi) : undefined;
    const cameraTrack = camQuery ? findCameraTrack(project, camQuery) ?? undefined : undefined;
    if (camQuery && !cameraTrack) throw new Error(`未找到摄影机：${camQuery}`);
    pixelCoverage = auditRenderedPixelCoverage(project, assets.asTextureSource(), {
      clipId,
      scanMode,
      startTime,
      endTime,
      fps,
      sampleCount: pixelSampleCount,
      width: pixelWidth,
      height: pixelHeight,
      includePhysics,
      fitMode: args.fitMode === "contain" ? "contain" : "cover",
      ...(roi ? { roi } : {}),
      ...(cameraTrack ? { cameraTrack } : {}),
    });
  }
  return { result: { ok: true, ...report, ...(pixelCoverage ? { pixelCoverage } : {}) } };
}

const READONLY_CURVE_ACTIONS = new Set(["inspect", "check_loop", "get_curve", "layer_list"]);

const CURVE_INSPECT_ALLOWED = new Set(["action", "clip", "clipId", "parameter", "parameterId", "startTime", "endTime", "sampleRate", "includeSegments"]);
const CURVE_GET_ALLOWED = new Set(["action", "clip", "clipId", "parameter", "parameterId", "startTime", "endTime"]);
const CURVE_LOOP_ALLOWED = new Set(["action", "clip", "clipId", "parameterIds"]);
const CURVE_SMOOTH_ALLOWED = new Set([
  "action",
  "clip",
  "clipId",
  "parameter",
  "parameterId",
  "startTime",
  "endTime",
  "preserveExtrema",
  "preserveTiming",
  "continuity",
  "maxError",
  "windowSize",
  "clampToParameterRange",
  "preventOvershoot",
  "preserveBoundaryContinuity",
  "dryRun",
]);
const CURVE_EDIT_HANDLES_ALLOWED = new Set([
  "action",
  "clip",
  "clipId",
  "parameter",
  "parameterId",
  "edits",
  "allowUnrestricted",
  "clampToParameterRange",
  "dryRun",
]);
const LAYER_LIST_ALLOWED = new Set(["action", "clip", "clipId"]);
const LAYER_CREATE_ALLOWED = new Set(["action", "clip", "clipId", "id", "name", "mode", "weight", "enabled", "locked"]);
const LAYER_UPDATE_ALLOWED = new Set(["action", "clip", "clipId", "layerId", "name", "mode", "weight", "enabled", "solo", "locked"]);
const LAYER_DELETE_ALLOWED = new Set(["action", "clip", "clipId", "layerId"]);
const LAYER_SET_CURVE_ALLOWED = new Set(["action", "clip", "clipId", "layerId", "curve"]);
const LAYER_BAKE_ALLOWED = new Set(["action", "clip", "clipId", "sampleRate", "parameterIds", "dryRun"]);

export function parseOptionalBoolean(val: unknown, label: string): boolean {
  if (val === undefined) return false;
  if (typeof val !== "boolean") {
    throw new Error(`${label} 必须是 boolean（收到 ${typeof val}: ${JSON.stringify(val)}）`);
  }
  return val;
}

/** 判断 l2d_curve_ops / l2d_weight_ops 批次是否包含会改写工程的真实操作（用于动态决定加锁与撤销手势）。 */
export function hasMutatingCurveOp(args: Record<string, unknown>): boolean {
  if (!Array.isArray(args.ops)) return false;
  return args.ops.some((op) => {
    if (!isPlainObject(op)) return false;
    const isDry = parseOptionalBoolean(op.dryRun, "l2d_curve_ops.dryRun");
    const action = typeof op.action === "string" ? op.action : "";
    return !READONLY_CURVE_ACTIONS.has(action) && !isDry;
  });
}

export function hasMutatingWeightOp(args: Record<string, unknown>): boolean {
  if (!Array.isArray(args.ops)) return false;
  return args.ops.some((op) => {
    if (!isPlainObject(op)) return false;
    const isDry = parseOptionalBoolean(op.dryRun, "l2d_weight_ops.dryRun");
    return op.action !== "list_weight_maps" && !isDry;
  });
}

/** l2d_curve_ops：检查曲线导数、完整读取/精修控制柄、边界连续局部平滑与非破坏动画分层。 */
export function execCurveOps(args: Record<string, unknown>, deps: L2dCommandDeps): L2dRpcOutput {
  if (!Array.isArray(args.ops) || args.ops.length === 0) {
    throw new Error("l2d_curve_ops 需要非空 ops 数组");
  }
  const ops = args.ops as Record<string, unknown>[];
  const mutating = hasMutatingCurveOp(args);

  const run = (): L2dRpcOutput => {
    const results: unknown[] = [];
    for (const op of ops) {
      if (!isPlainObject(op)) throw new Error("l2d_curve_ops.ops 每项必须是对象");
      const action = String(op.action ?? "");
      const clipId = typeof op.clipId === "string" ? op.clipId : typeof op.clip === "string" ? op.clip : undefined;
      if (action === "inspect") {
        assertAllowedKeys(op, CURVE_INSPECT_ALLOWED, "l2d_curve_ops.inspect");
        const parameterId = String(op.parameterId ?? op.parameter ?? "").trim();
        if (!parameterId) throw new Error("curve inspect 缺少 parameterId");
        results.push({
          action,
          ...inspectClipCurve(docStore.get(), {
            clipId,
            parameterId,
            startTime: optNum(op, "startTime", "curve.inspect"),
            endTime: optNum(op, "endTime", "curve.inspect"),
            sampleRate: optNum(op, "sampleRate", "curve.inspect"),
            includeSegments: op.includeSegments === undefined ? undefined : parseOptionalBoolean(op.includeSegments, "curve.includeSegments"),
          }),
        });
      } else if (action === "get_curve") {
        assertAllowedKeys(op, CURVE_GET_ALLOWED, "l2d_curve_ops.get_curve");
        const parameterId = String(op.parameterId ?? op.parameter ?? "").trim();
        if (!parameterId) throw new Error("curve get_curve 缺少 parameterId");
        results.push({
          action,
          ...readFullClipCurve(docStore.get(), {
            clipId,
            parameterId,
            startTime: optNum(op, "startTime", "curve.get_curve"),
            endTime: optNum(op, "endTime", "curve.get_curve"),
          }),
        });
      } else if (action === "check_loop") {
        assertAllowedKeys(op, CURVE_LOOP_ALLOWED, "l2d_curve_ops.check_loop");
        const parameterIds = Array.isArray(op.parameterIds)
          ? op.parameterIds.filter((x): x is string => typeof x === "string")
          : undefined;
        results.push({ action, ...checkClipLoopContinuity(docStore.get(), { clipId, parameterIds }) });
      } else if (action === "smooth_curve") {
        assertAllowedKeys(op, CURVE_SMOOTH_ALLOWED, "l2d_curve_ops.smooth_curve");
        const parameterId = String(op.parameterId ?? op.parameter ?? "").trim();
        if (!parameterId) throw new Error("curve smooth_curve 缺少 parameterId");
        const continuity =
          op.continuity === undefined
            ? "monotone"
            : op.continuity === "C1" || op.continuity === "C2" || op.continuity === "monotone"
              ? op.continuity
              : (() => {
                  throw new Error(`smooth_curve.continuity 仅支持 C1/C2/monotone，收到：${String(op.continuity)}`);
                })();
        const opts = {
          clipId,
          parameterId,
          startTime: optNum(op, "startTime", "curve.smooth_curve"),
          endTime: optNum(op, "endTime", "curve.smooth_curve"),
          preserveExtrema: typeof op.preserveExtrema === "boolean" ? op.preserveExtrema : undefined,
          preserveTiming: typeof op.preserveTiming === "boolean" ? op.preserveTiming : undefined,
          continuity: continuity as "C1" | "C2" | "monotone",
          maxError: optNum(op, "maxError", "curve.smooth_curve"),
          windowSize: optNum(op, "windowSize", "curve.smooth_curve"),
          clampToParameterRange: op.clampToParameterRange === undefined ? true : parseOptionalBoolean(op.clampToParameterRange, "curve.clampToParameterRange"),
          preventOvershoot: op.preventOvershoot === undefined ? undefined : parseOptionalBoolean(op.preventOvershoot, "curve.preventOvershoot"),
          preserveBoundaryContinuity:
            op.preserveBoundaryContinuity === undefined ? true : parseOptionalBoolean(op.preserveBoundaryContinuity, "curve.preserveBoundaryContinuity"),
        };
        if (parseOptionalBoolean(op.dryRun, "curve.dryRun")) {
          const clone = structuredClone(docStore.get());
          const out = smoothClipCurve(clone, opts);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_curve_ops", { ops: [op] });
          results.push({ action, dryRun: true, previewToken, ...out });
        } else {
          let out: ReturnType<typeof smoothClipCurve> | null = null;
          docStore.update("AI: 局部平滑动画曲线", (draft) => {
            out = smoothClipCurve(draft, opts);
          });
          results.push({ action, dryRun: false, ...(out ?? {}) });
        }
      } else if (action === "edit_handles") {
        assertAllowedKeys(op, CURVE_EDIT_HANDLES_ALLOWED, "l2d_curve_ops.edit_handles");
        const parameterId = String(op.parameterId ?? op.parameter ?? "").trim();
        if (!parameterId) throw new Error("curve edit_handles 缺少 parameterId");
        if (!Array.isArray(op.edits)) throw new Error("curve edit_handles 缺少 edits 数组");
        const opts = {
          clipId,
          parameterId,
          edits: op.edits as CurveHandleEdit[],
          allowUnrestricted: parseOptionalBoolean(op.allowUnrestricted, "curve.allowUnrestricted"),
          clampToParameterRange:
            op.clampToParameterRange === undefined ? true : parseOptionalBoolean(op.clampToParameterRange, "curve.clampToParameterRange"),
        };
        if (parseOptionalBoolean(op.dryRun, "curve.dryRun")) {
          const clone = structuredClone(docStore.get());
          const out = editCurveSegmentHandles(clone, opts);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_curve_ops", { ops: [op] });
          results.push({ action, dryRun: true, previewToken, ...out });
        } else {
          let out: ReturnType<typeof editCurveSegmentHandles> | null = null;
          docStore.update("AI: 精修曲线控制柄", (draft) => {
            out = editCurveSegmentHandles(draft, opts);
          });
          results.push({ action, dryRun: false, ...(out ?? {}) });
        }
      } else if (action === "layer_list") {
        assertAllowedKeys(op, LAYER_LIST_ALLOWED, "l2d_curve_ops.layer_list");
        results.push({ action, ...listAnimationLayers(docStore.get(), clipId) });
      } else if (action === "layer_create") {
        assertAllowedKeys(op, LAYER_CREATE_ALLOWED, "l2d_curve_ops.layer_create");
        let out: ReturnType<typeof createAnimationLayer> | null = null;
        docStore.update("AI: 创建动画层", (draft) => {
          out = createAnimationLayer(draft, {
            clipId,
            id: typeof op.id === "string" ? op.id : undefined,
            name: String(op.name ?? ""),
            mode: op.mode as "override" | "additive" | undefined,
            weight: optNum(op, "weight", "layer_create"),
            enabled: typeof op.enabled === "boolean" ? op.enabled : undefined,
            locked: typeof op.locked === "boolean" ? op.locked : undefined,
          });
        });
        results.push({ action, ...(out ?? {}) });
      } else if (action === "layer_update") {
        assertAllowedKeys(op, LAYER_UPDATE_ALLOWED, "l2d_curve_ops.layer_update");
        let out: ReturnType<typeof updateAnimationLayer> | null = null;
        docStore.update("AI: 更新动画层", (draft) => {
          out = updateAnimationLayer(draft, {
            clipId,
            layerId: String(op.layerId ?? ""),
            name: typeof op.name === "string" ? op.name : undefined,
            mode: op.mode as "override" | "additive" | undefined,
            weight: optNum(op, "weight", "layer_update"),
            enabled: typeof op.enabled === "boolean" ? op.enabled : undefined,
            solo: typeof op.solo === "boolean" ? op.solo : undefined,
            locked: typeof op.locked === "boolean" ? op.locked : undefined,
          });
        });
        results.push({ action, ...(out ?? {}) });
      } else if (action === "layer_delete") {
        assertAllowedKeys(op, LAYER_DELETE_ALLOWED, "l2d_curve_ops.layer_delete");
        let out: ReturnType<typeof deleteAnimationLayer> | null = null;
        docStore.update("AI: 删除动画层", (draft) => {
          out = deleteAnimationLayer(draft, { clipId, layerId: String(op.layerId ?? "") });
        });
        results.push({ action, ...(out ?? {}) });
      } else if (action === "layer_set_curve") {
        assertAllowedKeys(op, LAYER_SET_CURVE_ALLOWED, "l2d_curve_ops.layer_set_curve");
        const curve = validateLayerCurve(op.curve);
        let out: ReturnType<typeof setLayerCurve> | null = null;
        docStore.update("AI: 写入动画层曲线", (draft) => {
          out = setLayerCurve(draft, {
            clipId,
            layerId: String(op.layerId ?? ""),
            curve,
          });
        });
        results.push({ action, ...(out ?? {}) });
      } else if (action === "layer_bake") {
        assertAllowedKeys(op, LAYER_BAKE_ALLOWED, "l2d_curve_ops.layer_bake");
        const bakeOpts = {
          clipId,
          sampleRate: optNum(op, "sampleRate", "layer_bake"),
          parameterIds: Array.isArray(op.parameterIds)
            ? op.parameterIds.filter((x): x is string => typeof x === "string")
            : undefined,
        };
        if (parseOptionalBoolean(op.dryRun, "layer_bake.dryRun")) {
          const clone = structuredClone(docStore.get());
          const out = bakeAnimationLayersToClip(clone, bakeOpts);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_curve_ops", { ops: [op] });
          results.push({ action, dryRun: true, previewToken, ...out });
        } else {
          let out: ReturnType<typeof bakeAnimationLayersToClip> | null = null;
          docStore.update("AI: 烘焙动画层至主轨", (draft) => {
            out = bakeAnimationLayersToClip(draft, bakeOpts);
          });
          results.push({ action, dryRun: false, ...(out ?? {}) });
        }
      } else {
        throw new Error(`不支持的 l2d_curve_ops action：${action}`);
      }
    }
    return { result: { ok: true, results } };
  };

  return mutating ? runAtomicBatch("AI: 优化动画曲线", run) : run();
}

const WEIGHT_CREATE_ALLOWED = new Set([
  "action",
  "mesh",
  "name",
  "id",
  "mode",
  "seeds",
  "pins",
  "pathId",
  "polyline",
  "rect",
  "polygon",
  "radius",
  "falloff",
  "invert",
  "normalize",
  "dryRun",
]);
const WEIGHT_SMOOTH_ALLOWED = new Set(["action", "mesh", "name", "id", "iterations", "factor", "dryRun"]);
const WEIGHT_MIRROR_ALLOWED = new Set(["action", "mesh", "sourceName", "targetName", "axisX", "dryRun"]);
const WEIGHT_DELETE_ALLOWED = new Set(["action", "mesh", "name", "id", "dryRun"]);
const WEIGHT_LIST_ALLOWED = new Set(["action", "mesh"]);
const SURFACE_TRANSFER_ALLOWED = new Set([
  "action",
  "source",
  "sourceMeshId",
  "target",
  "targetMeshId",
  "mode",
  "transferOffsets",
  "replaceOffsets",
  "transferBlendShapes",
  "parameterIds",
  "preserveOffset",
  "followRotation",
  "followScale",
  "strength",
  "maxAttachDistance",
  "maxShiftPx",
  "weightMapName",
  "dryRun",
]);

/** l2d_weight_ops：测地局部权重组 CRUD 与表面附着/形变传递（支持 dryRun 预演并签发 previewToken）。 */
export function execWeightOps(args: Record<string, unknown>, deps: L2dCommandDeps): L2dRpcOutput {
  if (!Array.isArray(args.ops) || args.ops.length === 0) {
    throw new Error("l2d_weight_ops 需要非空 ops 数组");
  }
  const ops = args.ops as Record<string, unknown>[];
  const mutating = hasMutatingWeightOp(args);

  const run = (): L2dRpcOutput => {
    const results: unknown[] = [];
    for (const op of ops) {
      if (!isPlainObject(op)) throw new Error("l2d_weight_ops.ops 每项必须是对象");
      const action = String(op.action ?? "");
      const dryRun = parseOptionalBoolean(op.dryRun, `l2d_weight_ops.${action || "op"}.dryRun`);
      if (action === "list_weight_maps") {
        assertAllowedKeys(op, WEIGHT_LIST_ALLOWED, "l2d_weight_ops.list_weight_maps");
        const mesh = typeof op.mesh === "string" && op.mesh.trim() ? op.mesh.trim() : undefined;
        results.push({ action, groups: listWeightMaps(docStore.get(), mesh) });
      } else if (action === "create_weight_map") {
        assertAllowedKeys(op, WEIGHT_CREATE_ALLOWED, "l2d_weight_ops.create_weight_map");
        const spec: CreateWeightMapSpec = {
          mesh: String(op.mesh ?? "").trim(),
          name: String(op.name ?? op.id ?? "").trim(),
          mode: (typeof op.mode === "string" ? op.mode : "geodesic") as WeightMapMode,
          seeds: Array.isArray(op.seeds) ? (op.seeds as CreateWeightMapSpec["seeds"]) : undefined,
          pins: Array.isArray(op.pins) ? (op.pins as CreateWeightMapSpec["pins"]) : undefined,
          pathId: typeof op.pathId === "string" ? op.pathId : undefined,
          polyline: Array.isArray(op.polyline) ? (op.polyline as Array<[number, number]>) : undefined,
          rect: isPlainObject(op.rect) ? (op.rect as CreateWeightMapSpec["rect"]) : undefined,
          polygon: Array.isArray(op.polygon) ? (op.polygon as Array<[number, number]>) : undefined,
          radius: optNum(op, "radius", "create_weight_map"),
          falloff: (typeof op.falloff === "string" ? op.falloff : "smooth") as WeightFalloff,
          invert: op.invert === true,
          normalize: op.normalize === true,
        };
        const summarize = (g: { name: string; mesh: string; kind: string; weights: number[] }) => ({
          name: g.name,
          mesh: g.mesh,
          kind: g.kind,
          vertexCount: g.weights.length,
          nonZeroCount: g.weights.filter((w) => w > 1e-4).length,
          maxWeight: g.weights.length ? Math.max(...g.weights) : 0,
        });
        if (dryRun) {
          const clone = structuredClone(docStore.get());
          const g = createWeightMap(clone, spec);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_weight_ops", { ops: [op] });
          results.push({ action, dryRun: true, previewToken, ...summarize(g) });
        } else {
          let created: ReturnType<typeof createWeightMap> | null = null;
          docStore.update("AI: 创建测地权重图", (draft) => {
            created = createWeightMap(draft, spec);
          });
          results.push({ action, dryRun: false, ...summarize(created!) });
        }
      } else if (action === "smooth_weight_map") {
        assertAllowedKeys(op, WEIGHT_SMOOTH_ALLOWED, "l2d_weight_ops.smooth_weight_map");
        const mesh = String(op.mesh ?? "").trim();
        const name = String(op.name ?? op.id ?? "").trim();
        const iters = optNum(op, "iterations", "smooth_weight_map");
        const factor = optNum(op, "factor", "smooth_weight_map");
        if (dryRun) {
          const clone = structuredClone(docStore.get());
          const g = smoothWeightMap(clone, mesh, name, iters, factor);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_weight_ops", { ops: [op] });
          results.push({ action, dryRun: true, previewToken, mesh, name, nonZeroCount: g.weights.filter((w) => w > 1e-4).length });
        } else {
          let g: ReturnType<typeof smoothWeightMap> | null = null;
          docStore.update("AI: 平滑权重图", (draft) => {
            g = smoothWeightMap(draft, mesh, name, iters, factor);
          });
          results.push({ action, dryRun: false, mesh, name, nonZeroCount: g!.weights.filter((w) => w > 1e-4).length });
        }
      } else if (action === "mirror_weight_map") {
        assertAllowedKeys(op, WEIGHT_MIRROR_ALLOWED, "l2d_weight_ops.mirror_weight_map");
        const mesh = String(op.mesh ?? "").trim();
        const srcName = String(op.sourceName ?? "").trim();
        const dstName = String(op.targetName ?? "").trim();
        const axisX = optNum(op, "axisX", "mirror_weight_map");
        if (dryRun) {
          const clone = structuredClone(docStore.get());
          const g = mirrorWeightMap(clone, mesh, srcName, dstName, axisX);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_weight_ops", { ops: [op] });
          results.push({ action, dryRun: true, previewToken, mesh, name: g.name, nonZeroCount: g.weights.filter((w) => w > 1e-4).length });
        } else {
          let g: ReturnType<typeof mirrorWeightMap> | null = null;
          docStore.update("AI: 镜像权重图", (draft) => {
            g = mirrorWeightMap(draft, mesh, srcName, dstName, axisX);
          });
          results.push({ action, dryRun: false, mesh, name: g!.name, nonZeroCount: g!.weights.filter((w) => w > 1e-4).length });
        }
      } else if (action === "delete_weight_map") {
        assertAllowedKeys(op, WEIGHT_DELETE_ALLOWED, "l2d_weight_ops.delete_weight_map");
        const mesh = String(op.mesh ?? "").trim();
        const name = String(op.name ?? op.id ?? "").trim();
        if (dryRun) {
          const clone = structuredClone(docStore.get());
          const removed = deleteWeightMap(clone, mesh, name);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_weight_ops", { ops: [op] });
          results.push({ action, dryRun: true, previewToken, mesh, name, removed });
        } else {
          let removed = false;
          docStore.update("AI: 删除权重图", (draft) => {
            removed = deleteWeightMap(draft, mesh, name);
          });
          results.push({ action, dryRun: false, mesh, name, removed });
        }
      } else if (action === "surface_attach" || action === "shape_transfer") {
        assertAllowedKeys(op, SURFACE_TRANSFER_ALLOWED, `l2d_weight_ops.${action}`);
        const sourceMeshId = String(op.sourceMeshId ?? op.source ?? "").trim();
        const targetMeshId = String(op.targetMeshId ?? op.target ?? "").trim();
        if (op.mode !== undefined && op.mode !== "barycentric" && op.mode !== "nearest_tri") {
          throw new Error(`l2d_weight_ops.${action}.mode 不支持 "${String(op.mode)}"（允许：barycentric/nearest_tri）`);
        }
        const replaceOffsets = parseOptionalBoolean(op.replaceOffsets, `${action}.replaceOffsets`);
        const spec = {
          sourceMeshId,
          targetMeshId,
          mode: (op.mode ?? "barycentric") as "barycentric" | "nearest_tri",
          transferOffsets: typeof op.transferOffsets === "boolean" ? op.transferOffsets : true,
          replaceOffsets,
          transferBlendShapes: typeof op.transferBlendShapes === "boolean" ? op.transferBlendShapes : true,
          parameterIds: Array.isArray(op.parameterIds)
            ? op.parameterIds.filter((x): x is string => typeof x === "string")
            : undefined,
          preserveOffset: typeof op.preserveOffset === "boolean" ? op.preserveOffset : true,
          followRotation: optNum(op, "followRotation", action),
          followScale: optNum(op, "followScale", action),
          strength: optNum(op, "strength", action),
          maxAttachDistance: optNum(op, "maxAttachDistance", action),
          maxShiftPx: optNum(op, "maxShiftPx", action),
          weightMapName: typeof op.weightMapName === "string" ? op.weightMapName : undefined,
        };
        if (spec.strength !== undefined && (spec.strength < 0 || spec.strength > 1)) {
          throw new Error(`${action}.strength 必须在 0..1 之间`);
        }
        if (spec.maxAttachDistance !== undefined && spec.maxAttachDistance <= 0) {
          throw new Error(`${action}.maxAttachDistance 必须是正数`);
        }
        if (spec.maxShiftPx !== undefined && spec.maxShiftPx <= 0) {
          throw new Error(`${action}.maxShiftPx 必须是正数`);
        }
        if (dryRun) {
          const clone = structuredClone(docStore.get());
          const out = transferSurfaceDeformation(clone, spec);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_weight_ops", { ops: [op] });
          results.push({ action, dryRun: true, previewToken, willModifyMeshes: [targetMeshId], ...out });
        } else {
          let out: ReturnType<typeof transferSurfaceDeformation> | null = null;
          docStore.update("AI: 表面附着与形变传递", (draft) => {
            out = transferSurfaceDeformation(draft, spec);
          });
          results.push({ action, dryRun: false, ...(out ?? {}) });
        }
      } else {
        throw new Error(`不支持的 l2d_weight_ops action：${action}`);
      }
    }
    return { result: { ok: true, results } };
  };

  return mutating ? runAtomicBatch("AI: 编辑权重与表面附着", run) : run();
}

/**
 * 关节检测/枢轴拟合/连续性审查 与 智能 Glue 接缝/权重平滑/压力预览 RPC 分发助手。
 *
 * 复用在 l2d_deformer_ops 与 l2d_mesh_ops 中，保持 MCP 顶层工具数量收敛在 28 个。
 */

import {
  autoCreateGlue,
  detectJointCenter,
  detectSeamPairs,
  fitRotationPivot,
  inspectJointContinuity,
  previewGlueStress,
  smoothGlueWeights,
} from "../../../../packages/live2d-editor/src/core/jointGlue";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type { L2dCommandDeps } from "../types";
import { assertAllowedKeys, parseOptionalBoolean } from "./motion-analysis-ops";
import { txManager } from "./transaction-ops";

const READONLY_DEFORMER_ACTIONS = new Set(["detect_joint", "inspect_joint", "solve_ik"]);
const READONLY_MESH_ACTIONS = new Set(["detect_seam", "preview_glue_stress"]);

const DETECT_JOINT_ALLOWED = new Set(["action", "upperMeshId", "lowerMeshId", "maxDistance", "topK"]);
const FIT_PIVOT_ALLOWED = new Set([
  "action",
  "id",
  "deformerId",
  "deformer",
  "pivot",
  "upperMeshId",
  "lowerMeshId",
  "maxDistance",
  "zeroTranslation",
  "dryRun",
]);
const INSPECT_JOINT_ALLOWED = new Set(["action", "id", "deformerId", "deformer", "upperMeshId", "lowerMeshId", "poses"]);

const DETECT_SEAM_ALLOWED = new Set(["action", "meshA", "meshB", "maxDistance", "maxPairs", "biasA"]);
const AUTO_GLUE_ALLOWED = new Set(["action", "id", "glueId", "meshA", "meshB", "maxDistance", "maxPairs", "biasA", "intensity", "dryRun"]);
const SMOOTH_GLUE_ALLOWED = new Set(["action", "id", "glueId", "iterations", "factor", "dryRun"]);
const PREVIEW_GLUE_ALLOWED = new Set(["action", "id", "glueId", "clip", "clipId", "poses", "samples"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asOptFinite(obj: Record<string, unknown>, key: string, label: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}.${key} 必须是有限数字`);
  return v;
}

function asOptPoses(raw: unknown, label: string): Record<string, number>[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${label} 必须是姿态对象数组`);
  return raw.map((item, i) => {
    if (!isPlainObject(item)) throw new Error(`${label}[${i}] 必须是对象`);
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(item)) {
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}[${i}]["${k}"] 必须是有限数字`);
      out[k] = v;
    }
    return out;
  });
}

function parsePivotVec(raw: unknown, label: string): [number, number] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw) && raw.length === 2 && typeof raw[0] === "number" && typeof raw[1] === "number") {
    return [raw[0], raw[1]];
  }
  if (isPlainObject(raw) && typeof raw.x === "number" && typeof raw.y === "number") {
    return [raw.x, raw.y];
  }
  throw new Error(`${label}.pivot 必须是 [x, y] 或 { x, y }`);
}

/** 判断 l2d_deformer_ops 批次是否会修改工程；严格校验 dryRun 布尔类型并禁止同批混用预演与真实写。 */
export function hasMutatingDeformerOp(args: Record<string, unknown>): boolean {
  if (!Array.isArray(args.ops)) return true;
  let hasDry = false;
  let hasRealMut = false;
  for (const op of args.ops) {
    if (!isPlainObject(op)) continue;
    const isDry = parseOptionalBoolean(op.dryRun, "l2d_deformer_ops.dryRun");
    if (READONLY_DEFORMER_ACTIONS.has(String(op.action ?? ""))) continue;
    if (isDry === true) hasDry = true;
    else hasRealMut = true;
  }
  if (hasDry && hasRealMut) {
    throw new Error("l2d_deformer_ops 同一批次禁止混用 dryRun 预演与真实写操作，请拆分调用");
  }
  return hasRealMut;
}

/** 判断 l2d_mesh_ops 批次是否会修改工程；严格校验 dryRun 布尔类型。 */
export function hasMutatingMeshOp(args: Record<string, unknown>): boolean {
  if (!Array.isArray(args.ops)) return true;
  return args.ops.some((op) => {
    if (!isPlainObject(op)) return false;
    const isDry = parseOptionalBoolean(op.dryRun, "l2d_mesh_ops.dryRun");
    return !READONLY_MESH_ACTIONS.has(String(op.action ?? "")) && isDry !== true;
  });
}

/** 分发 l2d_deformer_ops 中新增的关节检测/拟合/连续性检查动作；未命中返回 null。 */
export function execDeformerJointAction(
  action: string,
  id: string,
  op: Record<string, unknown>,
  deps: L2dCommandDeps,
): Record<string, unknown> | null {
  if (action === "detect_joint") {
    assertAllowedKeys(op, DETECT_JOINT_ALLOWED, "l2d_deformer_ops.detect_joint");
    const upper = String(op.upperMeshId ?? "").trim();
    const lower = String(op.lowerMeshId ?? "").trim();
    if (!upper || !lower) throw new Error("detect_joint 需要 upperMeshId 和 lowerMeshId");
    return {
      action,
      ...detectJointCenter(docStore.get(), upper, lower, {
        maxDistance: asOptFinite(op, "maxDistance", action),
        topK: asOptFinite(op, "topK", action),
      }),
    };
  }

  if (action === "fit_pivot") {
    assertAllowedKeys(op, FIT_PIVOT_ALLOWED, "l2d_deformer_ops.fit_pivot");
    if (!id) throw new Error("fit_pivot 缺少 RotationDeformer id/deformerId/deformer");
    const isDry = parseOptionalBoolean(op.dryRun, "fit_pivot.dryRun") === true;
    const spec = {
      pivot: parsePivotVec(op.pivot, action),
      upperMeshId: typeof op.upperMeshId === "string" && op.upperMeshId.trim() ? op.upperMeshId.trim() : undefined,
      lowerMeshId: typeof op.lowerMeshId === "string" && op.lowerMeshId.trim() ? op.lowerMeshId.trim() : undefined,
      maxDistance: asOptFinite(op, "maxDistance", action),
      zeroTranslation: parseOptionalBoolean(op.zeroTranslation, "fit_pivot.zeroTranslation"),
    };
    if (isDry) {
      const clone = structuredClone(docStore.get());
      const out = fitRotationPivot(clone, id, spec);
      const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_deformer_ops", { ops: [op] });
      return { action, dryRun: true, previewToken, ...out };
    }
    let out: Record<string, unknown> = {};
    docStore.update("AI: 拟合旋转关节枢轴", (draft) => {
      out = fitRotationPivot(draft, id, spec);
    });
    return { action, ...out };
  }

  if (action === "inspect_joint") {
    assertAllowedKeys(op, INSPECT_JOINT_ALLOWED, "l2d_deformer_ops.inspect_joint");
    if (!id) throw new Error("inspect_joint 缺少 RotationDeformer id/deformerId/deformer");
    return {
      action,
      ...inspectJointContinuity(docStore.get(), id, {
        upperMeshId: typeof op.upperMeshId === "string" && op.upperMeshId.trim() ? op.upperMeshId.trim() : undefined,
        lowerMeshId: typeof op.lowerMeshId === "string" && op.lowerMeshId.trim() ? op.lowerMeshId.trim() : undefined,
        poses: asOptPoses(op.poses, "inspect_joint.poses"),
      }),
    };
  }

  return null;
}

/** 分发 l2d_mesh_ops 中新增的智能 Glue 动作；未命中返回 null。 */
export function execMeshGlueAction(
  action: string,
  id: string,
  op: Record<string, unknown>,
  deps: L2dCommandDeps,
): Record<string, unknown> | null {
  if (action === "detect_seam") {
    assertAllowedKeys(op, DETECT_SEAM_ALLOWED, "l2d_mesh_ops.detect_seam");
    const meshA = String(op.meshA ?? "").trim();
    const meshB = String(op.meshB ?? "").trim();
    if (!meshA || !meshB) throw new Error("detect_seam 需要 meshA 和 meshB");
    return {
      action,
      ...detectSeamPairs(docStore.get(), meshA, meshB, {
        maxDistance: asOptFinite(op, "maxDistance", action),
        maxPairs: asOptFinite(op, "maxPairs", action),
        biasA: asOptFinite(op, "biasA", action),
      }),
    };
  }

  if (action === "auto_glue") {
    assertAllowedKeys(op, AUTO_GLUE_ALLOWED, "l2d_mesh_ops.auto_glue");
    const meshA = String(op.meshA ?? "").trim();
    const meshB = String(op.meshB ?? "").trim();
    if (!meshA || !meshB) throw new Error("auto_glue 需要 meshA 和 meshB");
    const isDry = parseOptionalBoolean(op.dryRun, "auto_glue.dryRun") === true;
    const spec = {
      id: typeof (op.glueId ?? op.id) === "string" ? String(op.glueId ?? op.id).trim() || undefined : undefined,
      maxDistance: asOptFinite(op, "maxDistance", action),
      maxPairs: asOptFinite(op, "maxPairs", action),
      biasA: asOptFinite(op, "biasA", action),
      intensity: asOptFinite(op, "intensity", action),
    };
    if (isDry) {
      const clone = structuredClone(docStore.get());
      const out = autoCreateGlue(clone, meshA, meshB, spec);
      const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_mesh_ops", { ops: [op] });
      return { action, dryRun: true, previewToken, ...out };
    }
    let out: Record<string, unknown> = {};
    docStore.update("AI: 自动创建 Glue 接缝", (draft) => {
      out = autoCreateGlue(draft, meshA, meshB, spec);
    });
    return { action, ...out };
  }

  if (action === "smooth_glue_weight") {
    assertAllowedKeys(op, SMOOTH_GLUE_ALLOWED, "l2d_mesh_ops.smooth_glue_weight");
    const gid = String(op.glueId ?? id).trim();
    if (!gid) throw new Error("smooth_glue_weight 缺少 glueId/id");
    const isDry = parseOptionalBoolean(op.dryRun, "smooth_glue_weight.dryRun") === true;
    const spec = {
      iterations: asOptFinite(op, "iterations", action),
      factor: asOptFinite(op, "factor", action),
    };
    if (isDry) {
      const clone = structuredClone(docStore.get());
      const out = smoothGlueWeights(clone, gid, spec);
      const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_mesh_ops", { ops: [op] });
      return { action, dryRun: true, previewToken, ...out };
    }
    let out: Record<string, unknown> = {};
    docStore.update("AI: 平滑 Glue 接缝权重", (draft) => {
      out = smoothGlueWeights(draft, gid, spec);
    });
    return { action, ...out };
  }

  if (action === "preview_glue_stress") {
    assertAllowedKeys(op, PREVIEW_GLUE_ALLOWED, "l2d_mesh_ops.preview_glue_stress");
    const gid = String(op.glueId ?? id).trim();
    if (!gid) throw new Error("preview_glue_stress 缺少 glueId/id");
    return {
      action,
      ...previewGlueStress(docStore.get(), gid, {
        clipId: typeof op.clipId === "string" ? op.clipId : typeof op.clip === "string" ? op.clip : undefined,
        poses: asOptPoses(op.poses, "preview_glue_stress.poses"),
        samples: asOptFinite(op, "samples", action),
      }),
    };
  }

  return null;
}

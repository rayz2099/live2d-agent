/**
 * 变体切换、表情（.exp3.json）、互斥姿态组（.pose3.json）与命中区 RPC 分发器（l2d_variant_ops）。
 *
 * 严格校验各 action 的允许字段与 dryRun 布尔类型；所有写操作支持 dryRun 克隆预演并签发 previewToken。
 */

import {
  createVariantSwitch,
  deleteExpression,
  deleteHitArea,
  evaluateExpressionParams,
  getPoseDef,
  listExpressions,
  listHitAreas,
  resolvePosePartOpacities,
  setPoseDef,
  upsertExpression,
  upsertHitArea,
  type CreateVariantSwitchSpec,
  type SetPoseSpec,
  type UpsertExpressionSpec,
  type UpsertHitAreaSpec,
} from "../../../../packages/live2d-editor/src/core/variantOps";
import type { ExpressionBlend } from "../../../../packages/live2d-editor/src/core/model";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type { L2dCommandDeps, L2dRpcOutput } from "../types";
import { runAtomicBatch } from "./curvature-ops";
import { assertAllowedKeys, parseOptionalBoolean } from "./motion-analysis-ops";
import { txManager } from "./transaction-ops";

export const READONLY_VARIANT_ACTIONS = new Set([
  "list_expressions",
  "eval_expression",
  "get_pose",
  "resolve_pose",
  "list_hit_areas",
]);

const LIST_EXPR_ALLOWED = new Set(["action"]);
const UPSERT_EXPR_ALLOWED = new Set(["action", "id", "name", "fadeIn", "fadeOut", "parameters", "replace", "dryRun"]);
const DELETE_EXPR_ALLOWED = new Set(["action", "id", "dryRun"]);
const EVAL_EXPR_ALLOWED = new Set(["action", "id", "expressionId", "weight", "baseParams"]);
const GET_POSE_ALLOWED = new Set(["action"]);
const SET_POSE_ALLOWED = new Set(["action", "fadeIn", "groups", "dryRun"]);
const RESOLVE_POSE_ALLOWED = new Set(["action", "activeParts"]);
const VARIANT_SWITCH_ALLOWED = new Set([
  "action",
  "parameterId",
  "parameterName",
  "variants",
  "discrete",
  "defaultIndex",
  "syncPose",
  "replace",
  "dryRun",
]);
const LIST_HIT_ALLOWED = new Set(["action"]);
const UPSERT_HIT_ALLOWED = new Set(["action", "id", "name", "meshes", "replace", "dryRun"]);
const DELETE_HIT_ALLOWED = new Set(["action", "id", "dryRun"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asOptFinite(obj: Record<string, unknown>, key: string, label: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}.${key} 必须是有限数字`);
  return v;
}

function parseOptionalStringArray(raw: unknown, label: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) {
    throw new Error(`${label} 必须是字符串数组`);
  }
  return raw as string[];
}

function parseOptionalNumberMap(raw: unknown, label: string): Record<string, number> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) throw new Error(`${label} 必须是对象`);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}["${k}"] 必须是有限数字`);
    out[k] = v;
  }
  return out;
}

/** 判断 l2d_variant_ops 批次是否包含真实写操作，并严格校验 dryRun 类型与禁止混用。 */
export function hasMutatingVariantOp(args: Record<string, unknown>): boolean {
  if (!Array.isArray(args.ops)) return true;
  let hasDry = false;
  let hasRealMut = false;
  for (const op of args.ops) {
    if (!isPlainObject(op)) continue;
    const isDry = parseOptionalBoolean(op.dryRun, "l2d_variant_ops.dryRun");
    if (READONLY_VARIANT_ACTIONS.has(String(op.action ?? ""))) continue;
    if (isDry === true) hasDry = true;
    else hasRealMut = true;
  }
  if (hasDry && hasRealMut) {
    throw new Error("l2d_variant_ops 同一批次禁止混用 dryRun 预演与真实写操作，请拆分调用");
  }
  return hasRealMut;
}

function parseUpsertExpressionSpec(op: Record<string, unknown>): UpsertExpressionSpec {
  if (!Array.isArray(op.parameters)) throw new Error("upsert_expression.parameters 必须是数组");
  return {
    id: String(op.id ?? ""),
    name: typeof op.name === "string" ? op.name : undefined,
    fadeIn: asOptFinite(op, "fadeIn", "upsert_expression"),
    fadeOut: asOptFinite(op, "fadeOut", "upsert_expression"),
    replace: parseOptionalBoolean(op.replace, "upsert_expression.replace"),
    parameters: op.parameters.map((item, i) => {
      if (!isPlainObject(item)) throw new Error(`upsert_expression.parameters[${i}] 必须是对象`);
      if (typeof item.value !== "number" || !Number.isFinite(item.value)) {
        throw new Error(`upsert_expression.parameters[${i}].value 必须是有限数字`);
      }
      return {
        parameter: String(item.parameter ?? ""),
        blend: String(item.blend ?? "") as ExpressionBlend,
        value: item.value,
      };
    }),
  };
}

function parseSetPoseSpec(op: Record<string, unknown>): SetPoseSpec {
  if (!Array.isArray(op.groups)) throw new Error("set_pose.groups 必须是二维数组");
  return {
    fadeIn: asOptFinite(op, "fadeIn", "set_pose"),
    groups: op.groups.map((grp, gi) => {
      if (!Array.isArray(grp)) throw new Error(`set_pose.groups[${gi}] 必须是数组`);
      return grp.map((entry, ei) => {
        if (!isPlainObject(entry)) throw new Error(`set_pose.groups[${gi}][${ei}] 必须是对象`);
        return {
          part: String(entry.part ?? ""),
          links: parseOptionalStringArray(entry.links, `set_pose.groups[${gi}][${ei}].links`),
        };
      });
    }),
  };
}

function parseVariantSwitchSpec(op: Record<string, unknown>): CreateVariantSwitchSpec {
  if (!Array.isArray(op.variants)) throw new Error("create_variant_switch.variants 必须是数组");
  return {
    parameterId: String(op.parameterId ?? ""),
    parameterName: typeof op.parameterName === "string" ? op.parameterName : undefined,
    discrete: parseOptionalBoolean(op.discrete, "create_variant_switch.discrete"),
    defaultIndex: asOptFinite(op, "defaultIndex", "create_variant_switch"),
    syncPose: parseOptionalBoolean(op.syncPose, "create_variant_switch.syncPose"),
    replace: parseOptionalBoolean(op.replace, "create_variant_switch.replace"),
    variants: op.variants.map((v, i) => {
      if (!isPlainObject(v)) throw new Error(`create_variant_switch.variants[${i}] 必须是对象`);
      return {
        label: typeof v.label === "string" ? v.label : undefined,
        parts: parseOptionalStringArray(v.parts, `create_variant_switch.variants[${i}].parts`),
        meshes: parseOptionalStringArray(v.meshes, `create_variant_switch.variants[${i}].meshes`),
      };
    }),
  };
}

function runSingleVariantOp(op: Record<string, unknown>, deps: L2dCommandDeps): Record<string, unknown> {
  const action = String(op.action ?? "").trim();
  const isDry = parseOptionalBoolean(op.dryRun, `l2d_variant_ops.${action}.dryRun`) === true;

  if (action === "list_expressions") {
    assertAllowedKeys(op, LIST_EXPR_ALLOWED, "l2d_variant_ops.list_expressions");
    return { action, ...listExpressions(docStore.get()) };
  }
  if (action === "eval_expression") {
    assertAllowedKeys(op, EVAL_EXPR_ALLOWED, "l2d_variant_ops.eval_expression");
    const id = String(op.expressionId ?? op.id ?? "");
    return {
      action,
      ...evaluateExpressionParams(docStore.get(), id, {
        weight: asOptFinite(op, "weight", action),
        baseParams: parseOptionalNumberMap(op.baseParams, "eval_expression.baseParams"),
      }),
    };
  }
  if (action === "get_pose") {
    assertAllowedKeys(op, GET_POSE_ALLOWED, "l2d_variant_ops.get_pose");
    return { action, ...getPoseDef(docStore.get()) };
  }
  if (action === "resolve_pose") {
    assertAllowedKeys(op, RESOLVE_POSE_ALLOWED, "l2d_variant_ops.resolve_pose");
    const activeParts = parseOptionalStringArray(op.activeParts, "resolve_pose.activeParts") ?? [];
    return { action, ...resolvePosePartOpacities(docStore.get(), activeParts) };
  }
  if (action === "list_hit_areas") {
    assertAllowedKeys(op, LIST_HIT_ALLOWED, "l2d_variant_ops.list_hit_areas");
    return { action, ...listHitAreas(docStore.get()) };
  }

  const runMutation = <T extends Record<string, unknown>>(
    label: string,
    fn: (draft: ReturnType<typeof docStore.get>) => T,
  ): Record<string, unknown> => {
    if (isDry) {
      const clone = structuredClone(docStore.get());
      const out = fn(clone);
      const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_variant_ops", { ops: [op] });
      return { action, dryRun: true, previewToken, ...out };
    }
    let out: T | null = null;
    docStore.update(label, (draft) => {
      out = fn(draft);
    });
    return { action, ...(out as unknown as Record<string, unknown>) };
  };

  if (action === "upsert_expression") {
    assertAllowedKeys(op, UPSERT_EXPR_ALLOWED, "l2d_variant_ops.upsert_expression");
    const spec = parseUpsertExpressionSpec(op);
    return runMutation("AI: 编辑表情定义", (draft) => upsertExpression(draft, spec));
  }
  if (action === "delete_expression") {
    assertAllowedKeys(op, DELETE_EXPR_ALLOWED, "l2d_variant_ops.delete_expression");
    const id = String(op.id ?? "");
    return runMutation("AI: 删除表情定义", (draft) => deleteExpression(draft, id));
  }
  if (action === "set_pose") {
    assertAllowedKeys(op, SET_POSE_ALLOWED, "l2d_variant_ops.set_pose");
    const spec = parseSetPoseSpec(op);
    return runMutation("AI: 配置 Pose 互斥组", (draft) => setPoseDef(draft, spec));
  }
  if (action === "create_variant_switch") {
    assertAllowedKeys(op, VARIANT_SWITCH_ALLOWED, "l2d_variant_ops.create_variant_switch");
    const spec = parseVariantSwitchSpec(op);
    return runMutation("AI: 创建变体开关", (draft) => createVariantSwitch(draft, spec));
  }
  if (action === "upsert_hit_area") {
    assertAllowedKeys(op, UPSERT_HIT_ALLOWED, "l2d_variant_ops.upsert_hit_area");
    const spec: UpsertHitAreaSpec = {
      id: String(op.id ?? ""),
      name: typeof op.name === "string" ? op.name : undefined,
      meshes: parseOptionalStringArray(op.meshes, "upsert_hit_area.meshes") ?? [],
      replace: parseOptionalBoolean(op.replace, "upsert_hit_area.replace"),
    };
    return runMutation("AI: 编辑 HitArea 命中区", (draft) => upsertHitArea(draft, spec));
  }
  if (action === "delete_hit_area") {
    assertAllowedKeys(op, DELETE_HIT_ALLOWED, "l2d_variant_ops.delete_hit_area");
    const id = String(op.id ?? "");
    return runMutation("AI: 删除 HitArea 命中区", (draft) => deleteHitArea(draft, id));
  }

  throw new Error(
    `不支持的 l2d_variant_ops action：${action}（支持：list_expressions/upsert_expression/delete_expression/eval_expression/get_pose/set_pose/resolve_pose/create_variant_switch/list_hit_areas/upsert_hit_area/delete_hit_area）`,
  );
}

/** l2d_variant_ops：批量管理表情、姿态互斥组、变体开关与 HitArea。 */
export function execVariantOps(args: Record<string, unknown>, deps: L2dCommandDeps): L2dRpcOutput {
  if (!Array.isArray(args.ops) || args.ops.length === 0) {
    throw new Error("l2d_variant_ops 需要非空 ops 数组");
  }
  const ops = args.ops;
  const mutating = hasMutatingVariantOp(args);
  const run = (): L2dRpcOutput => {
    const results = ops.map((raw, i) => {
      if (!isPlainObject(raw)) throw new Error(`l2d_variant_ops.ops[${i}] 必须是对象`);
      return runSingleVariantOp(raw, deps);
    });
    return { result: { ok: true, results } };
  };
  return mutating ? runAtomicBatch("AI: 编辑变体/表情/姿态", run) : run();
}

/**
 * 2D 双骨解析 IK RPC 分发助手（复用在 l2d_deformer_ops 内，保持 MCP 顶层工具数量收敛在 28 个）。
 */

import {
  applyTwoBoneIkToKeyform,
  bakeTwoBoneIkToClip,
  solveTwoBoneIk2d,
  type IkBendDirection,
  type IkLimits,
} from "../../../../packages/live2d-editor/src/core/ik2d";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type { L2dCommandDeps } from "../types";
import { assertAllowedKeys, parseOptionalBoolean } from "./motion-analysis-ops";
import { txManager } from "./transaction-ops";

const SOLVE_IK_ALLOWED = new Set([
  "action",
  "rootId",
  "midId",
  "endId",
  "endLocal",
  "target",
  "bendDirection",
  "limits",
  "keepEndWorldAngle",
  "pose",
]);

const APPLY_IK_ALLOWED = new Set([
  ...SOLVE_IK_ALLOWED,
  "targetParams",
  "blendShapeParam",
  "blendShapeKey",
  "dryRun",
]);

const BAKE_IK_ALLOWED = new Set([
  "action",
  "clipId",
  "clip",
  "rootId",
  "midId",
  "endId",
  "endLocal",
  "keyframes",
  "bendDirection",
  "limits",
  "keepEndWorldAngle",
  "rootParam",
  "midParam",
  "endParam",
  "fps",
  "dryRun",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asOptFinite(obj: Record<string, unknown>, key: string, label: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}.${key} 必须是有限数字`);
  return v;
}

function parseVec2(raw: unknown, label: string): [number, number] {
  if (Array.isArray(raw) && raw.length === 2 && typeof raw[0] === "number" && typeof raw[1] === "number") {
    return [raw[0], raw[1]];
  }
  if (isPlainObject(raw) && typeof raw.x === "number" && typeof raw.y === "number") {
    return [raw.x, raw.y];
  }
  throw new Error(`${label} 必须是 [x, y] 或 { x, y }`);
}

function parseOptNumberMap(raw: unknown, label: string): Record<string, number> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) throw new Error(`${label} 必须是对象`);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}["${k}"] 必须是有限数字`);
    out[k] = v;
  }
  return out;
}

function parseBendDirection(raw: unknown): IkBendDirection | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw === "auto" || raw === "cw" || raw === "ccw") return raw;
  throw new Error(`IK bendDirection 非法: ${String(raw)}（仅支持 auto/cw/ccw）`);
}

function parseLimits(raw: unknown): IkLimits | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) throw new Error("IK limits 必须是对象");
  const allowed = new Set(["rootMinDeg", "rootMaxDeg", "midMinDeg", "midMaxDeg", "endMinDeg", "endMaxDeg"]);
  assertAllowedKeys(raw, allowed, "IK.limits");
  return {
    rootMinDeg: asOptFinite(raw, "rootMinDeg", "IK.limits"),
    rootMaxDeg: asOptFinite(raw, "rootMaxDeg", "IK.limits"),
    midMinDeg: asOptFinite(raw, "midMinDeg", "IK.limits"),
    midMaxDeg: asOptFinite(raw, "midMaxDeg", "IK.limits"),
    endMinDeg: asOptFinite(raw, "endMinDeg", "IK.limits"),
    endMaxDeg: asOptFinite(raw, "endMaxDeg", "IK.limits"),
  };
}

function parseCommonSolve(op: Record<string, unknown>, label: string) {
  const rootId = String(op.rootId ?? "").trim();
  const midId = String(op.midId ?? "").trim();
  if (!rootId || !midId) throw new Error(`${label} 需要 rootId 与 midId`);
  return {
    rootId,
    midId,
    endId: typeof op.endId === "string" && op.endId.trim() ? op.endId.trim() : undefined,
    endLocal: op.endLocal !== undefined ? parseVec2(op.endLocal, `${label}.endLocal`) : undefined,
    bendDirection: parseBendDirection(op.bendDirection),
    limits: parseLimits(op.limits),
    keepEndWorldAngle: parseOptionalBoolean(op.keepEndWorldAngle, `${label}.keepEndWorldAngle`),
  };
}

/** 分发 l2d_deformer_ops 中的 solve_ik / apply_ik / bake_ik_clip；未命中返回 null。 */
export function execDeformerIkAction(
  action: string,
  op: Record<string, unknown>,
  deps: L2dCommandDeps,
): Record<string, unknown> | null {
  if (action === "solve_ik") {
    assertAllowedKeys(op, SOLVE_IK_ALLOWED, "l2d_deformer_ops.solve_ik");
    const common = parseCommonSolve(op, action);
    return {
      action,
      ...solveTwoBoneIk2d(docStore.get(), {
        ...common,
        target: parseVec2(op.target, "solve_ik.target"),
        pose: parseOptNumberMap(op.pose, "solve_ik.pose"),
      }),
    };
  }

  if (action === "apply_ik") {
    assertAllowedKeys(op, APPLY_IK_ALLOWED, "l2d_deformer_ops.apply_ik");
    const isDry = parseOptionalBoolean(op.dryRun, "apply_ik.dryRun") === true;
    const common = parseCommonSolve(op, action);
    const spec = {
      ...common,
      target: parseVec2(op.target, "apply_ik.target"),
      pose: parseOptNumberMap(op.pose, "apply_ik.pose"),
      targetParams: parseOptNumberMap(op.targetParams, "apply_ik.targetParams"),
      blendShapeParam: typeof op.blendShapeParam === "string" ? op.blendShapeParam : undefined,
      blendShapeKey: asOptFinite(op, "blendShapeKey", action),
    };
    if (isDry) {
      const clone = structuredClone(docStore.get());
      const out = applyTwoBoneIkToKeyform(clone, spec);
      const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_deformer_ops", { ops: [op] });
      return { action, dryRun: true, previewToken, ...out };
    }
    let out: Record<string, unknown> = {};
    docStore.update("AI: 应用 2D 双骨 IK", (draft) => {
      out = applyTwoBoneIkToKeyform(draft, spec);
    });
    return { action, ...out };
  }

  if (action === "bake_ik_clip") {
    assertAllowedKeys(op, BAKE_IK_ALLOWED, "l2d_deformer_ops.bake_ik_clip");
    const isDry = parseOptionalBoolean(op.dryRun, "bake_ik_clip.dryRun") === true;
    const clipId = String(op.clipId ?? op.clip ?? "").trim();
    if (!clipId) throw new Error("bake_ik_clip 需要 clipId 或 clip");
    if (!Array.isArray(op.keyframes)) throw new Error("bake_ik_clip.keyframes 必须是数组");
    const keyframes = op.keyframes.map((k, i) => {
      if (!isPlainObject(k)) throw new Error(`bake_ik_clip.keyframes[${i}] 必须是对象`);
      if (typeof k.time !== "number" || typeof k.x !== "number" || typeof k.y !== "number") {
        throw new Error(`bake_ik_clip.keyframes[${i}] 需要数字 time/x/y`);
      }
      return { time: k.time, x: k.x, y: k.y };
    });
    const common = parseCommonSolve(op, action);
    const spec = {
      clipId,
      ...common,
      keyframes,
      rootParam: typeof op.rootParam === "string" ? op.rootParam : undefined,
      midParam: typeof op.midParam === "string" ? op.midParam : undefined,
      endParam: typeof op.endParam === "string" ? op.endParam : undefined,
      fps: asOptFinite(op, "fps", action),
    };
    if (isDry) {
      const clone = structuredClone(docStore.get());
      const out = bakeTwoBoneIkToClip(clone, spec);
      const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_deformer_ops", { ops: [op] });
      return { action, dryRun: true, previewToken, ...out };
    }
    let out: Record<string, unknown> = {};
    docStore.update("AI: 烘焙 2D 双骨 IK 动画", (draft) => {
      out = bakeTwoBoneIkToClip(draft, spec);
    });
    return { action, ...out };
  }

  return null;
}

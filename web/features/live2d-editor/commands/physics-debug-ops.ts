/**
 * Physics3 冲突检测、调试仿真、启用开关与混合模式覆盖 RPC 分发助手（复用在 l2d_physics_ops）。
 */

import type { PhysicsBlendMode } from "../../../../packages/live2d-editor/src/core/model";
import {
  debugSimulatePhysics,
  detectPhysicsConflicts,
  PHYSICS_BLEND_MODES,
  setPhysicsBlendMode,
  setPhysicsGroupEnabled,
} from "../../../../packages/live2d-editor/src/core/physicsDebug";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type { L2dCommandDeps } from "../types";
import { assertAllowedKeys, parseOptionalBoolean } from "./motion-analysis-ops";
import { txManager } from "./transaction-ops";

const READONLY_PHYSICS_ACTIONS = new Set(["detect_conflicts", "debug_simulate"]);
const DETECT_ALLOWED = new Set(["action", "clip", "clipId"]);
const DEBUG_SIM_ALLOWED = new Set([
  "action",
  "clip",
  "clipId",
  "startTime",
  "endTime",
  "fps",
  "groupIds",
  "wind",
  "gravity",
  "overrideModes",
]);
const ENABLED_ALLOWED = new Set(["action", "id", "groupId", "enabled", "clip", "clipId", "dryRun"]);
const BLEND_MODE_ALLOWED = new Set(["action", "id", "groupId", "mode", "weight", "enabled", "clip", "clipId", "dryRun"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asOptFinite(obj: Record<string, unknown>, key: string, label: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}.${key} 必须是有限数字`);
  return v;
}

function asOptVec2Obj(raw: unknown, label: string): { x: number; y: number } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw) || typeof raw.x !== "number" || typeof raw.y !== "number" || !Number.isFinite(raw.x) || !Number.isFinite(raw.y)) {
    throw new Error(`${label} 必须是 { x: number, y: number }`);
  }
  return { x: raw.x, y: raw.y };
}

/** 判断 l2d_physics_ops 批次是否包含会修改工程的操作，严格拒绝非布尔 dryRun。 */
export function hasMutatingPhysicsOp(args: Record<string, unknown>): boolean {
  if (!Array.isArray(args.ops)) return true;
  return args.ops.some((op) => {
    if (!isPlainObject(op)) return false;
    const isDry = parseOptionalBoolean(op.dryRun, "l2d_physics_ops.dryRun");
    return !READONLY_PHYSICS_ACTIONS.has(String(op.action ?? "")) && isDry !== true;
  });
}

/** 分发 l2d_physics_ops 中新增的冲突诊断/调试仿真/混合覆盖动作；未命中返回 null。 */
export function execPhysicsDebugAction(
  action: string,
  id: string,
  op: Record<string, unknown>,
  deps: L2dCommandDeps,
): Record<string, unknown> | null {
  if (action === "detect_conflicts") {
    assertAllowedKeys(op, DETECT_ALLOWED, "l2d_physics_ops.detect_conflicts");
    const clipId = typeof op.clipId === "string" ? op.clipId : typeof op.clip === "string" ? op.clip : undefined;
    return { action, ...detectPhysicsConflicts(docStore.get(), clipId) };
  }

  if (action === "debug_simulate") {
    assertAllowedKeys(op, DEBUG_SIM_ALLOWED, "l2d_physics_ops.debug_simulate");
    const clipId = typeof op.clipId === "string" ? op.clipId : typeof op.clip === "string" ? op.clip : undefined;
    if (op.groupIds !== undefined && (!Array.isArray(op.groupIds) || op.groupIds.some((x) => typeof x !== "string"))) {
      throw new Error("debug_simulate.groupIds 必须是字符串数组");
    }
    return {
      action,
      ...debugSimulatePhysics(docStore.get(), {
        clipId,
        startTime: asOptFinite(op, "startTime", action),
        endTime: asOptFinite(op, "endTime", action),
        fps: asOptFinite(op, "fps", action),
        groupIds: op.groupIds as string[] | undefined,
        wind: asOptVec2Obj(op.wind, "debug_simulate.wind"),
        gravity: asOptVec2Obj(op.gravity, "debug_simulate.gravity"),
        overrideModes: isPlainObject(op.overrideModes)
          ? (op.overrideModes as Record<string, { mode?: PhysicsBlendMode; weight?: number; enabled?: boolean }>)
          : undefined,
      }),
    };
  }

  if (action === "set_group_enabled") {
    assertAllowedKeys(op, ENABLED_ALLOWED, "l2d_physics_ops.set_group_enabled");
    const gid = String(op.groupId ?? id).trim();
    if (!gid) throw new Error("set_group_enabled 缺少 groupId/id");
    const enabled = parseOptionalBoolean(op.enabled, "set_group_enabled.enabled");
    if (enabled === undefined) throw new Error("set_group_enabled 必须提供 boolean enabled");
    const clipId = typeof op.clipId === "string" ? op.clipId : typeof op.clip === "string" ? op.clip : null;
    const isDry = parseOptionalBoolean(op.dryRun, "set_group_enabled.dryRun") === true;
    if (isDry) {
      const clone = structuredClone(docStore.get());
      const override = setPhysicsGroupEnabled(clone, gid, enabled, clipId);
      const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_physics_ops", { ops: [op] });
      return { action, dryRun: true, previewToken, override };
    }
    let override: unknown = null;
    docStore.update("AI: 切换物理组启用状态", (draft) => {
      override = setPhysicsGroupEnabled(draft, gid, enabled, clipId);
    });
    return { action, override };
  }

  if (action === "set_blend_mode") {
    assertAllowedKeys(op, BLEND_MODE_ALLOWED, "l2d_physics_ops.set_blend_mode");
    const gid = String(op.groupId ?? id).trim();
    if (!gid) throw new Error("set_blend_mode 缺少 groupId/id");
    const mode = String(op.mode ?? "") as PhysicsBlendMode;
    if (!PHYSICS_BLEND_MODES.includes(mode)) {
      throw new Error(`set_blend_mode.mode 不支持 "${mode}"（允许：${PHYSICS_BLEND_MODES.join("/")}）`);
    }
    const clipId = typeof op.clipId === "string" ? op.clipId : typeof op.clip === "string" ? op.clip : null;
    const spec = {
      clipId,
      weight: asOptFinite(op, "weight", action),
      enabled: parseOptionalBoolean(op.enabled, "set_blend_mode.enabled"),
    };
    const isDry = parseOptionalBoolean(op.dryRun, "set_blend_mode.dryRun") === true;
    if (isDry) {
      const clone = structuredClone(docStore.get());
      const override = setPhysicsBlendMode(clone, gid, mode, spec);
      const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_physics_ops", { ops: [op] });
      return { action, dryRun: true, previewToken, override };
    }
    let override: unknown = null;
    docStore.update("AI: 设置物理混合模式", (draft) => {
      override = setPhysicsBlendMode(draft, gid, mode, spec);
    });
    return { action, override };
  }

  return null;
}

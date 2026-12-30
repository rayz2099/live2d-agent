/**
 * 精细网格雕刻与父级运动继承/抵消 RPC 分发器（l2d_sculpt_ops）。
 *
 * 15 个雕刻算子经 PBD 边长/有向面积约束投影后写回标准关键形或 BlendShape；
 * 父级继承规则（set_inheritance）持久化元数据并烘焙抵消增量为标准 ArtMesh offsets/BlendShape，零导出损耗。
 */

import {
  SCULPT_OPERATORS,
  applyMeshSculpt,
  type MeshSculptKeyformTarget,
  type MeshSculptSpec,
  type SculptOperator,
} from "../../../../packages/live2d-editor/src/core/meshSculpt";
import type { ParentInheritanceMode } from "../../../../packages/live2d-editor/src/core/model";
import {
  INHERITANCE_MODES,
  applyParentInheritance,
  deleteParentInheritanceRule,
  listParentInheritanceRules,
  type ApplyParentInheritanceSpec,
} from "../../../../packages/live2d-editor/src/core/parentInheritance";
import type { SculptPin, SoftFalloff } from "../../../../packages/live2d-editor/src/core/curvatureRig";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type { L2dCommandDeps, L2dRpcOutput } from "../types";
import { runAtomicBatch } from "./curvature-ops";
import { assertAllowedKeys, parseOptionalBoolean } from "./motion-analysis-ops";
import { txManager } from "./transaction-ops";

const SCULPT_ALLOWED = new Set([
  "action",
  "mesh",
  "meshId",
  "target",
  "targetParams",
  "blendShapeParam",
  "blendShapeKey",
  "keyforms",
  "editStatic",
  "referencePose",
  "weightMap",
  "weightMapName",
  "pins",
  "pinRoot",
  "center",
  "radius",
  "falloff",
  "delta",
  "from",
  "to",
  "angle",
  "strength",
  "amount",
  "amplitude",
  "frequency",
  "phase",
  "taperRatio",
  "shearRatio",
  "axisAngleDeg",
  "iterations",
  "preserveLength",
  "preserveThickness",
  "preventFlip",
  "dryRun",
]);

const INHERIT_SET_ALLOWED = new Set([
  "action",
  "id",
  "target",
  "mesh",
  "source",
  "mode",
  "translationWeight",
  "rotationWeight",
  "translationWeightMap",
  "rotationWeightMap",
  "rootPinMap",
  "parameterIds",
  "blendShapeParam",
  "preserveAttachment",
  "preserveLength",
  "replace",
  "dryRun",
]);

const INHERIT_LIST_ALLOWED = new Set(["action", "target", "mesh"]);
const INHERIT_DELETE_ALLOWED = new Set(["action", "id", "ruleId", "dryRun"]);
const READONLY_SCULPT_ACTIONS = new Set(["list_inheritance"]);
const SCULPT_OP_SET = new Set<string>(SCULPT_OPERATORS);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asOptFinite(obj: Record<string, unknown>, key: string, label: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`${label}.${key} 必须是有限数字`);
  }
  return v;
}

function asOptVec2(obj: Record<string, unknown>, key: string, label: string): [number, number] | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "number" || typeof v[1] !== "number" || !Number.isFinite(v[0]) || !Number.isFinite(v[1])) {
    throw new Error(`${label}.${key} 必须是长度为 2 的有限数字数组 [x, y]`);
  }
  return [v[0], v[1]];
}

function asOptPose(raw: unknown, label: string): Record<string, number> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) throw new Error(`${label} 必须是键值对象`);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}["${k}"] 必须是有限数字`);
    out[k] = v;
  }
  return out;
}

function parsePins(raw: unknown, label: string): Array<number | SculptPin> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${label} 必须是数组`);
  return raw.map((item, i) => {
    if (typeof item === "number" && Number.isInteger(item) && item >= 0) return item;
    if (isPlainObject(item)) {
      if (typeof item.x !== "number" || typeof item.y !== "number" || typeof item.radius !== "number" || item.radius <= 0) {
        throw new Error(`${label}[${i}] 需要合法的 { x, y, radius > 0 }`);
      }
      return { x: item.x, y: item.y, radius: item.radius };
    }
    throw new Error(`${label}[${i}] 必须是非负整数或 { x, y, radius }`);
  });
}

function parseSculptSpec(op: Record<string, unknown>, action: SculptOperator): MeshSculptSpec {
  assertAllowedKeys(op, SCULPT_ALLOWED, `l2d_sculpt_ops.${action}`);
  const mesh = String(op.mesh ?? op.meshId ?? op.target ?? "").trim();
  if (!mesh) throw new Error(`l2d_sculpt_ops.${action} 缺少 mesh`);

  const falloffRaw = op.falloff;
  if (falloffRaw !== undefined && falloffRaw !== "smooth" && falloffRaw !== "gaussian" && falloffRaw !== "linear" && falloffRaw !== "sharp") {
    throw new Error(`falloff 不支持 "${String(falloffRaw)}"（允许：smooth/gaussian/linear/sharp）`);
  }
  let keyforms: MeshSculptKeyformTarget[] | undefined;
  if (op.keyforms !== undefined) {
    if (!Array.isArray(op.keyforms) || op.keyforms.length === 0) {
      throw new Error("keyforms 必须是非空数组");
    }
    keyforms = op.keyforms.map((k, i) => {
      if (!isPlainObject(k)) throw new Error(`keyforms[${i}] 必须是对象`);
      return {
        targetParams: asOptPose(k.targetParams, `keyforms[${i}].targetParams`),
        blendShapeParam: typeof k.blendShapeParam === "string" && k.blendShapeParam.trim() ? k.blendShapeParam.trim() : undefined,
        blendShapeKey: asOptFinite(k, "blendShapeKey", `keyforms[${i}]`),
        scale: asOptFinite(k, "scale", `keyforms[${i}]`),
      };
    });
  }
  return {
    mesh,
    action,
    targetParams: asOptPose(op.targetParams, "targetParams"),
    blendShapeParam: typeof op.blendShapeParam === "string" && op.blendShapeParam.trim() ? op.blendShapeParam.trim() : undefined,
    blendShapeKey: asOptFinite(op, "blendShapeKey", action),
    keyforms,
    editStatic: parseOptionalBoolean(op.editStatic, `${action}.editStatic`),
    referencePose: asOptPose(op.referencePose, "referencePose"),
    weightMap: typeof (op.weightMap ?? op.weightMapName) === "string" ? String(op.weightMap ?? op.weightMapName).trim() : undefined,
    pins: parsePins(op.pins, `${action}.pins`),
    pinRoot: parseOptionalBoolean(op.pinRoot, `${action}.pinRoot`),
    center: asOptVec2(op, "center", action),
    radius: asOptFinite(op, "radius", action),
    falloff: falloffRaw as SoftFalloff | undefined,
    delta: asOptVec2(op, "delta", action),
    from: asOptVec2(op, "from", action),
    to: asOptVec2(op, "to", action),
    angle: asOptFinite(op, "angle", action),
    strength: asOptFinite(op, "strength", action),
    amount: asOptFinite(op, "amount", action),
    amplitude: asOptFinite(op, "amplitude", action),
    frequency: asOptFinite(op, "frequency", action),
    phase: asOptFinite(op, "phase", action),
    taperRatio: asOptFinite(op, "taperRatio", action),
    shearRatio: asOptFinite(op, "shearRatio", action),
    axisAngleDeg: asOptFinite(op, "axisAngleDeg", action),
    iterations: asOptFinite(op, "iterations", action),
    preserveLength: asOptFinite(op, "preserveLength", action),
    preserveThickness: asOptFinite(op, "preserveThickness", action),
    preventFlip: parseOptionalBoolean(op.preventFlip, `${action}.preventFlip`),
  };
}

function parseInheritSpec(op: Record<string, unknown>): ApplyParentInheritanceSpec {
  assertAllowedKeys(op, INHERIT_SET_ALLOWED, "l2d_sculpt_ops.set_inheritance");
  const target = String(op.target ?? op.mesh ?? "").trim();
  const source = String(op.source ?? "").trim();
  if (!target) throw new Error("set_inheritance 缺少 target");
  if (!source) throw new Error("set_inheritance 缺少 source");
  const modeRaw = op.mode;
  if (modeRaw !== undefined && !INHERITANCE_MODES.includes(modeRaw as ParentInheritanceMode)) {
    throw new Error(`set_inheritance.mode 不支持 "${String(modeRaw)}"（允许：${INHERITANCE_MODES.join("/")}）`);
  }
  if (op.parameterIds !== undefined && (!Array.isArray(op.parameterIds) || op.parameterIds.some((x) => typeof x !== "string"))) {
    throw new Error("set_inheritance.parameterIds 必须是字符串数组");
  }
  return {
    id: typeof op.id === "string" && op.id.trim() ? op.id.trim() : undefined,
    target,
    source,
    mode: modeRaw as ParentInheritanceMode | undefined,
    translationWeight: asOptFinite(op, "translationWeight", "set_inheritance"),
    rotationWeight: asOptFinite(op, "rotationWeight", "set_inheritance"),
    translationWeightMap: typeof op.translationWeightMap === "string" ? op.translationWeightMap.trim() : undefined,
    rotationWeightMap: typeof op.rotationWeightMap === "string" ? op.rotationWeightMap.trim() : undefined,
    rootPinMap: typeof op.rootPinMap === "string" ? op.rootPinMap.trim() : undefined,
    parameterIds: op.parameterIds as string[] | undefined,
    blendShapeParam: typeof op.blendShapeParam === "string" && op.blendShapeParam.trim() ? op.blendShapeParam.trim() : undefined,
    preserveAttachment: parseOptionalBoolean(op.preserveAttachment, "set_inheritance.preserveAttachment"),
    preserveLength: parseOptionalBoolean(op.preserveLength, "set_inheritance.preserveLength"),
    replace: parseOptionalBoolean(op.replace, "set_inheritance.replace"),
  };
}

/** 判断 l2d_sculpt_ops 批次是否包含会改写工程的真实操作，严格拒绝非布尔 dryRun。 */
export function hasMutatingSculptOp(args: Record<string, unknown>): boolean {
  if (!Array.isArray(args.ops)) return true;
  return args.ops.some((op) => {
    if (!isPlainObject(op)) return false;
    const isDry = parseOptionalBoolean(op.dryRun, "l2d_sculpt_ops.dryRun");
    return !READONLY_SCULPT_ACTIONS.has(String(op.action ?? "")) && isDry !== true;
  });
}

/** l2d_sculpt_ops：15 个保长保厚雕刻算子与父级运动继承/抵消规则 CRUD。 */
export function execSculptOps(args: Record<string, unknown>, deps: L2dCommandDeps): L2dRpcOutput {
  if (!Array.isArray(args.ops) || args.ops.length === 0) {
    throw new Error("l2d_sculpt_ops 需要非空 ops 数组");
  }
  const ops = args.ops as Record<string, unknown>[];
  const mutating = hasMutatingSculptOp(args);

  const run = (): L2dRpcOutput => {
    const results: unknown[] = [];
    for (const op of ops) {
      if (!isPlainObject(op)) throw new Error("l2d_sculpt_ops.ops 每项必须是对象");
      const action = String(op.action ?? "");
      const isDry = parseOptionalBoolean(op.dryRun, `l2d_sculpt_ops.${action}.dryRun`) === true;

      if (action === "list_inheritance") {
        assertAllowedKeys(op, INHERIT_LIST_ALLOWED, "l2d_sculpt_ops.list_inheritance");
        const target = typeof (op.target ?? op.mesh) === "string" ? String(op.target ?? op.mesh).trim() : undefined;
        results.push({ action, rules: listParentInheritanceRules(docStore.get(), target || undefined) });
        continue;
      }

      if (action === "delete_inheritance") {
        assertAllowedKeys(op, INHERIT_DELETE_ALLOWED, "l2d_sculpt_ops.delete_inheritance");
        const ruleId = String(op.id ?? op.ruleId ?? "").trim();
        if (!ruleId) throw new Error("delete_inheritance 缺少 id/ruleId");
        if (isDry) {
          const clone = structuredClone(docStore.get());
          const removed = deleteParentInheritanceRule(clone, ruleId);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_sculpt_ops", { ops: [op] });
          results.push({ action, dryRun: true, previewToken, ruleId, removed });
        } else {
          let removed = false;
          docStore.update("AI: 删除父级继承规则", (draft) => {
            removed = deleteParentInheritanceRule(draft, ruleId);
          });
          results.push({ action, ruleId, removed });
        }
        continue;
      }

      if (action === "set_inheritance") {
        const spec = parseInheritSpec(op);
        if (isDry) {
          const clone = structuredClone(docStore.get());
          const out = applyParentInheritance(clone, spec);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_sculpt_ops", { ops: [op] });
          results.push({ action, dryRun: true, previewToken, ...out });
        } else {
          let out: unknown = null;
          docStore.update("AI: 应用父级运动继承补偿", (draft) => {
            out = applyParentInheritance(draft, spec);
          });
          results.push({ action, ...(out as Record<string, unknown>) });
        }
        continue;
      }

      if (SCULPT_OP_SET.has(action)) {
        const spec = parseSculptSpec(op, action as SculptOperator);
        if (isDry) {
          const clone = structuredClone(docStore.get());
          const out = applyMeshSculpt(clone, spec);
          const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_sculpt_ops", { ops: [op] });
          results.push({ dryRun: true, previewToken, ...out });
        } else {
          let out: unknown = null;
          docStore.update(`AI: 雕刻网格 (${action})`, (draft) => {
            out = applyMeshSculpt(draft, spec);
          });
          results.push(out);
        }
        continue;
      }

      throw new Error(
        `l2d_sculpt_ops 不支持动作 "${action}"（支持：${[...SCULPT_OPERATORS, "set_inheritance", "list_inheritance", "delete_inheritance"].join("/")}）`,
      );
    }
    return { result: { ok: true, count: results.length, results } };
  };

  return mutating ? runAtomicBatch("AI: 网格雕刻与继承补偿", run) : run();
}

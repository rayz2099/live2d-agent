import {
  interpolateKeyform,
  reflectKeyform,
  synthesizeCorners,
  type ReflectMode,
} from "../../../../packages/live2d-editor/src/core/keyformSynth";
import { createPhysicsPreset, type PhysicsPresetKind } from "../../../../packages/live2d-editor/src/core/rigKit";
import { buildReversalOrganicCurve, deriveLaggedCurve, type ReversalPoint } from "../../../../packages/live2d-editor/src/core/organicCurve";
import type {
  Clip,
  Curve,
  CurveSegment,
  CurveTarget,
  GroupLabel,
  Parameter,
  ParameterNode,
  PhysicsInput,
  PhysicsNormalization,
  PhysicsOutput,
  PhysicsSegment,
  TargetCurve,
} from "../../../../packages/live2d-editor/src/core/model";
import {
  copySelectedKeyform,
  pasteSelectedKeyform,
  reflectSelectedKeyform,
  resetSelectedKeyform,
  synthesizeSelectedCorners,
} from "../../../../packages/live2d-editor/src/store/actions/keyform";
import {
  bakeActiveClipPhysics,
  createClip,
  deleteKeyframe,
  moveKeyframe,
  setKeyframeEasing,
  updateClipMeta,
  upsertKeyframe,
  type EasingMode,
} from "../../../../packages/live2d-editor/src/store/actions/motion";
import { runAtomicBatch } from "./curvature-ops";
import { execPhysicsDebugAction, hasMutatingPhysicsOp } from "./physics-debug-ops";
import {
  addParameter,
  addStandardKeysToSelection,
  deleteParameter,
  removeParamAxisFromSelection,
  toggleParameterGroupOpen,
  updateParameter,
} from "../../../../packages/live2d-editor/src/store/actions/parameter";
import {
  addPhysicsGroup,
  deletePhysicsGroup,
  setPhysicsFps,
  updatePhysicsGroup,
} from "../../../../packages/live2d-editor/src/store/actions/physics";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import { patchSelection, setParamValue, uiStore } from "../../../../packages/live2d-editor/src/store/ui";
import type { L2dCommandDeps, L2dRpcOutput } from "../types";

function getOps(args: Record<string, unknown>, tool: string): Record<string, unknown>[] {
  if (!Array.isArray(args.ops) || args.ops.length === 0) {
    throw new Error(`${tool} 需要非空 ops 数组`);
  }
  return args.ops as Record<string, unknown>[];
}

function findGroup(nodes: ParameterNode[], id: string): Extract<ParameterNode, { kind: "group" }> | null {
  for (const node of nodes) {
    if (node.kind === "group") {
      if (node.id === id) return node;
      const nested = findGroup(node.children, id);
      if (nested) return nested;
    }
  }
  return null;
}

function removeNodeById(nodes: ParameterNode[], kind: "param" | "group", id: string): ParameterNode | null {
  const idx = nodes.findIndex((n) => n.kind === kind && n.id === id);
  if (idx >= 0) return nodes.splice(idx, 1)[0] ?? null;
  for (const node of nodes) {
    if (node.kind === "group") {
      const hit = removeNodeById(node.children, kind, id);
      if (hit) return hit;
    }
  }
  return null;
}

function applyReflectTarget(op: Record<string, unknown>): boolean {
  const targetId = typeof op.targetId === "string" ? op.targetId : "";
  if (!targetId) return reflectSelectedKeyform();
  const mode: ReflectMode =
    op.mode === "inPlaceX" || op.mode === "oppositeObject" || op.mode === "symmetricKey" ? op.mode : "symmetricKey";
  const axisIndex = typeof op.axisIndex === "number" ? op.axisIndex : 0;
  // 先从不可变快照读取纯对象计算镜像，避免 Immer Proxy 传入 keyformSynth 内部 structuredClone 触发 DataCloneError。
  const snap = docStore.get();
  const mesh = snap.meshes.find((m) => m.id === targetId);
  if (mesh?.offsets) {
    const nextOffsets = reflectKeyform(mesh.offsets, {
      mode,
      axisIndex,
      centerX: typeof op.centerX === "number" ? op.centerX : 0,
    });
    docStore.update("AI: 镜像关键形", (draft) => {
      const dst = draft.meshes.find((m) => m.id === targetId);
      if (dst) dst.offsets = nextOffsets;
    });
    return true;
  }
  const def = snap.deformers.find((d) => d.id === targetId);
  if (def?.kind === "warp" && def.lattice) {
    const nextLattice = reflectKeyform(def.lattice, {
      mode,
      axisIndex,
      centerX: typeof op.centerX === "number" ? op.centerX : def.parent ? 0 : snap.canvas.originX,
      cols: def.columns,
      rows: def.rows,
    });
    docStore.update("AI: 镜像关键形", (draft) => {
      const dst = draft.deformers.find((d) => d.id === targetId);
      if (dst?.kind === "warp") dst.lattice = nextLattice;
    });
    return true;
  }
  if (def?.kind === "rotation" && def.pivot) {
    const nextPivot = reflectKeyform(def.pivot, {
      mode,
      axisIndex,
      centerX: typeof op.centerX === "number" ? op.centerX : def.parent ? 0 : snap.canvas.originX,
    });
    docStore.update("AI: 镜像关键形", (draft) => {
      const dst = draft.deformers.find((d) => d.id === targetId);
      if (dst?.kind === "rotation") dst.pivot = nextPivot;
    });
    return true;
  }
  return false;
}

function applySynthesizeCorners(op: Record<string, unknown>): boolean {
  const targetId = typeof op.targetId === "string" ? op.targetId : "";
  if (!targetId) return synthesizeSelectedCorners();
  // 在 draft 外计算四角合成，防止 Immer Proxy 触发 structuredClone DataCloneError。
  const snap = docStore.get();
  const mesh = snap.meshes.find((m) => m.id === targetId);
  if (mesh?.offsets && mesh.offsets.axes.length === 2) {
    const nextOffsets = synthesizeCorners(mesh.offsets);
    docStore.update("AI: 自动合成四角关键形", (draft) => {
      const dst = draft.meshes.find((m) => m.id === targetId);
      if (dst) dst.offsets = nextOffsets;
    });
    return true;
  }
  const def = snap.deformers.find((d) => d.id === targetId);
  if (def?.kind === "warp" && def.lattice && def.lattice.axes.length === 2) {
    const nextLattice = synthesizeCorners(def.lattice);
    docStore.update("AI: 自动合成四角关键形", (draft) => {
      const dst = draft.deformers.find((d) => d.id === targetId);
      if (dst?.kind === "warp") dst.lattice = nextLattice;
    });
    return true;
  }
  if (def?.kind === "rotation" && def.pivot && def.pivot.axes.length === 2) {
    const nextPivot = synthesizeCorners(def.pivot);
    docStore.update("AI: 自动合成四角关键形", (draft) => {
      const dst = draft.deformers.find((d) => d.id === targetId);
      if (dst?.kind === "rotation") dst.pivot = nextPivot;
    });
    return true;
  }
  return false;
}

function applyGroupOp(op: Record<string, unknown>): unknown {
  const sub = String(op.groupAction ?? op.subAction ?? op.op ?? "");
  const groupId = String(op.groupId ?? op.id ?? "");
  if (sub === "create" || sub === "create_group") {
    const newId = groupId || `Group_${Date.now()}`;
    docStore.update("创建参数分组", (draft) => {
      if (findGroup(draft.parameterTree, newId)) return;
      const node: ParameterNode = {
        kind: "group",
        id: newId,
        name: String(op.name ?? newId),
        open: op.open !== false,
        children: [],
        label: (op.label as GroupLabel | undefined) ?? { kind: "none" },
      };
      const parent = typeof op.parentGroupId === "string" ? findGroup(draft.parameterTree, op.parentGroupId) : null;
      if (parent) parent.children.push(node);
      else draft.parameterTree.push(node);
    });
    return { groupAction: sub, id: newId };
  }
  if (sub === "update" || sub === "update_group") {
    docStore.update("更新参数分组", (draft) => {
      const grp = findGroup(draft.parameterTree, groupId);
      if (!grp) return;
      if (typeof op.name === "string") grp.name = op.name;
      if (typeof op.open === "boolean") grp.open = op.open;
      if (op.label) grp.label = op.label as GroupLabel;
    });
    return { groupAction: sub, id: groupId };
  }
  if (sub === "delete" || sub === "delete_group") {
    docStore.update("删除参数分组", (draft) => {
      const removed = removeNodeById(draft.parameterTree, "group", groupId);
      if (removed && removed.kind === "group") draft.parameterTree.push(...removed.children);
    });
    return { groupAction: sub, id: groupId };
  }
  if (sub === "move_to_group") {
    const paramId = String(op.parameterId ?? "");
    docStore.update("移动参数分组", (draft) => {
      const leaf = removeNodeById(draft.parameterTree, "param", paramId) ?? { kind: "param", id: paramId };
      const target = groupId ? findGroup(draft.parameterTree, groupId) : null;
      if (target) target.children.push(leaf);
      else draft.parameterTree.push(leaf);
    });
    return { groupAction: sub, paramId, groupId };
  }
  if (sub === "toggle_open") {
    toggleParameterGroupOpen(groupId);
    return { groupAction: sub, id: groupId };
  }
  throw new Error(`不支持的 group_ops 子动作：${sub}`);
}

function applyLinkOp(op: Record<string, unknown>): unknown {
  const sub = String(op.linkAction ?? op.subAction ?? "add");
  docStore.update("编辑参数联动", (draft) => {
    if (sub === "set") {
      draft.parameterLinks = Array.isArray(op.links)
        ? (op.links as { horizontal: string; vertical: string }[])
        : [];
      return;
    }
    const h = String(op.horizontal ?? op.xParam ?? "");
    const v = String(op.vertical ?? op.yParam ?? "");
    if (!h || !v) throw new Error("link_ops 需要 horizontal/vertical 参数 ID");
    if (sub === "remove") {
      draft.parameterLinks = draft.parameterLinks.filter((l) => !(l.horizontal === h && l.vertical === v));
    } else if (!draft.parameterLinks.some((l) => l.horizontal === h && l.vertical === v)) {
      draft.parameterLinks.push({ horizontal: h, vertical: v });
    }
  });
  return { linkAction: sub, links: docStore.get().parameterLinks.length };
}

/** l2d_parameter_ops：完整支持 14 个参数、关键形、分组、联动与四角合成动作（单步原子回滚）。 */
export function execParameterOps(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  const ops = getOps(args, "l2d_parameter_ops");
  const results: unknown[] = [];

  return runAtomicBatch("AI: 批量编辑参数与关键形", () => {
    for (const op of ops) {
      const action = String(op.action ?? "");
      const id = typeof op.id === "string" ? op.id : typeof op.parameterId === "string" ? op.parameterId : "";
      switch (action) {
        case "create": {
          const min = op.min === undefined ? -30 : assertFiniteNumber(op.min, "parameter.create.min");
          const max = op.max === undefined ? 30 : assertFiniteNumber(op.max, "parameter.create.max");
          const defVal = op.default === undefined ? 0 : assertFiniteNumber(op.default, "parameter.create.default");
          const param: Parameter = {
            id,
            name: String(op.name ?? id),
            min,
            max,
            default: defVal,
            blend: op.blend === true,
            repeat: op.repeat === true,
            keys: Array.isArray(op.keys) ? (op.keys as number[]) : null,
          };
          const ok = addParameter(param, typeof op.groupId === "string" ? op.groupId : null);
          if (!ok) throw new Error(`parameter create 失败（ID 可能为空或重复）：${id}`);
          results.push({ action, id, ok });
          break;
        }
        case "update": {
          if (!id || !docStore.get().parameters.some((p) => p.id === id)) {
            throw new Error(`parameter update 未找到参数：${id || "(空)"}`);
          }
          const patch: Parameters<typeof updateParameter>[1] = {};
          if (typeof op.name === "string") patch.name = op.name;
          if (op.min !== undefined) patch.min = assertFiniteNumber(op.min, "parameter.update.min");
          if (op.max !== undefined) patch.max = assertFiniteNumber(op.max, "parameter.update.max");
          if (op.default !== undefined) patch.default = assertFiniteNumber(op.default, "parameter.update.default");
          if (typeof op.blend === "boolean") patch.blend = op.blend;
          if (typeof op.repeat === "boolean") patch.repeat = op.repeat;
          if (Array.isArray(op.keys)) patch.keys = op.keys as number[];
          updateParameter(id, patch);
          results.push({ action, id });
          break;
        }
        case "delete":
          if (!deleteParameter(id)) throw new Error(`parameter delete 未找到参数：${id || "(空)"}`);
          results.push({ action, id });
          break;
        case "set_value": {
          if (!id || !docStore.get().parameters.some((p) => p.id === id)) {
            throw new Error(`parameter set_value 未找到参数：${id || "(空)"}`);
          }
          const val = assertFiniteNumber(op.value ?? 0, "parameter.set_value.value");
          setParamValue(id, val);
          patchSelection({ parameterId: id });
          results.push({ action, id, value: val });
          break;
        }
      case "add_keyform": {
        const paramId =
          id || (typeof op.parameter === "string" ? op.parameter : "");
        if (!paramId) {
          throw new Error("add_keyform 缺少参数 ID（支持 id/parameterId/parameter）");
        }
        if (!docStore.get().parameters.some((p) => p.id === paramId)) {
          throw new Error(`add_keyform 引用的参数不存在：${paramId}`);
        }
        const targetObj = isPlainObject(op.target) ? op.target : null;
        const meshes = Array.isArray(op.meshIds)
          ? (op.meshIds as string[])
          : targetObj?.kind === "mesh" && typeof targetObj.id === "string"
            ? [targetObj.id]
            : uiStore.get().selection.meshIds;
        const defs = Array.isArray(op.deformerIds)
          ? (op.deformerIds as string[])
          : targetObj?.kind === "deformer" && typeof targetObj.id === "string"
            ? [targetObj.id]
            : uiStore.get().selection.deformerIds;
        if (meshes.length === 0 && defs.length === 0) {
          throw new Error("add_keyform 未指定任何目标对象（请传 meshIds/deformerIds 或 target: { kind, id }，或在画布选中对象）");
        }
        const count = op.count === 2 ? 2 : 3;
        addStandardKeysToSelection(paramId, count, meshes, defs);
        results.push({ action, id: paramId, count, meshes, defs });
        break;
      }
      case "delete_keyform": {
        const meshes = Array.isArray(op.meshIds) ? (op.meshIds as string[]) : uiStore.get().selection.meshIds;
        const defs = Array.isArray(op.deformerIds) ? (op.deformerIds as string[]) : uiStore.get().selection.deformerIds;
        removeParamAxisFromSelection(id, meshes, defs);
        results.push({ action, id, meshes, defs });
        break;
      }
      case "copy_keyform":
        results.push({ action, ok: copySelectedKeyform() });
        break;
      case "paste_keyform":
        results.push({ action, ok: pasteSelectedKeyform() });
        break;
      case "reset_keyform":
        results.push({ action, ok: resetSelectedKeyform() });
        break;
      case "reflect_keyform": {
        const ok = applyReflectTarget(op);
        if (!ok) throw new Error("reflect_keyform 失败：目标缺失或无对应关键形");
        results.push({ action, ok });
        break;
      }
      case "synthesize_corners": {
        const ok = applySynthesizeCorners(op);
        if (!ok) throw new Error("synthesize_corners 失败：需要已绑定 2 条轴且具备十字键");
        results.push({ action, ok });
        break;
      }
      case "interpolate_keyform": {
        const targetId = typeof op.targetId === "string" ? op.targetId : uiStore.get().selection.deformerIds[0] ?? uiStore.get().selection.meshIds[0] ?? "";
        const project = docStore.get();
        const pv = (op.parameterValues as Record<string, number> | undefined) ?? uiStore.get().paramValues;
        const pMap = new Map(project.parameters.map((p) => [p.id, p]));
        const mesh = project.meshes.find((m) => m.id === targetId);
        const def = project.deformers.find((d) => d.id === targetId);
        const sample = mesh?.offsets
          ? interpolateKeyform(mesh.offsets, pv, pMap)
          : def?.kind === "warp" && def.lattice
            ? interpolateKeyform(def.lattice, pv, pMap)
            : def?.kind === "rotation" && def.pivot
              ? interpolateKeyform(def.pivot, pv, pMap)
              : null;
        results.push({ action, targetId, interpolated: sample });
        break;
      }
      case "group_ops":
        results.push(applyGroupOp(op));
        break;
      case "link_ops":
        results.push(applyLinkOp(op));
        break;
      default:
        throw new Error(`不支持的 l2d_parameter_ops action：${action}`);
    }
  }
  return { result: { ok: true, results } };
  });
}

/** l2d_physics_ops：Cubism Physics3 摆动组 CRUD、冲突诊断与调试仿真（按需原子回滚）。 */
export function execPhysicsOps(args: Record<string, unknown>, deps: L2dCommandDeps): L2dRpcOutput {
  const ops = getOps(args, "l2d_physics_ops");
  const mutating = hasMutatingPhysicsOp(args);
  const results: unknown[] = [];
  const run = (): L2dRpcOutput => {
    for (const op of ops) {
      const action = String(op.action ?? "");
      const id = typeof op.id === "string" ? op.id : typeof op.groupId === "string" ? op.groupId : "";
      if (action === "create") {
        const gid = addPhysicsGroup(String(op.name ?? "PhysicsGroup"));
        if (op.inputs || op.outputs || op.segments || isPlainObject(op.normalization)) {
          updatePhysicsGroup(gid, {
            ...(Array.isArray(op.inputs) ? { inputs: op.inputs as PhysicsInput[] } : {}),
            ...(Array.isArray(op.outputs) ? { outputs: op.outputs as PhysicsOutput[] } : {}),
            ...(Array.isArray(op.segments) ? { segments: op.segments as PhysicsSegment[] } : {}),
            ...(isPlainObject(op.normalization) ? { normalization: op.normalization as unknown as PhysicsNormalization } : {}),
          });
        }
        results.push({ action, id: gid });
      } else if (action === "update") {
        if (!id || !docStore.get().physics.groups.some((g) => g.id === id)) {
          throw new Error(`physics update 未找到物理组：${id || "(空)"}`);
        }
        updatePhysicsGroup(id, {
          ...(typeof op.name === "string" ? { name: op.name } : {}),
          ...(Array.isArray(op.inputs) ? { inputs: op.inputs as PhysicsInput[] } : {}),
          ...(Array.isArray(op.outputs) ? { outputs: op.outputs as PhysicsOutput[] } : {}),
          ...(Array.isArray(op.segments) ? { segments: op.segments as PhysicsSegment[] } : {}),
          ...(isPlainObject(op.normalization) ? { normalization: op.normalization as unknown as PhysicsNormalization } : {}),
        });
        results.push({ action, id });
      } else if (action === "set_fps") {
        if (op.fps !== null && (typeof op.fps !== "number" || !Number.isFinite(op.fps) || op.fps <= 0)) {
          throw new Error("physics set_fps 需要正数 fps 或 null");
        }
        setPhysicsFps(op.fps);
        results.push({ action, fps: docStore.get().physics.fps });
      } else if (action === "create_preset") {
        const kind = String(op.kind ?? op.preset ?? "hair") as PhysicsPresetKind;
        const validKinds = [
          "hair",
          "hair_long",
          "ribbon",
          "sleeve",
          "cloth",
          "charm",
          "wing_feather",
          "elastic_bounce",
          "ear_bounce",
        ];
        if (!validKinds.includes(kind)) {
          throw new Error(`不支持的物理预设 kind：${kind}`);
        }
        const presetId = id || `Phys_${kind}_${docStore.get().physics.groups.length + 1}`;
        const presetName = String(op.name ?? `${kind} 物理`);
        const inputParams = Array.isArray(op.inputParams) ? op.inputParams.map(String) : [];
        const outputParams = Array.isArray(op.outputParams) ? op.outputParams.map(String) : [];
        const validSources = ["X", "Y", "ANGLE"];
        const inputSource = typeof op.inputSource === "string" && validSources.includes(op.inputSource)
          ? (op.inputSource as "X" | "Y" | "ANGLE")
          : undefined;
        const outputSource = typeof op.outputSource === "string" && validSources.includes(op.outputSource)
          ? (op.outputSource as "X" | "Y" | "ANGLE")
          : undefined;
        const group = createPhysicsPreset(kind, presetId, presetName, inputParams, outputParams, {
          ...(typeof op.scale === "number" ? { scale: op.scale } : {}),
          ...(typeof op.weight === "number" ? { weight: op.weight } : {}),
          ...(inputSource ? { inputSource } : {}),
          ...(outputSource ? { outputSource } : {}),
        });
        docStore.update("新增物理预设组", (draft) => {
          const idx = draft.physics.groups.findIndex((g) => g.id === group.id);
          if (idx >= 0) draft.physics.groups[idx] = group;
          else draft.physics.groups.push(group);
        });
        results.push({ action, id: group.id, kind });
      } else if (action === "delete") {
        if (!id || !docStore.get().physics.groups.some((g) => g.id === id)) {
          throw new Error(`physics delete 未找到物理组：${id || "(空)"}`);
        }
        deletePhysicsGroup(id);
        results.push({ action, id });
      } else if (action === "reorder") {
        docStore.update("重排物理组", (draft) => {
          const order = Array.isArray(op.ids) ? (op.ids as string[]) : [];
          const byId = new Map(draft.physics.groups.map((g) => [g.id, g]));
          const next = order.map((gid) => byId.get(gid)).filter((g): g is NonNullable<typeof g> => Boolean(g));
          for (const g of draft.physics.groups) if (!order.includes(g.id)) next.push(g);
          draft.physics.groups = next;
        });
        results.push({ action, ok: true });
      } else {
        const dbg = execPhysicsDebugAction(action, id, op, deps);
        if (dbg !== null) results.push(dbg);
        else throw new Error(`不支持的 l2d_physics_ops action：${action}`);
      }
    }
    return { result: { ok: true, results } };
  };
  return mutating ? runAtomicBatch("AI: 编辑物理摆动组", run) : run();
}

const VALID_EASING_KINDS = new Set<EasingMode>(["linear", "bezier", "stepped", "inverseStepped"]);
const CLIP_META_FIELDS = new Set(["name", "duration", "fps", "loop"]);
const CURVE_EXAMPLE =
  '示例：{ parameter: "ParamAngleX", startTime: 0, startValue: 0, segments: [{ kind: "linear", time: 1, value: 15 }] }';
const TARGET_CURVE_EXAMPLE =
  '示例：{ target: { kind: "partOpacity", part: "PartArmL" }, startTime: 0, startValue: 1, segments: [{ kind: "linear", time: 1, value: 0.5 }] }';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertFiniteNumber(v: unknown, field: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`${field} 必须是有限数字`);
  }
  return v;
}

function parseOptionalFade(v: unknown, field: string): number | null {
  if (v === undefined || v === null) return null;
  return assertFiniteNumber(v, field);
}

function parseValidatedEasing(v: unknown, field: string): EasingMode {
  if (typeof v !== "string" || !VALID_EASING_KINDS.has(v as EasingMode)) {
    throw new Error(`${field} 非法：仅支持 linear/bezier/stepped/inverseStepped`);
  }
  return v as EasingMode;
}

function parseCurveSegments(raw: unknown, ctx: string, example: string): CurveSegment[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${ctx}.segments 必须是数组（${example}）`);
  }
  return raw.map((item, idx) => {
    const prefix = `${ctx}.segments[${idx}]`;
    if (!isPlainObject(item)) {
      throw new Error(`${prefix} 必须是对象（${example}）`);
    }
    const kind = parseValidatedEasing(item.kind, `${prefix}.kind`);
    const time = assertFiniteNumber(item.time, `${prefix}.time`);
    const value = assertFiniteNumber(item.value, `${prefix}.value`);
    if (kind === "bezier") {
      return {
        kind: "bezier",
        c1Time: assertFiniteNumber(item.c1Time, `${prefix}.c1Time`),
        c1Value: assertFiniteNumber(item.c1Value, `${prefix}.c1Value`),
        c2Time: assertFiniteNumber(item.c2Time, `${prefix}.c2Time`),
        c2Value: assertFiniteNumber(item.c2Value, `${prefix}.c2Value`),
        time,
        value,
      };
    }
    return { kind, time, value };
  });
}

/** 严格校验参数曲线结构，避免残缺曲线写入 DocStore 与撤销栈后导致时间轴渲染崩溃。 */
function parseValidatedCurve(raw: unknown): Curve {
  if (!isPlainObject(raw)) {
    throw new Error(`upsert_curve 需要有效的 curve 对象（${CURVE_EXAMPLE}）`);
  }
  if (typeof raw.parameter !== "string" || raw.parameter.trim().length === 0) {
    throw new Error(`curve.parameter 必须是非空字符串（${CURVE_EXAMPLE}）`);
  }
  return {
    parameter: raw.parameter,
    startTime: assertFiniteNumber(raw.startTime, "curve.startTime"),
    startValue: assertFiniteNumber(raw.startValue, "curve.startValue"),
    segments: parseCurveSegments(raw.segments, "curve", CURVE_EXAMPLE),
    fadeIn: parseOptionalFade(raw.fadeIn, "curve.fadeIn"),
    fadeOut: parseOptionalFade(raw.fadeOut, "curve.fadeOut"),
  };
}

/** 严格校验目标曲线结构（partOpacity/modelOpacity/eyeBlink/lipSync）。 */
function parseValidatedTargetCurve(raw: unknown): TargetCurve {
  if (!isPlainObject(raw)) {
    throw new Error(`upsert_target_curve 需要有效的 targetCurve 对象（${TARGET_CURVE_EXAMPLE}）`);
  }
  if (!isPlainObject(raw.target)) {
    throw new Error(`targetCurve.target 必须是对象（${TARGET_CURVE_EXAMPLE}）`);
  }
  let target: CurveTarget;
  if (raw.target.kind === "partOpacity") {
    if (typeof raw.target.part !== "string" || raw.target.part.trim().length === 0) {
      throw new Error(`targetCurve.target.part 在 partOpacity 下必须是非空字符串（${TARGET_CURVE_EXAMPLE}）`);
    }
    target = { kind: "partOpacity", part: raw.target.part };
  } else if (
    raw.target.kind === "modelOpacity" ||
    raw.target.kind === "eyeBlink" ||
    raw.target.kind === "lipSync"
  ) {
    target = { kind: raw.target.kind };
  } else {
    throw new Error(`targetCurve.target.kind 非法：仅支持 partOpacity/modelOpacity/eyeBlink/lipSync（${TARGET_CURVE_EXAMPLE}）`);
  }
  return {
    target,
    startTime: assertFiniteNumber(raw.startTime, "targetCurve.startTime"),
    startValue: assertFiniteNumber(raw.startValue, "targetCurve.startValue"),
    segments: parseCurveSegments(raw.segments, "targetCurve", TARGET_CURVE_EXAMPLE),
    fadeIn: parseOptionalFade(raw.fadeIn, "targetCurve.fadeIn"),
    fadeOut: parseOptionalFade(raw.fadeOut, "targetCurve.fadeOut"),
  };
}

function sameCurveTarget(a: CurveTarget, b: CurveTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "partOpacity" && b.kind === "partOpacity") return a.part === b.part;
  return true;
}

function requireClipExists(clipId: string): void {
  if (!clipId || !docStore.get().clips.some((c) => c.id === clipId)) {
    throw new Error(`未找到动作片段：${clipId || "<空>"}`);
  }
}

function parseClipMetaPatch(op: Record<string, unknown>): Partial<Pick<Clip, "name" | "duration" | "fps" | "loop">> {
  let rawPatch: Record<string, unknown> = {};
  if (op.patch !== undefined) {
    if (!isPlainObject(op.patch)) {
      throw new Error("update_clip 的 patch 必须是对象（允许字段：name/duration/fps/loop）");
    }
    for (const key of Object.keys(op.patch)) {
      if (!CLIP_META_FIELDS.has(key)) {
        throw new Error(`update_clip 不支持 patch 字段 "${key}"（允许字段：name/duration/fps/loop）`);
      }
    }
    rawPatch = op.patch;
  }
  const src: Record<string, unknown> = { ...op, ...rawPatch };
  const patch: Partial<Pick<Clip, "name" | "duration" | "fps" | "loop">> = {};
  if (src.name !== undefined) {
    if (typeof src.name !== "string" || src.name.trim().length === 0) {
      throw new Error("update_clip.name 必须是非空字符串");
    }
    patch.name = src.name;
  }
  if (src.duration !== undefined) {
    const duration = assertFiniteNumber(src.duration, "update_clip.duration");
    if (duration <= 0) throw new Error("update_clip.duration 必须大于 0");
    patch.duration = duration;
  }
  if (src.fps !== undefined) {
    const fps = assertFiniteNumber(src.fps, "update_clip.fps");
    if (fps <= 0) throw new Error("update_clip.fps 必须大于 0");
    patch.fps = fps;
  }
  if (src.loop !== undefined) {
    if (typeof src.loop !== "boolean") throw new Error("update_clip.loop 必须是布尔值");
    patch.loop = src.loop;
  }
  if (Object.keys(patch).length === 0) {
    throw new Error("update_clip 至少需要 name/duration/fps/loop 中的一个有效字段");
  }
  return patch;
}

/** l2d_motion_ops：动作 Clip 与关键帧曲线编辑（单步原子回滚）。 */
export function execMotionOps(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  const ops = getOps(args, "l2d_motion_ops");
  const results: unknown[] = [];
  return runAtomicBatch("AI: 批量编辑动作曲线", () => {
    for (const op of ops) {
    const action = String(op.action ?? "");
    const clipId = String(op.clipId ?? op.clip ?? op.id ?? uiStore.get().activeClipId ?? "");
    if (action === "create_clip" || action === "create") {
      const duration = op.duration === undefined ? 4 : assertFiniteNumber(op.duration, "create_clip.duration");
      const fps = op.fps === undefined ? 30 : assertFiniteNumber(op.fps, "create_clip.fps");
      if (duration <= 0 || fps <= 0) throw new Error("create_clip 的 duration 与 fps 必须大于 0");
      const id = createClip(String(op.name ?? "Motion"), duration, fps);
      uiStore.patch({ activeClipId: id });
      results.push({ action, id });
    } else if (action === "update_clip" || action === "update") {
      requireClipExists(clipId);
      const patch = parseClipMetaPatch(op);
      updateClipMeta(clipId, patch);
      results.push({ action, clipId });
    } else if (action === "delete_clip" || action === "delete") {
      requireClipExists(clipId);
      docStore.update("删除动作片段", (draft) => {
        draft.clips = draft.clips.filter((c) => c.id !== clipId);
      });
      results.push({ action, clipId });
    } else if (action === "upsert_keyframe") {
      requireClipExists(clipId);
      const paramId = typeof op.parameterId === "string" ? op.parameterId : typeof op.parameter === "string" ? op.parameter : "";
      if (!paramId.trim()) throw new Error("upsert_keyframe 需要非空 parameterId/parameter");
      const time = assertFiniteNumber(op.time, "upsert_keyframe.time");
      const value = assertFiniteNumber(op.value, "upsert_keyframe.value");
      const easing = op.easing === undefined ? "linear" : parseValidatedEasing(op.easing, "upsert_keyframe.easing");
      upsertKeyframe(clipId, paramId, time, value, easing);
      results.push({ action, clipId, parameterId: paramId });
    } else if (action === "upsert_keyframes") {
      requireClipExists(clipId);
      const paramId = typeof op.parameterId === "string" ? op.parameterId : typeof op.parameter === "string" ? op.parameter : "";
      if (!paramId.trim()) throw new Error("upsert_keyframes 需要非空 parameterId/parameter");
      if (!Array.isArray(op.keyframes) || op.keyframes.length === 0) {
        throw new Error("upsert_keyframes 需要非空 keyframes 数组（每项：{ time, value, easing? }）");
      }
      const frames = op.keyframes.map((raw, idx) => {
        if (!isPlainObject(raw)) {
          throw new Error(`upsert_keyframes.keyframes[${idx}] 必须是对象（{ time, value, easing? }）`);
        }
        return {
          time: assertFiniteNumber(raw.time, `keyframes[${idx}].time`),
          value: assertFiniteNumber(raw.value, `keyframes[${idx}].value`),
          easing: raw.easing === undefined ? "linear" : parseValidatedEasing(raw.easing, `keyframes[${idx}].easing`),
        };
      });
      // 用手势合并整批关键帧写入与可选 replace 清空，确保失败不留半成品且可一步撤销。
      docStore.beginGesture("批量写入关键帧");
      try {
        if (op.replace === true) {
          docStore.update("替换参数曲线", (draft) => {
            const clip = draft.clips.find((c) => c.id === clipId);
            if (!clip) throw new Error(`未找到动作片段：${clipId}`);
            clip.curves = clip.curves.filter((c) => c.parameter !== paramId);
          });
        }
        for (const frame of frames) {
          upsertKeyframe(clipId, paramId, frame.time, frame.value, frame.easing);
        }
      } finally {
        docStore.endGesture();
      }
      results.push({ action, clipId, parameterId: paramId, count: frames.length, replaced: op.replace === true });
    } else if (action === "delete_curve") {
      requireClipExists(clipId);
      const paramId = typeof op.parameterId === "string" ? op.parameterId : typeof op.parameter === "string" ? op.parameter : "";
      if (!paramId.trim()) throw new Error("delete_curve 需要非空 parameterId/parameter");
      let removed = 0;
      docStore.update("删除动作曲线", (draft) => {
        const clip = draft.clips.find((c) => c.id === clipId);
        if (!clip) throw new Error(`未找到动作片段：${clipId}`);
        const before = clip.curves.length;
        clip.curves = clip.curves.filter((c) => c.parameter !== paramId);
        removed = before - clip.curves.length;
      });
      results.push({ action, clipId, parameterId: paramId, removed });
    } else if (action === "move_keyframe") {
      requireClipExists(clipId);
      const curveIndex = assertFiniteNumber(op.curveIndex, "move_keyframe.curveIndex");
      const segIndex = assertFiniteNumber(op.segIndex, "move_keyframe.segIndex");
      const time = assertFiniteNumber(op.time, "move_keyframe.time");
      if (!Number.isInteger(curveIndex) || !Number.isInteger(segIndex) || curveIndex < 0 || segIndex < 0) {
        throw new Error("move_keyframe 的 curveIndex 与 segIndex 必须是非负整数");
      }
      moveKeyframe(clipId, curveIndex, segIndex, time);
      results.push({ action, clipId });
    } else if (action === "delete_keyframe") {
      requireClipExists(clipId);
      const curveIndex = assertFiniteNumber(op.curveIndex, "delete_keyframe.curveIndex");
      const segIndex = assertFiniteNumber(op.segIndex, "delete_keyframe.segIndex");
      if (!Number.isInteger(curveIndex) || !Number.isInteger(segIndex) || curveIndex < 0 || segIndex < 0) {
        throw new Error("delete_keyframe 的 curveIndex 与 segIndex 必须是非负整数");
      }
      deleteKeyframe(clipId, curveIndex, segIndex);
      results.push({ action, clipId });
    } else if (action === "set_easing") {
      requireClipExists(clipId);
      const curveIndex = assertFiniteNumber(op.curveIndex, "set_easing.curveIndex");
      const segIndex = assertFiniteNumber(op.segIndex, "set_easing.segIndex");
      if (!Number.isInteger(curveIndex) || !Number.isInteger(segIndex) || curveIndex < 0 || segIndex < 0) {
        throw new Error("set_easing 的 curveIndex 与 segIndex 必须是非负整数");
      }
      const easing = parseValidatedEasing(op.easing ?? "linear", "set_easing.easing");
      setKeyframeEasing(clipId, curveIndex, segIndex, easing);
      results.push({ action, clipId });
    } else if (action === "generate_organic_curve") {
      requireClipExists(clipId);
      const paramId = typeof op.parameterId === "string" ? op.parameterId.trim() : typeof op.parameter === "string" ? op.parameter.trim() : "";
      if (!paramId) throw new Error("generate_organic_curve 需要非空 parameterId/parameter");
      const hasRev = op.reversals !== undefined;
      const hasSrc = op.sourceParameter !== undefined;
      if (hasRev === hasSrc) {
        throw new Error("generate_organic_curve 必须在 reversals 与 sourceParameter 中严格二选一");
      }
      const clipSnap = docStore.get().clips.find((c) => c.id === clipId)!;
      const targetParam = docStore.get().parameters.find((p) => p.id === paramId);
      const clampRange: [number, number] | undefined =
        op.clamp === false || !targetParam ? undefined : [targetParam.min, targetParam.max];
      let built: Curve;
      if (hasRev) {
        if (!Array.isArray(op.reversals) || op.reversals.length < 2) {
          throw new Error("generate_organic_curve.reversals 至少需要 2 个 { time, value } 反转点");
        }
        const reversals: ReversalPoint[] = op.reversals.map((raw, idx) => {
          if (!isPlainObject(raw)) throw new Error(`reversals[${idx}] 必须是 { time, value } 对象`);
          return {
            time: assertFiniteNumber(raw.time, `reversals[${idx}].time`),
            value: assertFiniteNumber(raw.value, `reversals[${idx}].value`),
          };
        });
        built = buildReversalOrganicCurve({
          parameter: paramId,
          reversals,
          duration: clipSnap.duration,
          loop: typeof op.loop === "boolean" ? op.loop : clipSnap.loop,
          clampRange,
        });
      } else {
        const srcParam = typeof op.sourceParameter === "string" ? op.sourceParameter.trim() : "";
        const srcCurve = clipSnap.curves.find((c) => c.parameter === srcParam);
        if (!srcCurve) throw new Error(`片段 "${clipId}" 中未找到源曲线：${srcParam}`);
        const lagSec = assertFiniteNumber(op.lagSec, "generate_organic_curve.lagSec");
        const scale = op.scale === undefined ? 1 : assertFiniteNumber(op.scale, "generate_organic_curve.scale");
        const offset = op.offset === undefined ? 0 : assertFiniteNumber(op.offset, "generate_organic_curve.offset");
        built = deriveLaggedCurve({
          sourceCurve: srcCurve,
          targetParameter: paramId,
          duration: clipSnap.duration,
          lagSec,
          scale,
          offset,
          clampRange,
        });
      }
      docStore.update("AI: 合成有机动作曲线", (draft) => {
        const clip = draft.clips.find((c) => c.id === clipId);
        if (!clip) throw new Error(`未找到动作片段：${clipId}`);
        const idx = clip.curves.findIndex((c) => c.parameter === built.parameter);
        if (idx >= 0) clip.curves[idx] = built;
        else clip.curves.push(built);
      });
      results.push({ action, clipId, parameter: built.parameter, segments: built.segments.length });
    } else if (action === "upsert_curve") {
      // 先完成结构校验再进入 docStore.update，避免坏对象污染工程快照或撤销栈。
      const curve = parseValidatedCurve(op.curve);
      requireClipExists(clipId);
      docStore.update("更新动作曲线", (draft) => {
        const clip = draft.clips.find((c) => c.id === clipId);
        if (!clip) throw new Error(`未找到动作片段：${clipId}`);
        const idx = clip.curves.findIndex((c) => c.parameter === curve.parameter);
        if (idx >= 0) clip.curves[idx] = curve;
        else clip.curves.push(curve);
      });
      results.push({ action, clipId, parameter: curve.parameter });
    } else if (action === "upsert_target_curve") {
      const targetCurve = parseValidatedTargetCurve(op.targetCurve);
      requireClipExists(clipId);
      docStore.update("更新目标曲线", (draft) => {
        const clip = draft.clips.find((c) => c.id === clipId);
        if (!clip) throw new Error(`未找到动作片段：${clipId}`);
        const idx = clip.targetCurves.findIndex((c) => sameCurveTarget(c.target, targetCurve.target));
        if (idx >= 0) clip.targetCurves[idx] = targetCurve;
        else clip.targetCurves.push(targetCurve);
      });
      results.push({ action, clipId, target: targetCurve.target });
    } else if (action === "set_events") {
      requireClipExists(clipId);
      docStore.update("更新动作事件", (draft) => {
        const clip = draft.clips.find((c) => c.id === clipId);
        if (!clip) throw new Error(`未找到动作片段：${clipId}`);
        clip.events = Array.isArray(op.events) ? (op.events as Clip["events"]) : [];
      });
      results.push({ action, clipId });
    } else if (action === "bake_physics") {
      requireClipExists(clipId);
      const windX = typeof op.windX === "number" && Number.isFinite(op.windX) ? op.windX : uiStore.get().physicsWind;
      const windY = typeof op.windY === "number" && Number.isFinite(op.windY) ? op.windY : 0;
      const overwriteAuthored = op.overwriteAuthored === true;
      const bakedParams = bakeActiveClipPhysics(clipId, {
        wind: { x: windX, y: windY },
        overwriteAuthored,
      });
      results.push({ action, clipId, bakedParams });
    } else if (action === "set_active") {
      requireClipExists(clipId);
      uiStore.patch({ activeClipId: clipId, mode: "animation", time: typeof op.time === "number" ? op.time : 0 });
      results.push({ action, clipId });
    } else {
      throw new Error(
        `不支持的 l2d_motion_ops action：${action}（支持：create_clip/update_clip/delete_clip/upsert_keyframe/upsert_keyframes/delete_curve/move_keyframe/delete_keyframe/set_easing/generate_organic_curve/upsert_curve/upsert_target_curve/set_events/bake_physics/set_active）`,
      );
    }
  }
  return { result: { ok: true, results } };
  });
}

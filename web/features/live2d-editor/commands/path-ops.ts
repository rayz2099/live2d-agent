/**
 * 多段曲线与分支 DeformPath 建模 RPC 分发器（l2d_path_ops）。
 *
 * 完整支持自动中轴/分支提取、控制点精修、拆并、多网格绑定、根锁与段刚度、曲率塑形、关键形烘焙与延迟跟随链。
 * 所有写操作严格白名单校验并支持 dryRun 签发 previewToken。
 */

import {
  bindPathToMeshes,
  createPathFollowChain,
  deleteDeformPath,
  editPathControlPoints,
  extractBranchPaths,
  joinDeformPaths,
  previewDeformPath,
  setPathProperties,
  shapeAndBakeBranchPath,
  splitDeformPath,
  type BranchPathControlSpec,
} from "../../../../packages/live2d-editor/src/core/branchPath";
import { extractAutoCenterline } from "../../../../packages/live2d-editor/src/core/deformPathProfile";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type { L2dCommandDeps, L2dRpcOutput } from "../types";
import { runAtomicBatch } from "./curvature-ops";
import { assertAllowedKeys, parseOptionalBoolean } from "./motion-analysis-ops";
import { txManager } from "./transaction-ops";

const READONLY_PATH_ACTIONS = new Set(["preview_path", "list_paths"]);

const EXTRACT_CENTERLINE_ALLOWED = new Set(["action", "mesh", "meshId", "pathId", "id", "controlPointCount", "axisAngleDeg", "width", "hardness", "dryRun"]);
const EXTRACT_BRANCHES_ALLOWED = new Set(["action", "mesh", "meshId", "controlPointCount", "maxBranches", "gapRatio", "pathPrefix", "axisAngleDeg", "width", "hardness", "dryRun"]);
const EDIT_CTRL_ALLOWED = new Set(["action", "pathId", "id", "worldPoints", "edits", "width", "hardness", "closed", "editLevel", "rootLocked", "segmentStiffness", "dryRun"]);
const SPLIT_ALLOWED = new Set(["action", "pathId", "id", "index", "t", "ids", "dryRun"]);
const JOIN_ALLOWED = new Set(["action", "pathIdA", "pathIdB", "newId", "dryRun"]);
const BIND_MESH_ALLOWED = new Set(["action", "pathId", "id", "mesh", "meshId", "dryRun"]);
const BIND_MULTI_ALLOWED = new Set(["action", "pathId", "id", "meshIds", "dryRun"]);
const ROOT_LOCK_ALLOWED = new Set(["action", "pathId", "id", "rootLocked", "dryRun"]);
const STIFFNESS_ALLOWED = new Set(["action", "pathId", "id", "segmentStiffness", "dryRun"]);
const CURVATURE_ALLOWED = new Set(["action", "pathId", "id", "controls", "targetParams", "blendShapeParam", "blendShapeKey", "preserveArcLength", "preserveCrossSection", "weightMapName", "falloffWidth", "dryRun"]);
const FOLLOW_CHAIN_ALLOWED = new Set(["action", "pathId", "id", "segments", "parameterPrefix", "amplitudePx", "reboundRatio", "createPhysics", "inputParameter", "physicsName", "dryRun"]);
const PREVIEW_ALLOWED = new Set(["action", "pathId", "id", "pose"]);
const LIST_ALLOWED = new Set(["action", "mesh", "meshId"]);
const DELETE_ALLOWED = new Set(["action", "pathId", "id", "cascade", "dryRun"]);

const PATH_ALLOWED_BY_ACTION: Record<string, ReadonlySet<string>> = {
  extract_centerline: EXTRACT_CENTERLINE_ALLOWED,
  extract_branches: EXTRACT_BRANCHES_ALLOWED,
  edit_control_points: EDIT_CTRL_ALLOWED,
  split_path: SPLIT_ALLOWED,
  join_path: JOIN_ALLOWED,
  bind_mesh: BIND_MESH_ALLOWED,
  bind_multiple_meshes: BIND_MULTI_ALLOWED,
  set_root_lock: ROOT_LOCK_ALLOWED,
  set_segment_stiffness: STIFFNESS_ALLOWED,
  set_curvature: CURVATURE_ALLOWED,
  bake_keyforms: CURVATURE_ALLOWED,
  create_follow_chain: FOLLOW_CHAIN_ALLOWED,
  preview_path: PREVIEW_ALLOWED,
  list_paths: LIST_ALLOWED,
  delete_path: DELETE_ALLOWED,
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asOptFinite(obj: Record<string, unknown>, key: string, label: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}.${key} 必须是有限数字`);
  return v;
}

function asOptNumArray(obj: Record<string, unknown>, key: string, label: string): number[] | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "number" || !Number.isFinite(x))) {
    throw new Error(`${label}.${key} 必须是有限数字数组`);
  }
  return v as number[];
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

function parseControls(raw: unknown, label: string): BranchPathControlSpec[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${label}.controls 必须是非空数组`);
  return raw.map((c, i) => {
    if (!isPlainObject(c) || typeof c.t !== "number" || !Number.isFinite(c.t)) {
      throw new Error(`${label}.controls[${i}] 必须包含有限数值 t`);
    }
    return {
      t: c.t,
      normalOffset: asOptFinite(c, "normalOffset", `controls[${i}]`),
      tangentOffset: asOptFinite(c, "tangentOffset", `controls[${i}]`),
      twist: asOptFinite(c, "twist", `controls[${i}]`),
      curvature: asOptFinite(c, "curvature", `controls[${i}]`),
      stiffness: asOptFinite(c, "stiffness", `controls[${i}]`),
    };
  });
}

function parseWorldPoints(raw: unknown, label: string): [number, number][] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${label}.worldPoints 必须是数组`);
  return raw.map((pt, i) => {
    if (!Array.isArray(pt) || pt.length !== 2 || typeof pt[0] !== "number" || typeof pt[1] !== "number") {
      throw new Error(`${label}.worldPoints[${i}] 必须是 [x, y]`);
    }
    return [pt[0], pt[1]];
  });
}

function parseEdits(raw: unknown, label: string): Array<{ index: number; x: number; y: number; corner?: boolean }> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${label}.edits 必须是数组`);
  return raw.map((e, i) => {
    if (!isPlainObject(e) || typeof e.index !== "number" || typeof e.x !== "number" || typeof e.y !== "number") {
      throw new Error(`${label}.edits[${i}] 需要 { index, x, y }`);
    }
    return {
      index: e.index,
      x: e.x,
      y: e.y,
      ...(e.corner !== undefined ? { corner: parseOptionalBoolean(e.corner, `${label}.edits[${i}].corner`) } : {}),
    };
  });
}

/** 判断 l2d_path_ops 批次是否包含会修改工程的操作，严格拒绝非布尔 dryRun。 */
export function hasMutatingPathOp(args: Record<string, unknown>): boolean {
  if (!Array.isArray(args.ops)) return true;
  return args.ops.some((op) => {
    if (!isPlainObject(op)) return false;
    const isDry = parseOptionalBoolean(op.dryRun, "l2d_path_ops.dryRun");
    return !READONLY_PATH_ACTIONS.has(String(op.action ?? "")) && isDry !== true;
  });
}

function applySinglePathOp(
  project: ReturnType<typeof docStore.get>,
  op: Record<string, unknown>,
  action: string,
): Record<string, unknown> {
  const pathId = String(op.pathId ?? op.id ?? "").trim();
  const meshId = String(op.mesh ?? op.meshId ?? "").trim();
  switch (action) {
    case "extract_centerline": {
      if (!meshId) throw new Error("extract_centerline 缺少 mesh");
      const out = extractAutoCenterline(project, meshId, {
        controlPointCount: asOptFinite(op, "controlPointCount", action),
        axisAngleDeg: asOptFinite(op, "axisAngleDeg", action),
        pathId: pathId || undefined,
        width: asOptFinite(op, "width", action),
        hardness: asOptFinite(op, "hardness", action),
      });
      return { action, pathId: out.path.id, mesh: meshId, worldPoints: out.worldPoints, axisAngleDeg: out.axisAngleDeg, span: out.span };
    }
    case "extract_branches": {
      if (!meshId) throw new Error("extract_branches 缺少 mesh");
      return {
        action,
        ...extractBranchPaths(project, meshId, {
          controlPointCount: asOptFinite(op, "controlPointCount", action),
          maxBranches: asOptFinite(op, "maxBranches", action),
          axisAngleDeg: asOptFinite(op, "axisAngleDeg", action),
          pathPrefix: typeof op.pathPrefix === "string" ? op.pathPrefix.trim() : undefined,
          gapRatio: asOptFinite(op, "gapRatio", action),
          width: asOptFinite(op, "width", action),
          hardness: asOptFinite(op, "hardness", action),
        }),
      };
    }
    case "edit_control_points": {
      if (!pathId) throw new Error("edit_control_points 缺少 pathId");
      return {
        action,
        path: editPathControlPoints(project, pathId, {
          worldPoints: parseWorldPoints(op.worldPoints, action),
          edits: parseEdits(op.edits, action),
          width: asOptFinite(op, "width", action),
          hardness: asOptFinite(op, "hardness", action),
          closed: parseOptionalBoolean(op.closed, `${action}.closed`),
          editLevel: asOptFinite(op, "editLevel", action),
          rootLocked: parseOptionalBoolean(op.rootLocked, `${action}.rootLocked`),
          segmentStiffness: asOptNumArray(op, "segmentStiffness", action),
        }),
      };
    }
    case "split_path": {
      if (!pathId) throw new Error("split_path 缺少 pathId");
      const idsRaw = op.ids;
      if (idsRaw !== undefined && (!Array.isArray(idsRaw) || idsRaw.length !== 2 || typeof idsRaw[0] !== "string" || typeof idsRaw[1] !== "string")) {
        throw new Error("split_path.ids 必须是长度为 2 的字符串数组");
      }
      return {
        action,
        ...splitDeformPath(project, pathId, {
          index: asOptFinite(op, "index", action),
          t: asOptFinite(op, "t", action),
          ids: idsRaw as [string, string] | undefined,
        }),
      };
    }
    case "join_path": {
      const a = String(op.pathIdA ?? "").trim();
      const b = String(op.pathIdB ?? "").trim();
      if (!a || !b) throw new Error("join_path 需要 pathIdA 和 pathIdB");
      return { action, path: joinDeformPaths(project, a, b, typeof op.newId === "string" ? op.newId : undefined) };
    }
    case "bind_mesh": {
      if (!pathId || !meshId) throw new Error("bind_mesh 需要 pathId 和 meshId/mesh");
      return { action, ...bindPathToMeshes(project, pathId, [meshId]) };
    }
    case "bind_multiple_meshes": {
      if (!pathId || !Array.isArray(op.meshIds) || op.meshIds.some((x) => typeof x !== "string")) {
        throw new Error("bind_multiple_meshes 需要 pathId 和 string[] meshIds");
      }
      return { action, ...bindPathToMeshes(project, pathId, op.meshIds as string[]) };
    }
    case "set_root_lock": {
      if (!pathId) throw new Error("set_root_lock 缺少 pathId");
      const rootLocked = parseOptionalBoolean(op.rootLocked, `${action}.rootLocked`);
      if (rootLocked === undefined) throw new Error("set_root_lock 必须提供 boolean rootLocked");
      return { action, path: setPathProperties(project, pathId, { rootLocked }) };
    }
    case "set_segment_stiffness": {
      if (!pathId) throw new Error("set_segment_stiffness 缺少 pathId");
      const stiff = asOptNumArray(op, "segmentStiffness", action);
      if (!stiff) throw new Error("set_segment_stiffness 缺少 segmentStiffness 数字数组");
      return { action, path: setPathProperties(project, pathId, { segmentStiffness: stiff }) };
    }
    case "set_curvature":
    case "bake_keyforms": {
      if (!pathId) throw new Error(`${action} 缺少 pathId`);
      return {
        action,
        ...shapeAndBakeBranchPath(project, pathId, {
          controls: parseControls(op.controls, action),
          targetParams: asOptPose(op.targetParams, `${action}.targetParams`),
          blendShapeParam: typeof op.blendShapeParam === "string" && op.blendShapeParam.trim() ? op.blendShapeParam.trim() : undefined,
          blendShapeKey: asOptFinite(op, "blendShapeKey", action),
          preserveArcLength: parseOptionalBoolean(op.preserveArcLength, `${action}.preserveArcLength`),
          preserveCrossSection: parseOptionalBoolean(op.preserveCrossSection, `${action}.preserveCrossSection`),
          weightMapName: typeof op.weightMapName === "string" ? op.weightMapName.trim() : undefined,
          falloffWidth: asOptFinite(op, "falloffWidth", action),
        }),
      };
    }
    case "create_follow_chain": {
      if (!pathId) throw new Error("create_follow_chain 缺少 pathId");
      const segs = op.segments === 3 ? 3 : 2;
      return {
        action,
        ...createPathFollowChain(project, pathId, {
          segments: segs,
          parameterPrefix: typeof op.parameterPrefix === "string" ? op.parameterPrefix : undefined,
          amplitudePx: asOptFinite(op, "amplitudePx", action),
          reboundRatio: asOptFinite(op, "reboundRatio", action),
          createPhysics: parseOptionalBoolean(op.createPhysics, `${action}.createPhysics`),
          inputParameter: typeof op.inputParameter === "string" ? op.inputParameter.trim() : undefined,
          physicsName: typeof op.physicsName === "string" ? op.physicsName : undefined,
        }),
      };
    }
    case "delete_path": {
      if (!pathId) throw new Error("delete_path 缺少 pathId");
      return {
        action,
        ...deleteDeformPath(project, pathId, {
          cascade: parseOptionalBoolean(op.cascade, `${action}.cascade`),
        }),
      };
    }
    default:
      throw new Error(
        `l2d_path_ops 不支持动作 "${action}"（支持：extract_centerline/extract_branches/edit_control_points/split_path/join_path/bind_mesh/bind_multiple_meshes/set_root_lock/set_segment_stiffness/set_curvature/create_follow_chain/preview_path/list_paths/bake_keyforms/delete_path）`,
      );
  }
}

/** l2d_path_ops：多段曲线与分支 DeformPath 全量操作分发。 */
export function execPathOps(args: Record<string, unknown>, deps: L2dCommandDeps): L2dRpcOutput {
  if (!Array.isArray(args.ops) || args.ops.length === 0) {
    throw new Error("l2d_path_ops 需要非空 ops 数组");
  }
  const ops = args.ops as Record<string, unknown>[];
  const mutating = hasMutatingPathOp(args);

  const run = (): L2dRpcOutput => {
    const results: unknown[] = [];
    for (const op of ops) {
      if (!isPlainObject(op)) throw new Error("l2d_path_ops.ops 每项必须是对象");
      const action = String(op.action ?? "");
      const whitelist = PATH_ALLOWED_BY_ACTION[action];
      if (!whitelist) {
        throw new Error(
          `l2d_path_ops 不支持动作 "${action}"（支持：${Object.keys(PATH_ALLOWED_BY_ACTION).join("/")}）`,
        );
      }
      assertAllowedKeys(op, whitelist, `l2d_path_ops.${action}`);
      const isDry = parseOptionalBoolean(op.dryRun, `l2d_path_ops.${action}.dryRun`) === true;

      if (action === "list_paths") {
        const mesh = String(op.mesh ?? op.meshId ?? "").trim();
        const cur = docStore.get();
        const paths = (mesh ? cur.authoring.paths.filter((p) => p.mesh === mesh) : cur.authoring.paths).map((p) =>
          previewDeformPath(cur, p.id),
        );
        results.push({ action, count: paths.length, paths });
        continue;
      }
      if (action === "preview_path") {
        const pathId = String(op.pathId ?? op.id ?? "").trim();
        if (!pathId) throw new Error("preview_path 缺少 pathId");
        results.push({ action, path: previewDeformPath(docStore.get(), pathId, asOptPose(op.pose, "preview_path.pose")) });
        continue;
      }

      if (isDry) {
        const clone = structuredClone(docStore.get());
        const out = applySinglePathOp(clone, op, action);
        const previewToken = txManager.issuePreviewToken(deps.projectId, "l2d_path_ops", { ops: [op] });
        results.push({ dryRun: true, previewToken, ...out });
      } else {
        let out: Record<string, unknown> = {};
        docStore.update(`AI: 路径建模 (${action})`, (draft) => {
          out = applySinglePathOp(draft, op, action);
        });
        results.push(out);
      }
    }
    return { result: { ok: true, count: results.length, results } };
  };

  return mutating ? runAtomicBatch("AI: 分支路径建模", run) : run();
}

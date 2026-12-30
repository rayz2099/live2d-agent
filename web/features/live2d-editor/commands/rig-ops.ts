import { generateMeshFromAlpha, type MeshPreset } from "../../../../packages/live2d-editor/src/core/meshGen";
import { autoRemeshMeshes, resolveMeshAsset } from "../../../../packages/live2d-editor/src/store/actions/remesh";
import {
  createSingleGrid,
  type AlphaBlend,
  type ArtMesh,
  type ColorBlend,
  type GroupMode,
  type KeyGrid,
  type LatticePoints,
  type MeshOffsets,
  type Pivot,
} from "../../../../packages/live2d-editor/src/core/model";
import {
  buildIdentityLattice,
  createsCycle,
  createParentRotation,
  createParentWarp,
  deleteDeformer,
  renameDeformerId,
  updateDeformer,
  updateRotationProps,
  updateWarpProps,
} from "../../../../packages/live2d-editor/src/store/actions/deformer";
import {
  createGlueBetweenMeshes,
  deleteMesh,
  renameMeshId,
  translateMeshVertices,
  updateGlueIntensity,
  updateMesh,
} from "../../../../packages/live2d-editor/src/store/actions/mesh";
import {
  createPart,
  deletePart,
  renamePartId,
  setPartGroupMode,
  updatePart,
  updatePartComposite,
} from "../../../../packages/live2d-editor/src/store/actions/part";
import { deriveRenderRoot } from "../../../../packages/live2d-editor/src/core/renderRoot";
import {
  sanitizeDeformerMotion,
  type DeformerMotionSanitizeRule,
} from "../../../../packages/live2d-editor/src/core/worldRigBuilder";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import { execCurvatureAction, runAtomicBatch, validateAndApplyLattice, validateAndApplyPivot } from "./curvature-ops";
import { execDeformerIkAction } from "./ik-ops";
import { execDeformerJointAction, execMeshGlueAction, hasMutatingDeformerOp, hasMutatingMeshOp } from "./joint-glue-ops";
import type { L2dCommandDeps, L2dRpcOutput } from "../types";

function getOpsList(args: Record<string, unknown>, toolName: string): Record<string, unknown>[] {
  if (!Array.isArray(args.ops) || args.ops.length === 0) {
    throw new Error(`${toolName} 需要非空 ops 数组`);
  }
  return args.ops as Record<string, unknown>[];
}

/** l2d_part_ops：批量 Part 部件 CRUD、显隐、混合模式与层级调整（单步原子回滚）。 */
export function execPartOps(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  const ops = getOpsList(args, "l2d_part_ops");
  const results: unknown[] = [];
  const requirePart = (pid: string, action: string) => {
    if (!pid || !docStore.get().parts.some((p) => p.id === pid)) {
      throw new Error(`l2d_part_ops ${action} 未找到部件：${pid || "(空)"}`);
    }
  };
  return runAtomicBatch("AI: 批量编辑 Part 部件", () => {
    for (const op of ops) {
      const action = String(op.action ?? "");
      const partId = typeof op.id === "string" ? op.id : typeof op.partId === "string" ? op.partId : "";
      if (action === "create") {
        const id = createPart(String(op.name ?? "NewPart"), typeof op.parentPartId === "string" ? op.parentPartId : null);
        results.push({ action, id });
      } else if (action === "update" || action === "rename") {
        requirePart(partId, action);
        const patch: Parameters<typeof updatePart>[1] = {};
        if (typeof op.name === "string") patch.name = op.name;
        if (typeof op.visible === "boolean") patch.visible = op.visible;
        if (typeof op.selectable === "boolean") patch.selectable = op.selectable;
        if (typeof op.drawOrder === "number" && Number.isFinite(op.drawOrder)) patch.drawOrder = op.drawOrder;
        if (typeof op.groupMode === "string") patch.groupMode = op.groupMode as GroupMode;
        if (Object.keys(patch).length > 0) updatePart(partId, patch);
        if (typeof op.opacity === "number" || typeof op.blend === "string" || Array.isArray(op.maskedBy)) {
          if (typeof op.opacity === "number" && !Number.isFinite(op.opacity)) throw new Error("part update opacity 必须是有限数字");
          updatePartComposite(partId, {
            ...(typeof op.opacity === "number" ? { opacity: op.opacity } : {}),
            ...(typeof op.blend === "string" ? { blend: op.blend as ColorBlend } : {}),
            ...(typeof op.alphaBlend === "string" ? { alphaBlend: op.alphaBlend as AlphaBlend } : {}),
            ...(typeof op.invertMask === "boolean" ? { invertMask: op.invertMask } : {}),
            ...(Array.isArray(op.maskedBy) ? { maskedBy: op.maskedBy as string[] } : {}),
          });
        }
        results.push({ action, id: partId });
      } else if (action === "rename_id") {
        const nextId = String(op.nextId ?? op.newId ?? "");
        const ok = renamePartId(partId, nextId);
        if (!ok) throw new Error(`part rename_id 失败：${partId} -> ${nextId}`);
        results.push({ action, ok, oldId: partId, nextId });
      } else if (action === "set_group_mode") {
        requirePart(partId, action);
        setPartGroupMode(partId, String(op.groupMode ?? "PASS_THROUGH") as GroupMode);
        results.push({ action, id: partId });
      } else if (action === "set_composite") {
        requirePart(partId, action);
        if (!isPlainObject(op.composite)) throw new Error("set_composite 需要 composite 对象");
        updatePartComposite(partId, op.composite as Parameters<typeof updatePartComposite>[1]);
        results.push({ action, id: partId });
      } else if (action === "delete") {
        requirePart(partId, action);
        deletePart(partId);
        results.push({ action, id: partId });
      } else if (action === "move_child") {
        if (partId) requirePart(partId, action);
        if (op.childKind !== "part" && op.childKind !== "mesh") {
          throw new Error(`l2d_part_ops move_child childKind 仅支持 part/mesh（收到 ${String(op.childKind)}）`);
        }
        const childKind = op.childKind;
        const childId = typeof op.childId === "string" ? op.childId.trim() : "";
        if (!childId) throw new Error("part move_child 缺少 childId");
        const cur = docStore.get();
        if (childKind === "mesh") {
          if (!cur.meshes.some((m) => m.id === childId)) {
            throw new Error(`l2d_part_ops move_child 未找到子网格：${childId}`);
          }
        } else {
          const partById = new Map(cur.parts.map((p) => [p.id, p]));
          if (!partById.has(childId)) {
            throw new Error(`l2d_part_ops move_child 未找到子部件：${childId}`);
          }
          if (partId) {
            if (partId === childId) {
              throw new Error(`l2d_part_ops move_child 禁止形成部件环：${childId} -> ${partId}`);
            }
            // 沿子树向下检测目标父部件是否落在被移动部件的后代内，避免形成环导致整棵子树从 renderRoot 消失。
            const stack = [childId];
            const visited = new Set<string>();
            while (stack.length > 0) {
              const currId = stack.pop()!;
              if (visited.has(currId)) continue;
              visited.add(currId);
              const currPart = partById.get(currId);
              if (!currPart) continue;
              for (const ch of currPart.children) {
                if (ch.kind !== "part") continue;
                if (ch.id === partId) {
                  throw new Error(`l2d_part_ops move_child 禁止形成部件环：${childId} -> ${partId}`);
                }
                stack.push(ch.id);
              }
            }
          }
        }
        docStore.update("移动部件子节点", (draft) => {
          const ref = { kind: childKind, id: childId } as const;
          draft.rootChildren = draft.rootChildren.filter((c) => !(c.kind === childKind && c.id === childId));
          for (const p of draft.parts) p.children = p.children.filter((c) => !(c.kind === childKind && c.id === childId));
          const dest = partId ? draft.parts.find((p) => p.id === partId) : null;
          if (dest) dest.children.push(ref);
          else draft.rootChildren.push(ref);
          draft.renderRoot = deriveRenderRoot(draft);
        });
        results.push({ action, partId, childId });
      } else if (action === "reorder") {
        docStore.update("重排部件顺序", (draft) => {
          const order = Array.isArray(op.ids) ? (op.ids as string[]) : [];
          const byId = new Map(draft.parts.map((p) => [p.id, p]));
          const next = order.map((id) => byId.get(id)).filter((p): p is NonNullable<typeof p> => Boolean(p));
          for (const p of draft.parts) if (!order.includes(p.id)) next.push(p);
          draft.parts = next;
        });
        results.push({ action, ok: true });
      } else {
        throw new Error(`不支持的 l2d_part_ops action：${action}`);
      }
    }
    return { result: { ok: true, results } };
  });
}

const DEFORMER_META_KEYS = new Set(["action", "id", "deformerId", "deformer", "patch"]);
const DEFORMER_COMMON_FIELDS = new Set(["name", "parent", "part", "opacity", "visible", "enabled"]);
const DEFORMER_WARP_FIELDS = new Set(["rows", "columns", "bilinear"]);
const DEFORMER_ROT_FIELDS = new Set(["baseAngle", "flipX", "flipY", "handleLength"]);
const DEFORMER_UPDATE_FIELDS = new Set([
  ...DEFORMER_COMMON_FIELDS,
  ...DEFORMER_WARP_FIELDS,
  ...DEFORMER_ROT_FIELDS,
]);
const DEFORMER_SCALE_FIELDS = new Set([
  "factor",
  "deltaScale",
  "deltaScaleX",
  "deltaScaleY",
  "angleScale",
  "maxAngle",
  "zeroTranslation",
  "translationScale",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function rejectUnknownDeformerKeys(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  meta: Set<string> | null,
  action: string,
): void {
  for (const key of Object.keys(obj)) {
    if (allowed.has(key) || (meta && meta.has(key))) continue;
    if (key === "keyformScale") {
      throw new Error(
        `l2d_deformer_ops ${action} 不支持字段 "keyformScale"；请改用 action="scale_keyforms" 或 "sanitize_motion"（支持 factor/deltaScale/deltaScaleX/deltaScaleY/angleScale/maxAngle/zeroTranslation/translationScale）`,
      );
    }
    throw new Error(
      `l2d_deformer_ops ${action} 不支持未知字段 "${key}"（允许字段：${[...allowed].join("/")}）`,
    );
  }
}

function assertFiniteOptional(src: Record<string, unknown>, key: string, action: string): number | undefined {
  const val = src[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`l2d_deformer_ops ${action} 字段 "${key}" 必须是有限数字`);
  }
  return val;
}

/** l2d_deformer_ops：批量操作 Warp / Rotation 变形器及晶格/枢轴数据。 */
export function execDeformerOps(args: Record<string, unknown>, deps: L2dCommandDeps): L2dRpcOutput {
  const ops = getOpsList(args, "l2d_deformer_ops");
  const mutating = hasMutatingDeformerOp(args);
  const results: unknown[] = [];
  const warnings: string[] = [];

  const run = (): L2dRpcOutput => {
    for (const op of ops) {
    const action = String(op.action ?? "");
    const id =
      typeof op.id === "string"
        ? op.id
        : typeof op.deformerId === "string"
          ? op.deformerId
          : typeof op.deformer === "string"
            ? op.deformer
            : "";
    if (action === "create_warp" || (action === "create" && op.kind === "warp")) {
      const childMeshes = Array.isArray(op.childMeshIds) ? (op.childMeshIds as string[]) : [];
      const childDefs = Array.isArray(op.childDeformerIds) ? (op.childDeformerIds as string[]) : [];
      const parentOpt = typeof op.parent === "string" || op.parent === null ? (op.parent as string | null) : undefined;
      const createdId = createParentWarp(
        childMeshes,
        childDefs,
        op.bounds as { x: number; y: number; width: number; height: number } | undefined,
        typeof op.name === "string" ? op.name : "WarpDeformer",
        {
          ...(parentOpt !== undefined ? { parent: parentOpt } : {}),
          ...(typeof op.rows === "number" ? { rows: op.rows } : {}),
          ...(typeof op.columns === "number" ? { columns: op.columns } : {}),
          ...(typeof op.bilinear === "boolean" ? { bilinear: op.bilinear } : {}),
          preserveWorld: op.preserveWorld !== false,
        },
      );
      results.push({ action, id: createdId });
    } else if (action === "create_rotation" || (action === "create" && op.kind === "rotation")) {
      const childMeshes = Array.isArray(op.childMeshIds) ? (op.childMeshIds as string[]) : [];
      const childDefs = Array.isArray(op.childDeformerIds) ? (op.childDeformerIds as string[]) : [];
      const parentOpt = typeof op.parent === "string" || op.parent === null ? (op.parent as string | null) : undefined;
      let parsedPivot: { x: number; y: number } | undefined;
      if (op.pivot !== undefined && op.pivot !== null) {
        if (
          Array.isArray(op.pivot) &&
          op.pivot.length >= 2 &&
          typeof op.pivot[0] === "number" &&
          Number.isFinite(op.pivot[0]) &&
          typeof op.pivot[1] === "number" &&
          Number.isFinite(op.pivot[1])
        ) {
          parsedPivot = { x: op.pivot[0], y: op.pivot[1] };
        } else if (
          isPlainObject(op.pivot) &&
          typeof op.pivot.x === "number" &&
          Number.isFinite(op.pivot.x) &&
          typeof op.pivot.y === "number" &&
          Number.isFinite(op.pivot.y)
        ) {
          parsedPivot = { x: op.pivot.x, y: op.pivot.y };
        } else {
          throw new Error("create_rotation.pivot 必须是 [x, y] 或 { x, y } 有限数字坐标");
        }
      }
      const createdId = createParentRotation(
        childMeshes,
        childDefs,
        parsedPivot,
        typeof op.name === "string" ? op.name : "RotationDeformer",
        {
          ...(parentOpt !== undefined ? { parent: parentOpt } : {}),
          preserveWorld: op.preserveWorld !== false,
        },
      );
      results.push({ action, id: createdId });
    } else if (action === "update" || action === "reparent") {
      if (!id) throw new Error(`deformer ${action} 缺少 id/deformerId/deformer`);
      const target = docStore.get().deformers.find((x) => x.id === id);
      if (!target) throw new Error(`变形器不存在：${id}`);
      // 严禁静默忽略 op.patch 或未知字段，防止工具假成功诱发 AI 误撤销历史栈。
      let rawPatch: Record<string, unknown> = {};
      if (op.patch !== undefined) {
        if (!isPlainObject(op.patch)) {
          throw new Error(`l2d_deformer_ops ${action} 的 patch 必须是对象`);
        }
        rejectUnknownDeformerKeys(op.patch, DEFORMER_UPDATE_FIELDS, null, action);
        rawPatch = op.patch;
      }
      rejectUnknownDeformerKeys(op, DEFORMER_UPDATE_FIELDS, DEFORMER_META_KEYS, action);
      const src: Record<string, unknown> = { ...op, ...rawPatch };

      const nextParent = src.parent as string | null | undefined;
      if (nextParent !== undefined && nextParent !== null && typeof nextParent !== "string") {
        throw new Error(`deformer ${action} 字段 "parent" 必须是字符串或 null`);
      }
      if (typeof nextParent === "string" && createsCycle(docStore.get(), id, nextParent)) {
        throw new Error(`禁止将 ${id} 挂到 ${nextParent}：会形成变形器父子环`);
      }
      const patch: Parameters<typeof updateDeformer>[1] = {};
      if (typeof src.name === "string") patch.name = src.name;
      if (nextParent !== undefined) patch.parent = nextParent;
      if (src.part !== undefined) patch.part = src.part as string | null;
      const opacityVal = assertFiniteOptional(src, "opacity", action);
      if (opacityVal !== undefined) patch.opacity = opacityVal;
      if (typeof src.visible === "boolean") patch.visible = src.visible;
      if (typeof src.enabled === "boolean") patch.enabled = src.enabled;

      const warpPatch: Parameters<typeof updateWarpProps>[1] = {};
      const rowsVal = assertFiniteOptional(src, "rows", action);
      const colsVal = assertFiniteOptional(src, "columns", action);
      if (rowsVal !== undefined) warpPatch.rows = rowsVal;
      if (colsVal !== undefined) warpPatch.columns = colsVal;
      if (typeof src.bilinear === "boolean") warpPatch.bilinear = src.bilinear;

      const rotPatch: Parameters<typeof updateRotationProps>[1] = {};
      const baseAngleVal = assertFiniteOptional(src, "baseAngle", action);
      const handleLenVal = assertFiniteOptional(src, "handleLength", action);
      if (baseAngleVal !== undefined) rotPatch.baseAngle = baseAngleVal;
      if (typeof src.flipX === "boolean") rotPatch.flipX = src.flipX;
      if (typeof src.flipY === "boolean") rotPatch.flipY = src.flipY;
      if (handleLenVal !== undefined) rotPatch.handleLength = handleLenVal;

      const hasCommon = Object.keys(patch).length > 0;
      const hasWarp = Object.keys(warpPatch).length > 0;
      const hasRot = Object.keys(rotPatch).length > 0;
      if (hasWarp && target.kind !== "warp") {
        throw new Error(`变形器 ${id} 是 ${target.kind}，不支持 Warp 字段（rows/columns/bilinear）`);
      }
      if (hasRot && target.kind !== "rotation") {
        throw new Error(`变形器 ${id} 是 ${target.kind}，不支持 Rotation 字段（baseAngle/flipX/flipY/handleLength）`);
      }
      if (!hasCommon && !hasWarp && !hasRot) {
        throw new Error(
          `l2d_deformer_ops ${action} 未包含任何有效更新字段（允许字段：${[...DEFORMER_UPDATE_FIELDS].join("/")}）`,
        );
      }
      if (hasCommon) updateDeformer(id, patch);
      if (hasWarp) updateWarpProps(id, warpPatch);
      if (hasRot) updateRotationProps(id, rotPatch);
      results.push({ action, id });
    } else if (action === "scale_keyforms" || action === "sanitize_motion") {
      if (!id) throw new Error(`deformer ${action} 缺少 id/deformerId/deformer`);
      const target = docStore.get().deformers.find((x) => x.id === id);
      if (!target) throw new Error(`变形器不存在：${id}`);
      let rawPatch: Record<string, unknown> = {};
      if (op.patch !== undefined) {
        if (!isPlainObject(op.patch)) {
          throw new Error(`l2d_deformer_ops ${action} 的 patch 必须是对象`);
        }
        rejectUnknownDeformerKeys(op.patch, DEFORMER_SCALE_FIELDS, null, action);
        rawPatch = op.patch;
      }
      rejectUnknownDeformerKeys(op, DEFORMER_SCALE_FIELDS, DEFORMER_META_KEYS, action);
      const src: Record<string, unknown> = { ...op, ...rawPatch };

      const factor = assertFiniteOptional(src, "factor", action);
      const rule: DeformerMotionSanitizeRule = {};
      const deltaScale = assertFiniteOptional(src, "deltaScale", action);
      const deltaScaleX = assertFiniteOptional(src, "deltaScaleX", action);
      const deltaScaleY = assertFiniteOptional(src, "deltaScaleY", action);
      const angleScale = assertFiniteOptional(src, "angleScale", action);
      const maxAngle = assertFiniteOptional(src, "maxAngle", action);
      const translationScale = assertFiniteOptional(src, "translationScale", action);
      if (src.zeroTranslation !== undefined) {
        if (typeof src.zeroTranslation !== "boolean") {
          throw new Error(`l2d_deformer_ops ${action} 字段 "zeroTranslation" 必须是布尔值`);
        }
        rule.zeroTranslation = src.zeroTranslation;
      }
      if (deltaScale !== undefined) rule.deltaScale = deltaScale;
      else if (factor !== undefined && target.kind === "warp") rule.deltaScale = factor;
      if (deltaScaleX !== undefined) rule.deltaScaleX = deltaScaleX;
      if (deltaScaleY !== undefined) rule.deltaScaleY = deltaScaleY;
      if (angleScale !== undefined) rule.angleScale = angleScale;
      else if (factor !== undefined && target.kind === "rotation") rule.angleScale = factor;
      if (maxAngle !== undefined) rule.maxAngle = maxAngle;
      if (translationScale !== undefined) rule.translationScale = translationScale;
      if (Object.keys(rule).length === 0) {
        throw new Error(
          `l2d_deformer_ops ${action} 至少需要 factor/deltaScale/deltaScaleX/deltaScaleY/angleScale/maxAngle/zeroTranslation/translationScale 中的一个字段`,
        );
      }
      let touched: string[] = [];
      docStore.update("缩放变形器关键形", (draft) => {
        touched = sanitizeDeformerMotion(draft, { [id]: rule });
      });
      results.push({ action, id, kind: target.kind, touched, rule });
    } else if (action === "rename_id") {
      const nextId = String(op.nextId ?? op.newId ?? "");
      results.push({ action, ok: renameDeformerId(id, nextId), oldId: id, nextId });
    } else if (action === "set_lattice") {
      if (!id) throw new Error("set_lattice 缺少 Warp 变形器 id/deformerId/deformer");
      validateAndApplyLattice(id, op, warnings);
      results.push({ action, id });
    } else if (action === "set_pivot") {
      if (!id) throw new Error("set_pivot 缺少 Rotation 变形器 id/deformerId/deformer");
      validateAndApplyPivot(id, op, warnings);
      results.push({ action, id });
    } else if (action === "delete") {
      deleteDeformer(id);
      results.push({ action, id });
    } else {
      const jointRes = execDeformerJointAction(action, id, op, deps);
      if (jointRes !== null) {
        results.push(jointRes);
        continue;
      }
      const ikRes = execDeformerIkAction(action, op, deps);
      if (ikRes !== null) {
        results.push(ikRes);
        continue;
      }
      const curvRes = execCurvatureAction("deformer", action, id, op);
      if (curvRes !== null) {
        results.push(curvRes);
      } else {
        throw new Error(
          `不支持的 l2d_deformer_ops action：${action}（支持：create_warp/create_rotation/update/reparent/scale_keyforms/sanitize_motion/rename_id/set_lattice/set_pivot/apply_hinge_projection/apply_wave_field/detect_joint/fit_pivot/inspect_joint/solve_ik/apply_ik/bake_ik_clip/bend_spine/apply_sway/sculpt_soft/set_blendshape/delete_blendshape/set_channel_keyforms/delete）`,
        );
      }
    }
  }
  return { result: { ok: true, results, ...(warnings.length ? { warnings } : {}) } };
  };
  return mutating ? runAtomicBatch("AI: 编辑变形器", run) : run();
}

function readBitmapRgba(bitmap: ImageBitmap | HTMLImageElement): { rgba: Uint8ClampedArray; width: number; height: number } {
  const width = bitmap instanceof HTMLImageElement ? bitmap.naturalWidth || bitmap.width : bitmap.width;
  const height = bitmap instanceof HTMLImageElement ? bitmap.naturalHeight || bitmap.height : bitmap.height;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 上下文读取贴图 Alpha");
  ctx.drawImage(bitmap, 0, 0);
  const data = ctx.getImageData(0, 0, width, height);
  return { rgba: data.data, width, height };
}

/** l2d_mesh_ops：ArtMesh 网格生成、属性修改、顶点偏移、Glue 创建与更新。 */
export function execMeshOps(args: Record<string, unknown>, deps: L2dCommandDeps): L2dRpcOutput {
  const ops = getOpsList(args, "l2d_mesh_ops");
  const mutating = hasMutatingMeshOp(args);
  const results: unknown[] = [];

  const run = (): L2dRpcOutput => {
    for (const op of ops) {
    const action = String(op.action ?? "");
    const id = typeof op.id === "string" ? op.id : typeof op.meshId === "string" ? op.meshId : "";
    if (action === "generate" || action === "auto_mesh" || action === "remesh") {
      const targetMesh = docStore.get().meshes.find((m) => m.id === id);
      if (!targetMesh) throw new Error(`未找到 ArtMesh：${id}`);
      const preset = typeof op.preset === "string" ? (op.preset as MeshPreset) : "auto";
      const outerMargin =
        typeof op.outerMargin === "number"
          ? op.outerMargin
          : typeof op.padding === "number"
            ? op.padding
            : undefined;
      const remeshOpts = {
        preset,
        alphaThreshold: typeof op.alphaThreshold === "number" ? op.alphaThreshold : undefined,
        boundaryStep: typeof op.boundaryStep === "number" ? op.boundaryStep : undefined,
        interiorStep: typeof op.interiorStep === "number" ? op.interiorStep : undefined,
        outerMargin,
        innerRing: typeof op.innerRing === "boolean" ? op.innerRing : undefined,
        preserveKeyforms: typeof op.preserveKeyforms === "boolean" ? op.preserveKeyforms : true,
      };
      if (targetMesh.geometry && targetMesh.geometry.indices.length >= 3) {
        const res = autoRemeshMeshes([id], remeshOpts);
        const item = res.results[0]!;
        results.push({
          action,
          id,
          preset: item.preset,
          vertices: item.after.vertices,
          triangles: item.after.triangles,
          before: item.before,
          after: item.after,
          keyformsTransferred: item.keyformsTransferred,
        });
      } else {
        const asset = resolveMeshAsset(targetMesh);
        if (!asset) throw new Error(`未找到 ArtMesh ${id} 对应贴图资源`);
        const { rgba, width, height } = readBitmapRgba(asset.bitmap);
        const geom = generateMeshFromAlpha(rgba, width, height, {
          ...remeshOpts,
          alphaThreshold: remeshOpts.alphaThreshold ?? 16,
          offsetX: typeof op.offsetX === "number" ? op.offsetX : 0,
          offsetY: typeof op.offsetY === "number" ? op.offsetY : 0,
        });
        docStore.update("自动生成 ArtMesh 网格", (draft) => {
          const m = draft.meshes.find((x) => x.id === id);
          if (m) {
            m.geometry = geom;
            m.offsets = null;
          }
        });
        results.push({ action, id, vertices: geom.positions.length / 2, triangles: geom.indices.length / 3 });
      }
    } else if (action === "batch_remesh") {
      const targetIds = Array.isArray(op.meshIds) ? (op.meshIds as string[]) : "all";
      const res = autoRemeshMeshes(targetIds, {
        preset: typeof op.preset === "string" ? (op.preset as MeshPreset) : "auto",
        alphaThreshold: typeof op.alphaThreshold === "number" ? op.alphaThreshold : undefined,
        boundaryStep: typeof op.boundaryStep === "number" ? op.boundaryStep : undefined,
        interiorStep: typeof op.interiorStep === "number" ? op.interiorStep : undefined,
        outerMargin:
          typeof op.outerMargin === "number"
            ? op.outerMargin
            : typeof op.padding === "number"
              ? op.padding
              : undefined,
        innerRing: typeof op.innerRing === "boolean" ? op.innerRing : undefined,
        preserveKeyforms: typeof op.preserveKeyforms === "boolean" ? op.preserveKeyforms : true,
      });
      results.push({ action, summary: res.summary, skipped: res.skipped.slice(0, 12) });
    } else if (action === "update") {
      if (!id || !docStore.get().meshes.some((m) => m.id === id)) {
        throw new Error(`mesh update 未找到 ArtMesh：${id || "(空)"}`);
      }
      const patch = isPlainObject(op.patch) ? op.patch : op;
      if (patch.opacity !== undefined && (typeof patch.opacity !== "number" || !Number.isFinite(patch.opacity))) {
        throw new Error("mesh update opacity 必须是有限数字");
      }
      if (patch.drawOrder !== undefined && (typeof patch.drawOrder !== "number" || !Number.isFinite(patch.drawOrder))) {
        throw new Error("mesh update drawOrder 必须是有限数字");
      }
      updateMesh(id, patch as Parameters<typeof updateMesh>[1]);
      results.push({ action, id });
    } else if (action === "rename_id") {
      const nextId = String(op.nextId ?? op.newId ?? "");
      const ok = renameMeshId(id, nextId);
      if (!ok) throw new Error(`mesh rename_id 失败：${id} -> ${nextId}`);
      results.push({ action, ok, oldId: id, nextId });
    } else if (action === "set_geometry") {
      docStore.update("更新网格几何", (draft) => {
        const m = draft.meshes.find((x) => x.id === id);
        if (!m) throw new Error(`未找到 ArtMesh：${id}`);
        m.geometry = op.geometry as ArtMesh["geometry"];
      });
      results.push({ action, id });
    } else if (action === "translate_vertices") {
      if (!id || !docStore.get().meshes.some((m) => m.id === id)) {
        throw new Error(`translate_vertices 未找到 ArtMesh：${id || "(空)"}`);
      }
      const indices = Array.isArray(op.vertexIndices) ? (op.vertexIndices as number[]) : [];
      const dx = op.dx === undefined ? 0 : Number(op.dx);
      const dy = op.dy === undefined ? 0 : Number(op.dy);
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
        throw new Error("translate_vertices dx/dy 必须是有限数字");
      }
      translateMeshVertices(id, indices, dx, dy, Array.isArray(op.coordinate) ? (op.coordinate as number[]) : []);
      results.push({ action, id, count: indices.length });
    } else if (action === "set_offsets") {
      docStore.update("更新网格关键形偏移", (draft) => {
        const m = draft.meshes.find((x) => x.id === id);
        if (!m) throw new Error(`未找到 ArtMesh：${id}`);
        m.offsets = (op.offsets ?? null) as KeyGrid<MeshOffsets> | null;
      });
      results.push({ action, id });
    } else if (action === "create_glue") {
      const meshA = String(op.meshA ?? "");
      const meshB = String(op.meshB ?? "");
      const maxDist = op.maxDistance === undefined ? 12 : Number(op.maxDistance);
      if (!Number.isFinite(maxDist) || maxDist <= 0) throw new Error("create_glue.maxDistance 必须是正数");
      const gid = createGlueBetweenMeshes(meshA, meshB, maxDist);
      if (!gid) throw new Error(`create_glue 未找到匹配顶点对（${meshA} <-> ${meshB}，阈值 ${maxDist}px）`);
      results.push({ action, id: gid });
    } else if (action === "update_glue") {
      const gid = String(op.glueId ?? id);
      if (!gid || !docStore.get().glues.some((g) => g.id === gid)) {
        throw new Error(`update_glue 未找到 Glue：${gid || "(空)"}`);
      }
      const intensity = op.intensity === undefined ? 1 : Number(op.intensity);
      if (!Number.isFinite(intensity)) throw new Error("update_glue.intensity 必须是有限数字");
      updateGlueIntensity(gid, intensity);
      results.push({ action, id: gid });
    } else if (action === "delete_glue") {
      const gid = String(op.glueId ?? id);
      docStore.update("删除胶水绑定", (draft) => {
        draft.glues = draft.glues.filter((g) => g.id !== gid);
      });
      results.push({ action, id: gid });
    } else if (action === "delete") {
      if (!deleteMesh(id)) throw new Error(`mesh delete 未找到 ArtMesh：${id || "(空)"}`);
      results.push({ action, id });
    } else {
      const glueRes = execMeshGlueAction(action, id, op, deps);
      if (glueRes !== null) {
        results.push(glueRes);
        continue;
      }
      const curvRes = execCurvatureAction("mesh", action, id, op);
      if (curvRes !== null) {
        results.push(curvRes);
      } else {
        throw new Error(
          `不支持的 l2d_mesh_ops action：${action}（支持：generate/remesh/batch_remesh/update/rename_id/set_geometry/translate_vertices/set_offsets/create_glue/update_glue/delete_glue/detect_seam/auto_glue/smooth_glue_weight/preview_glue_stress/apply_hinge_projection/apply_wave_field/apply_sway/sculpt_soft/set_blendshape/delete_blendshape/set_channel_keyforms/deform_path_create/deform_path_bend/deform_path_delete/delete）`,
        );
      }
    }
  }
  return { result: { ok: true, results } };
  };
  return mutating ? runAtomicBatch("AI: 编辑 ArtMesh", run) : run();
}

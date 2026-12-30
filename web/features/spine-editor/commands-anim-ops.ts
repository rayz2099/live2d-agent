import {
  applyPsdSyncToProject,
  type PsdSyncManifest,
} from "../../../packages/bone2d/src/core/projectSnapshot";
import { lintProject } from "../../../packages/bone2d/src/core/lint";
import { keyAt } from "../../../packages/bone2d/src/core/edit";
import { validateSpine42Compatibility } from "../../../packages/bone2d/src/core/export/spine42Json";
import { atan2Deg } from "../../../packages/bone2d/src/core/math";
import type {
  Bone,
  BoneProp,
  Id,
  IkConstraint,
  PathConstraint,
  PhysicsParam,
  Project,
  RegionAttachment,
  Slot,
  TransformProp,
} from "../../../packages/bone2d/src/core/model";
import { resolveKeys, type KeyRef } from "../../../packages/bone2d/src/core/keyrefs";
import { compileSkeleton, createSkeleton } from "../../../packages/bone2d/src/core/skeleton";
import { validateProject } from "../../../packages/bone2d/src/core/validate";
import { viewportApi } from "../../../packages/bone2d/src/editor/viewport/Viewport";
import { assets } from "../../../packages/bone2d/src/store/assets";
import {
  addImageToScene,
  createAnimation,
  createBoneWorld,
  deleteAnimation,
  deleteBones,
  deleteKeys,
  deleteSlots,
  duplicateAnimation,
  keySelectedBones,
  moveSlot,
  renameAnimation,
  renameBone,
  renameSlot,
  reparentBone,
  selectAnimation,
  setAnimationDuration,
  setAttachmentProps,
  setBonePose,
  setBoneProps,
  setFps,
  setKeysCurve,
  setMode,
  setSlotAttachment,
  setSlotBone,
  setSlotColor,
  setSlotProps,
  setTime,
  simplifyCurrentAnimation,
  bakeCurrentAnimation,
  type PoseProps,
} from "../../../packages/bone2d/src/store/actions";
import { autoRig, rigCandidates, type RigChoice } from "../../../packages/bone2d/src/store/autoRigActions";
import { markCheckpoint } from "../../../packages/bone2d/src/store/checkpoints";
import { docStore } from "../../../packages/bone2d/src/store/doc";
import {
  createIkFromDrag,
  deleteConstraint,
  moveConstraint,
  renameConstraint,
  setConstraintSetup,
  setIkValues,
} from "../../../packages/bone2d/src/store/ikActions";
import {
  autoWeightMesh,
  bindMeshToBones,
  clearMeshEdges,
  convertToMesh,
  mirrorMeshWeights,
  pruneMeshWeights,
  regenerateMesh,
  retriangulateMesh,
  setDeformKey,
  smoothMeshWeights,
  toggleMeshEdge,
  unbindMeshFromBones,
} from "../../../packages/bone2d/src/store/meshActions";
import { createPathConstraint, setPathValues, updatePathConstraint } from "../../../packages/bone2d/src/store/pathConstraintActions";
import {
  addPhysicsReset,
  createPhysicsConstraint,
  setPhysicsValue,
  updatePhysicsConstraint,
} from "../../../packages/bone2d/src/store/physicsActions";
import { getScene, getSetupSkeleton } from "../../../packages/bone2d/src/store/scene";
import { createTransformConstraint, setTransformMix, updateTransform, type TransformPreset } from "../../../packages/bone2d/src/store/transformActions";
import { emptySelection, uiStore } from "../../../packages/bone2d/src/store/ui";
import { buildSpine42ExportPayload, captureMotionSheetAndAudit, captureSkeletonFramePngBase64 } from "./render-capture";
import type { EditorCanvasContext, EditorCommandDeps, EditorRpcImageResult, SpineEditorStageMode } from "./types";

import {
  alignGroundToY,
  asArray,
  asBool,
  asNum,
  asRecord,
  asStr,
  buildCanvasContext,
  checkAborted,
  countMeshes,
  READONLY_EDITOR_OPS,
  requireBoneId,
  requireConstraintId,
  requireSlotId,
  resolveAnimId,
  resolveBoneId,
  resolveConstraintId,
  resolveSlotAttachmentName,
  resolveSlotId,
  runAtomicWrite,
  syncPsdIntoEditor,
} from "./commands-helpers";

export function resolveCurveValue(raw: unknown): "linear" | "stepped" | "bezier" | number[] | undefined {
  if (Array.isArray(raw)) {
    const nums = raw.map(v => Number(v)).filter(v => Number.isFinite(v));
    return nums.length >= 4 ? nums : undefined;
  }
  const s = asStr(raw);
  if (s === "linear" || s === "stepped" || s === "bezier") return s;
  return undefined;
}

export function resolveKeyRefTarget(doc: Project["skeleton"], kind: KeyRef["kind"], rawTarget: unknown): string {
  if (kind === "bone") return resolveBoneId(doc, rawTarget) ?? String(rawTarget ?? "");
  if (kind === "slot" || kind === "deform" || kind === "sequence") {
    return resolveSlotId(doc, rawTarget) ?? String(rawTarget ?? "");
  }
  if (kind === "ik" || kind === "transform" || kind === "path" || kind === "physics") {
    return resolveConstraintId(doc, rawTarget) ?? String(rawTarget ?? "");
  }
  return String(rawTarget ?? "");
}

export function handleAnimationOp(op: Record<string, unknown>, signal: AbortSignal) {
  checkAborted(signal);
  const doc = docStore.get().skeleton;
  const action = asStr(op.action) ?? "select";
  switch (action) {
    case "create": {
      const id = createAnimation(asStr(op.name), asNum(op.duration) ?? 1);
      return { action, id, name: docStore.get().skeleton.animations.find(a => a.id === id)?.name };
    }
    case "select": {
      const id = resolveAnimId(doc, op.id ?? op.animation ?? op.name);
      if (!id) throw new Error(`未找到动画：${String(op.animation ?? op.name ?? "")}`);
      selectAnimation(id);
      if (asStr(op.mode) === "animate" || asStr(op.mode) === "setup") {
        setMode(asStr(op.mode) as "animate" | "setup");
      }
      if (asNum(op.time) !== undefined) setTime(asNum(op.time)!, false);
      return { action, id };
    }
    case "rename": {
      const id = resolveAnimId(doc, op.id ?? op.animation);
      const name = asStr(op.newName ?? op.name);
      if (!id || !name) throw new Error("rename 需要有效动画与新名称");
      renameAnimation(id, name);
      return { action, id, name };
    }
    case "duplicate": {
      const id = resolveAnimId(doc, op.id ?? op.animation);
      if (!id) throw new Error("未找到要复制的动画");
      duplicateAnimation(id);
      return { action, sourceId: id, activeId: uiStore.get().animationId };
    }
    case "delete": {
      const id = resolveAnimId(doc, op.id ?? op.animation);
      if (!id) throw new Error("未找到要删除的动画");
      deleteAnimation(id);
      return { action, id };
    }
    case "set_duration": {
      const id = resolveAnimId(doc, op.id ?? op.animation);
      const duration = asNum(op.duration);
      if (!id || duration === undefined) throw new Error("set_duration 需要动画与 duration");
      setAnimationDuration(id, duration);
      return { action, id, duration };
    }
    case "set_fps": {
      const fps = asNum(op.fps);
      if (fps === undefined) throw new Error("缺少 fps");
      setFps(fps);
      return { action, fps };
    }
    case "set_mode": {
      const mode = asStr(op.mode) === "animate" ? "animate" : "setup";
      setMode(mode);
      return { action, mode };
    }
    case "set_time": {
      const time = asNum(op.time) ?? 0;
      if (uiStore.get().mode !== "animate") setMode("animate");
      setTime(time, asBool(op.snap) ?? false);
      return { action, time: uiStore.get().time };
    }
    case "key_pose": {
      const animId = resolveAnimId(doc, op.animation ?? op.id);
      if (animId) selectAnimation(animId);
      if (uiStore.get().mode !== "animate") setMode("animate");
      const time = asNum(op.time) ?? uiStore.get().time;
      setTime(time, false);
      const poses = asArray<Record<string, unknown>>(op.poses);
      const freshDoc = docStore.get().skeleton;
      const batchRelative = asBool(op.relative) ?? false;
      const batchCurve = resolveCurveValue(op.curve);
      const explicitProps = asArray<BoneProp>(op.props);

      const updates: { id: Id; props: PoseProps }[] = [];
      const perBoneProps = new Map<Id, BoneProp[]>();
      const curveRequests: Array<{ refs: KeyRef[]; curve: "linear" | "stepped" | "bezier" | number[] }> = [];

      for (const item of poses) {
        const boneId = requireBoneId(freshDoc, item.bone ?? item.id);
        const setup = freshDoc.bones.find(b => b.id === boneId)!;
        const isRel = asBool(item.relative) ?? batchRelative;
        const props: PoseProps = {};
        const touched = new Set<BoneProp>();

        const dx = asNum(item.dx);
        const dy = asNum(item.dy);
        const dRot = asNum(item.dRotation);
        const xVal = asNum(item.x);
        const yVal = asNum(item.y);
        const rotVal = asNum(item.rotation);
        const sxVal = asNum(item.scaleX ?? item.dScaleX);
        const syVal = asNum(item.scaleY ?? item.dScaleY);
        const shxVal = asNum(item.shearX);
        const shyVal = asNum(item.shearY);

        if (rotVal !== undefined) {
          props.rotation = isRel ? setup.rotation + rotVal : rotVal;
          touched.add("rotate");
        } else if (dRot !== undefined) {
          props.rotation = setup.rotation + dRot;
          touched.add("rotate");
        }

        if (xVal !== undefined) {
          props.x = isRel ? setup.x + xVal : xVal;
          touched.add("translate");
        } else if (dx !== undefined) {
          props.x = setup.x + dx;
          touched.add("translate");
        }

        if (yVal !== undefined) {
          props.y = isRel ? setup.y + yVal : yVal;
          touched.add("translate");
        } else if (dy !== undefined) {
          props.y = setup.y + dy;
          touched.add("translate");
        }

        if (sxVal !== undefined) {
          props.scaleX = isRel || item.dScaleX !== undefined ? setup.scaleX * sxVal : sxVal;
          touched.add("scale");
        }
        if (syVal !== undefined) {
          props.scaleY = isRel || item.dScaleY !== undefined ? setup.scaleY * syVal : syVal;
          touched.add("scale");
        }
        if (shxVal !== undefined) {
          props.shearX = isRel ? setup.shearX + shxVal : shxVal;
          touched.add("shear");
        }
        if (shyVal !== undefined) {
          props.shearY = isRel ? setup.shearY + shyVal : shyVal;
          touched.add("shear");
        }

        const propsToKey = explicitProps.length
          ? explicitProps
          : touched.size > 0
            ? ([...touched] as BoneProp[])
            : (["rotate", "translate", "scale", "shear"] as BoneProp[]);
        updates.push({ id: boneId, props });
        perBoneProps.set(boneId, propsToKey);

        const itemCurve = resolveCurveValue(item.curve) ?? batchCurve;
        if (itemCurve) {
          curveRequests.push({
            refs: propsToKey.map(p => ({ kind: "bone", target: boneId, prop: p, time })),
            curve: itemCurve,
          });
        }
      }

      if (updates.length) setBonePose(updates, "AI: 设置关键帧姿态");
      const prevSel = uiStore.get().selection;
      const keyedIds = updates.map(u => u.id);

      // 按各自实际改动的轨道分组 K 帧，避免未触碰轨道被默认键污染
      const groups = new Map<string, { props: BoneProp[]; ids: Id[] }>();
      for (const boneId of keyedIds) {
        const list = perBoneProps.get(boneId) ?? ["rotate", "translate", "scale", "shear"];
        const sig = list.join(",");
        const g = groups.get(sig) ?? { props: list, ids: [] };
        g.ids.push(boneId);
        groups.set(sig, g);
      }
      for (const g of groups.values()) {
        uiStore.patch({ selection: { ...prevSel, bones: g.ids } });
        keySelectedBones(g.props);
      }
      for (const req of curveRequests) {
        setKeysCurve(req.refs, req.curve);
      }
      uiStore.patch({ selection: prevSel });
      return { action, time, bones: keyedIds };
    }
    case "key_slot_attachment": {
      const animId = resolveAnimId(doc, op.animation ?? op.id);
      if (animId) selectAnimation(animId);
      if (uiStore.get().mode !== "animate") setMode("animate");
      if (asNum(op.time) !== undefined) setTime(asNum(op.time)!, false);
      const freshDoc = docStore.get().skeleton;
      const slotId = requireSlotId(freshDoc, op.slot ?? op.id);
      const att = op.attachment === null || op.attachment === "" ? null : asStr(op.attachment) ?? null;
      if (att !== null && !freshDoc.skins[0]?.attachments[slotId]?.[att]) {
        const available = Object.keys(freshDoc.skins[0]?.attachments[slotId] ?? {});
        throw new Error(`插槽附件 "${att}" 不存在（可用：${available.join(", ") || "无"}）`);
      }
      setSlotAttachment(slotId, att);
      return { action, slot: slotId, attachment: att, time: uiStore.get().time };
    }
    case "key_slot_color": {
      const animId = resolveAnimId(doc, op.animation ?? op.id);
      if (animId) selectAnimation(animId);
      if (uiStore.get().mode !== "animate") setMode("animate");
      if (asNum(op.time) !== undefined) setTime(asNum(op.time)!, false);
      const freshDoc = docStore.get().skeleton;
      const slotId = requireSlotId(freshDoc, op.slot ?? op.id);
      const rgba = asArray<number>(op.color ?? op.rgba);
      if (rgba.length !== 4) throw new Error("key_slot_color 的 color 必须是 4 元 RGBA 数组 [r, g, b, a]");
      const dark = asArray<number>(op.dark);
      setSlotColor(
        slotId,
        [rgba[0]!, rgba[1]!, rgba[2]!, rgba[3]!],
        dark.length === 3 ? [dark[0]!, dark[1]!, dark[2]!] : undefined,
      );
      return { action, slot: slotId, time: uiStore.get().time };
    }
    case "key_draw_order": {
      const animId = resolveAnimId(doc, op.animation ?? op.id);
      if (animId) selectAnimation(animId);
      if (uiStore.get().mode !== "animate") setMode("animate");
      if (asNum(op.time) !== undefined) setTime(asNum(op.time)!, false);
      const freshDoc = docStore.get().skeleton;
      const slotId = requireSlotId(freshDoc, op.slot ?? op.id);
      const toIndex = asNum(op.toIndex ?? op.index);
      if (toIndex === undefined) throw new Error("key_draw_order 缺少 toIndex");
      moveSlot(slotId, Math.round(toIndex));
      return { action, slot: slotId, toIndex: Math.round(toIndex), time: uiStore.get().time };
    }
    case "key_ik": {
      const animId = resolveAnimId(doc, op.animation ?? op.id);
      if (animId) selectAnimation(animId);
      if (uiStore.get().mode !== "animate") setMode("animate");
      if (asNum(op.time) !== undefined) setTime(asNum(op.time)!, false);
      const freshDoc = docStore.get().skeleton;
      const cid = requireConstraintId(freshDoc, op.constraint ?? op.id);
      const c = freshDoc.constraints.find(x => x.id === cid);
      if (!c || c.type !== "ik") throw new Error(`约束不是 IK 类型：${String(op.constraint ?? op.id ?? "")}`);
      const values: Partial<{ mix: number; softness: number; bendPositive: boolean; compress: boolean; stretch: boolean }> = {};
      if (asNum(op.mix) !== undefined) values.mix = asNum(op.mix);
      if (asNum(op.softness) !== undefined) values.softness = asNum(op.softness);
      if (asBool(op.bendPositive) !== undefined) values.bendPositive = asBool(op.bendPositive);
      if (asBool(op.compress) !== undefined) values.compress = asBool(op.compress);
      if (asBool(op.stretch) !== undefined) values.stretch = asBool(op.stretch);
      setIkValues(cid, values);
      return { action, constraint: cid, time: uiStore.get().time };
    }
    case "delete_keys": {
      const animId = resolveAnimId(doc, op.animation ?? op.id);
      if (animId) selectAnimation(animId);
      const freshDoc = docStore.get().skeleton;
      const activeAnim = freshDoc.animations.find(a => a.id === (animId ?? uiStore.get().animationId));
      const refs: KeyRef[] = asArray<Record<string, unknown>>(op.refs).map(r => {
        const kind = (asStr(r.kind) ?? "bone") as KeyRef["kind"];
        return {
          kind,
          target: resolveKeyRefTarget(freshDoc, kind, r.target),
          prop: asStr(r.prop) ?? "",
          time: asNum(r.time) ?? 0,
        };
      });
      const matched = activeAnim
        ? refs.filter(ref => {
            const keys = resolveKeys(activeAnim, ref);
            return Boolean(keyAt(keys, ref.time));
          }).length
        : 0;
      deleteKeys(refs);
      return { action, count: refs.length, matched };
    }
    case "set_curve": {
      const animId = resolveAnimId(doc, op.animation ?? op.id);
      if (animId) selectAnimation(animId);
      const freshDoc = docStore.get().skeleton;
      const activeAnim = freshDoc.animations.find(a => a.id === (animId ?? uiStore.get().animationId));
      const refs: KeyRef[] = asArray<Record<string, unknown>>(op.refs).map(r => {
        const kind = (asStr(r.kind) ?? "bone") as KeyRef["kind"];
        return {
          kind,
          target: resolveKeyRefTarget(freshDoc, kind, r.target),
          prop: asStr(r.prop) ?? "",
          time: asNum(r.time) ?? 0,
        };
      });
      const matched = activeAnim
        ? refs.filter(ref => {
            const keys = resolveKeys(activeAnim, ref);
            return Boolean(keyAt(keys, ref.time));
          }).length
        : 0;
      const curve = Array.isArray(op.curve)
        ? (op.curve as number[])
        : ((asStr(op.curve) ?? "linear") as "linear" | "stepped" | "bezier");
      setKeysCurve(refs, curve);
      return { action, count: refs.length, matched };
    }
    case "simplify": {
      const animId = resolveAnimId(doc, op.animation ?? op.id);
      if (animId) selectAnimation(animId);
      const removed = simplifyCurrentAnimation(asNum(op.strength) ?? 0.5, asBool(op.selectedOnly) ?? false);
      return { action, removed };
    }
    case "bake": {
      const animId = resolveAnimId(doc, op.animation ?? op.id);
      if (animId) selectAnimation(animId);
      const id = bakeCurrentAnimation(asRecord(op.options) as Parameters<typeof bakeCurrentAnimation>[0]);
      return { action, id };
    }
    default:
      throw new Error(`不支持的动画操作：${action}`);
  }
}


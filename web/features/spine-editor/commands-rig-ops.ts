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

export function handleBoneOp(op: Record<string, unknown>, signal: AbortSignal) {
  checkAborted(signal);
  const doc = docStore.get().skeleton;
  const action = asStr(op.action) ?? "update";
  if (action === "align_ground") {
    return { action, ...alignGroundToY(asNum(op.targetY) ?? 0) };
  }
  if (action === "create") {
    const parent = op.parent === null ? null : resolveBoneId(doc, op.parent ?? op.parentId ?? op.parentName);
    const parentBone = parent ? getScene().skeleton.boneById(parent) : undefined;
    const x = asNum(op.x) ?? (parentBone ? parentBone.worldX : 0);
    const y = asNum(op.y) ?? (parentBone ? parentBone.worldY : 0);
    let tipX = asNum(op.tipX);
    let tipY = asNum(op.tipY);
    if (tipX === undefined || tipY === undefined) {
      const length = asNum(op.length) ?? 48;
      const angle = ((asNum(op.rotation) ?? 90) * Math.PI) / 180;
      tipX = x + Math.cos(angle) * length;
      tipY = y + Math.sin(angle) * length;
    }
    const created = createBoneWorld({ parent, x, y, tipX, tipY, name: asStr(op.name) });
    if (!created) throw new Error("创建骨骼失败");
    const patch: Partial<Bone> = {};
    const color = asArray<number>(op.color);
    if (color.length === 4) patch.color = [color[0]!, color[1]!, color[2]!, color[3]!];
    if (asStr(op.inherit)) patch.inherit = asStr(op.inherit) as Bone["inherit"];
    if (asNum(op.scaleX) !== undefined) patch.scaleX = asNum(op.scaleX);
    if (asNum(op.scaleY) !== undefined) patch.scaleY = asNum(op.scaleY);
    if (asBool(op.hidden) !== undefined) patch.hidden = asBool(op.hidden);
    if (asBool(op.locked) !== undefined) patch.locked = asBool(op.locked);
    if (Object.keys(patch).length > 0) setBoneProps(created, patch, "AI: 设置骨骼属性");
    return { action, id: created, name: docStore.get().skeleton.bones.find(b => b.id === created)?.name };
  }
  if (action === "update") {
    const id = requireBoneId(doc, op.id ?? op.bone ?? op.name);
    const patchData = asRecord(op.patch ?? op);
    const patch: Partial<Bone> = {};
    for (const k of ["x", "y", "rotation", "scaleX", "scaleY", "shearX", "shearY", "length"] as const) {
      const n = asNum(patchData[k]);
      if (n !== undefined) patch[k] = n;
    }
    const color = asArray<number>(patchData.color);
    if (color.length === 4) patch.color = [color[0]!, color[1]!, color[2]!, color[3]!];
    if (asStr(patchData.inherit)) patch.inherit = asStr(patchData.inherit) as Bone["inherit"];
    if (asBool(patchData.hidden) !== undefined) patch.hidden = asBool(patchData.hidden);
    if (asBool(patchData.locked) !== undefined) patch.locked = asBool(patchData.locked);
    setBoneProps(id, patch, "AI: 修改骨骼属性");
    return { action, id };
  }
  if (action === "rename") {
    const id = requireBoneId(doc, op.id ?? op.bone);
    const name = asStr(op.newName ?? op.name);
    if (!name) throw new Error("缺少新骨骼名称");
    renameBone(id, name);
    return { action, id, name };
  }
  if (action === "delete") {
    const rawIds = asArray(op.ids ?? op.bones);
    const ids = rawIds.length ? rawIds.map(r => requireBoneId(doc, r)) : [requireBoneId(doc, op.id ?? op.bone)];
    deleteBones(ids);
    return { action, deleted: ids };
  }
  if (action === "reparent") {
    const id = requireBoneId(doc, op.id ?? op.bone);
    const parent = op.parent === null ? null : requireBoneId(doc, op.parent ?? op.parentId);
    reparentBone(id, parent);
    return { action, id, parent };
  }
  if (action === "pose") {
    const id = requireBoneId(doc, op.id ?? op.bone);
    const poseData = asRecord(op.pose ?? op.props ?? op);
    const props: PoseProps = {};
    for (const k of ["x", "y", "rotation", "scaleX", "scaleY", "shearX", "shearY"] as const) {
      const n = asNum(poseData[k]);
      if (n !== undefined) props[k] = n;
    }
    setBonePose([{ id, props }], "AI: 调整骨骼姿态");
    return { action, id, props };
  }
  if (action === "key") {
    const rawBones = asArray(op.bones);
    const ids = rawBones.length ? rawBones.map(r => requireBoneId(doc, r)) : [requireBoneId(doc, op.id ?? op.bone)];
    const prevSel = uiStore.get().selection;
    if (asStr(op.animation)) {
      const animId = resolveAnimId(doc, op.animation);
      if (animId) selectAnimation(animId);
    }
    if (uiStore.get().mode !== "animate") setMode("animate");
    if (asNum(op.time) !== undefined) setTime(asNum(op.time)!, false);
    uiStore.patch({ selection: { ...prevSel, bones: ids } });
    const props = asArray<BoneProp>(op.props);
    keySelectedBones(props.length ? props : ["rotate", "translate", "scale", "shear"]);
    return { action, bones: ids, time: uiStore.get().time };
  }
  throw new Error(`不支持的骨骼操作：${action}`);
}

export function handleSlotOp(op: Record<string, unknown>, signal: AbortSignal) {
  checkAborted(signal);
  const doc = docStore.get().skeleton;
  const action = asStr(op.action) ?? "update";
  if (action === "add_image") {
    const image = asStr(op.image ?? op.asset);
    if (!image) throw new Error("缺少图片资源名");
    const boneId = op.bone ? resolveBoneId(doc, op.bone) : null;
    const out = addImageToScene(image, asNum(op.x) ?? 0, asNum(op.y) ?? 0, boneId);
    if (!out) throw new Error(`添加贴图插槽失败：${image}`);
    return { action, ...out, image };
  }
  if (action === "update") {
    const id = requireSlotId(doc, op.id ?? op.slot);
    const patchData = asRecord(op.patch ?? op);
    const patch: Partial<Slot> = {};
    if (asStr(patchData.blend)) patch.blend = asStr(patchData.blend) as Slot["blend"];
    if (asBool(patchData.hidden) !== undefined) patch.hidden = asBool(patchData.hidden);
    else if (asBool(patchData.visible) !== undefined) patch.hidden = !asBool(patchData.visible);
    setSlotProps(id, patch, "AI: 修改插槽属性");
    return { action, id };
  }
  if (action === "rename") {
    const id = requireSlotId(doc, op.id ?? op.slot);
    const name = asStr(op.newName ?? op.name);
    if (!name) throw new Error("缺少新插槽名称");
    renameSlot(id, name);
    return { action, id, name };
  }
  if (action === "delete") {
    const raw = asArray(op.ids ?? op.slots);
    const ids = raw.length ? raw.map(r => requireSlotId(doc, r)) : [requireSlotId(doc, op.id ?? op.slot)];
    deleteSlots(ids);
    return { action, deleted: ids };
  }
  if (action === "reorder") {
    const id = requireSlotId(doc, op.id ?? op.slot);
    const toIndex = asNum(op.toIndex ?? op.index);
    if (toIndex === undefined) throw new Error("缺少目标绘制顺序索引 toIndex");
    moveSlot(id, Math.round(toIndex));
    return { action, id, toIndex: Math.round(toIndex) };
  }
  if (action === "reparent") {
    const id = requireSlotId(doc, op.id ?? op.slot);
    const boneId = requireBoneId(doc, op.bone ?? op.boneId);
    setSlotBone(id, boneId);
    return { action, id, boneId };
  }
  if (action === "set_attachment") {
    const id = requireSlotId(doc, op.id ?? op.slot);
    const att = op.attachment === null || op.attachment === "" ? null : asStr(op.attachment) ?? null;
    setSlotAttachment(id, att);
    return { action, id, attachment: att };
  }
  if (action === "set_attachment_props") {
    const id = requireSlotId(doc, op.id ?? op.slot);
    const attName = resolveSlotAttachmentName(doc, id, op.attachment);
    const patch = asRecord(op.patch ?? op.props);
    setAttachmentProps(id, attName, patch, "AI: 修改附件属性");
    return { action, id, attachment: attName };
  }
  if (action === "set_color") {
    const id = requireSlotId(doc, op.id ?? op.slot);
    const rgba = asArray<number>(op.color ?? op.rgba);
    if (rgba.length !== 4) throw new Error("color 必须是 4 元 RGBA 数组 [r, g, b, a]");
    const dark = asArray<number>(op.dark);
    setSlotColor(
      id,
      [rgba[0]!, rgba[1]!, rgba[2]!, rgba[3]!],
      dark.length === 3 ? [dark[0]!, dark[1]!, dark[2]!] : undefined,
    );
    return { action, id };
  }
  if (action === "add_attachment") {
    const id = requireSlotId(doc, op.id ?? op.slot);
    const slot = doc.slots.find(s => s.id === id)!;
    const imageQuery = asStr(op.image ?? op.asset);
    if (!imageQuery) throw new Error("add_attachment 缺少图片资源名 image");
    const project = docStore.get();
    const img = project.images.find(i => i.name === imageQuery || i.id === imageQuery);
    if (!img) throw new Error(`未找到图片资源：${imageQuery}`);

    const setup = getSetupSkeleton();
    const bone = setup.boneById(slot.bone);
    if (!bone) throw new Error(`插槽挂载骨骼不存在：${slot.bone}`);

    // 自动推算与该槽位既有附件对齐后的世界坐标（补偿地面高度对齐造成的整体平移）
    let wx = asNum(op.x);
    let wy = asNum(op.y);
    if (wx === undefined || wy === undefined) {
      let baseWx = img.psd?.[0] ?? 0;
      let baseWy = img.psd?.[1] ?? 0;
      const existingAtts = Object.values(doc.skins[0]?.attachments[id] ?? {});
      const refReg = existingAtts.find((a): a is RegionAttachment => a.type === "region");
      const refImg = refReg ? project.images.find(i => i.name === refReg.path) : undefined;
      if (refReg && refImg?.psd && img.psd) {
        const [refWx, refWy] = bone.localToWorld(refReg.x, refReg.y);
        baseWx = refWx + (img.psd[0] - refImg.psd[0]);
        baseWy = refWy + (img.psd[1] - refImg.psd[1]);
      }
      wx = wx ?? baseWx;
      wy = wy ?? baseWy;
    }

    const [lx, ly] = bone.worldToLocal(wx, wy);
    const boneWorldRot = atan2Deg(bone.c, bone.a);
    const localRot = (asNum(op.rotation) ?? 0) - boneWorldRot;
    const taken = new Set(Object.keys(doc.skins[0]?.attachments[id] ?? {}));
    const baseName = asStr(op.name) ?? img.name.split("/").pop() ?? img.name;
    let attName = baseName;
    let suffix = 2;
    while (taken.has(attName)) attName = `${baseName}_${suffix++}`;

    docStore.update("AI: 添加插槽备选附件", d => {
      const skin = d.skeleton.skins[0];
      if (!skin) return;
      (skin.attachments[id] ??= {})[attName] = {
        type: "region",
        name: attName,
        path: img.name,
        x: lx,
        y: ly,
        rotation: localRot,
        scaleX: asNum(op.scaleX) ?? 1,
        scaleY: asNum(op.scaleY) ?? 1,
        width: img.width,
        height: img.height,
        color: [1, 1, 1, 1],
      };
    });
    if (asBool(op.activate) === true) {
      setSlotAttachment(id, attName);
    }
    return { action, id, attachment: attName, path: img.name };
  }
  throw new Error(`不支持的插槽操作：${action}`);
}

export function handleMeshOp(op: Record<string, unknown>, signal: AbortSignal) {
  checkAborted(signal);
  const doc = docStore.get().skeleton;
  const action = asStr(op.action) ?? "auto_weight";
  const slotId = requireSlotId(doc, op.slotId ?? op.slot);
  const attName = resolveSlotAttachmentName(doc, slotId, op.attachment);

  switch (action) {
    case "convert": {
      const kind = asStr(op.kind) === "quad" ? "quad" : "trace";
      convertToMesh(slotId, attName, kind, asRecord(op.opts) as Parameters<typeof convertToMesh>[3]);
      return { action, slotId, attachment: attName, kind };
    }
    case "regenerate": {
      regenerateMesh(slotId, attName, asRecord(op.opts) as Parameters<typeof regenerateMesh>[2]);
      return { action, slotId, attachment: attName };
    }
    case "bind": {
      const boneIds = asArray(op.bones).map(r => requireBoneId(doc, r));
      if (!boneIds.length) throw new Error("缺少要绑定的骨骼列表 bones");
      bindMeshToBones(slotId, attName, boneIds);
      return { action, slotId, attachment: attName, bones: boneIds };
    }
    case "unbind": {
      unbindMeshFromBones(slotId, attName);
      return { action, slotId, attachment: attName };
    }
    case "auto_weight": {
      autoWeightMesh(slotId, attName);
      return { action, slotId, attachment: attName };
    }
    case "smooth_weights": {
      smoothMeshWeights(slotId, attName, asNum(op.passes) ?? 1);
      return { action, slotId, attachment: attName };
    }
    case "prune_weights": {
      pruneMeshWeights(slotId, attName, asNum(op.threshold) ?? 0.05, asNum(op.max) ?? 4);
      return { action, slotId, attachment: attName };
    }
    case "mirror_weights": {
      const changed = mirrorMeshWeights(slotId, attName, asBool(op.fromLeft) ?? true);
      return { action, slotId, attachment: attName, changed };
    }
    case "retriangulate": {
      retriangulateMesh(slotId, attName);
      return { action, slotId, attachment: attName };
    }
    case "toggle_edge": {
      const a = asNum(op.a);
      const b = asNum(op.b);
      if (a === undefined || b === undefined) throw new Error("toggle_edge 需要顶点索引 a 和 b");
      const ok = toggleMeshEdge(slotId, attName, a, b);
      return { action, slotId, attachment: attName, addedOrRemoved: ok };
    }
    case "clear_edges": {
      clearMeshEdges(slotId, attName);
      return { action, slotId, attachment: attName };
    }
    case "deform": {
      const base = asArray<number>(op.base);
      const moves = asArray<{ index: number; dx: number; dy: number }>(op.moves);
      setDeformKey(slotId, attName, base, moves);
      return { action, slotId, attachment: attName, moveCount: moves.length };
    }
    default:
      throw new Error(`不支持的网格操作：${action}`);
  }
}

export function handleConstraintOp(op: Record<string, unknown>, signal: AbortSignal) {
  checkAborted(signal);
  const doc = docStore.get().skeleton;
  const action = asStr(op.action) ?? "update";
  const kind = asStr(op.kind);

  if (kind === "slider") {
    throw new Error("当前 Spine 4.2 导出规范禁用了 Spine 4.3 独占的 slider 约束");
  }
  if (action === "delete") {
    const id = requireConstraintId(doc, op.id ?? op.constraint ?? op.name);
    deleteConstraint(id);
    return { action, id };
  }
  if (action === "rename") {
    const id = requireConstraintId(doc, op.id ?? op.constraint);
    const name = asStr(op.newName ?? op.name);
    if (!name) throw new Error("缺少新约束名称");
    renameConstraint(id, name);
    return { action, id, name };
  }
  if (action === "reorder") {
    const id = requireConstraintId(doc, op.id ?? op.constraint);
    const dir = (asNum(op.dir) ?? 1) < 0 ? -1 : 1;
    moveConstraint(id, dir);
    return { action, id, dir };
  }

  if (action === "create") {
    if (kind === "ik") {
      const endBone = requireBoneId(doc, op.endBone ?? op.bone);
      const targetBone = op.targetBone ? resolveBoneId(doc, op.targetBone) : null;
      const single = asBool(op.single) ?? false;
      const x = asNum(op.x) ?? 0;
      const y = asNum(op.y) ?? 0;
      const id = createIkFromDrag(endBone, targetBone, x, y, single);
      if (!id) throw new Error("创建 IK 约束失败");
      if (asStr(op.name)) renameConstraint(id, asStr(op.name)!);
      const patch: Partial<IkConstraint> = {};
      if (asBool(op.bendPositive) !== undefined) patch.bendPositive = asBool(op.bendPositive);
      if (asBool(op.compress) !== undefined) patch.compress = asBool(op.compress);
      if (asBool(op.stretch) !== undefined) patch.stretch = asBool(op.stretch);
      if (asNum(op.mix) !== undefined) patch.mix = asNum(op.mix);
      if (asNum(op.softness) !== undefined) patch.softness = asNum(op.softness);
      if (Object.keys(patch).length > 0) setConstraintSetup(id, patch, "AI: 配置 IK 约束");
      return { action, kind, id };
    }
    if (kind === "transform") {
      const bones = asArray(op.bones).map(r => requireBoneId(doc, r));
      const source = requireBoneId(doc, op.source);
      const preset = (asStr(op.preset) ?? "rotation") as TransformPreset;
      const id = createTransformConstraint(bones, source, preset);
      if (!id) throw new Error("创建 Transform 约束失败");
      if (asStr(op.name)) renameConstraint(id, asStr(op.name)!);
      return { action, kind, id };
    }
    if (kind === "path") {
      const bones = asArray(op.bones).map(r => requireBoneId(doc, r));
      const slot = op.slot ? requireSlotId(doc, op.slot) : null;
      const prevSel = uiStore.get().selection;
      uiStore.patch({ selection: { ...emptySelection, bones, slot } });
      const id = createPathConstraint();
      if (!id) {
        uiStore.patch({ selection: prevSel });
        throw new Error("创建 Path 约束失败（请先确保所选插槽含路径附件且至少选中 1 根骨骼）");
      }
      if (asStr(op.name)) renameConstraint(id, asStr(op.name)!);
      return { action, kind, id };
    }
    if (kind === "physics") {
      const bone = requireBoneId(doc, op.bone ?? op.id);
      const prevSel = uiStore.get().selection;
      uiStore.patch({ selection: { ...emptySelection, bones: [bone] } });
      const id = createPhysicsConstraint();
      if (!id) {
        uiStore.patch({ selection: prevSel });
        throw new Error("创建 Physics 约束失败（根骨骼不可直接挂载物理约束）");
      }
      if (asStr(op.name)) renameConstraint(id, asStr(op.name)!);
      return { action, kind, id };
    }
    throw new Error(`创建约束需指定 kind (ik/transform/path/physics)，收到：${String(kind ?? "")}`);
  }

  const id = requireConstraintId(doc, op.id ?? op.constraint ?? op.name);
  const existing = doc.constraints.find(c => c.id === id)!;
  if (existing.type === "slider") {
    throw new Error("Spine 4.2 模式不支持修改 slider 约束");
  }
  const values = asRecord(op.values ?? op.patch ?? op);

  if (existing.type === "ik") {
    if (action === "set_values") {
      setIkValues(id, values as Partial<{ mix: number; softness: number; bendPositive: boolean; compress: boolean; stretch: boolean }>);
    } else {
      setConstraintSetup(id, values as Partial<IkConstraint>, "AI: 编辑 IK 约束");
    }
    return { action, id, type: existing.type };
  }
  if (existing.type === "transform") {
    if (action === "set_values") {
      setTransformMix(id, values as Partial<Record<TransformProp, number>>);
    } else {
      updateTransform(id, draft => {
        if (asBool(values.localSource) !== undefined) draft.localSource = asBool(values.localSource)!;
        if (asBool(values.localTarget) !== undefined) draft.localTarget = asBool(values.localTarget)!;
        if (asBool(values.additive) !== undefined) draft.additive = asBool(values.additive)!;
      });
    }
    return { action, id, type: existing.type };
  }
  if (existing.type === "path") {
    if (action === "set_values") {
      setPathValues(id, values as { position?: number; spacing?: number; mix?: Partial<{ rotate: number; x: number; y: number }> });
    } else {
      updatePathConstraint(id, draft => {
        if (asStr(values.positionMode)) draft.positionMode = asStr(values.positionMode) as PathConstraint["positionMode"];
        if (asStr(values.spacingMode)) draft.spacingMode = asStr(values.spacingMode) as PathConstraint["spacingMode"];
        if (asStr(values.rotateMode)) draft.rotateMode = asStr(values.rotateMode) as PathConstraint["rotateMode"];
      });
    }
    return { action, id, type: existing.type };
  }
  if (existing.type === "physics") {
    if (action === "reset") {
      addPhysicsReset(id);
    } else if (action === "set_values") {
      for (const [k, val] of Object.entries(values)) {
        const n = asNum(val);
        if (n !== undefined) setPhysicsValue(id, k as PhysicsParam, n);
      }
    } else {
      updatePhysicsConstraint(id, draft => {
        for (const k of [
          "inertia",
          "strength",
          "damping",
          "massInverse",
          "wind",
          "gravity",
          "mix",
          "x",
          "y",
          "rotate",
          "scaleX",
          "shearX",
          "limit",
        ] as const) {
          const n = asNum(values[k]);
          if (n !== undefined) (draft as unknown as Record<string, number>)[k] = n;
        }
      });
    }
    return { action, id, type: existing.type };
  }
  throw new Error(`未知约束类型`);
}


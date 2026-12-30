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

export const READONLY_EDITOR_OPS = new Set([
  "editor_get_context",
  "editor_inspect",
  "editor_validate",
  "editor_render_frame",
  "editor_render_motion_sheet",
]);

export function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function asStr(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function asNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function asBool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

export function asArray<T = unknown>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

export function checkAborted(signal: AbortSignal) {
  if (signal.aborted) {
    throw new DOMException("操作已被用户中止", "AbortError");
  }
}

export function resolveBoneId(doc: Project["skeleton"], ref: unknown): Id | null {
  const key = asStr(ref);
  if (!key) return null;
  const hit = doc.bones.find(b => b.id === key || b.name === key);
  return hit?.id ?? null;
}

export function requireBoneId(doc: Project["skeleton"], ref: unknown): Id {
  const id = resolveBoneId(doc, ref);
  if (!id) throw new Error(`未找到骨骼：${String(ref ?? "")}`);
  return id;
}

export function resolveSlotId(doc: Project["skeleton"], ref: unknown): Id | null {
  const key = asStr(ref);
  if (!key) return null;
  const hit = doc.slots.find(s => s.id === key || s.name === key);
  return hit?.id ?? null;
}

export function requireSlotId(doc: Project["skeleton"], ref: unknown): Id {
  const id = resolveSlotId(doc, ref);
  if (!id) throw new Error(`未找到插槽：${String(ref ?? "")}`);
  return id;
}

export function resolveConstraintId(doc: Project["skeleton"], ref: unknown): Id | null {
  const key = asStr(ref);
  if (!key) return null;
  const hit = doc.constraints.find(c => c.id === key || c.name === key);
  return hit?.id ?? null;
}

export function requireConstraintId(doc: Project["skeleton"], ref: unknown): Id {
  const id = resolveConstraintId(doc, ref);
  if (!id) throw new Error(`未找到约束：${String(ref ?? "")}`);
  return id;
}

export function resolveAnimId(doc: Project["skeleton"], ref: unknown): Id | null {
  const key = asStr(ref);
  if (!key) return uiStore.get().animationId ?? doc.animations[0]?.id ?? null;
  const hit = doc.animations.find(a => a.id === key || a.name === key);
  return hit?.id ?? null;
}

export function resolveSlotAttachmentName(doc: Project["skeleton"], slotId: Id, explicit?: unknown): string {
  const name = asStr(explicit);
  const slot = doc.slots.find(s => s.id === slotId);
  const atts = doc.skins[0]?.attachments[slotId] ?? {};
  if (name && atts[name]) return name;
  if (slot?.attachment && atts[slot.attachment]) return slot.attachment;
  const first = Object.keys(atts)[0];
  if (first) return first;
  throw new Error(`插槽 ${slot?.name ?? slotId} 下没有可用附件`);
}

export function countMeshes(doc: Project["skeleton"]): number {
  let count = 0;
  for (const skin of doc.skins) {
    for (const slotAtts of Object.values(skin.attachments)) {
      for (const att of Object.values(slotAtts)) {
        if (att.type === "mesh") count++;
      }
    }
  }
  return count;
}

/** 构造实时画布上下文，供 `editor_context` WS 同步、`prompt` 透传和 UI 胶囊显示。 */
export function buildCanvasContext(stageMode: SpineEditorStageMode = "editor"): EditorCanvasContext {
  const project = docStore.get();
  const doc = project.skeleton;
  const ui = uiStore.get();
  const anim = ui.animationId ? doc.animations.find(a => a.id === ui.animationId) ?? null : null;
  const selBones = ui.selection.bones
    .map(id => doc.bones.find(b => b.id === id))
    .filter((b): b is Bone => Boolean(b))
    .map(b => ({ id: b.id, name: b.name }));
  const selSlotObj = ui.selection.slot ? doc.slots.find(s => s.id === ui.selection.slot) ?? null : null;
  const selConstraintObj = ui.selection.constraint ? doc.constraints.find(c => c.id === ui.selection.constraint) ?? null : null;

  return {
    stageMode,
    mode: ui.mode,
    tool: ui.tool,
    skeleton: {
      id: doc.name,
      name: doc.name,
      boneCount: doc.bones.length,
      slotCount: doc.slots.length,
      constraintCount: doc.constraints.length,
      animationCount: doc.animations.length,
      meshCount: countMeshes(doc),
    },
    animation: {
      id: anim?.id ?? null,
      name: anim?.name ?? null,
      time: Number(ui.time.toFixed(4)),
      duration: anim?.duration ?? 0,
      fps: doc.fps,
      playing: ui.playing,
    },
    selection: {
      bones: selBones,
      slot: selSlotObj ? { id: selSlotObj.id, name: selSlotObj.name } : null,
      attachment: ui.selection.attachment,
      constraint: selConstraintObj
        ? { id: selConstraintObj.id, name: selConstraintObj.name, type: selConstraintObj.type }
        : null,
      vertices: ui.selection.vertices,
    },
    camera: {
      x: Number(ui.camera.x.toFixed(2)),
      y: Number(ui.camera.y.toFixed(2)),
      zoom: Number(ui.camera.zoom.toFixed(4)),
      flip: Boolean(ui.camera.flip),
    },
    visibility: {
      bones: ui.view.bones,
      images: ui.view.images,
      meshes: ui.view.meshes,
      constraints: ui.view.constraints,
      hiddenBoneCount: doc.bones.filter(b => b.hidden).length,
      hiddenSlotCount: doc.slots.filter(s => s.hidden).length,
      lockedBoneCount: doc.bones.filter(b => b.locked).length,
      lockedSlotCount: 0,
    },
    revision: docStore.revision,
    assetCount: assets.names().length,
  };
}

/** 从编辑态 PsdDocStore 同步分层图并按稳定 `lyid` 非破坏合并进当前 Bone-2D 工程。 */
export async function syncPsdIntoEditor(projectId: string, deps: EditorCommandDeps) {
  checkAborted(deps.signal);
  const res = await fetch(`/api/spine-editor/projects/${encodeURIComponent(projectId)}/sync-psd`, {
    method: "POST",
    signal: deps.signal,
  });
  const body = (await res.json()) as PsdSyncManifest | { manifest?: PsdSyncManifest; error?: string };
  if (!res.ok) {
    throw new Error(("error" in body && body.error) || `PSD 同步失败 (HTTP ${res.status})`);
  }
  const manifest: PsdSyncManifest =
    "manifest" in body && body.manifest ? body.manifest : (body as PsdSyncManifest);

  const blobByAssetId = new Map<string, Blob>();
  await Promise.all(
    manifest.layers.map(async layer => {
      checkAborted(deps.signal);
      const url = layer.imageUrl || `/api/spine-editor/projects/${encodeURIComponent(projectId)}/images/${encodeURIComponent(layer.assetId)}`;
      const imgRes = await fetch(url, { signal: deps.signal });
      if (!imgRes.ok) throw new Error(`拉取图层贴图失败：${layer.name} (${imgRes.status})`);
      blobByAssetId.set(layer.assetId, await imgRes.blob());
    }),
  );

  checkAborted(deps.signal);
  const applied = applyPsdSyncToProject(docStore.get(), deps.getAssetMap(), manifest);

  // 确保 docStore 更新前 `assets` 已加载并注册新/更新贴图，避免首帧闪烁缺失。
  await Promise.all(
    Object.entries(applied.assetMap).map(async ([imageName, info]) => {
      const blob = blobByAssetId.get(info.assetId);
      if (blob) {
        const decoded = await assets.decode(imageName, blob);
        assets.set(imageName, decoded);
      } else if (!assets.has(imageName)) {
        const imgRes = await fetch(
          `/api/spine-editor/projects/${encodeURIComponent(projectId)}/images/${encodeURIComponent(info.assetId)}`,
          { signal: deps.signal },
        );
        if (imgRes.ok) {
          const decoded = await assets.decode(imageName, await imgRes.blob());
          assets.set(imageName, decoded);
        }
      }
    }),
  );

  checkAborted(deps.signal);
  const hadAttachments = docStore.get().skeleton.slots.length > 0;
  docStore.update("AI: 同步 PSD 图层", draft => {
    draft.name = applied.project.name;
    draft.skeleton = applied.project.skeleton;
    draft.others = applied.project.others;
    draft.images = applied.project.images;
  });
  deps.setAssetMap(applied.assetMap);
  deps.setPsdRevision(manifest.revision);
  if (!hadAttachments) {
    setTimeout(() => viewportApi.frame(), 30);
  }
  await deps.flushSnapshot?.();

  return {
    revision: manifest.revision,
    canvas: manifest.canvas,
    layerCount: manifest.layers.length,
    addedLayers: applied.addedLayers,
    updatedLayers: applied.updatedLayers,
    unboundNewLayers: applied.unboundNewLayers,
  };
}

/** 把单个原子操作或操作序列包进 1 个共享 Undo 事务，并在中途 Abort 时回滚。 */
export async function runAtomicWrite<T>(label: string, signal: AbortSignal, fn: () => Promise<T> | T): Promise<T> {
  checkAborted(signal);
  const revBefore = docStore.revision;
  docStore.beginGesture(label);
  try {
    const out = await fn();
    if (signal.aborted) {
      throw new DOMException("操作已被用户中止", "AbortError");
    }
    return out;
  } catch (err) {
    docStore.endGesture();
    if (docStore.revision > revBefore) {
      docStore.undo();
    }
    throw err;
  } finally {
    docStore.endGesture();
  }
}

/** 将当前 Setup 姿态下角色的最低包围盒底边（脚底）平移对齐到 `targetY`（默认 y=0）。 */
export function alignGroundToY(targetY = 0): {
  aligned: boolean;
  shiftY: number;
  previousMinY: number | null;
  targetY: number;
} {
  const doc = docStore.get().skeleton;
  const compiled = compileSkeleton(doc);
  const sk = createSkeleton(compiled, uiStore.get().skinId, uiStore.get().skinMix);
  sk.setToSetupPose();
  sk.updateWorldTransform("none");
  const bounds = sk.getBounds();
  if (!bounds) {
    return { aligned: false, shiftY: 0, previousMinY: null, targetY };
  }
  const minY = bounds[1];
  const dy = targetY - minY;
  if (Math.abs(dy) <= 0.5) {
    return { aligned: false, shiftY: 0, previousMinY: Number(minY.toFixed(2)), targetY };
  }
  docStore.update("AI: 对齐脚底地面", draft => {
    const d = draft.skeleton;
    const rootId = d.bones.find(b => !b.parent)?.id ?? d.bones[0]?.id;
    if (!rootId) return;
    for (const b of d.bones) {
      if (b.parent === rootId) b.y += dy;
    }
    const rootSlotIds = new Set(d.slots.filter(s => s.bone === rootId).map(s => s.id));
    for (const skin of d.skins) {
      for (const [slotId, bag] of Object.entries(skin.attachments)) {
        for (const att of Object.values(bag)) {
          if (rootSlotIds.has(slotId)) {
            if (att.type === "region" || att.type === "point") {
              att.y += dy;
            } else if ((att.type === "mesh" || att.type === "boundingbox" || att.type === "clipping" || att.type === "path") && !att.weights) {
              for (let i = 1; i < att.vertices.length; i += 2) att.vertices[i] = att.vertices[i]! + dy;
            }
          }
          if ((att.type === "mesh" || att.type === "boundingbox" || att.type === "clipping" || att.type === "path") && att.weights) {
            for (const infList of att.weights) {
              for (const inf of infList) {
                if (inf[0] === rootId) inf[2] += dy;
              }
            }
          }
        }
      }
    }
  });
  return {
    aligned: true,
    shiftY: Number(dy.toFixed(2)),
    previousMinY: Number(minY.toFixed(2)),
    targetY,
  };
}


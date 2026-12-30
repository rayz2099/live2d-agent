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
import { handleBoneOp, handleConstraintOp, handleMeshOp, handleSlotOp } from "./commands-rig-ops";
import { handleAnimationOp } from "./commands-anim-ops";

export { buildCanvasContext, READONLY_EDITOR_OPS, syncPsdIntoEditor };

export interface EditorRpcExecutionOutput {
  result: unknown;
  images?: EditorRpcImageResult[];
}

/** 分发执行全部 14 个 `editor_*` Agent 工具命令。 */
export async function executeEditorRpc(
  op: string,
  rawArgs: Record<string, unknown> | undefined,
  deps: EditorCommandDeps,
): Promise<EditorRpcExecutionOutput> {
  const args = asRecord(rawArgs);
  checkAborted(deps.signal);

  switch (op) {
    case "editor_get_context": {
      const project = docStore.get();
      const doc = project.skeleton;
      return {
        result: {
          context: buildCanvasContext(),
          skeletons: [doc, ...(project.others ?? [])].map((s, index) => ({ id: `${s.name}#${index}`, name: s.name })),
          bones: doc.bones.map(b => ({
            id: b.id,
            name: b.name,
            parent: b.parent,
            x: b.x,
            y: b.y,
            rotation: b.rotation,
            length: b.length,
          })),
          slots: doc.slots.map((s, order) => ({
            id: s.id,
            name: s.name,
            bone: s.bone,
            attachment: s.attachment,
            order,
          })),
          constraints: doc.constraints.map(c => ({ id: c.id, name: c.name, type: c.type })),
          animations: doc.animations.map(a => ({ id: a.id, name: a.name, duration: a.duration })),
          skins: doc.skins.map(s => ({ id: s.id, name: s.name })),
          assets: assets.names(),
        },
      };
    }

    case "editor_inspect": {
      const project = docStore.get();
      const doc = project.skeleton;
      const scope = asStr(args.scope) ?? "all";
      const target = asStr(args.target);
      const scene = getScene();
      const out: Record<string, unknown> = { scope, skeletonName: doc.name, mode: uiStore.get().mode };
      if (scope === "all" || scope === "bones") {
        const list = target ? doc.bones.filter(b => b.id === target || b.name === target) : doc.bones;
        out.bones = list.map(b => {
          const sb = scene.skeleton.boneById(b.id);
          return {
            ...b,
            world: sb ? { x: sb.worldX, y: sb.worldY, a: sb.a, b: sb.b, c: sb.c, d: sb.d } : null,
          };
        });
      }
      if (scope === "all" || scope === "slots") {
        const list = target ? doc.slots.filter(s => s.id === target || s.name === target) : doc.slots;
        out.slots = list.map((s, order) => ({
          ...s,
          order,
          attachments: Object.entries(doc.skins[0]?.attachments[s.id] ?? {}).map(([key, att]) => ({
            name: key,
            type: att.type,
            ...(att.type === "region" ? { width: (att as RegionAttachment).width, height: (att as RegionAttachment).height } : {}),
            ...(att.type === "mesh"
              ? {
                  vertexCount: att.weights && att.weights.length > 0 ? att.weights.length : Math.floor(att.uvs.length / 2),
                  weighted: Boolean(att.weights && att.weights.length > 0),
                }
              : {}),
          })),
        }));
      }
      if (scope === "all" || scope === "meshes") {
        const meshes: unknown[] = [];
        for (const slot of doc.slots) {
          for (const [key, att] of Object.entries(doc.skins[0]?.attachments[slot.id] ?? {})) {
            if (att.type !== "mesh") continue;
            if (target && slot.id !== target && slot.name !== target && key !== target) continue;
            meshes.push({
              slotId: slot.id,
              slotName: slot.name,
              name: key,
              vertexCount: att.weights && att.weights.length > 0 ? att.weights.length : Math.floor(att.uvs.length / 2),
              triangleCount: att.triangles.length / 3,
              hull: att.hull,
              weighted: Boolean(att.weights && att.weights.length > 0),
            });
          }
        }
        out.meshes = meshes;
      }
      if (scope === "all" || scope === "constraints") {
        const list = target ? doc.constraints.filter(c => c.id === target || c.name === target) : doc.constraints;
        out.constraints = list;
      }
      if (scope === "all" || scope === "animations") {
        const list = target ? doc.animations.filter(a => a.id === target || a.name === target) : doc.animations;
        out.animations = list.map(a => ({
          id: a.id,
          name: a.name,
          duration: a.duration,
          boneTimelineCount: Object.keys(a.bones).length,
          slotTimelineCount: Object.keys(a.slots).length,
          constraintTimelineCount:
            Object.keys(a.ik).length +
            Object.keys(a.transform).length +
            Object.keys(a.path).length +
            Object.keys(a.physics).length,
        }));
      }
      if (scope === "all" || scope === "issues") {
        out.issues = {
          validate: validateProject(project),
          lint: lintProject(project),
          spine42: validateSpine42Compatibility(project),
        };
      }
      return { result: out };
    }

    case "editor_validate": {
      const project = docStore.get();
      const validate = validateProject(project);
      const lint = lintProject(project);
      const spine42 = validateSpine42Compatibility(project);
      const ok = validate.length === 0 && spine42.every(i => i.severity !== "error");
      return { result: { ok, validate, lint, spine42 } };
    }

    case "editor_render_frame": {
      const camObj = args.camera && typeof args.camera === "object" && !Array.isArray(args.camera)
        ? (args.camera as Record<string, unknown>)
        : null;
      const explicitCam =
        camObj && asNum(camObj.x) !== undefined && asNum(camObj.y) !== undefined && asNum(camObj.scale) !== undefined
          ? { x: asNum(camObj.x)!, y: asNum(camObj.y)!, scale: asNum(camObj.scale)! }
          : undefined;
      const rendered = captureSkeletonFramePngBase64({
        animation: asStr(args.animation),
        time: asNum(args.time),
        width: asNum(args.width),
        height: asNum(args.height),
        transparent: asBool(args.transparent),
        showBones: asBool(args.showBones) ?? false,
        useCurrentPose: asBool(args.useCurrentPose),
        framing: asStr(args.framing) === "frame" ? "frame" : asStr(args.framing) === "union" ? "union" : undefined,
        camera: explicitCam,
        showGround: asBool(args.showGround),
        groundY: asNum(args.groundY),
      });
      return {
        result: {
          width: rendered.width,
          height: rendered.height,
          animation: rendered.animation,
          time: rendered.time,
          bounds: rendered.bounds,
          camera: rendered.camera,
          groundY: rendered.groundY,
        },
        images: [{ mimeType: "image/png", data: rendered.pngBase64 }],
      };
    }

    case "editor_render_motion_sheet": {
      const animation = asStr(args.animation) ?? uiStore.get().animationId ?? docStore.get().skeleton.animations[0]?.id;
      if (!animation) {
        throw new Error("当前工程没有可用于渲染分镜的动画");
      }
      const rendered = captureMotionSheetAndAudit({
        animation,
        phaseCount: asNum(args.phaseCount),
        tileWidth: asNum(args.tileWidth),
        tileHeight: asNum(args.tileHeight),
        showBones: asBool(args.showBones),
        showGround: asBool(args.showGround),
        groundY: asNum(args.groundY),
      });
      return {
        result: {
          width: rendered.width,
          height: rendered.height,
          metrics: rendered.metrics,
          camera: rendered.camera,
        },
        images: [{ mimeType: "image/png", data: rendered.pngBase64 }],
      };
    }

    case "editor_auto_rig": {
      const out = await runAtomicWrite("AI: 智能生成基础骨骼与绑皮", deps.signal, () => {
        const doc = docStore.get().skeleton;
        const candidates = rigCandidates();
        const rawChoices = asArray<Record<string, unknown>>(args.choices);
        const choices: RigChoice[] = rawChoices.length
          ? rawChoices.map(item => {
              const slotId = requireSlotId(doc, item.slotId ?? item.slot);
              return {
                slotId,
                part: (asStr(item.part) ?? "torso") as RigChoice["part"],
                side: (asStr(item.side) ?? "center") as RigChoice["side"],
              };
            })
          : candidates.map(c => ({ slotId: c.slotId, part: c.part, side: c.side }));

        if (!choices.length) {
          throw new Error("当前工程没有可用于 Auto-Rig 的静态图片插槽");
        }
        const rigResult = autoRig(choices, {
          legIk: asBool(args.legIk) ?? true,
          armIk: asBool(args.armIk) ?? true,
          faceBones: asBool(args.faceBones) ?? true,
        });
        const alignGround = asBool(args.alignGround) !== false;
        const groundAlign = alignGround ? alignGroundToY(asNum(args.groundY) ?? 0) : null;
        return groundAlign ? { ...rigResult, groundAlign } : rigResult;
      });
      return { result: out };
    }

    case "editor_sync_psd": {
      const out = await syncPsdIntoEditor(deps.projectId, deps);
      return { result: out };
    }

    case "editor_bone_ops": {
      const ops = asArray<Record<string, unknown>>(args.ops);
      const list = ops.length ? ops : [args];
      const out = await runAtomicWrite("AI: 骨骼编辑", deps.signal, () =>
        list.map(item => handleBoneOp(item, deps.signal)),
      );
      return { result: { count: out.length, results: out } };
    }

    case "editor_slot_ops": {
      const ops = asArray<Record<string, unknown>>(args.ops);
      const list = ops.length ? ops : [args];
      const out = await runAtomicWrite("AI: 插槽与附件编辑", deps.signal, () =>
        list.map(item => handleSlotOp(item, deps.signal)),
      );
      return { result: { count: out.length, results: out } };
    }

    case "editor_mesh_ops": {
      const ops = asArray<Record<string, unknown>>(args.ops);
      const list = ops.length ? ops : [args];
      const out = await runAtomicWrite("AI: 网格与权重编辑", deps.signal, () =>
        list.map(item => handleMeshOp(item, deps.signal)),
      );
      return { result: { count: out.length, results: out } };
    }

    case "editor_constraint_ops": {
      const ops = asArray<Record<string, unknown>>(args.ops);
      const list = ops.length ? ops : [args];
      const out = await runAtomicWrite("AI: 约束编辑", deps.signal, () =>
        list.map(item => handleConstraintOp(item, deps.signal)),
      );
      return { result: { count: out.length, results: out } };
    }

    case "editor_animation_ops": {
      const ops = asArray<Record<string, unknown>>(args.ops);
      const list = ops.length ? ops : [args];
      const out = await runAtomicWrite("AI: 动画与关键帧编辑", deps.signal, () =>
        list.map(item => handleAnimationOp(item, deps.signal)),
      );
      return { result: { count: out.length, results: out } };
    }

    case "editor_undo_redo": {
      const action = asStr(args.action) ?? "undo";
      const steps = Math.max(1, Math.min(20, Math.round(asNum(args.steps) ?? 1)));
      if (action === "history") {
        return {
          result: {
            canUndo: docStore.canUndo,
            canRedo: docStore.canRedo,
            undoLabel: docStore.undoLabel,
            redoLabel: docStore.redoLabel,
            revision: docStore.revision,
          },
        };
      }
      if (action === "checkpoint") {
        const cp = markCheckpoint(asStr(args.label) ?? "AI 检查点");
        await deps.flushSnapshot?.();
        return { result: { action, checkpoint: { id: cp.id, name: cp.name, time: cp.time } } };
      }
      let performed = 0;
      for (let i = 0; i < steps; i++) {
        checkAborted(deps.signal);
        if (action === "redo") {
          if (!docStore.canRedo) break;
          docStore.redo();
        } else {
          if (!docStore.canUndo) break;
          docStore.undo();
        }
        performed++;
      }
      return {
        result: {
          action,
          performed,
          canUndo: docStore.canUndo,
          canRedo: docStore.canRedo,
          revision: docStore.revision,
        },
      };
    }

    case "editor_export_spine42": {
      const payload = buildSpine42ExportPayload({
        stem: asStr(args.stem),
        trim: asBool(args.trim),
        pma: asBool(args.pma),
        maxSize: asNum(args.maxSize),
        filter: asStr(args.filter) === "Nearest" ? "Nearest" : "Linear",
        strict: asBool(args.strict) ?? true,
      });
      checkAborted(deps.signal);
      const res = await fetch(`/api/spine-editor/projects/${encodeURIComponent(deps.projectId)}/exports/spine42`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: deps.signal,
        body: JSON.stringify({
          stem: payload.stem,
          jsonText: payload.jsonText,
          atlasText: payload.atlasText,
          pages: payload.pages,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        downloadUrl?: string;
        filename?: string;
        warnings?: string[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? `Spine 4.2 导出失败 (HTTP ${res.status})`);
      }
      return {
        result: {
          ok: true,
          downloadUrl: data.downloadUrl,
          filename: data.filename,
          warnings: data.warnings ?? payload.warnings.map(w => `${w.path}: ${w.message}`),
          pageCount: payload.pages.length,
        },
      };
    }

    default:
      throw new Error(`未知编辑器 RPC 命令：${op}`);
  }
}

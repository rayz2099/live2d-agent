import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type { L2dCommandDeps, L2dRpcOutput } from "../types";
import { execCameraOps } from "./camera-ops";
import { execAnalyzeMotion, execCurveOps, execWeightOps } from "./motion-analysis-ops";
import { execMotionOps, execParameterOps, execPhysicsOps } from "./param-ops";
import { execPathOps } from "./path-ops";
import { buildL2dCanvasContext, execGetContext, execGhostPreview, execInspect, execUndoRedo } from "./read-ops";
import { execExportCubism53, execRenderFrame, execRenderPoseGrid, execRenderRegion, execRenderVideo, execRoundtripCompare } from "./render-ops";
import { execDeformerOps, execMeshOps, execPartOps } from "./rig-ops";
import { execSculptOps } from "./sculpt-ops";
import { execAutoRig, execOptimizeAtlases, execSyncPsd, hydrateRigIrPayload } from "./sync-ops";
import { execToolSchema } from "./tool-schema-registry";
import { execTransaction, txManager } from "./transaction-ops";
import { execVariantOps } from "./variant-ops";

export { buildL2dCanvasContext, hydrateRigIrPayload };

/** 不需要写锁与手势事务合并的只读或预览类 RPC 操作。 */
export const READONLY_L2D_OPS = new Set([
  "l2d_get_context",
  "l2d_inspect",
  "l2d_tool_schema",
  "l2d_ghost_preview",
  "l2d_render_frame",
  "l2d_render_pose_grid",
  "l2d_render_region",
  "l2d_analyze_motion",
  "l2d_roundtrip_compare",
]);

const GESTURE_LABELS: Record<string, string> = {
  l2d_auto_rig: "AI: 自动绑骨",
  l2d_sync_psd: "AI: 同步 PSD 图层",
  l2d_part_ops: "AI: 编辑 Part 部件",
  l2d_parameter_ops: "AI: 编辑参数与关键形",
  l2d_motion_ops: "AI: 编辑动作与曲线",
};

/** 统一分发全部 28 个 l2d_* WS-RPC 操作；支持 expectedRevision 乐观锁、跨工具事务跟踪与单步共享 Undo 手势。 */
export async function executeL2dRpc(
  op: string,
  rawArgs: Record<string, unknown> | undefined,
  deps: L2dCommandDeps,
): Promise<L2dRpcOutput> {
  const raw = rawArgs ?? {};
  if (deps.signal.aborted) {
    throw new Error("操作已被中止");
  }

  let args = raw;
  if (raw.expectedRevision !== undefined && op !== "l2d_transaction") {
    const exp = raw.expectedRevision;
    if (typeof exp !== "number" || !Number.isInteger(exp)) {
      throw new Error("expectedRevision 必须是整数");
    }
    if (docStore.revision !== exp) {
      throw new Error(
        `REVISION_CONFLICT：期望版本 ${exp}，当前工程版本 ${docStore.revision}，已拒绝执行 ${op}`,
      );
    }
    const { expectedRevision: _exp, ...rest } = raw;
    args = rest;
  }

  const run = async (): Promise<L2dRpcOutput> => {
    switch (op) {
      case "l2d_get_context":
        return execGetContext(args, deps);
      case "l2d_inspect":
        return execInspect(args, deps);
      case "l2d_tool_schema":
        return execToolSchema(args, deps);
      case "l2d_transaction":
        return execTransaction(args, deps, executeL2dRpc);
      case "l2d_camera_ops":
        return execCameraOps(args, deps);
      case "l2d_auto_rig":
        return execAutoRig(args, deps);
      case "l2d_sync_psd":
        return execSyncPsd(args, deps);
      case "l2d_part_ops":
        return execPartOps(args, deps);
      case "l2d_deformer_ops":
        return execDeformerOps(args, deps);
      case "l2d_mesh_ops":
        return execMeshOps(args, deps);
      case "l2d_parameter_ops":
        return execParameterOps(args, deps);
      case "l2d_physics_ops":
        return execPhysicsOps(args, deps);
      case "l2d_motion_ops":
        return execMotionOps(args, deps);
      case "l2d_ghost_preview":
        return execGhostPreview(args, deps);
      case "l2d_render_frame":
        return execRenderFrame(args, deps);
      case "l2d_render_pose_grid":
        return execRenderPoseGrid(args, deps);
      case "l2d_render_region":
        return execRenderRegion(args, deps);
      case "l2d_render_video":
        return execRenderVideo(args, deps);
      case "l2d_analyze_motion":
        return execAnalyzeMotion(args, deps);
      case "l2d_curve_ops":
        return execCurveOps(args, deps);
      case "l2d_weight_ops":
        return execWeightOps(args, deps);
      case "l2d_sculpt_ops":
        return execSculptOps(args, deps);
      case "l2d_path_ops":
        return execPathOps(args, deps);
      case "l2d_variant_ops":
        return execVariantOps(args, deps);
      case "l2d_undo_redo":
        return execUndoRedo(args, deps);
      case "l2d_export_cubism53":
        return execExportCubism53(args, deps);
      case "l2d_roundtrip_compare":
        return execRoundtripCompare(args, deps);
      case "l2d_optimize_atlases":
        return execOptimizeAtlases(args, deps);
      default:
        throw new Error(`未知 Live2D 编辑器 RPC 操作：${op}`);
    }
  };

  const finalize = (out: L2dRpcOutput, startRev: number): L2dRpcOutput => {
    const endRev = docStore.revision;
    if (endRev !== startRev && op !== "l2d_transaction" && op !== "l2d_undo_redo") {
      txManager.recordMutation(deps.projectId, op, endRev);
    }
    if (
      endRev !== startRev &&
      out.result &&
      typeof out.result === "object" &&
      !Array.isArray(out.result) &&
      !("revision" in (out.result as Record<string, unknown>))
    ) {
      return { ...out, result: { ...(out.result as Record<string, unknown>), revision: endRev } };
    }
    return out;
  };

  const startRev = docStore.revision;
  const gestureLabel = GESTURE_LABELS[op];
  // l2d_auto_rig 与 l2d_sync_psd 内部通过 replaceProject(project, label) 提交为单步撤销，避免手势嵌套。
  const wrapGesture = Boolean(gestureLabel && op !== "l2d_auto_rig" && op !== "l2d_sync_psd");
  if (!wrapGesture) {
    const out = await run();
    return finalize(out, startRev);
  }

  const beforeRev = startRev;
  docStore.beginGesture(gestureLabel!);
  let ended = false;
  const closeGesture = () => {
    if (!ended) {
      ended = true;
      docStore.endGesture();
    }
  };
  try {
    const out = await run();
    if (deps.signal.aborted) {
      closeGesture();
      if (docStore.revision !== beforeRev && docStore.canUndo) docStore.undo();
      throw new Error("操作已被中止并回滚");
    }
    closeGesture();
    return finalize(out, beforeRev);
  } catch (err) {
    closeGesture();
    if (docStore.revision !== beforeRev && docStore.canUndo) docStore.undo();
    throw err;
  } finally {
    closeGesture();
  }
}

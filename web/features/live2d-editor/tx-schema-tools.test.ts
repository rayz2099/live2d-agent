import { beforeEach, describe, expect, test } from "bun:test";
import { createEmptyProject } from "../../../packages/live2d-editor/src/core/model";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { executeL2dRpc, READONLY_L2D_OPS } from "./commands";
import { txManager } from "./commands/transaction-ops";
import type { L2dCommandDeps } from "./types";

function makeDeps(projectId = "proj-tx-test"): L2dCommandDeps {
  return {
    projectId,
    signal: new AbortController().signal,
    stageMode: "editor",
    imagesBaseUrl: "/images",
    getAssetMap: () => ({}),
    setAssetMap: () => {},
    getPsdRevision: () => undefined,
    setPsdRevision: () => {},
    setStageMode: () => {},
    flushSnapshot: async () => true,
    getLeaseId: () => "lease-1",
    getAgentLock: () => false,
    optimizeAtlases: async () => ({
      ok: true,
      changed: false,
      stats: { oldPages: 0, newPages: 0, oldPixels: 0, newPixels: 0, savedPct: 0, rotatedSlots: 0, meshCount: 0, uniqueCrops: 0 },
    }),
  };
}

function seedProject() {
  const project = createEmptyProject();
  project.canvas = { ...project.canvas, width: 1024, height: 1024 };
  project.parameters = [
    {
      id: "ParamTest",
      name: "测试参数",
      min: -10,
      max: 10,
      default: 0,
      blend: false,
      repeat: false,
      keys: null,
    },
  ];
  project.parameterTree = [
    {
      kind: "group",
      id: "Body",
      name: "身体",
      open: true,
      children: [{ kind: "param", id: "ParamTest" }],
      label: { kind: "none" },
    },
  ];
  project.clips = [
    {
      id: "Clip_Main",
      name: "Main",
      group: "Default",
      file: "Main.motion3.json",
      duration: 4,
      fps: 30,
      loop: true,
      fadeIn: null,
      fadeOut: null,
      restrictedBeziers: true,
      curves: [
        {
          parameter: "ParamTest",
          startTime: 0,
          startValue: 0,
          segments: [
            { kind: "linear", time: 1, value: 8 },
            { kind: "linear", time: 2, value: -6 },
            { kind: "linear", time: 3, value: 5 },
            { kind: "linear", time: 4, value: 0 },
          ],
          fadeIn: null,
          fadeOut: null,
        },
      ],
      events: [],
      targetCurves: [],
    },
  ];
  docStore.replaceProject(project);
}

describe("l2d_tool_schema / l2d_inspect slimming / l2d_transaction / l2d_camera_ops", () => {
  beforeEach(() => {
    txManager.clearProject("proj-tx-test");
    seedProject();
  });

  test("l2d_tool_schema 自描述注册表查询与未知工具显式报错", async () => {
    expect(READONLY_L2D_OPS.has("l2d_tool_schema")).toBe(true);
    const deps = makeDeps();
    const list = (await executeL2dRpc("l2d_tool_schema", {}, deps)).result as { apiVersion: string; tools: Array<{ tool: string }> };
    expect(list.apiVersion).toBe("2.1.0");
    // H2：注册表必须覆盖全部 28 个 dispatcher 工具
    expect(list.tools.length).toBe(28);
    expect(list.tools.some((t) => t.tool === "l2d_sculpt_ops")).toBe(true);
    expect(list.tools.some((t) => t.tool === "l2d_path_ops")).toBe(true);
    expect(list.tools.some((t) => t.tool === "l2d_variant_ops")).toBe(true);
    expect(list.tools.some((t) => t.tool === "l2d_roundtrip_compare")).toBe(true);
    expect(list.tools.some((t) => t.tool === "l2d_curve_ops")).toBe(true);
    expect(list.tools.some((t) => t.tool === "l2d_transaction")).toBe(true);
    expect(list.tools.some((t) => t.tool === "l2d_render_frame")).toBe(true);
    const frameSchema = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_render_frame" }, deps)).result as { tool: string };
    expect(frameSchema.tool).toBe("l2d_render_frame");

    const detail = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_curve_ops", action: "smooth_curve" }, deps)).result as {
      supportsDryRun: boolean;
      mutuallyExclusive: string[][];
      allowedFields: Record<string, string>;
    };
    expect(detail.supportsDryRun).toBe(true);
    expect(detail.allowedFields.preserveBoundaryContinuity).toBeDefined();
    expect(detail.mutuallyExclusive.length).toBeGreaterThan(0);

    await expect(executeL2dRpc("l2d_tool_schema", { tool: "non_existent" }, deps)).rejects.toThrow(/未知工具名/);
    await expect(executeL2dRpc("l2d_tool_schema", { tool: "l2d_curve_ops", action: "nope" }, deps)).rejects.toThrow(/不存在动作/);
  });

  test("l2d_inspect 支持 fields/clip/includeParameterTree/includeTopMovingMeshes/includeRecommendations 裁剪", async () => {
    const deps = makeDeps();
    const paramsTargeted = (await executeL2dRpc("l2d_inspect", { scope: "parameters", target: "ParamTest" }, deps)).result as Record<string, unknown>;
    expect(paramsTargeted.parameterTree).toBeUndefined();

    const paramsFull = (await executeL2dRpc("l2d_inspect", { scope: "parameters", target: "ParamTest", includeParameterTree: true }, deps)).result as Record<string, unknown>;
    expect(paramsFull.parameterTree).toBeDefined();

    const showcase = (
      await executeL2dRpc(
        "l2d_inspect",
        {
          scope: "showcase",
          clip: "Clip_Main",
          includeTopMovingMeshes: false,
          includeRecommendations: false,
        },
        deps,
      )
    ).result as { clips: Array<Record<string, unknown>>; recommendations?: unknown };
    expect(showcase.recommendations).toBeUndefined();
    expect(showcase.clips.length).toBe(1);
    expect(showcase.clips[0]!.topMovingMeshes).toBeUndefined();
    expect(showcase.clips[0]!.unusedHighAreaMeshes).toBeUndefined();

    const projected = (
      await executeL2dRpc("l2d_inspect", { scope: "showcase", fields: ["score", "subScores"] }, deps)
    ).result as Record<string, unknown>;
    expect(Object.keys(projected).sort()).toEqual(["scope", "score", "subScores"]);
  });

  test("l2d_transaction commit 折叠多步写入为单步 Undo，rollback 保护外部并发修改", async () => {
    const deps = makeDeps();
    const baseDepth = docStore.undoDepth;
    const baseRev = docStore.revision;

    const began = (await executeL2dRpc("l2d_transaction", { action: "begin", label: "TX: 测试", expectedRevision: baseRev }, deps)).result as { txId: string };
    await executeL2dRpc("l2d_camera_ops", { action: "create_camera", id: "Cam1", name: "主镜", width: 1080, height: 1080, keyframes: [{ time: 0, x: 512, y: 512, zoom: 1 }] }, deps);
    await executeL2dRpc("l2d_curve_ops", { ops: [{ action: "smooth_curve", clip: "Clip_Main", parameterId: "ParamTest", startTime: 1, endTime: 3 }] }, deps);
    expect(docStore.undoDepth).toBe(baseDepth + 2);

    const validated = (await executeL2dRpc("l2d_transaction", { action: "validate", txId: began.txId }, deps)).result as { valid: boolean };
    expect(validated.valid).toBe(true);

    const committed = (await executeL2dRpc("l2d_transaction", { action: "commit", txId: began.txId, requireValid: true }, deps)).result as { foldedUndoSteps: number; opCount: number };
    expect(committed.opCount).toBe(2);
    expect(committed.foldedUndoSteps).toBe(2);
    expect(docStore.undoDepth).toBe(baseDepth + 1);

    // 一次撤销即回到事务前状态
    docStore.undo();
    expect(docStore.get().authoring.cameras?.length ?? 0).toBe(0);

    // 并发外部修改阻止盲目回滚
    const tx2 = (await executeL2dRpc("l2d_transaction", { action: "begin", label: "TX: 冲突" }, deps)).result as { txId: string };
    await executeL2dRpc("l2d_camera_ops", { action: "create_camera", id: "Cam2", name: "副镜", width: 720, height: 720, keyframes: [{ time: 0, x: 512, y: 512, zoom: 1 }] }, deps);
    docStore.update("画师手动微调", (draft) => {
      draft.canvas.width = 1080;
    });
    await expect(executeL2dRpc("l2d_transaction", { action: "rollback", txId: tx2.txId }, deps)).rejects.toThrow(/REVISION_CONFLICT/);
    // 显式 force=true 方可回滚
    await executeL2dRpc("l2d_transaction", { action: "rollback", txId: tx2.txId, force: true }, deps);
    expect(docStore.get().authoring.cameras?.length ?? 0).toBe(0);
    expect(docStore.get().canvas.width).toBe(1024);

    // M3：validate(validateGeometry=false) 不得绕过 commit(requireValid=true)
    docStore.update("引入非法几何网格", (draft) => {
      draft.meshes.push({
        id: "MeshBadOob",
        name: "越界网格",
        parent: null,
        tile: "",
        drawOrder: 100,
        opacity: 1,
        visible: true,
        blend: "NORMAL",
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        culling: false,
        geometry: { positions: [0, 0, 10, 0, 0, 10], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 9] },
        offsets: null,
        shapes: [],
        channels: {},
        multiply: { red: 1, green: 1, blue: 1 },
        screen: { red: 0, green: 0, blue: 0 },
        selectable: true,
        textureSource: null,
        page: 0,
        userData: "",
      });
    });
    const tx3 = (await executeL2dRpc("l2d_transaction", { action: "begin", label: "TX: 绕过校验" }, deps)).result as { txId: string };
    const skipped = (await executeL2dRpc("l2d_transaction", { action: "validate", txId: tx3.txId, validateGeometry: false, validateMotion: false }, deps)).result as { valid: boolean };
    expect(skipped.valid).toBe(true);
    await expect(executeL2dRpc("l2d_transaction", { action: "commit", txId: tx3.txId, requireValid: true }, deps)).rejects.toThrow(/校验未通过/);
    await executeL2dRpc("l2d_transaction", { action: "rollback", txId: tx3.txId, force: true }, deps);
  });

  test("expectedRevision 乐观锁与 dryRun previewToken/apply_preview 一致性重放", async () => {
    const deps = makeDeps();
    await expect(
      executeL2dRpc(
        "l2d_camera_ops",
        { action: "list_cameras", expectedRevision: docStore.revision + 99 },
        deps,
      ),
    ).rejects.toThrow(/REVISION_CONFLICT/);

    const dry = (
      await executeL2dRpc(
        "l2d_curve_ops",
        { ops: [{ action: "smooth_curve", clip: "Clip_Main", parameterId: "ParamTest", startTime: 1, endTime: 3, dryRun: true }] },
        deps,
      )
    ).result as { results: Array<{ dryRun: boolean; previewToken: string }> };
    expect(dry.results[0]!.dryRun).toBe(true);
    const token = dry.results[0]!.previewToken;
    expect(token).toMatch(/^prv_/);

    // 正式应用 previewToken 成功并消费令牌
    const applied = (await executeL2dRpc("l2d_transaction", { action: "apply_preview", previewToken: token }, deps)).result as {
      appliedFromPreviewToken: string;
      replayedOp: string;
    };
    expect(applied.appliedFromPreviewToken).toBe(token);
    expect(applied.replayedOp).toBe("l2d_curve_ops");
    await expect(executeL2dRpc("l2d_transaction", { action: "apply_preview", previewToken: token }, deps)).rejects.toThrow(/无效或已过期/);

    // 版本变化后旧 previewToken 被拒绝
    const dry2 = (
      await executeL2dRpc(
        "l2d_curve_ops",
        { ops: [{ action: "smooth_curve", clip: "Clip_Main", parameterId: "ParamTest", startTime: 1, endTime: 3, dryRun: true }] },
        deps,
      )
    ).result as { results: Array<{ previewToken: string }> };
    docStore.update("并发改动", (d) => { d.canvas.height = 1080; });
    await expect(
      executeL2dRpc("l2d_transaction", { action: "apply_preview", previewToken: dry2.results[0]!.previewToken }, deps),
    ).rejects.toThrow(/REVISION_CONFLICT/);
  });

  test("l2d_camera_ops CRUD 与 l2d_render_video roi/camera 互斥校验", async () => {
    const deps = makeDeps();
    await executeL2dRpc(
      "l2d_camera_ops",
      {
        action: "create_camera",
        id: "Cam_Promo",
        name: "宣传镜",
        width: 1080,
        height: 1920,
        clipId: "Main",
        keyframes: [
          { time: 0, x: 512, y: 512, zoom: 1 },
          { time: 2, x: 500, y: 400, zoom: 1.4, easing: "easeInOut" },
        ],
      },
      deps,
    );
    // M1：传片段名称 "Main" 时应规范化保存为真实 ID "Clip_Main"
    expect(docStore.get().authoring.cameras?.[0]?.clipId).toBe("Clip_Main");
    const listed = (await executeL2dRpc("l2d_camera_ops", { action: "list_cameras" }, deps)).result as { count: number };
    expect(listed.count).toBe(1);

    const pose = (await executeL2dRpc("l2d_camera_ops", { action: "preview_pose", id: "Cam_Promo", time: 1 }, deps)).result as { pose: { zoom: number } };
    expect(pose.pose.zoom).toBeCloseTo(1.2, 2);

    await expect(
      executeL2dRpc(
        "l2d_camera_ops",
        {
          action: "set_keyframes",
          id: "Cam_Promo",
          keyframes: [
            { time: 2, x: 0, y: 0, zoom: 1 },
            { time: 1, x: 0, y: 0, zoom: 1 },
          ],
        },
        deps,
      ),
    ).rejects.toThrow(/严格大于/);

    await expect(
      executeL2dRpc(
        "l2d_render_video",
        { clip: "Clip_Main", roi: { x: 0, y: 0, width: 500, height: 500 }, camera: "Cam_Promo" },
        deps,
      ),
    ).rejects.toThrow(/互斥/);

    await expect(
      executeL2dRpc(
        "l2d_render_video",
        { clip: "Clip_Main", format: "mp4", background: "transparent" },
        deps,
      ),
    ).rejects.toThrow(/不支持 transparent/);

    await expect(
      executeL2dRpc("l2d_render_video", { clip: "Clip_Main", format: "avi" }, deps),
    ).rejects.toThrow(/webm.*mov.*mp4/);

    // 校验默认 format="webm" 与 format="mov" 均默认透明背景，mp4 默认不透明背景
    const { validateVideoRenderPlan } = await import("./render-capture");
    const defPlan = validateVideoRenderPlan(docStore.get(), "Clip_Main", {});
    expect(defPlan.format).toBe("webm");
    expect(defPlan.clear).toEqual([0, 0, 0, 0]);
    const movPlan = validateVideoRenderPlan(docStore.get(), "Clip_Main", { format: "mov" });
    expect(movPlan.format).toBe("mov");
    expect(movPlan.clear).toEqual([0, 0, 0, 0]);
    const mp4Plan = validateVideoRenderPlan(docStore.get(), "Clip_Main", { format: "mp4" });
    expect(mp4Plan.format).toBe("mp4");
    expect(mp4Plan.clear[3]).toBe(1);

    // M7：l2d_render_region 复用 validateWorldRoi 拒绝非法 ROI
    await expect(
      executeL2dRpc("l2d_render_region", { roi: { x: 0, y: 0, width: 0, height: 500 } }, deps),
    ).rejects.toThrow(/宽高必须为正数/);

    await executeL2dRpc("l2d_camera_ops", { action: "delete_camera", id: "Cam_Promo" }, deps);
    expect(docStore.get().authoring.cameras?.length ?? 0).toBe(0);
  });

  test("docStore.markSaved() 不递增 documentRevision；跨保存 previewToken/commit 与 close_keep_changes 正常", async () => {
    const deps = makeDeps();
    docStore.update("制造未保存改动", (draft) => {
      draft.canvas.width = 1200;
    });
    const revBeforeSave = docStore.documentRevision;
    const saveRevBefore = docStore.saveRevision;
    expect(docStore.dirty).toBe(true);

    let notifyCount = 0;
    const unsub = docStore.subscribe(() => { notifyCount++; });
    docStore.markSaved();
    expect(docStore.documentRevision).toBe(revBeforeSave);
    expect(docStore.revision).toBe(revBeforeSave);
    expect(docStore.saveRevision).toBe(saveRevBefore + 1);
    expect(docStore.dirty).toBe(false);
    expect(notifyCount).toBe(1);

    // dirty=false 时重复调用 markSaved() 不触发无意义通知
    docStore.markSaved();
    expect(docStore.saveRevision).toBe(saveRevBefore + 1);
    expect(notifyCount).toBe(1);
    unsub();

    // 事务内穿插保存状态变化，previewToken 重放与 commit 均不得触发伪造 REVISION_CONFLICT
    const tx = (await executeL2dRpc("l2d_transaction", { action: "begin", label: "TX: 保存解耦" }, deps)).result as { txId: string };
    const dry = (
      await executeL2dRpc(
        "l2d_curve_ops",
        { ops: [{ action: "smooth_curve", clip: "Clip_Main", parameterId: "ParamTest", startTime: 1, endTime: 3, dryRun: true }] },
        deps,
      )
    ).result as { results: Array<{ previewToken: string }> };
    docStore.update("触发脏标", (d) => { d.canvas.height = 1200; });
    docStore.markSaved();
    const statusMid = (await executeL2dRpc("l2d_transaction", { action: "status", txId: tx.txId }, deps)).result as { externalConflict: boolean; documentRevision: number };
    expect(statusMid.externalConflict).toBe(true);
    await expect(
      executeL2dRpc("l2d_transaction", { action: "apply_preview", previewToken: dry.results[0]!.previewToken }, deps),
    ).rejects.toThrow(/REVISION_CONFLICT/);

    // 真实无外部改动 + markSaved 场景：previewToken 与 commit 均成功
    const keepRes = (await executeL2dRpc("l2d_transaction", { action: "close_keep_changes", txId: tx.txId }, deps)).result as {
      ok: boolean;
      action: string;
      hadExternalChanges: boolean;
      documentRevision: number;
    };
    expect(keepRes.ok).toBe(true);
    expect(keepRes.action).toBe("close_keep_changes");
    expect(keepRes.hadExternalChanges).toBe(true);
    expect(docStore.get().canvas.height).toBe(1200);

    const txClean = (await executeL2dRpc("l2d_transaction", { action: "begin", label: "TX: 洁净保存" }, deps)).result as { txId: string };
    const dryClean = (
      await executeL2dRpc(
        "l2d_curve_ops",
        { ops: [{ action: "smooth_curve", clip: "Clip_Main", parameterId: "ParamTest", startTime: 1, endTime: 3, dryRun: true }] },
        deps,
      )
    ).result as { results: Array<{ previewToken: string }> };
    docStore.markSaved();
    await executeL2dRpc("l2d_transaction", { action: "apply_preview", previewToken: dryClean.results[0]!.previewToken }, deps);
    docStore.markSaved();
    const committed = (await executeL2dRpc("l2d_transaction", { action: "commit", txId: txClean.txId }, deps)).result as { ok: boolean; opCount: number };
    expect(committed.ok).toBe(true);
    expect(committed.opCount).toBe(1);
  });

  test("l2d_transaction.validate 透传 includePhysics 并拒绝非布尔值；schema 暴露新字段", async () => {
    const deps = makeDeps();
    const withPhys = (
      await executeL2dRpc(
        "l2d_transaction",
        { action: "validate", validateGeometry: true, validateMotion: true, clip: "Clip_Main", includePhysics: true },
        deps,
      )
    ).result as { motion: { includePhysics: boolean; sampleCount: number } };
    expect(withPhys.motion.includePhysics).toBe(true);
    expect(withPhys.motion.sampleCount).toBeGreaterThan(0);

    const noPhys = (
      await executeL2dRpc(
        "l2d_transaction",
        { action: "validate", validateGeometry: true, validateMotion: true, clipId: "Clip_Main", includePhysics: false },
        deps,
      )
    ).result as { motion: { includePhysics: boolean } };
    expect(noPhys.motion.includePhysics).toBe(false);

    await expect(
      executeL2dRpc("l2d_transaction", { action: "validate", validateMotion: true, includePhysics: "yes" }, deps),
    ).rejects.toThrow(/boolean/);

    const txSchema = (
      await executeL2dRpc("l2d_tool_schema", { tool: "l2d_transaction", action: "validate" }, deps)
    ).result as { allowedFields: Record<string, string> };
    expect(txSchema.allowedFields.includePhysics).toBeDefined();

    const motionSchema = (
      await executeL2dRpc("l2d_tool_schema", { tool: "l2d_analyze_motion", action: "analyze" }, deps)
    ).result as { allowedFields: Record<string, string> };
    expect(motionSchema.allowedFields.pixelScanMode).toBeDefined();
  });
});

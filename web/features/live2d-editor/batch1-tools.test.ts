import { beforeEach, describe, expect, test } from "bun:test";
import { createEmptyProject, type ArtMesh, type WarpDeformer } from "../../../packages/live2d-editor/src/core";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { assertCheckpointTexturesCompatible } from "./compare-render";
import { executeL2dRpc, READONLY_L2D_OPS } from "./commands";
import { txManager } from "./commands/transaction-ops";
import type { L2dCommandDeps } from "./types";

function makeDeps(): L2dCommandDeps {
  return {
    projectId: "proj-batch1-test",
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

function seedProject(): void {
  const project = createEmptyProject();
  project.canvas = { ...project.canvas, width: 1024, height: 1024 };
  project.parameters = [
    { id: "ParamAngleX", name: "转头X", min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] },
    { id: "ParamWind", name: "风力", min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] },
  ];
  project.restPose = { ParamAngleX: 0, ParamWind: 0 };
  const head: WarpDeformer = {
    id: "HeadXY",
    name: "头部XY",
    kind: "warp",
    parent: null,
    part: null,
    rows: 1,
    columns: 1,
    bilinear: true,
    channels: {},
    opacity: 1,
    multiply: { red: 1, green: 1, blue: 1 },
    screen: { red: 0, green: 0, blue: 0 },
    selectable: true,
    visible: true,
    enabled: true,
    shapes: [],
    lattice: {
      axes: [{ parameter: "ParamAngleX", keys: [-30, 0, 30] }],
      cells: [
        { coordinate: [0], form: { points: [-50, 0, 950, 0, -50, 1000, 950, 1000] } },
        { coordinate: [1], form: { points: [0, 0, 1000, 0, 0, 1000, 1000, 1000] } },
        { coordinate: [2], form: { points: [50, 0, 1050, 0, 50, 1000, 1050, 1000] } },
      ],
    },
  };
  // WarpDeformer 子网格局部坐标处于 [0, 1] 归一化空间。
  const pos = [0.4, 0.1, 0.48, 0.1, 0.4, 0.22, 0.48, 0.22, 0.4, 0.34, 0.48, 0.34];
  const mesh: ArtMesh = {
    id: "HairA",
    name: "侧发",
    parent: "HeadXY",
    blend: "NORMAL",
    alphaBlend: "OVER",
    maskedBy: [],
    invertMask: false,
    geometry: {
      positions: pos,
      uvs: [0, 0, 1, 0, 0, 0.5, 1, 0.5, 0, 1, 1, 1],
      indices: [0, 1, 2, 1, 3, 2, 2, 3, 4, 3, 5, 4],
    },
    offsets: {
      axes: [{ parameter: "ParamWind", keys: [-1, 0, 1] }],
      cells: [
        { coordinate: [0], form: { deltas: new Array(pos.length).fill(0) } },
        { coordinate: [1], form: { deltas: new Array(pos.length).fill(0) } },
        { coordinate: [2], form: { deltas: new Array(pos.length).fill(0) } },
      ],
    },
    channels: {},
    drawOrder: 500,
    opacity: 1,
    multiply: { red: 1, green: 1, blue: 1 },
    screen: { red: 0, green: 0, blue: 0 },
    culling: false,
    visible: true,
    selectable: true,
    textureSource: null,
    page: 0,
    tile: null,
    shapes: [],
    userData: "",
  };
  project.deformers.push(head);
  project.meshes.push(mesh);
  project.renderRoot.children.push({ kind: "mesh", id: "HairA" });
  docStore.replaceProject(project);
}

describe("Batch 1A RPC: l2d_sculpt_ops & l2d_path_ops & schema", () => {
  beforeEach(() => {
    txManager.clearProject("proj-batch1-test");
    seedProject();
  });

  test("l2d_sculpt_ops dryRun/previewToken 重放与非布尔 dryRun 拒绝", async () => {
    const deps = makeDeps();
    expect(READONLY_L2D_OPS.has("l2d_sculpt_ops")).toBe(false);

    await expect(
      executeL2dRpc("l2d_sculpt_ops", { ops: [{ action: "bend", mesh: "HairA", dryRun: "true" }] }, deps),
    ).rejects.toThrow(/dryRun/);

    await expect(
      executeL2dRpc("l2d_sculpt_ops", { ops: [{ action: "bend", mesh: "HairA", bogus: 1 }] }, deps),
    ).rejects.toThrow(/未知字段/);

    const rev0 = docStore.revision;
    const dry = (await executeL2dRpc(
      "l2d_sculpt_ops",
      { ops: [{ action: "bend", mesh: "HairA", targetParams: { ParamWind: 1 }, angle: 16, dryRun: true }] },
      deps,
    )).result as { results: Array<{ dryRun: boolean; previewToken: string; flippedTriangles: number }> };
    expect(dry.results[0]!.dryRun).toBe(true);
    expect(dry.results[0]!.flippedTriangles).toBe(0);
    expect(docStore.revision).toBe(rev0);

    await executeL2dRpc(
      "l2d_transaction",
      { action: "apply_preview", previewToken: dry.results[0]!.previewToken },
      deps,
    );
    expect(docStore.revision).toBe(rev0 + 1);

    // 父级继承 dryRun 不污染原网格
    const inhDry = (await executeL2dRpc(
      "l2d_sculpt_ops",
      {
        ops: [
          {
            action: "set_inheritance",
            target: "HairA",
            source: "HeadXY",
            mode: "partial_inherit",
            parameterIds: ["ParamAngleX"],
            blendShapeParam: "ParamHeadCancel",
            dryRun: true,
          },
        ],
      },
      deps,
    )).result as { results: Array<{ dryRun: boolean; previewToken: string }> };
    expect(inhDry.results[0]!.dryRun).toBe(true);
    const list = (await executeL2dRpc(
      "l2d_sculpt_ops",
      { ops: [{ action: "list_inheritance" }] },
      deps,
    )).result as { results: Array<{ rules: unknown[] }> };
    expect(list.results[0]!.rules).toHaveLength(0);
  });

  test("l2d_path_ops 提取/预览/刚度/跟随链与 Schema 自描述覆盖 28 工具", async () => {
    const deps = makeDeps();
    const schemaList = (await executeL2dRpc("l2d_tool_schema", {}, deps)).result as { tools: Array<{ tool: string }> };
    expect(schemaList.tools.length).toBe(28);
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_sculpt_ops", action: "set_inheritance" }, deps)).toBeTruthy();
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_sculpt_ops", action: "bend" }, deps)).toBeTruthy();
    const followSchema = (await executeL2dRpc(
      "l2d_tool_schema",
      { tool: "l2d_path_ops", action: "create_follow_chain" },
      deps,
    )).result as { allowedFields: Record<string, string> };
    expect(followSchema.allowedFields.inputParameter).toBeDefined();
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_path_ops", action: "extract_branches" }, deps)).toBeTruthy();
    await expect(
      executeL2dRpc("l2d_path_ops", { ops: [{ action: "preview_path", pathId: "X", mesh: "HairA" }] }, deps),
    ).rejects.toThrow(/不支持未知字段/);

    const ext = (await executeL2dRpc(
      "l2d_path_ops",
      { ops: [{ action: "extract_branches", mesh: "HairA", controlPointCount: 5, pathPrefix: "HairAPath" }] },
      deps,
    )).result as { results: Array<{ trunk: { id: string } }> };
    const trunkId = ext.results[0]!.trunk.id;
    expect(trunkId).toBe("HairAPath_Trunk");

    const revBeforeRead = docStore.revision;
    const prev = (await executeL2dRpc(
      "l2d_path_ops",
      { ops: [{ action: "preview_path", pathId: trunkId }, { action: "list_paths", mesh: "HairA" }] },
      deps,
    )).result as { results: Array<{ path?: { pointCount: number }; count?: number }> };
    expect(prev.results[0]!.path!.pointCount).toBe(5);
    expect(prev.results[1]!.count).toBeGreaterThanOrEqual(1);
    expect(docStore.revision).toBe(revBeforeRead);

    await executeL2dRpc(
      "l2d_path_ops",
      { ops: [{ action: "set_segment_stiffness", pathId: trunkId, segmentStiffness: [0.8, 0.5, 0.2, 0] }] },
      deps,
    );
    const follow = (await executeL2dRpc(
      "l2d_path_ops",
      { ops: [{ action: "create_follow_chain", pathId: trunkId, segments: 2, createPhysics: true }] },
      deps,
    )).result as { results: Array<{ parameterIds: string[]; physicsGroupId: string }> };
    expect(follow.results[0]!.parameterIds).toHaveLength(2);
    expect(follow.results[0]!.physicsGroupId).toBeTruthy();
  });

  test("Batch 1B RPC: 只读关节/接缝/物理诊断不产生 Undo 记录，dryRun 严格校验", async () => {
    const deps = makeDeps();
    const cur = structuredClone(docStore.get());
    cur.deformers.push({
      id: "RotArm",
      name: "肘",
      kind: "rotation",
      parent: null,
      part: null,
      baseAngle: 0,
      flipX: false,
      flipY: false,
      channels: {},
      opacity: 1,
      multiply: { red: 1, green: 1, blue: 1 },
      screen: { red: 0, green: 0, blue: 0 },
      selectable: true,
      visible: true,
      enabled: true,
      shapes: [],
      pivot: { axes: [], cells: [{ coordinate: [], form: { x: 400, y: 200, angle: 0, scale: 1 } }] },
    });
    cur.physics.groups.push({
      id: "PhysTest",
      name: "测试物理",
      inputs: [{ parameter: "ParamAngleX", weight: 80, source: "X", reflect: false }],
      outputs: [{ parameter: "ParamWind", vertex: 1, scale: 1, weight: 100, source: "ANGLE", reflect: false }],
      segments: [{ length: 16, mobility: 0.8, delay: 0.7, acceleration: 1.2 }],
      normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -10, angleDefault: 0, angleMax: 10 },
    });
    docStore.replaceProject(cur);

    const rev0 = docStore.revision;
    const undo0 = docStore.undoDepth;
    await executeL2dRpc("l2d_deformer_ops", { ops: [{ action: "inspect_joint", id: "RotArm" }] }, deps);
    await executeL2dRpc("l2d_physics_ops", { ops: [{ action: "detect_conflicts" }, { action: "debug_simulate", endTime: 1, fps: 15 }] }, deps);
    expect(docStore.revision).toBe(rev0);
    expect(docStore.undoDepth).toBe(undo0);

    await expect(
      executeL2dRpc("l2d_physics_ops", { ops: [{ action: "set_blend_mode", groupId: "PhysTest", mode: "weighted", dryRun: "true" }] }, deps),
    ).rejects.toThrow(/dryRun/);

    const modeDry = (await executeL2dRpc(
      "l2d_physics_ops",
      { ops: [{ action: "set_blend_mode", groupId: "PhysTest", mode: "weighted", weight: 0.4, dryRun: true }] },
      deps,
    )).result as { results: Array<{ dryRun: boolean; previewToken: string }> };
    expect(modeDry.results[0]!.dryRun).toBe(true);
    expect(docStore.revision).toBe(rev0);

    await executeL2dRpc("l2d_transaction", { action: "apply_preview", previewToken: modeDry.results[0]!.previewToken }, deps);
    expect(docStore.get().authoring.physicsBlendOverrides?.[0]?.mode).toBe("weighted");

    // 校验 1B schema 均已挂到既有 26 工具内
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_deformer_ops", action: "fit_pivot" }, deps)).toBeTruthy();
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_mesh_ops", action: "auto_glue" }, deps)).toBeTruthy();
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_physics_ops", action: "debug_simulate" }, deps)).toBeTruthy();
    const gridSchema = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_render_pose_grid", action: "capture" }, deps)).result as {
      allowedFields: Record<string, string>;
    };
    expect(gridSchema.allowedFields.stressMode).toBeDefined();

    // M8：tileSize=NaN 必须显式拒绝
    await expect(
      Promise.resolve().then(() => executeL2dRpc("l2d_render_pose_grid", { stressMode: "random", tileSize: Number.NaN }, deps)),
    ).rejects.toThrow(/tileSize/);

    // M7：旧检查点纹理页或资产不兼容时必须显式抛错
    const afterProj = structuredClone(docStore.get());
    afterProj.textures.pages = [{ width: 1024, height: 1024, pngFile: "page_0.png" }];
    const beforeProj = structuredClone(afterProj);
    beforeProj.textures.pages = [{ width: 2048, height: 2048, pngFile: "page_0.png" }];
    expect(() =>
      assertCheckpointTexturesCompatible(beforeProj, afterProj, undefined, { has: () => true }),
    ).toThrow(/CHECKPOINT_TEXTURE_MISMATCH/);
    expect(() =>
      assertCheckpointTexturesCompatible(afterProj, afterProj, undefined, { has: () => true }),
    ).not.toThrow();
  });
});

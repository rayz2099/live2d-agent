import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { evaluateProject } from "../../../packages/live2d-editor/src/core/eval";
import { createEmptyProject, type ArtMesh } from "../../../packages/live2d-editor/src/core/model";
import { deriveRenderRoot } from "../../../packages/live2d-editor/src/core/renderRoot";
import { viewportApi } from "../../../packages/live2d-editor/src/editor/viewport/Viewport";
import { assets } from "../../../packages/live2d-editor/src/store/assets";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { executeL2dRpc, READONLY_L2D_OPS } from "./commands";
import type { L2dCommandDeps } from "./types";

function makeDeps(projectId = "proj-batch3-test"): L2dCommandDeps {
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
  const p = createEmptyProject(1024, 1024);
  const mesh: ArtMesh = {
    id: "ArtMesh001",
    name: "测试图层",
    parent: null,
    blend: "NORMAL",
    alphaBlend: "OVER",
    maskedBy: [],
    invertMask: false,
    geometry: { positions: [0, 0, 100, 0, 100, 100], uvs: [0, 0, 1, 0, 1, 1], indices: [0, 1, 2] },
    offsets: null,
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
  p.meshes = [mesh];
  p.renderRoot.children = [{ kind: "mesh", id: "ArtMesh001" }];
  docStore.replaceProject(p);
}

describe("Batch 3A RPC (l2d_roundtrip_compare + 28 tool schema)", () => {
  beforeEach(() => {
    seedProject();
  });

  test("l2d_roundtrip_compare snapshot 只读且 Schema 覆盖 28 个工具", async () => {
    const deps = makeDeps();
    expect(READONLY_L2D_OPS.has("l2d_roundtrip_compare")).toBe(true);
    const revBefore = docStore.revision;
    const snap = (await executeL2dRpc("l2d_roundtrip_compare", {}, deps)).result as { ok: boolean; rigIr: { format: string } };
    expect(snap.ok).toBe(true);
    expect(snap.rigIr.format).toBe("psd2live-rig-ir");
    expect(docStore.revision).toBe(revBefore);

    // H1 回归：dispatcher 接受 Schema 公开的 verify action，三层动作契约一致。
    const verified = (await executeL2dRpc("l2d_roundtrip_compare", { action: "verify" }, deps)).result as { ok: boolean; rigIr: { format: string } };
    expect(verified.ok).toBe(true);
    expect(verified.rigIr.format).toBe("psd2live-rig-ir");
    const rtSchema = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_roundtrip_compare" }, deps)).result as {
      actions: Record<string, unknown>;
    };
    expect(Object.keys(rtSchema.actions).sort()).toEqual(["snapshot", "verify", "visual_diff"]);

    await expect(
      executeL2dRpc("l2d_roundtrip_compare", { action: "visual_diff" }, deps),
    ).rejects.toThrow(/roundtripRigIr/);
    await expect(
      executeL2dRpc("l2d_roundtrip_compare", { action: "nope" }, deps),
    ).rejects.toThrow(/不支持/);
    // M6 回归：visual_diff 数值与参数字典严格校验。
    const dummyRig = snap.rigIr;
    await expect(
      executeL2dRpc("l2d_roundtrip_compare", { action: "visual_diff", roundtripRigIr: dummyRig, width: Number.NaN }, deps),
    ).rejects.toThrow(/160\.\.1024/);
    await expect(
      executeL2dRpc("l2d_roundtrip_compare", { action: "visual_diff", roundtripRigIr: dummyRig, padding: -1 }, deps),
    ).rejects.toThrow(/>= 0/);
    await expect(
      executeL2dRpc("l2d_roundtrip_compare", { action: "visual_diff", roundtripRigIr: dummyRig, parameterValues: { X: Number.NaN } }, deps),
    ).rejects.toThrow(/有限数字/);

    const list = (await executeL2dRpc("l2d_tool_schema", {}, deps)).result as { tools: Array<{ tool: string }> };
    expect(list.tools.length).toBe(28);
    expect(list.tools.some((t) => t.tool === "l2d_roundtrip_compare")).toBe(true);
  });

  test("Batch 3B RPC: l2d_inspect performance 分级与 l2d_render_pose_grid trackingPreset 互斥校验", async () => {
    const deps = makeDeps();
    await expect(
      executeL2dRpc("l2d_inspect", { scope: "all", platform: "mobile" }, deps),
    ).rejects.toThrow(/scope="performance"/);
    await expect(
      executeL2dRpc("l2d_inspect", { scope: "performance", platform: "toaster" }, deps),
    ).rejects.toThrow(/platform 非法/);
    await expect(
      executeL2dRpc("l2d_inspect", { scope: "all", benchIterations: 10 }, deps),
    ).rejects.toThrow(/scope="performance"/);

    await expect(
      executeL2dRpc("l2d_inspect", { scope: "performance", fields: [] }, deps),
    ).rejects.toThrow(/非空字符串数组/);

    const perfOut = (
      await executeL2dRpc("l2d_inspect", { scope: "performance", platform: "mobile", benchIterations: 6, fields: ["platform", "score", "grade", "benchmark"] }, deps)
    ).result as { scope: string; platform: string; score: number; grade: string; benchmark: { iterations: number } };
    expect(perfOut.scope).toBe("performance");
    expect(perfOut.platform).toBe("mobile");
    expect(perfOut.benchmark.iterations).toBe(6);
    expect(perfOut.score).toBeGreaterThanOrEqual(0);

    // H2 回归：普通/stress 模式均在入口统一严格校验参数并拒绝跨模式无效字段。
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { showMesh: "yes" }, deps),
    ).rejects.toThrow(/boolean/);
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { tileSize: "320" }, deps),
    ).rejects.toThrow(/160\.\.640/);
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { poses: [{ ParamAngleX: "bad" }] }, deps),
    ).rejects.toThrow(/有限数字/);
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { includePhysics: true }, deps),
    ).rejects.toThrow(/trackingPreset/);
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { seed: 7 }, deps),
    ).rejects.toThrow(/stressMode/);
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { trackingPreset: "gaze_grid", xParam: "ParamAngleX" }, deps),
    ).rejects.toThrow(/xParam/);
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { trackingPreset: "gaze_grid", mapping: [{ parameter: "X", axis: "z" }] }, deps),
    ).rejects.toThrow(/axis/);
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { trackingPreset: "gaze_grid", stressMode: "random" }, deps),
    ).rejects.toThrow(/互斥/);
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { trackingPreset: "gaze_grid", poses: [{}] }, deps),
    ).rejects.toThrow(/互斥/);
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { trackingPreset: "bad_preset" }, deps),
    ).rejects.toThrow(/trackingPreset/);
    await expect(
      executeL2dRpc("l2d_render_pose_grid", { trackingPreset: "gaze_grid", includePhysics: "yes" }, deps),
    ).rejects.toThrow(/boolean/);

    const inspectSchema = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_inspect", action: "query" }, deps)).result as {
      defaults: Record<string, unknown>;
    };
    expect(inspectSchema.defaults.platform).toBe("web");
    expect(inspectSchema.defaults.benchIterations).toBe(20);

    const gridSchema = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_render_pose_grid", action: "capture" }, deps)).result as {
      allowedFields: Record<string, string>;
      defaults: Record<string, unknown>;
      mutuallyExclusive: string[][];
    };
    expect(gridSchema.allowedFields.trackingPreset).toBeDefined();
    expect(gridSchema.allowedFields.mapping).toBeDefined();
    expect(gridSchema.defaults.trackingPreset).toBe("gaze_grid");
    expect(gridSchema.defaults.includePhysics).toBe(true);
    expect(gridSchema.defaults.smoothingSec).toBe(0.12);
    expect(gridSchema.defaults.holdSec).toBe(0.6);
    expect(gridSchema.defaults.fps).toBe(30);
    expect(gridSchema.mutuallyExclusive.length).toBe(3);
  });

  test("l2d_part_ops move_child 与 set_group_mode 实时重派生 renderRoot", async () => {
    const deps = makeDeps();
    docStore.update("seed-order-meshes", (d) => {
      const base = d.meshes[0]!;
      d.meshes = [
        { ...base, id: "MeshBack", name: "后层", drawOrder: 159 },
        { ...base, id: "MeshMid", name: "中层", drawOrder: 168 },
        { ...base, id: "MeshFront", name: "前层", drawOrder: 221 },
      ];
      d.rootChildren = [
        { kind: "mesh", id: "MeshFront" },
        { kind: "mesh", id: "MeshMid" },
        { kind: "mesh", id: "MeshBack" },
      ];
      d.renderRoot.children = d.meshes.map((m) => ({ kind: "mesh", id: m.id }));
    });

    const created = (
      await executeL2dRpc("l2d_part_ops", { ops: [{ action: "create", name: "Bow" }] }, deps)
    ).result as { results: Array<{ id: string }> };
    const bowId = created.results[0]!.id;

    await executeL2dRpc(
      "l2d_part_ops",
      {
        ops: [
          { action: "update", id: bowId, drawOrder: 159 },
          { action: "move_child", id: bowId, childKind: "mesh", childId: "MeshBack" },
          { action: "move_child", id: bowId, childKind: "mesh", childId: "MeshFront" },
        ],
      },
      deps,
    );
    // PASS_THROUGH：MeshFront(221) 穿透到父组，在 MeshMid(168) 之后绘制。
    expect(evaluateProject(docStore.get()).orderedMeshes.map((m) => m.id)).toEqual([
      "MeshBack",
      "MeshMid",
      "MeshFront",
    ]);

    // GROUPED：部件成为 drawOrder=159 的分组边界，MeshFront(221) 被拉到 MeshMid(168) 之前。
    await executeL2dRpc(
      "l2d_part_ops",
      { ops: [{ action: "set_group_mode", id: bowId, groupMode: "GROUPED" }] },
      deps,
    );
    expect(evaluateProject(docStore.get()).orderedMeshes.map((m) => m.id)).toEqual([
      "MeshBack",
      "MeshFront",
      "MeshMid",
    ]);

    // ISOLATED：保留分组边界并输出 openGroup/closeGroup 命令。
    await executeL2dRpc(
      "l2d_part_ops",
      { ops: [{ action: "set_group_mode", id: bowId, groupMode: "ISOLATED" }] },
      deps,
    );
    const isoScene = evaluateProject(docStore.get());
    expect(isoScene.renderCommands.some((c) => c.kind === "openGroup" && c.partId === bowId)).toBe(true);
    expect(isoScene.renderCommands.some((c) => c.kind === "closeGroup" && c.partId === bowId)).toBe(true);

    // 切回 PASS_THROUGH：再次穿透恢复交错顺序，且无 openGroup/closeGroup。
    await executeL2dRpc(
      "l2d_part_ops",
      { ops: [{ action: "set_group_mode", id: bowId, groupMode: "PASS_THROUGH" }] },
      deps,
    );
    const ptScene = evaluateProject(docStore.get());
    expect(ptScene.orderedMeshes.map((m) => m.id)).toEqual(["MeshBack", "MeshMid", "MeshFront"]);
    expect(ptScene.renderCommands.some((c) => c.kind === "openGroup")).toBe(false);

    // H2 回归：move_child 禁止形成自环或祖先移入后代环，且拒绝无效 childKind/不存在 childId。
    const childPart = (
      await executeL2dRpc("l2d_part_ops", { ops: [{ action: "create", name: "SubBow", parentPartId: bowId }] }, deps)
    ).result as { results: Array<{ id: string }> };
    const subId = childPart.results[0]!.id;
    const beforeRoots = structuredClone(docStore.get().rootChildren);
    const beforeRender = structuredClone(docStore.get().renderRoot);

    await expect(
      executeL2dRpc("l2d_part_ops", { ops: [{ action: "move_child", id: bowId, childKind: "part", childId: bowId }] }, deps),
    ).rejects.toThrow(/部件环/);
    await expect(
      executeL2dRpc("l2d_part_ops", { ops: [{ action: "move_child", id: subId, childKind: "part", childId: bowId }] }, deps),
    ).rejects.toThrow(/部件环/);
    await expect(
      executeL2dRpc("l2d_part_ops", { ops: [{ action: "move_child", id: bowId, childKind: "mesh", childId: "NoSuchMesh" }] }, deps),
    ).rejects.toThrow(/未找到子网格/);
    await expect(
      executeL2dRpc("l2d_part_ops", { ops: [{ action: "move_child", id: bowId, childKind: "part", childId: "NoSuchPart" }] }, deps),
    ).rejects.toThrow(/未找到子部件/);
    await expect(
      executeL2dRpc("l2d_part_ops", { ops: [{ action: "move_child", id: bowId, childKind: "bone", childId: "MeshMid" }] }, deps),
    ).rejects.toThrow(/childKind/);
    expect(docStore.get().rootChildren).toEqual(beforeRoots);
    expect(docStore.get().renderRoot).toEqual(beforeRender);
  });

  test("M3 回归：l2d_sync_psd createMeshesForNew 重新派生 renderRoot，同序新层与组织树一致", async () => {
    const deps = makeDeps();
    docStore.update("seed-sync-tie", (d) => {
      const base = d.meshes[0]!;
      d.textures.uvsAddressPages = false;
      d.meshes = [
        { ...base, id: "OldTop", name: "旧上层", drawOrder: 500 },
        { ...base, id: "OldBottom", name: "旧下层", drawOrder: 500 },
      ];
      d.rootChildren = [
        { kind: "mesh", id: "OldTop" },
        { kind: "mesh", id: "OldBottom" },
      ];
      d.renderRoot = deriveRenderRoot(d);
    });

    const fakeAsset = {
      key: "new-asset",
      url: "/images/new-asset",
      version: 1,
      width: 64,
      height: 64,
      bitmap: { width: 64, height: 64 } as unknown as ImageBitmap,
    };
    const loadSpy = spyOn(assets, "loadUrl").mockResolvedValue(fakeAsset);
    const setSpy = spyOn(assets, "set").mockReturnValue(fakeAsset);
    const frameSpy = spyOn(viewportApi, "frame").mockImplementation(() => {});
    try {
      await executeL2dRpc(
        "l2d_sync_psd",
        {
          createMeshesForNew: true,
          manifest: {
            revision: "rev-m3",
            layers: [
              {
                assetId: "new-asset",
                lyid: 901,
                name: "新增图层",
                width: 64,
                height: 64,
                left: 0,
                top: 0,
                visible: true,
                opacity: 1,
                blendMode: "normal",
                imageUrl: "/images/new-asset",
              },
            ],
          },
        },
        deps,
      );
      const after = docStore.get();
      const rederived = deriveRenderRoot(after);
      expect(after.renderRoot).toEqual(rederived);
      // rootChildren 面板序为 [OldTop, OldBottom, ArtMesh_901]，同 drawOrder=500 时渲染序应为逆序。
      expect(evaluateProject(after).orderedMeshes.map((m) => m.id)).toEqual([
        "ArtMesh_901",
        "OldBottom",
        "OldTop",
      ]);
    } finally {
      loadSpy.mockRestore();
      setSpy.mockRestore();
      frameSpy.mockRestore();
    }
  });

  test("回归：空工程（uvsAddressPages=true 且 pages=[]，assets 已有 lyid）执行 l2d_sync_psd 可初始化网格与画布", async () => {
    const deps = makeDeps();
    docStore.replaceProject(createEmptyProject(2048, 2048), "seed-empty-png");
    docStore.update("seed-empty-asset", (d) => {
      d.textures.uvsAddressPages = true;
      d.textures.pages = [];
      d.assets = [
        { assetId: "lyid_1_abc", filename: "lyid_1_abc.png", lyid: 1, width: 3000, height: 4000, left: 0, top: 180 },
      ];
    });

    const fakeAsset = {
      key: "lyid_1_abc",
      url: "/images/lyid_1_abc",
      version: 1,
      width: 3000,
      height: 4000,
      bitmap: { width: 3000, height: 4000 } as unknown as ImageBitmap,
    };
    const loadSpy = spyOn(assets, "loadUrl").mockResolvedValue(fakeAsset);
    const setSpy = spyOn(assets, "set").mockReturnValue(fakeAsset);
    const frameSpy = spyOn(viewportApi, "frame").mockImplementation(() => {});
    try {
      await executeL2dRpc(
        "l2d_sync_psd",
        {
          createMeshesForNew: true,
          manifest: {
            revision: "rev-0001",
            canvas: { width: 3000, height: 4000 },
            layers: [
              {
                assetId: "lyid_1_abc",
                lyid: 1,
                name: "小月",
                width: 2979,
                height: 3820,
                left: 0,
                top: 180,
                visible: true,
                opacity: 1,
                blendMode: "normal",
                imageUrl: "/images/lyid_1_abc",
              },
            ],
          },
        },
        deps,
      );
      const after = docStore.get();
      expect(after.canvas.width).toBe(3000);
      expect(after.canvas.height).toBe(4000);
      expect(after.textures.uvsAddressPages).toBe(false);
      expect(after.meshes.map((m) => m.id)).toEqual(["ArtMesh_1"]);
      expect(after.rootChildren).toEqual([{ kind: "mesh", id: "ArtMesh_1" }]);
      expect(after.renderRoot).toEqual(deriveRenderRoot(after));
    } finally {
      loadSpy.mockRestore();
      setSpy.mockRestore();
      frameSpy.mockRestore();
    }
  });

  test("回归：散图 l2d_sync_psd 多层逆序挂载并按 groupPath 自动创建 PASS_THROUGH Part", async () => {
    const deps = makeDeps();
    docStore.replaceProject(createEmptyProject(512, 512), "seed-empty-grouped");
    const fakeAsset = {
      key: "a",
      url: "/images/a",
      version: 1,
      width: 64,
      height: 64,
      bitmap: { width: 64, height: 64 } as unknown as ImageBitmap,
    };
    const loadSpy = spyOn(assets, "loadUrl").mockResolvedValue(fakeAsset);
    const setSpy = spyOn(assets, "set").mockReturnValue(fakeAsset);
    const frameSpy = spyOn(viewportApi, "frame").mockImplementation(() => {});
    try {
      await executeL2dRpc(
        "l2d_sync_psd",
        {
          createMeshesForNew: true,
          manifest: {
            revision: "rev-0005",
            canvas: { width: 512, height: 512 },
            layers: [
              { assetId: "l1", lyid: 1, name: "WingL", groupPath: ["Wings"], width: 64, height: 64, left: 0, top: 0, visible: true, opacity: 1, blendMode: "normal", imageUrl: "/images/l1" },
              { assetId: "l2", lyid: 2, name: "WingR", groupPath: ["Wings"], width: 64, height: 64, left: 100, top: 0, visible: true, opacity: 1, blendMode: "normal", imageUrl: "/images/l2" },
              { assetId: "l3", lyid: 3, name: "MainBody", width: 120, height: 200, left: 50, top: 10, visible: true, opacity: 1, blendMode: "normal", imageUrl: "/images/l3" },
            ],
          },
        },
        deps,
      );
      const after = docStore.get();
      expect(after.parts.length).toBe(1);
      expect(after.parts[0]!.name).toBe("Wings");
      // 面板序上层在前：MainBody 在 Wings 之前，Wings 内 WingR 在 WingL 之前
      expect(after.rootChildren[0]).toEqual({ kind: "mesh", id: "ArtMesh_3" });
      expect(after.rootChildren[1]).toEqual({ kind: "part", id: after.parts[0]!.id });
      expect(after.parts[0]!.children.map((c) => c.id)).toEqual(["ArtMesh_2", "ArtMesh_1"]);
      const m3 = after.meshes.find((m) => m.id === "ArtMesh_3")!;
      const m2 = after.meshes.find((m) => m.id === "ArtMesh_2")!;
      const m1 = after.meshes.find((m) => m.id === "ArtMesh_1")!;
      expect(m3.drawOrder).toBeGreaterThan(m2.drawOrder);
      expect(m2.drawOrder).toBeGreaterThan(m1.drawOrder);
      expect(evaluateProject(after).orderedMeshes.map((m) => m.id)).toEqual(["ArtMesh_1", "ArtMesh_2", "ArtMesh_3"]);
    } finally {
      loadSpy.mockRestore();
      setSpy.mockRestore();
      frameSpy.mockRestore();
    }
  });

  test("4K 合图页解析剥离 images/ 前缀且 l2d_sync_psd 自动走热刷", async () => {
    const { resolveAtlasPageLoadSpecs } = await import("./commands/sync-ops");
    const proj = createEmptyProject(512, 512);
    proj.textures.uvsAddressPages = true;
    proj.textures.pages = [
      { width: 4096, height: 4096, pngFile: "images/ml-page-0.png" },
      { width: 2048, height: 4096, pngFile: "images/ml-page-1.png" },
    ];
    const specs = resolveAtlasPageLoadSpecs(proj);
    expect(specs.length).toBe(2);
    expect(specs[0]?.filename).toBe("ml-page-0.png");
    expect(specs[0]?.pageKey).toBe("page-0");
    expect(specs[1]?.filename).toBe("ml-page-1.png");

    let hotRefreshed = false;
    docStore.replaceProject(proj, "seed-atlas");
    const deps = {
      ...makeDeps(),
      hotRefreshAtlases: async () => {
        hotRefreshed = true;
        return {
          ok: true as const,
          revision: "rev-0009",
          updatedPageIndices: [0],
          matchedMeshes: [],
          unmatchedMeshes: [],
          ambiguousMeshes: [],
          skippedMeshes: [],
          assetMap: {},
          imagesBaseUrl: "/images",
        };
      },
    };
    const out = await executeL2dRpc("l2d_sync_psd", {}, deps);
    expect(hotRefreshed).toBe(true);
    expect((out.result as { mode?: string }).mode).toBe("atlas_hot_refresh");
  });

  test("回归：单源 hydrateRigIrPayload 回填 project.assets，随后擦边缩框精确重投影 UV 不拉伸", async () => {
    const { hydrateRigIrPayload } = await import("./commands/sync-ops");
    const { reconcileSourceLayers } = await import("../../../packages/live2d-editor/src/core/psdSync");
    const { projectToRigIr } = await import("../../../packages/live2d-editor/src/core/rigIr");

    const proj = createEmptyProject(256, 256);
    proj.textures.uvsAddressPages = false;
    proj.textures.pages = [];
    proj.meshes.push({
      id: "ArtMesh1",
      name: "TestBox",
      parent: null,
      blend: "NORMAL",
      alphaBlend: "OVER",
      maskedBy: [],
      invertMask: false,
      geometry: {
        positions: [0, 0, 256, 0, 256, 256, 0, 256],
        uvs: [0, 0, 1, 0, 1, 1, 0, 1],
        indices: [0, 1, 2, 0, 2, 3],
      },
      offsets: null,
      channels: {},
      drawOrder: 500,
      opacity: 1,
      multiply: { red: 1, green: 1, blue: 1 },
      screen: { red: 0, green: 0, blue: 0 },
      culling: false,
      visible: true,
      selectable: true,
      textureSource: null,
      page: -1,
      tile: "lyid_1_aaaaaaaa",
      shapes: [],
      userData: "psdLyid:1",
    });
    const rigIr = projectToRigIr(proj);
    // 模拟空会话首次水合单源 RigIR（docStore.get().assets 为空）
    docStore.replaceProject(createEmptyProject(256, 256), "seed-empty");
    const fakeAsset = {
      key: "lyid_1_aaaaaaaa",
      url: "/api/sessions/s1/psd-doc/blobs/" + "a".repeat(64) + ".png",
      width: 256,
      height: 256,
      version: 1,
      bitmap: { width: 256, height: 256 } as unknown as ImageBitmap,
    };
    const loadSpy = spyOn(assets, "loadUrl").mockResolvedValue(fakeAsset);
    const frameSpy = spyOn(viewportApi, "frame").mockImplementation(() => {});
    try {
      let savedMap: Record<string, unknown> = {};
      await hydrateRigIrPayload(
        rigIr,
        "/images",
        [],
        { setAssetMap: (next) => { savedMap = next; } },
        "hydrate-single-source",
        {
          lyid_1_aaaaaaaa: {
            assetId: "lyid_1_aaaaaaaa",
            filename: "lyid_1_aaaaaaaa.png",
            lyid: 1,
            blobHash: "a".repeat(64),
            imageUrl: fakeAsset.url,
            width: 256,
            height: 256,
            left: 0,
            top: 0,
          },
        },
      );
      expect(Object.keys(savedMap)).toEqual(["lyid_1_aaaaaaaa"]);
      const hydrated = docStore.get();
      expect(hydrated.assets.length).toBe(1);
      expect(hydrated.assets[0]?.left).toBe(0);
      expect(hydrated.assets[0]?.width).toBe(256);

      // 擦除左半 x=[0..120]，新 blob bbox 收缩为 [120..256]（width=136）
      const rec = reconcileSourceLayers(hydrated, {
        revision: "rev-0002",
        canvas: { width: 256, height: 256 },
        layers: [{
          lyid: 1,
          name: "TestBox",
          blobHash: "b".repeat(64),
          left: 120,
          top: 0,
          width: 136,
          height: 256,
          opacity: 1,
          visible: true,
          orderIndex: 0,
        }],
      });
      const uvs = rec.project.meshes[0]!.geometry!.uvs;
      expect(uvs[0]!).toBeCloseTo(-120 / 136, 6);
      expect(uvs[2]!).toBeCloseTo(1, 6);
    } finally {
      loadSpy.mockRestore();
      frameSpy.mockRestore();
    }
  });
});

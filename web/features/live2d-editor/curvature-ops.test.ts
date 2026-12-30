import { describe, expect, test } from "bun:test";
import { createEmptyProject, RGB_BLACK, RGB_WHITE } from "../../../packages/live2d-editor/src/core/model";
import { buildIdentityLattice } from "../../../packages/live2d-editor/src/store/actions/deformer";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { execDeformerOps, execMeshOps } from "./commands/rig-ops";
import { execCurveOps, execAnalyzeMotion, execWeightOps } from "./commands/motion-analysis-ops";
import { execInspect } from "./commands/read-ops";
import { execParameterOps } from "./commands/param-ops";
import { execRenderVideo } from "./commands/render-ops";
import { renderLive2dClipToMp4 } from "./render-capture";
import { VideoRenderJobManager, videoJobManager } from "./video-jobs";
import type { L2dCommandDeps } from "./types";

function makeDeps(): L2dCommandDeps {
  return {
    projectId: "proj-curv",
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
  };
}

function seedProject() {
  const p = createEmptyProject(800, 800);
  p.parameters.push(
    { id: "ParamVeil", name: "头纱风", min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] },
    { id: "ParamAngleX", name: "头转", min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] },
  );
  const pos: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  for (let r = 0; r <= 6; r++) {
    for (let c = 0; c <= 2; c++) {
      pos.push(300 + c * 60, 100 + r * 60);
      uvs.push(c / 2, r / 6);
    }
  }
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 2; c++) {
      const a = r * 3 + c;
      idx.push(a, a + 1, a + 3, a + 1, a + 4, a + 3);
    }
  }
  p.meshes.push({
    id: "MeshVeil",
    name: "后头纱",
    parent: "WarpVeil",
    blend: "NORMAL",
    alphaBlend: "OVER",
    maskedBy: [],
    invertMask: false,
    geometry: { positions: pos, uvs, indices: idx },
    offsets: null,
    channels: {},
    drawOrder: 500,
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    culling: false,
    visible: true,
    selectable: true,
    textureSource: null,
    page: 0,
    tile: null,
    shapes: [],
    userData: "",
  });
  p.deformers.push({
    kind: "warp",
    id: "WarpVeil",
    name: "头纱 Warp",
    parent: null,
    part: null,
    channels: {},
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: true,
    visible: true,
    enabled: true,
    rows: 2,
    columns: 2,
    bilinear: true,
    lattice: {
      axes: [{ parameter: "ParamVeil", keys: [-1, 0, 1] }],
      cells: [
        { coordinate: [0], form: { points: buildIdentityLattice(2, 2, 280, 90, 160, 380) } },
        { coordinate: [1], form: { points: buildIdentityLattice(2, 2, 280, 90, 160, 380) } },
        { coordinate: [2], form: { points: buildIdentityLattice(2, 2, 280, 90, 160, 380) } },
      ],
    },
    shapes: [],
  });
  docStore.replaceProject(p, "seed");
}

describe("AI 工具防呆校验与束内曲率 RPC", () => {
  test("set_lattice 严格拦截参数值坐标、嵌套 {x,y}、稀疏 cell 与错误长度", () => {
    seedProject();
    const deps = makeDeps();
    const goodPts = buildIdentityLattice(2, 2, 280, 90, 160, 380);

    // 1) 参数值而非 0-based 整数索引
    expect(() =>
      execDeformerOps({ ops: [{ action: "set_lattice", id: "WarpVeil", lattice: { axes: [{ parameter: "ParamVeil", keys: [-1, 0, 1] }], cells: [{ coordinate: [-1], form: { points: goodPts } }, { coordinate: [0], form: { points: goodPts } }, { coordinate: [1], form: { points: goodPts } }] } }] }, deps),
    ).toThrow(/严禁直接填参数值/);

    // 2) 嵌套 [{x,y}] 对象数组
    expect(() =>
      execDeformerOps({ ops: [{ action: "set_lattice", id: "WarpVeil", lattice: { axes: [], cells: [{ coordinate: [], form: { points: [{ x: 0, y: 0 }] } }] } }] }, deps),
    ).toThrow(/对象\/嵌套数组|长度/);

    // 3) 稀疏 cells
    expect(() =>
      execDeformerOps({ ops: [{ action: "set_lattice", id: "WarpVeil", lattice: { axes: [{ parameter: "ParamVeil", keys: [-1, 0, 1] }], cells: [{ coordinate: [1], form: { points: goodPts } }] } }] }, deps),
    ).toThrow(/笛卡尔积/);

    // 4) 长度不足（rows*cols*2 少加 1）
    expect(() =>
      execDeformerOps({ ops: [{ action: "set_lattice", id: "WarpVeil", points: [0, 0, 1, 1] }] }, deps),
    ).toThrow(/长度必须为 18/);
  });

  test("l2d_inspect(targets) 默认 compact 省点阵，includeGeometry=true 返回完整 lattice/worldBounds", () => {
    seedProject();
    const compact = execInspect({ scope: "all", targets: ["WarpVeil", "MeshVeil"] }, makeDeps()).result as {
      deformers: Array<{ id: string; cellCount: number; lattice?: unknown }>;
      meshes: Array<{ id: string; motionRole: string; worldSpan: number; suggestedRootPin: { x: number; y: number; radius: number } }>;
    };
    expect(compact.deformers.length).toBe(1);
    expect(compact.deformers[0]!.cellCount).toBe(3);
    expect(compact.deformers[0]!.lattice).toBeUndefined();
    expect(compact.meshes.length).toBe(1);
    expect(compact.meshes[0]!.motionRole).toBe("flexible");
    expect(compact.meshes[0]!.worldSpan).toBeGreaterThan(100);
    expect(compact.meshes[0]!.suggestedRootPin.radius).toBeGreaterThan(10);

    const full = execInspect({ scope: "deformers", target: "WarpVeil", includeGeometry: true }, makeDeps()).result as {
      deformers: Array<{ worldBounds: unknown; lattice: { cells: unknown[] } }>;
    };
    expect(full.deformers.length).toBe(1);
    expect(full.deformers[0]!.worldBounds).toBeTruthy();
    expect(full.deformers[0]!.lattice.cells.length).toBe(3);
  });

  test("add_keyform 拒绝未知参数或空目标，杜绝静默假成功", () => {
    seedProject();
    expect(() =>
      execParameterOps({ ops: [{ action: "add_keyform", parameter: "ParamVeil" }] }, makeDeps()),
    ).toThrow(/未指定任何目标对象/);
    expect(() =>
      execParameterOps({ ops: [{ action: "add_keyform", parameter: "NoSuchParam", deformerIds: ["WarpVeil"] }] }, makeDeps()),
    ).toThrow(/不存在/);
  });

  test("bend_spine / apply_sway / sculpt_soft / deform_path_* / set_blendshape 全链路可用", () => {
    seedProject();
    const deps = makeDeps();

    const bendRes = execDeformerOps({
      ops: [{ action: "bend_spine", id: "WarpVeil", targetParams: { ParamVeil: 1 }, midArcPx: 35, tipShiftPx: 50, tipCounterBendPx: -20, curlUnroll: 0.2, parallel: 0.7 }],
    }, deps).result as { results: Array<{ diagnostics: { flippedTriangles: number }; afterNonRigidPct: number }> };
    expect(bendRes.results[0]!.diagnostics.flippedTriangles).toBe(0);
    expect(bendRes.results[0]!.afterNonRigidPct).toBeGreaterThan(0);

    // 未绑定参数轴严禁静默覆盖 Rest，必须显式报错
    expect(() =>
      execDeformerOps({
        ops: [{ action: "bend_spine", id: "WarpVeil", targetParams: { ParamUnbound: 1 }, midArcPx: 20 }],
      }, deps),
    ).toThrow(/不存在的参数|未绑定参数轴/);

    // 批量 ops 失败整批 savepoint 回滚
    const beforeCount = docStore.get().deformers.length;
    expect(() =>
      execDeformerOps({
        ops: [
          { action: "create_warp", name: "TmpRollbackWarp", childMeshIds: [] },
          { action: "bend_spine", id: "NoSuchWarp", midArcPx: 10 },
        ],
      }, deps),
    ).toThrow();
    expect(docStore.get().deformers.length).toBe(beforeCount);

    // NaN / 非数组 pins / 非法 falloff / 非法 channel 必须显式报错
    expect(() =>
      execMeshOps({
        ops: [{ action: "sculpt_soft", id: "MeshVeil", handles: [{ from: [360, 260], to: [NaN, 260], radius: 80 }] }],
      }, deps),
    ).toThrow(/有限数字/);
    expect(() =>
      execMeshOps({
        ops: [{ action: "sculpt_soft", id: "MeshVeil", handles: [{ from: [360, 260], to: [390, 260], radius: 80 }], pins: "bad" }],
      }, deps),
    ).toThrow(/pins/);
    expect(() =>
      execMeshOps({
        ops: [{ action: "set_channel_keyforms", id: "MeshVeil", channel: "OPACITY", grid: { axes: [{ parameter: "ParamVeil", keys: [0, 1] }], cells: [] } }],
      }, deps),
    ).toThrow(/笛卡尔积/);

    const swayRes = execMeshOps({
      ops: [{ action: "apply_sway", id: "MeshVeil", segments: 3, material: "veil", createPhysics: true }],
    }, deps).result as { results: Array<{ parameterIds: string[]; physicsGroupId: string }> };
    expect(swayRes.results[0]!.parameterIds.length).toBe(3);
    expect(swayRes.results[0]!.physicsGroupId).toBeTruthy();

    execMeshOps({
      ops: [{ action: "sculpt_soft", id: "MeshVeil", handles: [{ from: [360, 260], to: [400, 260], radius: 120 }], pins: [{ x: 360, y: 100, radius: 70 }], blendShapeParam: "ParamVeilFine", blendShapeKey: 1 }],
    }, deps);
    expect(docStore.get().meshes[0]!.shapes.some((s) => s.parameter === "ParamVeilFine")).toBe(true);

    const dpRes = execMeshOps({
      ops: [{ action: "deform_path_create", id: "MeshVeil", pathId: "VeilPath1", worldPoints: [[360, 120], [360, 260], [360, 440]] }],
    }, deps).result as { results: Array<{ path: { id: string } }> };
    expect(dpRes.results[0]!.path.id).toBe("VeilPath1");

    const bendDp = execMeshOps({
      ops: [{ action: "deform_path_bend", pathId: "VeilPath1", targetWorldPoints: [[360, 120], [415, 260], [385, 440]] }],
    }, deps).result as { results: Array<{ diagnostics: { flippedTriangles: number } }> };
    expect(bendDp.results[0]!.diagnostics.flippedTriangles).toBe(0);

    execMeshOps({ ops: [{ action: "deform_path_delete", pathId: "VeilPath1" }] }, deps);
    expect(docStore.get().authoring.paths.length).toBe(0);
  });

  test("dryRun 零污染、未知字段拦截、apply_sway 复用参数、sculpt_soft 拒静默改静态与新 RPC", () => {
    seedProject();
    const deps = makeDeps();
    const beforeRev = docStore.revision;

    // dryRun 不污染 docStore 且返回预计新建参数
    const dryRes = execMeshOps({
      ops: [{ action: "apply_sway", id: "MeshVeil", segments: 2, parameterIds: ["ParamVeilA", "ParamVeilB"], dryRun: true }],
    }, deps).result as { results: Array<{ dryRun: boolean; willCreateParameters: string[] }> };
    expect(dryRes.results[0]!.dryRun).toBe(true);
    expect(dryRes.results[0]!.willCreateParameters).toEqual(["ParamVeilA", "ParamVeilB"]);
    expect(docStore.revision).toBe(beforeRev);
    expect(docStore.get().parameters.some((p) => p.id === "ParamVeilA")).toBe(false);

    // 未知字段直接报错
    expect(() =>
      execDeformerOps({ ops: [{ action: "bend_spine", id: "WarpVeil", unknownFlag: 1 }] }, deps),
    ).toThrow(/未知字段/);

    // sculpt_soft 默认拒绝静默改静态几何，editStatic=true 显式放行
    expect(() =>
      execMeshOps({ ops: [{ action: "sculpt_soft", id: "MeshVeil", handles: [{ from: [360, 260], to: [390, 260], radius: 100 }] }] }, deps),
    ).toThrow(/静默修改静态几何/);
    execMeshOps({
      ops: [{ action: "sculpt_soft", id: "MeshVeil", handles: [{ from: [360, 260], to: [390, 260], radius: 100 }], editStatic: true }],
    }, deps);

    // apply_sway 复用既有参数
    execParameterOps({ ops: [{ action: "create", id: "ParamReuse1", name: "复用1", min: -1, max: 1, default: 0, blend: true }] }, deps);
    const swayReuse = execMeshOps({
      ops: [{ action: "apply_sway", id: "MeshVeil", parameterIds: ["ParamReuse1"], createPhysics: false }],
    }, deps).result as { results: Array<{ parameterIds: string[] }> };
    expect(swayReuse.results[0]!.parameterIds).toEqual(["ParamReuse1"]);

    // l2d_weight_ops dryRun 与真实创建/列表 + auto_centerline + deform_path_shape
    const wRev = docStore.revision;
    const wDry = execWeightOps({
      ops: [{ action: "create_weight_map", mesh: "MeshVeil", name: "TipDry", mode: "geodesic", seeds: [[360, 440]], radius: 220, dryRun: true }],
    }, deps).result as { results: Array<{ dryRun: boolean; nonZeroCount: number }> };
    expect(wDry.results[0]!.dryRun).toBe(true);
    expect(wDry.results[0]!.nonZeroCount).toBeGreaterThan(0);
    expect(docStore.revision).toBe(wRev);

    execWeightOps({
      ops: [{ action: "create_weight_map", mesh: "MeshVeil", name: "TipReal", mode: "geodesic", seeds: [[360, 440]], radius: 220 }],
    }, deps);
    const wList = execWeightOps({ ops: [{ action: "list_weight_maps", mesh: "MeshVeil" }] }, deps).result as {
      results: Array<{ groups: Array<{ name: string }> }>;
    };
    expect(wList.results[0]!.groups.some((g) => g.name === "TipReal")).toBe(true);

    const auto = execMeshOps({
      ops: [{ action: "deform_path_create", id: "MeshVeil", pathId: "AutoVeilPath", source: "auto_centerline", controlPointCount: 5 }],
    }, deps).result as { results: Array<{ worldPoints: unknown[] }> };
    expect(auto.results[0]!.worldPoints).toHaveLength(5);

    const shaped = execMeshOps({
      ops: [{
        action: "deform_path_shape",
        pathId: "AutoVeilPath",
        controls: [{ t: 0, normalOffset: 0 }, { t: 0.5, normalOffset: 30 }, { t: 1, normalOffset: -18 }],
        blendShapeParam: "ParamVeilProfile",
        weightMapName: "TipReal",
      }],
    }, deps).result as { results: Array<{ diagnostics: { flippedTriangles: number } }> };
    expect(shaped.results[0]!.diagnostics.flippedTriangles).toBe(0);

    // l2d_curve_ops & l2d_analyze_motion
    docStore.update("添加测试片段", (draft) => {
      draft.clips.push({
        id: "ClipCheck",
        name: "检查",
        group: "",
        file: "",
        duration: 2,
        fps: 30,
        loop: true,
        fadeIn: null,
        fadeOut: null,
        events: [],
        curves: [{ parameter: "ParamVeilProfile", fadeIn: null, fadeOut: null, startTime: 0, startValue: 0, segments: [{ kind: "linear", time: 1, value: 1 }, { kind: "linear", time: 2, value: 0 }] }],
        targetCurves: [],
      });
    });
    const motionRes = execAnalyzeMotion({ clip: "ClipCheck", fps: 20, includePhysics: false }, deps).result as {
      ok: boolean;
      frameCount: number;
    };
    expect(motionRes.ok).toBe(true);
    expect(motionRes.frameCount).toBeGreaterThan(10);

    const curveRes = execCurveOps({
      ops: [
        { action: "inspect", clip: "ClipCheck", parameterId: "ParamVeilProfile" },
        { action: "check_loop", clip: "ClipCheck" },
        { action: "smooth_curve", clip: "ClipCheck", parameterId: "ParamVeilProfile", dryRun: true },
      ],
    }, deps).result as { results: Array<{ action: string; dryRun?: boolean }> };
    expect(curveRes.results).toHaveLength(3);
    expect(curveRes.results[2]!.dryRun).toBe(true);

    // 非布尔 dryRun（如 "true"）与未知 surface mode 必须抛错，严禁静默落库
    const revBeforeBad = docStore.revision;
    expect(() =>
      execWeightOps({ ops: [{ action: "create_weight_map", mesh: "MeshVeil", name: "BadDry", mode: "geodesic", seeds: [[360, 440]], dryRun: "true" }] }, deps),
    ).toThrow(/dryRun 必须是 boolean/);
    expect(() =>
      execCurveOps({ ops: [{ action: "smooth_curve", clip: "ClipCheck", parameterId: "ParamVeilProfile", dryRun: "true" }] }, deps),
    ).toThrow(/dryRun 必须是 boolean/);
    expect(() =>
      execDeformerOps({ ops: [{ action: "bend_spine", id: "WarpVeil", midArcPx: 10, dryRun: 1 }] }, deps),
    ).toThrow(/dryRun 必须是 boolean/);
    expect(() =>
      execWeightOps({ ops: [{ action: "shape_transfer", source: "MeshVeil", target: "MeshVeil", mode: "invalid_mode" }] }, deps),
    ).toThrow(/不支持/);
    expect(() =>
      execWeightOps({ ops: [{ action: "shape_transfer", source: "MeshVeil", target: "MeshVeil", strength: 1.5 }] }, deps),
    ).toThrow(/strength/);
    expect(() =>
      execWeightOps({ ops: [{ action: "shape_transfer", source: "MeshVeil", target: "MeshVeil", maxAttachDistance: 0 }] }, deps),
    ).toThrow(/maxAttachDistance/);
    expect(() =>
      execWeightOps({ ops: [{ action: "shape_transfer", source: "MeshVeil", target: "MeshVeil", maxShiftPx: -5 }] }, deps),
    ).toThrow(/maxShiftPx/);
    expect(() =>
      execCurveOps({ ops: [{ action: "smooth_curve", clip: "ClipCheck", parameterId: "ParamVeilProfile", clampToParameterRange: "yes" }] }, deps),
    ).toThrow(/clampToParameterRange 必须是 boolean/);
    expect(() =>
      execCurveOps({ ops: [{ action: "smooth_curve", clip: "ClipCheck", parameterId: "ParamVeilProfile", preventOvershoot: 0 }] }, deps),
    ).toThrow(/preventOvershoot 必须是 boolean/);
    expect(() =>
      execCurveOps({ ops: [{ action: "smooth_curve", clip: "ClipCheck", parameterId: "ParamVeilProfile", continuity: "C9" }] }, deps),
    ).toThrow(/continuity/);
    const monoRes = execCurveOps({
      ops: [{ action: "smooth_curve", clip: "ClipCheck", parameterId: "ParamVeilProfile", continuity: "monotone", dryRun: true }],
    }, deps).result as { results: Array<{ minValue: number; maxValue: number; outOfRangeCount: number }> };
    expect(monoRes.results[0]!.outOfRangeCount).toBe(0);
    expect(monoRes.results[0]!.minValue).toBeGreaterThanOrEqual(0);
    expect(monoRes.results[0]!.maxValue).toBeLessThanOrEqual(1);
    expect(() =>
      execCurveOps({
        ops: [{ action: "smooth_curve", clip: "ClipCheck", parameterId: "ParamVeilProfile", continuity: "C2", preventOvershoot: true }],
      }, deps),
    ).toThrow(/互斥/);
    const c2Res = execCurveOps({
      ops: [{ action: "smooth_curve", clip: "ClipCheck", parameterId: "ParamVeilProfile", continuity: "C2", dryRun: true }],
    }, deps).result as { results: Array<{ effectiveContinuity: string }> };
    expect(["C1", "C2"]).toContain(c2Res.results[0]!.effectiveContinuity);
    expect(docStore.revision).toBe(revBeforeBad);
  });

  test("renderLive2dClipToMp4 拒绝 startTime>=endTime、非法时长及非循环片段越界", async () => {
    seedProject();
    docStore.update("添加非循环测试片段", (draft) => {
      draft.clips.push({
        id: "ClipNonLoop",
        name: "单次",
        group: "",
        file: "",
        duration: 2,
        fps: 30,
        loop: false,
        fadeIn: null,
        fadeOut: null,
        events: [],
        curves: [],
        targetCurves: [],
      });
    });
    await expect(renderLive2dClipToMp4("proj-curv", { clipId: "ClipNonLoop", startTime: 1, endTime: 1 })).rejects.toThrow(/endTime/);
    await expect(renderLive2dClipToMp4("proj-curv", { clipId: "ClipNonLoop", startTime: 1.5, endTime: 1 })).rejects.toThrow(/endTime/);
    await expect(renderLive2dClipToMp4("proj-curv", { clipId: "ClipNonLoop", startTime: 0, endTime: 3 })).rejects.toThrow(/超出片段时长/);
    await expect(renderLive2dClipToMp4("proj-curv", { clipId: "ClipNonLoop", startTime: 0, durationSec: 31 })).rejects.toThrow(/durationSec/);
  });

  test("VideoRenderJobManager 与 execRenderVideo 支持异步启动、进度轮询、并发互斥、同步超时降级与取消", async () => {
    seedProject();
    docStore.update("添加长视频片段", (draft) => {
      draft.clips.push({
        id: "ClipLong",
        name: "长视频",
        group: "",
        file: "",
        duration: 2,
        fps: 30,
        loop: true,
        fadeIn: null,
        fadeOut: null,
        events: [],
        curves: [],
        targetCurves: [],
      });
    });

    let finishGate!: () => void;
    let sawAbort = false;
    let emitProgress!: (frames: number) => void;
    const controlledMgr = new VideoRenderJobManager(async (ctx) => {
      emitProgress = (frames) =>
        ctx.onProgress({ phase: "rendering", renderedFrames: frames, totalFrames: ctx.plan.totalFrames, uploadedBytes: frames * 1024 });
      await new Promise<void>((resolve, reject) => {
        finishGate = resolve;
        ctx.signal.addEventListener("abort", () => {
          sawAbort = true;
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        }, { once: true });
      });
      return {
        exportedAt: "2026-12-22T00:00:00Z",
        target: "mp4",
        motion: ctx.plan.motionName,
        outputDir: "/tmp/out",
        fileName: "demo.mp4",
        filePath: "/tmp/out/demo.mp4",
        downloadUrl: "/api/download/demo.mp4",
        files: [{ path: "/tmp/out/demo.mp4", bytes: 4096 }],
        assets: [],
        report: { durationSec: 2, width: 1080, height: 1080, frameCount: 60 },
      };
    });

    const snap0 = controlledMgr.startJob("proj-async", { clipId: "ClipLong", width: 1080, height: 1080, fps: 30 });
    expect(snap0.status).toBe("running");
    expect(snap0.totalFrames).toBe(60);
    // 并发第二次 start 被互斥拒绝
    expect(() => controlledMgr.startJob("proj-async", { clipId: "ClipLong" })).toThrow(snap0.jobId);

    emitProgress(15);
    const mid = await controlledMgr.waitJob("proj-async", snap0.jobId, 20);
    expect(mid.status).toBe("running");
    expect(mid.renderedFrames).toBe(15);
    expect(mid.progressPct).toBeGreaterThan(0);

    finishGate();
    const done = await controlledMgr.waitJob("proj-async", snap0.jobId, 500);
    expect(done.status).toBe("completed");
    expect(done.result?.fileName).toBe("demo.mp4");

    // 取消触发 AbortSignal 并置为 cancelled
    const snap2 = controlledMgr.startJob("proj-async", { clipId: "ClipLong", width: 1080, height: 1080, fps: 30 });
    const cancelled = controlledMgr.cancelJob("proj-async", snap2.jobId);
    expect(cancelled.status).toBe("cancelled");
    await new Promise((r) => setTimeout(r, 10));
    expect(sawAbort).toBe(true);

    // execRenderVideo 参数校验与 list/status/cancel 路由
    const deps = makeDeps();
    await expect(execRenderVideo({ action: "bad" }, deps)).rejects.toThrow(/不支持/);
    await expect(execRenderVideo({ action: "status", waitMs: 50000 }, deps)).rejects.toThrow(/waitMs/);
    await expect(execRenderVideo({ action: "status" }, deps)).rejects.toThrow(/jobId/);
    await expect(execRenderVideo({ action: "cancel" }, deps)).rejects.toThrow(/jobId/);

    const listOut = (await execRenderVideo({ action: "list" }, deps)).result as { ok: boolean; jobs: unknown[] };
    expect(listOut.ok).toBe(true);
    expect(Array.isArray(listOut.jobs)).toBe(true);

    // 验证同步模式等待超时返回 running（不抛超时错）并能通过 cancel 收尾
    const origStart = videoJobManager.startJob.bind(videoJobManager);
    const origWait = videoJobManager.waitJob.bind(videoJobManager);
    const origCancel = videoJobManager.cancelJob.bind(videoJobManager);
    const fakeSnap = {
      jobId: "vid-test-1",
      projectId: deps.projectId,
      format: "mp4" as const,
      status: "running" as const,
      phase: "rendering" as const,
      motion: "长视频",
      width: 1080,
      height: 1080,
      fps: 30,
      startTime: 0,
      endTime: 2,
      renderedFrames: 10,
      totalFrames: 60,
      uploadedBytes: 0,
      progressPct: 15,
      startedAt: Date.now(),
      finishedAt: null,
      elapsedMs: 100,
      estimatedRemainingMs: 500,
    };
    videoJobManager.startJob = () => fakeSnap;
    videoJobManager.waitJob = async () => fakeSnap;
    videoJobManager.cancelJob = () => ({ ...fakeSnap, status: "cancelled" as const });
    try {
      const startOut = (await execRenderVideo({ action: "start", clip: "ClipLong", waitMs: 10 }, deps)).result as {
        ok: boolean;
        status: string;
        jobId: string;
        hint?: string;
      };
      expect(startOut.ok).toBe(true);
      expect(startOut.status).toBe("running");
      expect(startOut.jobId).toBe("vid-test-1");
      expect(startOut.hint).toContain("status");

      const statusOut = (await execRenderVideo({ action: "status", jobId: "vid-test-1", waitMs: 0 }, deps)).result as {
        status: string;
      };
      expect(statusOut.status).toBe("running");

      const cancelOut = (await execRenderVideo({ action: "cancel", jobId: "vid-test-1" }, deps)).result as {
        status: string;
      };
      expect(cancelOut.status).toBe("cancelled");
    } finally {
      videoJobManager.startJob = origStart;
      videoJobManager.waitJob = origWait;
      videoJobManager.cancelJob = origCancel;
    }

    // L1：cancelAllForProject(id, true) 清理终态历史，且全局终态任务上限为 60
    const purgeMgr = new VideoRenderJobManager(async (ctx) => ({
      exportedAt: "2026-12-22T00:00:00Z",
      target: "mp4",
      motion: ctx.plan.motionName,
      outputDir: "/tmp/out",
      fileName: "ok.mp4",
      filePath: "/tmp/out/ok.mp4",
      downloadUrl: "/api/download/ok.mp4",
      files: [{ path: "/tmp/out/ok.mp4", bytes: 1024 }],
      assets: [],
    }));
    const p1Job = purgeMgr.startJob("proj-purge", { clipId: "ClipLong" });
    await purgeMgr.waitJob("proj-purge", p1Job.jobId, 500);
    expect(purgeMgr.listJobs("proj-purge")).toHaveLength(1);
    purgeMgr.cancelAllForProject("proj-purge", true);
    expect(purgeMgr.listJobs("proj-purge")).toHaveLength(0);

    let totalRetained = 0;
    for (let i = 0; i < 70; i++) {
      const pid = `proj-cap-${i}`;
      const j = purgeMgr.startJob(pid, { clipId: "ClipLong" });
      await purgeMgr.waitJob(pid, j.jobId, 500);
    }
    for (let i = 0; i < 70; i++) {
      totalRetained += purgeMgr.listJobs(`proj-cap-${i}`).length;
    }
    expect(totalRetained).toBe(60);
    // 最老的 proj-cap-0..9 已被淘汰，最新的 proj-cap-69 仍在
    expect(purgeMgr.listJobs("proj-cap-0")).toHaveLength(0);
    expect(purgeMgr.listJobs("proj-cap-69")).toHaveLength(1);
  });
});

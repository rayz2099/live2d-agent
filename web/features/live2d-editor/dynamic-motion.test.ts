import { beforeEach, describe, expect, test } from "bun:test";
import { applyHingeProjection, applyWaveField } from "../../../packages/live2d-editor/src/core/dynamicMotionRig";
import { evaluateProject } from "../../../packages/live2d-editor/src/core/eval";
import { createEmptyProject, type ArtMesh } from "../../../packages/live2d-editor/src/core/model";
import { evaluateCurve } from "../../../packages/live2d-editor/src/core/motion";
import { buildReversalOrganicCurve, deriveLaggedCurve } from "../../../packages/live2d-editor/src/core/organicCurve";
import { createParentRotation, createParentWarp } from "../../../packages/live2d-editor/src/store/actions/deformer";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { executeL2dRpc } from "./commands";
import type { L2dCommandDeps } from "./types";

function makeDeps(): L2dCommandDeps {
  return {
    projectId: "proj-dyn-test",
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

function makeGridMesh(id: string, x0: number, y0: number, w: number, h: number, cols = 4, rows = 6): ArtMesh {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let r = 0; r <= rows; r++) {
    const v = r / rows;
    for (let c = 0; c <= cols; c++) {
      const u = c / cols;
      positions.push(x0 + u * w, y0 + v * h);
      uvs.push(u, v);
    }
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      const b = a + 1;
      const d = a + (cols + 1);
      const e = d + 1;
      indices.push(a, b, e, a, e, d);
    }
  }
  return {
    id,
    name: id,
    parent: null,
    blend: "NORMAL",
    alphaBlend: "OVER",
    maskedBy: [],
    invertMask: false,
    geometry: { positions, uvs, indices },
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
}

describe("动态效果核心原语：3D 正交透视折翼 / 多相行波 / 有机闭合曲线 / 世界坐标枢轴", () => {
  beforeEach(() => {
    const p = createEmptyProject(1000, 1200);
    p.meshes.push(makeGridMesh("WingR", 500, 200, 300, 400, 3, 4));
    p.meshes.push(makeGridMesh("HairL", 200, 150, 160, 400, 4, 8));
    p.rootChildren = [
      { kind: "mesh", id: "HairL" },
      { kind: "mesh", id: "WingR" },
    ];
    p.renderRoot.children = [
      { kind: "mesh", id: "WingR" },
      { kind: "mesh", id: "HairL" },
    ];
    docStore.replaceProject(p);
  });

  test("applyHingeProjection 保持 u=0 零漂移、沿轴长度恒定、垂直轴 cos 缩短且直翼脉共线", () => {
    const proj = structuredClone(docStore.get());
    const restScene = evaluateProject(proj, {}, { skipGlues: true, bypassCache: true });
    const restPts = [...restScene.meshes.WingR!.positions];

    const res = applyHingeProjection(proj, {
      targetId: "WingR",
      pivot: [500, 400],
      axisTiltDeg: 0,
      restAngleDeg: 30,
      swingAngleDeg: 30,
      parameter: "ParamWing3D",
      keys: [-1, 0, 1],
      writeMode: "keygrid",
    });
    expect(res.createdParameter).toBe(true);
    expect(res.flippedTriangles).toBe(0);
    // u=0 时精确零漂移
    const midScene = evaluateProject(proj, { ParamWing3D: 0 }, { skipGlues: true, bypassCache: true });
    const midPts = midScene.meshes.WingR!.positions;
    for (let i = 0; i < restPts.length; i++) {
      expect(Math.abs(midPts[i]! - restPts[i]!)).toBeLessThan(1e-4);
    }

    // u=1 时 angle=60° -> cos(60°)/cos(30°)
    const expectedRatio = Math.cos((60 * Math.PI) / 180) / Math.cos((30 * Math.PI) / 180);
    const closedScene = evaluateProject(proj, { ParamWing3D: 1 }, { skipGlues: true, bypassCache: true });
    const closedPts = closedScene.meshes.WingR!.positions;
    for (let i = 0; i < restPts.length / 2; i++) {
      const dx0 = restPts[i * 2]! - 500;
      const dy0 = restPts[i * 2 + 1]! - 400;
      const dx1 = closedPts[i * 2]! - 500;
      const dy1 = closedPts[i * 2 + 1]! - 400;
      // 沿轴（Y）长度恒定
      expect(Math.abs(dy1 - dy0)).toBeLessThan(1e-3);
      // 垂直轴（X）按 cos 比值缩短
      expect(Math.abs(dx1 - dx0 * expectedRatio)).toBeLessThan(1e-2);
    }

    // 直翼脉三点（第 0 列第 0、2、4 行）严格共线
    const pA = [closedPts[0]!, closedPts[1]!];
    const pB = [closedPts[8 * 2]!, closedPts[8 * 2 + 1]!];
    const pC = [closedPts[16 * 2]!, closedPts[16 * 2 + 1]!];
    const cross = (pB[0]! - pA[0]!) * (pC[1]! - pA[1]!) - (pB[1]! - pA[1]!) * (pC[0]! - pA[0]!);
    expect(Math.abs(cross)).toBeLessThan(1e-3);
  });

  test("applyWaveField 支持保护折线锁死脸颊侧并生成 2 相行波 BlendShape", () => {
    const proj = structuredClone(docStore.get());
    const res = applyWaveField(proj, {
      targetId: "HairL",
      parameterIds: ["ParamHairWave", "ParamHairLag"],
      amplitudePx: 28,
      axisAngleDeg: 0,
      rootFraction: 0.1,
      protectPolylines: [
        {
          points: [[320, 150], [320, 550]],
          side: "right",
          marginPx: 10,
          featherPx: 20,
        },
      ],
    });
    expect(res.createdParameters).toEqual(["ParamHairWave", "ParamHairLag"]);
    expect(res.flippedTriangles).toBe(0);
    expect(res.protectedVertices).toBeGreaterThan(0);
    expect(res.affectedVertices).toBeGreaterThan(0);

    const restPts = evaluateProject(proj, {}, { skipGlues: true, bypassCache: true }).meshes.HairL!.positions;
    const wavePts = evaluateProject(proj, { ParamHairWave: 1, ParamHairLag: 0.6 }, { skipGlues: true, bypassCache: true }).meshes.HairL!.positions;
    let maxTipShift = 0;
    for (let i = 0; i < restPts.length / 2; i++) {
      const rx = restPts[i * 2]!;
      const shift = Math.hypot(wavePts[i * 2]! - rx, wavePts[i * 2 + 1]! - restPts[i * 2 + 1]!);
      // 保护折线右侧（rx >= 310）必须严格 0 位移
      if (rx >= 310) expect(shift).toBeLessThan(1e-4);
      if (shift > maxTipShift) maxTipShift = shift;
    }
    expect(maxTipShift).toBeGreaterThan(10);
  });

  test("organicCurve 周期 C1 闭环且 deriveLaggedCurve 精确保持滞后偏移", () => {
    const curve = buildReversalOrganicCurve({
      parameter: "ParamWing",
      duration: 6,
      loop: true,
      reversals: [
        { time: 0.8, value: 0.9 },
        { time: 2.1, value: -0.7 },
        { time: 3.9, value: 0.6 },
        { time: 5.2, value: -0.5 },
      ],
    });
    const vStart = evaluateCurve(curve, 0, true);
    const vEnd = evaluateCurve(curve, 6, true);
    expect(Math.abs(vStart - vEnd)).toBeLessThan(1e-4);
    // restrictedBeziers=true 与 false 应完全一致
    expect(Math.abs(evaluateCurve(curve, 1.35, true) - evaluateCurve(curve, 1.35, false))).toBeLessThan(1e-4);

    const lagged = deriveLaggedCurve({
      sourceCurve: curve,
      targetParameter: "ParamWingLow",
      duration: 6,
      lagSec: 0.35,
      scale: 0.6,
      clampRange: [-1, 1],
    });
    // t=1.15s 的滞后值应等于源曲线 t=0.80s 的 0.6 倍
    const srcVal = evaluateCurve(curve, 0.8, true);
    const lagVal = evaluateCurve(lagged, 1.15, true);
    expect(Math.abs(lagVal - srcVal * 0.6)).toBeLessThan(1e-3);
    // 首尾闭合
    expect(Math.abs(evaluateCurve(lagged, 0, true) - evaluateCurve(lagged, 6, true))).toBeLessThan(1e-4);
  });

  test("createParentWarp 默认画布全幅、RPC 支持世界坐标枢轴与干跑、tool_schema 命中全部新动作", async () => {
    const deps = makeDeps();
    const emptyWarpId = createParentWarp([], [], undefined, "RootCanvasWarp");
    const emptyWarp = docStore.get().deformers.find((d) => d.id === emptyWarpId)!;
    if (emptyWarp.kind === "warp") {
      const pts = emptyWarp.lattice!.cells[0]!.form.points;
      const xs = pts.filter((_, i) => i % 2 === 0);
      const ys = pts.filter((_, i) => i % 2 === 1);
      expect(Math.min(...xs)).toBe(0);
      expect(Math.max(...xs)).toBe(1000);
      expect(Math.min(...ys)).toBe(0);
      expect(Math.max(...ys)).toBe(1200);
    }

    // 数组形式世界坐标 pivot + 嵌套父 Warp 下 coordSpace="world" 自动反解
    const rotId = createParentRotation([], [], { x: 500, y: 400 }, "WingRot", { parent: emptyWarpId });
    await executeL2dRpc("l2d_deformer_ops", {
      ops: [{ action: "create_rotation", name: "ArrPivotRot", parent: emptyWarpId, pivot: [620, 480] }],
    }, deps);
    await executeL2dRpc("l2d_deformer_ops", {
      ops: [{ action: "set_pivot", id: rotId, coordSpace: "world", pivot: { x: 700, y: 500, angle: 12, scale: 1 } }],
    }, deps);
    const scene = evaluateProject(docStore.get(), {}, { skipGlues: true, bypassCache: true });
    expect(Math.abs(scene.deformers[rotId]!.worldPivot![0] - 700)).toBeLessThan(0.5);
    expect(Math.abs(scene.deformers[rotId]!.worldPivot![1] - 500)).toBeLessThan(0.5);

    // dryRun 预演 apply_hinge_projection 与正式写入 + generate_organic_curve
    const revBefore = docStore.revision;
    const dryRes = await executeL2dRpc("l2d_mesh_ops", {
      ops: [{
        action: "apply_hinge_projection",
        id: "WingR",
        pivot: [500, 400],
        parameter: "ParamDryWing",
        swingAngleDeg: 25,
        dryRun: true,
      }],
    }, deps);
    expect((dryRes.result as { results: Array<{ dryRun: boolean }> }).results[0]!.dryRun).toBe(true);
    expect(docStore.revision).toBe(revBefore);

    await executeL2dRpc("l2d_mesh_ops", {
      ops: [{
        action: "apply_hinge_projection",
        id: "WingR",
        pivot: [500, 400],
        parameter: "ParamWingRPC",
        swingAngleDeg: 25,
      }],
    }, deps);
    await executeL2dRpc("l2d_motion_ops", {
      ops: [
        { action: "create_clip", name: "Demo", duration: 4, fps: 30 },
        {
          action: "generate_organic_curve",
          parameterId: "ParamWingRPC",
          reversals: [{ time: 0.5, value: 0.8 }, { time: 2.0, value: -0.6 }, { time: 3.5, value: 0.5 }],
        },
        {
          action: "generate_organic_curve",
          parameterId: "ParamWingRPC",
          sourceParameter: "ParamWingRPC",
          lagSec: 0.25,
          scale: 0.5,
        },
      ],
    }, deps);
    expect(docStore.get().clips[0]!.curves.length).toBe(1);

    // l2d_tool_schema 总数仍为 28，且新旧动作全部可查
    const list = (await executeL2dRpc("l2d_tool_schema", {}, deps)).result as { tools: Array<{ tool: string }> };
    expect(list.tools.length).toBe(28);
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_deformer_ops", action: "create_warp" }, deps)).toBeTruthy();
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_deformer_ops", action: "apply_hinge_projection" }, deps)).toBeTruthy();
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_deformer_ops", action: "apply_wave_field" }, deps)).toBeTruthy();
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_motion_ops", action: "generate_organic_curve" }, deps)).toBeTruthy();
    expect(await executeL2dRpc("l2d_tool_schema", { tool: "l2d_parameter_ops", action: "group_ops" }, deps)).toBeTruthy();
  });
});

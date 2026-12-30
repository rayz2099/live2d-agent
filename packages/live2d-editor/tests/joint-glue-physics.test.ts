import { describe, expect, test } from "bun:test";
import {
  autoCreateGlue,
  createEmptyProject,
  debugSimulatePhysics,
  detectJointCenter,
  detectPhysicsConflicts,
  detectSeamPairs,
  evaluateProject,
  fitRotationPivot,
  inspectJointContinuity,
  previewGlueStress,
  setPhysicsBlendMode,
  setPhysicsGroupEnabled,
  smoothGlueWeights,
  type ArtMesh,
  type Live2dProject,
  type RotationDeformer,
} from "../src/core";
import { buildCmo3Archive, collectCan3Losses } from "../src/cubism";
import { generateStressPoses } from "../src/render/compareCapture";
import { docStore } from "../src/store/doc";

function makeMesh(id: string, name: string, parent: string | null, pos: number[]): ArtMesh {
  return {
    id,
    name,
    parent,
    blend: "NORMAL",
    alphaBlend: "OVER",
    maskedBy: [],
    invertMask: false,
    geometry: {
      positions: pos,
      uvs: [0, 0, 1, 0, 0, 1, 1, 1],
      indices: [0, 1, 2, 1, 3, 2],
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
    page: 0,
    tile: null,
    shapes: [],
    userData: "",
  };
}

function buildArmProject(): Live2dProject {
  const project = createEmptyProject();
  project.canvas = { ...project.canvas, width: 1024, height: 1024 };
  project.parameters = [
    { id: "ParamElbow", name: "手肘", min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] },
    { id: "ParamRibbon", name: "丝带", min: -10, max: 10, default: 0, blend: false, repeat: false, keys: null },
    { id: "ParamAngleX", name: "转头X", min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] },
  ];
  project.restPose = { ParamElbow: 0, ParamRibbon: 0, ParamAngleX: 0 };

  // 上臂：y=100..260；下臂：y=252..420（在 y=252..260 区域交叠，枢轴故意放偏在 (200,150) 测试拟合）。
  const upper = makeMesh("UpperArm", "上臂", null, [200, 100, 260, 100, 200, 260, 260, 260]);
  const elbow: RotationDeformer = {
    id: "RotElbow",
    name: "肘关节",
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
    pivot: {
      axes: [{ parameter: "ParamElbow", keys: [-30, 0, 30] }],
      cells: [
        { coordinate: [0], form: { x: 200, y: 150, angle: -25, scale: 1 } },
        { coordinate: [1], form: { x: 200, y: 150, angle: 0, scale: 1 } },
        { coordinate: [2], form: { x: 200, y: 150, angle: 25, scale: 1 } },
      ],
    },
  };
  // 下臂相对旧枢轴 (200, 150) 的局部坐标。
  const lower = makeMesh("LowerArm", "下臂", "RotElbow", [0, 102, 60, 102, 0, 270, 60, 270]);
  project.deformers.push(elbow);
  project.meshes.push(upper, lower);
  project.renderRoot.children.push({ kind: "mesh", id: "UpperArm" }, { kind: "mesh", id: "LowerArm" });
  return project;
}

describe("jointGlue — pivot fitting, continuity & smart glue", () => {
  test("detectJointCenter + fitRotationPivot 保持 Rest 零视觉漂移并改善关节连续性", () => {
    const project = buildArmProject();
    const detected = detectJointCenter(project, "UpperArm", "LowerArm", { maxDistance: 24 });
    expect(detected.pivot[1]).toBeGreaterThan(240);
    expect(detected.pivot[1]).toBeLessThan(270);

    const beforeRest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true }).meshes.LowerArm!.positions.slice();
    const beforeCheck = inspectJointContinuity(project, "RotElbow", { upperMeshId: "UpperArm", lowerMeshId: "LowerArm" });

    const fit = fitRotationPivot(project, "RotElbow", { upperMeshId: "UpperArm", lowerMeshId: "LowerArm" });
    expect(fit.compensatedChildren).toBe(1);
    expect(fit.restDriftMaxPx).toBeLessThan(0.01);

    const afterRest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true }).meshes.LowerArm!.positions;
    for (let i = 0; i < beforeRest.length; i++) {
      expect(Math.abs(afterRest[i]! - beforeRest[i]!)).toBeLessThan(0.01);
    }

    const afterCheck = inspectJointContinuity(project, "RotElbow", { upperMeshId: "UpperArm", lowerMeshId: "LowerArm" });
    expect(afterCheck.maxSeamGapPx).toBeLessThanOrEqual(beforeCheck.maxSeamGapPx);

    // H1 回归：多关键格枢轴的相对平移与 PivotShape 绝对坐标须同步保持，不可静默归零。
    const multi = buildArmProject();
    const rotMulti = multi.deformers[0] as RotationDeformer;
    rotMulti.pivot!.cells[0]!.form.x = 180;
    rotMulti.pivot!.cells[2]!.form.x = 260;
    rotMulti.shapes.push({
      parameter: "ParamAngleX",
      keys: [0, 30],
      neutralIndex: 0,
      limits: [],
      shapes: [
        null,
        { x: 210, y: 155, angle: 5, scale: 1, flipX: false, flipY: false, opacity: 1, multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 } },
      ],
    });
    fitRotationPivot(multi, "RotElbow", { pivot: [220, 170] });
    expect(rotMulti.pivot!.cells[0]!.form.x).toBeCloseTo(200, 4);
    expect(rotMulti.pivot!.cells[1]!.form.x).toBeCloseTo(220, 4);
    expect(rotMulti.pivot!.cells[2]!.form.x).toBeCloseTo(280, 4);
    expect(rotMulti.shapes[0]!.shapes[1]!.x).toBeCloseTo(230, 4);
    expect(rotMulti.shapes[0]!.shapes[1]!.y).toBeCloseTo(175, 4);
  });

  test("detectSeamPairs + autoCreateGlue + smoothGlueWeights(双侧非1:1) + previewGlueStress", () => {
    const project = buildArmProject();
    fitRotationPivot(project, "RotElbow", { upperMeshId: "UpperArm", lowerMeshId: "LowerArm" });

    const seam = detectSeamPairs(project, "UpperArm", "LowerArm", { maxDistance: 20 });
    expect(seam.pairs.length).toBeGreaterThanOrEqual(2);

    const created = autoCreateGlue(project, "UpperArm", "LowerArm", { maxDistance: 20, biasA: 0.5 });
    expect(created.pairCount).toBe(seam.pairs.length);

    // M5 回归：非 1:1 重复 a 顶点应全部参与双侧平滑而不被 Map 覆盖。
    const glue = project.glues.find((g) => g.id === created.glueId)!;
    glue.pairs.push({ a: glue.pairs[0]!.a, b: glue.pairs[1]!.b, weightA: 0.9, weightB: 0.05 });
    const prevFirst = glue.pairs[0]!.weightA;
    const smoothed = smoothGlueWeights(project, created.glueId, { iterations: 2, factor: 0.5 });
    expect(smoothed.pairCount).toBe(glue.pairs.length);
    expect(glue.pairs[0]!.weightA).not.toBe(prevFirst);

    const stress = previewGlueStress(project, created.glueId, {
      poses: [{ ParamElbow: -25 }, { ParamElbow: 0 }, { ParamElbow: 25 }],
    });
    expect(stress.worstGapAfterPx).toBeLessThanOrEqual(stress.worstGapBeforePx);
    expect(stress.flippedTrianglesAfter).toBe(0);
  });
});

describe("physicsDebug — conflict detection, sim, overrides & export losses", () => {
  test("检出手写曲线+高权重物理覆盖冲突，并支持调试仿真与导出近似损耗报告", () => {
    const project = buildArmProject();
    project.physics.groups.push({
      id: "PhysRibbon",
      name: "丝带摆链",
      inputs: [{ parameter: "ParamAngleX", weight: 80, source: "X", reflect: false }],
      outputs: [{ parameter: "ParamRibbon", vertex: 1, scale: 1, weight: 100, source: "ANGLE", reflect: false }],
      segments: [{ length: 18, mobility: 0.85, delay: 0.75, acceleration: 1.5 }],
      normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -10, angleDefault: 0, angleMax: 10 },
    });
    project.clips.push({
      id: "Clip_4",
      name: "宣传演绎",
      group: "Default",
      file: "Clip_4.motion3.json",
      duration: 2,
      fps: 30,
      loop: false,
      fadeIn: null,
      fadeOut: null,
      curves: [
        {
          parameter: "ParamRibbon",
          startTime: 0,
          startValue: 0,
          segments: [
            { kind: "linear", time: 0.5, value: 8 },
            { kind: "linear", time: 1.0, value: -6 },
            { kind: "linear", time: 2.0, value: 0 },
          ],
          fadeIn: null,
          fadeOut: null,
        },
        {
          parameter: "ParamAngleX",
          startTime: 0,
          startValue: 0,
          segments: [
            { kind: "linear", time: 0.5, value: 25 },
            { kind: "linear", time: 1.5, value: -25 },
            { kind: "linear", time: 2.0, value: 0 },
          ],
          fadeIn: null,
          fadeOut: null,
        },
      ],
      events: [],
      targetCurves: [],
    });

    const report = detectPhysicsConflicts(project, "Clip_4");
    expect(report.summary.high).toBeGreaterThanOrEqual(1);
    expect(report.conflicts.some((c) => c.code === "CURVE_PHYSICS_OVERWRITE" && c.parameter === "ParamRibbon")).toBe(true);

    const sim = debugSimulatePhysics(project, { clipId: "Clip_4", fps: 30 });
    expect(sim.frames).toBeGreaterThan(30);
    expect(sim.parameters.length).toBe(1);
    expect(sim.parameters[0]!.trace.length).toBeLessThanOrEqual(61);

    setPhysicsBlendMode(project, "PhysRibbon", "weighted", { clipId: "Clip_4", weight: 0.4 });
    const afterWeighted = detectPhysicsConflicts(project, "Clip_4");
    expect(afterWeighted.conflicts.some((c) => c.code === "CURVE_PHYSICS_OVERWRITE" && c.severity === "high")).toBe(false);

    // H3 回归：全局禁用但片段级启用时，未传 clipId 与按片段名查询都必须检出冲突。
    setPhysicsGroupEnabled(project, "PhysRibbon", false, null);
    setPhysicsBlendMode(project, "PhysRibbon", "override", { clipId: "Clip_4", enabled: true });
    expect(detectPhysicsConflicts(project).conflicts.some((c) => c.code === "CURVE_PHYSICS_OVERWRITE")).toBe(true);
    expect(detectPhysicsConflicts(project, "宣传演绎").conflicts.some((c) => c.code === "CURVE_PHYSICS_OVERWRITE")).toBe(true);

    // H4 回归：startTime > 0 从 t=0 预热后的轨迹应与完整模拟切片一致。
    const fullSim = debugSimulatePhysics(project, { clipId: "Clip_4", startTime: 0, endTime: 2, fps: 30 });
    const slicedSim = debugSimulatePhysics(project, { clipId: "Clip_4", startTime: 1, endTime: 2, fps: 30 });
    const fullAt1 = fullSim.parameters[0]!.trace.find((p) => Math.abs(p.t - 1) < 0.04)!;
    const sliceStart = slicedSim.parameters[0]!.trace[0]!;
    expect(Math.abs(sliceStart.phys - fullAt1.phys)).toBeLessThan(0.5);

    // H2 回归：多组共享输出参数时交换顺序结果一致且给出 warnings。
    const dup = structuredClone(project);
    dup.authoring.physicsBlendOverrides = [];
    dup.physics.groups.push({
      ...structuredClone(dup.physics.groups[0]!),
      id: "PhysRibbon2",
      name: "丝带摆链2",
      segments: [{ length: 24, mobility: 0.7, delay: 0.65, acceleration: 1.9 }],
    });
    const simAB = debugSimulatePhysics(dup, { clipId: "Clip_4", fps: 30 });
    expect(simAB.warnings.length).toBeGreaterThanOrEqual(1);
    const dupBA = structuredClone(dup);
    dupBA.physics.groups.reverse();
    const simBA = debugSimulatePhysics(dupBA, { clipId: "Clip_4", fps: 30 });
    expect(simAB.parameters[0]!.trace).toEqual(simBA.parameters[0]!.trace);

    setPhysicsGroupEnabled(project, "PhysRibbon", false, "Clip_4");
    const cmo3 = buildCmo3Archive(project, []);
    expect(cmo3.losses.some((l) => l.code === "PHYSICS_BLEND_MODE_APPROXIMATED")).toBe(true);
    const can3Losses = collectCan3Losses(project);
    expect(can3Losses.some((l) => l.note.includes("PHYSICS_BLEND_MODE_APPROXIMATED"))).toBe(true);
  });
});

describe("compareCapture & docStore.peekUndoProject", () => {
  test("generateStressPoses 具备确定性、严格校验非法输入并按严重度排序返回最差 9 姿态", () => {
    const project = buildArmProject();
    expect(() => generateStressPoses(project, { stressMode: "bogus" as never })).toThrow(/stressMode 非法/);
    expect(() => generateStressPoses(project, { seed: Number.NaN })).toThrow(/seed 必须/);
    expect(() => generateStressPoses(project, { count: Number.NaN })).toThrow(/count 必须/);
    expect(() => generateStressPoses(project, { parameterIds: ["ParamMissing"] })).toThrow(/未知参数/);

    const run1 = generateStressPoses(project, { stressMode: "random", seed: 123, count: 16 });
    const run2 = generateStressPoses(project, { stressMode: "random", seed: 123, count: 16 });
    expect(run1.worstPoses).toHaveLength(9);
    expect(run1.worstPoses.map((p) => p.changedParams)).toEqual(run2.worstPoses.map((p) => p.changedParams));
    for (let i = 1; i < run1.worstPoses.length; i++) {
      expect(run1.worstPoses[i - 1]!.severityScore).toBeGreaterThanOrEqual(run1.worstPoses[i]!.severityScore);
    }
  });

  test("docStore.peekUndoProject 非破坏预览撤销 N 步快照不改动 revision 或撤销栈", () => {
    const project = buildArmProject();
    docStore.replaceProject(project);
    const r0 = docStore.revision;
    docStore.update("改宽", (d) => {
      d.canvas.width = 2048;
    });
    docStore.update("改高", (d) => {
      d.canvas.height = 1536;
    });
    const revBefore = docStore.revision;
    const undoBefore = docStore.undoDepth;

    const prev1 = docStore.peekUndoProject(1);
    const prev2 = docStore.peekUndoProject(2);
    expect(prev1.canvas.width).toBe(2048);
    expect(prev1.canvas.height).toBe(1024);
    expect(prev2.canvas.width).toBe(1024);
    expect(docStore.get().canvas.height).toBe(1536);
    expect(docStore.revision).toBe(revBefore);
    expect(docStore.undoDepth).toBe(undoBefore);
    expect(revBefore).toBe(r0 + 2);
  });
});

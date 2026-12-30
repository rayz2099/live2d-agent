import { describe, expect, test } from "bun:test";
import {
  applyMeshSculpt,
  applyParentInheritance,
  bindPathToMeshes,
  createEmptyProject,
  createPathFollowChain,
  deleteDeformPath,
  deleteParentInheritanceRule,
  editPathControlPoints,
  evaluateProject,
  extractBranchPaths,
  joinDeformPaths,
  listParentInheritanceRules,
  previewDeformPath,
  projectLengthAndAreaConstraints,
  SCULPT_OPERATORS,
  setPathProperties,
  shapeAndBakeBranchPath,
  splitDeformPath,
  type ArtMesh,
  type Live2dProject,
  type WarpDeformer,
} from "../src/core";

/** 构造一条竖直矩形发束网格（可选分成左右两股分支），挂在指定父变形器下。 */
function buildHairProject(forked = false): Live2dProject {
  const project = createEmptyProject();
  project.canvas = { ...project.canvas, width: 1024, height: 1024 };
  project.parameters = [
    { id: "ParamAngleX", name: "转头X", min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] },
    { id: "ParamHairWind", name: "风力", min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] },
  ];
  project.restPose = { ParamAngleX: 0, ParamHairWind: 0 };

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
        { coordinate: [0], form: { points: [-60, -20, 940, -20, -60, 1020, 940, 1020] } },
        { coordinate: [1], form: { points: [0, 0, 1000, 0, 0, 1000, 1000, 1000] } },
        { coordinate: [2], form: { points: [60, 20, 1060, 20, 60, 1040, 1060, 1040] } },
      ],
    },
  };
  project.deformers.push(head);

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const rows = 6;
  const cols = forked ? 4 : 3;

  for (let r = 0; r < rows; r++) {
    const y = 100 + r * 60;
    for (let c = 0; c < cols; c++) {
      let x: number;
      if (forked) {
        // 下半段向左右张开形成显著分叉间距（中间不连边）。
        const split = r >= 2 ? 90 : 25;
        x = c < 2 ? 400 - split + c * 28 : 400 + split + (c - 2) * 28;
      } else {
        x = 360 + c * 40;
      }
      // WarpDeformer 子节点局部坐标在 [0, 1] 归一化空间，映射至 HeadXY 的 [0..1000] 画布坐标。
      positions.push(x / 1000, y / 1000);
      uvs.push(c / (cols - 1), r / (rows - 1));
    }
  }
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      if (forked && r >= 2 && c === 1) continue;
      const a = r * cols + c;
      const b = a + 1;
      const d = a + cols;
      const e = d + 1;
      indices.push(a, b, d, b, e, d);
    }
  }

  const mesh: ArtMesh = {
    id: "HairMain",
    name: "长卷发",
    parent: "HeadXY",
    blend: "NORMAL",
    alphaBlend: "OVER",
    maskedBy: [],
    invertMask: false,
    geometry: { positions, uvs, indices },
    offsets: {
      axes: [{ parameter: "ParamHairWind", keys: [-1, 0, 1] }],
      cells: [
        { coordinate: [0], form: { deltas: new Array(positions.length).fill(0) } },
        { coordinate: [1], form: { deltas: new Array(positions.length).fill(0) } },
        { coordinate: [2], form: { deltas: new Array(positions.length).fill(0) } },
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
  project.meshes.push(mesh);
  project.renderRoot.children.push({ kind: "mesh", id: "HairMain" });
  return project;
}

describe("meshSculpt — 15 operators & PBD constraints", () => {
  test("拒绝静默修改静态基础网格，允许显式 editStatic 或写入关键形/BlendShape", () => {
    const project = buildHairProject();
    expect(() => applyMeshSculpt(project, { mesh: "HairMain", action: "bend", angle: 18 })).toThrow(/静默修改静态基础网格/);

    const staticBefore = [...project.meshes[0]!.geometry!.positions];
    const staticRes = applyMeshSculpt(project, { mesh: "HairMain", action: "move_brush", delta: [10, 0], editStatic: true });
    expect(staticRes.targetMode).toBe("static");
    expect(project.meshes[0]!.geometry!.positions).not.toEqual(staticBefore);
  });

  test("全部 15 个雕刻算子均可正常执行且无翻转三角形", () => {
    for (const op of SCULPT_OPERATORS) {
      const project = buildHairProject();
      const res = applyMeshSculpt(project, {
        mesh: "HairMain",
        action: op,
        targetParams: { ParamHairWind: 1 },
        center: [400, 260],
        radius: 180,
        delta: [18, -6],
        angle: 16,
        strength: 0.35,
        amplitude: 14,
        frequency: 1.5,
        taperRatio: -0.2,
        shearRatio: 0.15,
        pinRoot: true,
        preserveLength: 0.9,
        preserveThickness: 0.85,
        preventFlip: true,
      });
      expect(res.action).toBe(op);
      expect(res.flippedTriangles).toBe(0);
      expect(Number.isFinite(res.maxEdgeStretch)).toBe(true);
      expect(Number.isFinite(res.areaDriftPct)).toBe(true);
    }
  });

  test("PBD projectLengthAndAreaConstraints 可收敛被拉长的边长并保持无翻转", () => {
    const rest = [0, 0, 100, 0, 0, 100, 100, 100];
    const stretched = [0, 0, 100, 0, 0, 180, 100, 180];
    const indices = [0, 1, 2, 1, 3, 2];
    const solved = projectLengthAndAreaConstraints(rest, stretched, indices, {
      pinWeights: [1, 1, 0, 0],
      preserveLength: 1,
      preserveThickness: 0.8,
      iterations: 20,
    });
    const beforeLen = Math.hypot(stretched[4]! - stretched[0]!, stretched[5]! - stretched[1]!);
    const afterLen = Math.hypot(solved[4]! - solved[0]!, solved[5]! - solved[1]!);
    expect(afterLen).toBeLessThan(beforeLen - 25);
    expect(Math.abs(afterLen - 100)).toBeLessThan(30);
  });

  test("多键 keyforms 写入 BlendShape，并拒绝空目标/双目标绕过保护", () => {
    const project = buildHairProject();
    expect(() => applyMeshSculpt(project, { mesh: "HairMain", action: "bend", keyforms: [{ scale: 1 }] })).toThrow(/缺少目标槽位/);
    expect(() =>
      applyMeshSculpt(project, {
        mesh: "HairMain",
        action: "bend",
        targetParams: { ParamHairWind: 1 },
        blendShapeParam: "ParamDual",
      }),
    ).toThrow(/互斥/);

    const res = applyMeshSculpt(project, {
      mesh: "HairMain",
      action: "ripple",
      amplitude: 18,
      keyforms: [
        { blendShapeParam: "ParamHairRipple", blendShapeKey: -1, scale: -1 },
        { blendShapeParam: "ParamHairRipple", blendShapeKey: 1, scale: 1 },
      ],
    });
    expect(res.targetMode).toBe("multi");
    expect(res.writtenKeys).toBe(2);
    expect(project.meshes[0]!.shapes.some((s) => s.parameter === "ParamHairRipple")).toBe(true);
  });

  test("weightMap 同时锁死 PBD 约束边界，且小面积三角形翻转仍被检测", () => {
    const project = buildHairProject();
    const mesh = project.meshes[0]!;
    const vCount = mesh.geometry!.positions.length / 2;
    const weights = new Array<number>(vCount).fill(0);
    weights[vCount - 1] = 1;
    project.authoring.vertexGroups.push({ name: "TipOnly", mesh: "HairMain", kind: "mask", weights });

    const before = evaluateProject(project, { ParamAngleX: 0, ParamHairWind: 1 }, { skipGlues: true, bypassCache: true }).meshes.HairMain!.positions.slice();
    applyMeshSculpt(project, {
      mesh: "HairMain",
      action: "move_brush",
      targetParams: { ParamHairWind: 1 },
      weightMap: "TipOnly",
      delta: [120, 0],
      preserveLength: 1,
      preserveThickness: 0.9,
      preventFlip: false,
    });
    const after = evaluateProject(project, { ParamAngleX: 0, ParamHairWind: 1 }, { skipGlues: true, bypassCache: true }).meshes.HairMain!.positions;
    // 权重为 0 的邻接顶点不应被 PBD 拉动。
    for (let v = 0; v < vCount - 1; v++) {
      expect(Math.hypot(after[v * 2]! - before[v * 2]!, after[v * 2 + 1]! - before[v * 2 + 1]!)).toBeLessThan(1e-3);
    }

    // 极小面积三角形网格：验证 preventFlip=true 不会忽略小三角形。
    const tiny = createEmptyProject();
    tiny.canvas = { ...tiny.canvas, width: 100, height: 100 };
    tiny.parameters = [{ id: "ParamW", name: "W", min: 0, max: 1, default: 0, blend: false, repeat: false, keys: [0, 1] }];
    tiny.restPose = { ParamW: 0 };
    tiny.meshes.push({
      ...structuredClone(mesh),
      id: "Tiny",
      parent: null,
      geometry: { positions: [0, 0, 0.8, 0, 0, 0.8], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] },
      offsets: { axes: [{ parameter: "ParamW", keys: [0, 1] }], cells: [{ coordinate: [0], form: { deltas: [0, 0, 0, 0, 0, 0] } }, { coordinate: [1], form: { deltas: [0, 0, 0, 0, 0, 0] } }] },
      shapes: [],
    });
    const tinyUnprotected = applyMeshSculpt(structuredClone(tiny), {
      mesh: "Tiny",
      action: "move_brush",
      targetParams: { ParamW: 1 },
      pins: [0, 1],
      center: [0, 0.8],
      radius: 0.2,
      delta: [0, -5],
      preserveLength: 0,
      preserveThickness: 0,
      preventFlip: false,
    });
    expect(tinyUnprotected.flippedTriangles).toBe(1);

    const tinyRes = applyMeshSculpt(tiny, {
      mesh: "Tiny",
      action: "move_brush",
      targetParams: { ParamW: 1 },
      pins: [0, 1],
      center: [0, 0.8],
      radius: 0.2,
      delta: [0, -5],
      preserveLength: 0,
      preserveThickness: 0,
      preventFlip: true,
    });
    expect(tinyRes.flippedTriangles).toBe(0);
    // 固定底边 [0,1] 后，原始 delta=[0,-5] 被 PBD 反翻面约束拉回正面积一侧。
    expect(tinyRes.maxWorldShiftPx).toBeLessThan(0.8);
  });
});

describe("parentInheritance — partial follow & cancellation", () => {
  test("拒绝非祖先 source，并能显著抵消 HeadXY 刚体跟随", () => {
    const project = buildHairProject();
    expect(() => applyParentInheritance(project, { target: "HairMain", source: "NonExistent" })).toThrow(/祖先节点/);

    // 取消单轴（避免与现有 ParamHairWind 组合超 2 轴以外的问题）
    const mesh = project.meshes[0]!;
    mesh.offsets = null;

    const restScene = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
    const restTip = restScene.meshes.HairMain!.positions[restScene.meshes.HairMain!.positions.length - 2]!;
    const beforeScene = evaluateProject(project, { ParamAngleX: 30, ParamHairWind: 0 }, { skipGlues: true, bypassCache: true });
    const beforeTip = beforeScene.meshes.HairMain!.positions[beforeScene.meshes.HairMain!.positions.length - 2]!;
    expect(Math.abs(beforeTip - restTip)).toBeGreaterThan(20);

    const res = applyParentInheritance(project, {
      target: "HairMain",
      source: "HeadXY",
      mode: "parent_motion_cancel",
      translationWeight: 0,
      rotationWeight: 0,
      preserveAttachment: true,
      preserveLength: true,
    });
    expect(res.parentFollowAfterPct).toBeLessThan(res.parentFollowBeforePct);
    expect(res.flippedTriangles).toBe(0);
    expect(res.affectedKeyforms).toBe(3);

    const afterScene = evaluateProject(project, { ParamAngleX: 30, ParamHairWind: 0 }, { skipGlues: true, bypassCache: true });
    const afterTip = afterScene.meshes.HairMain!.positions[afterScene.meshes.HairMain!.positions.length - 2]!;
    expect(Math.abs(afterTip - restTip)).toBeLessThan(Math.abs(beforeTip - restTip));

    // 重算同一规则不应双倍叠加
    const updated = applyParentInheritance(project, {
      target: "HairMain",
      source: "HeadXY",
      mode: "partial_inherit",
      translationWeight: 0.5,
      rotationWeight: 0.5,
      replace: true,
    });
    expect(updated.warnings.length).toBeGreaterThan(0);
    expect(listParentInheritanceRules(project, "HairMain")).toHaveLength(1);
    expect(deleteParentInheritanceRule(project, updated.rule.id)).toBe(true);
    expect(listParentInheritanceRules(project)).toHaveLength(0);

    // 禁止用已有规则 ID 跨目标覆盖另一网格的规则元数据。
    const meshB: ArtMesh = { ...structuredClone(project.meshes[0]!), id: "HairB", name: "侧发B", offsets: null, shapes: [] };
    project.meshes.push(meshB);
    applyParentInheritance(project, { id: "R1", target: "HairMain", source: "HeadXY", mode: "partial_inherit" });
    expect(() =>
      applyParentInheritance(project, { id: "R1", target: "HairB", source: "HeadXY", mode: "partial_inherit", replace: true }),
    ).toThrow(/禁止跨目标覆盖/);
  });
});

describe("branchPath — extract, split, join, bind multi, stiffness & follow chain", () => {
  test("分叉网格自动识别主干与分支，支持拆分、合并、刚度、多网格绑定及延迟跟随链", () => {
    const project = buildHairProject(true);
    const secondMesh: ArtMesh = {
      ...structuredClone(project.meshes[0]!),
      id: "HairHighlight",
      name: "发丝高光",
    };
    project.meshes.push(secondMesh);

    const ext = extractBranchPaths(project, "HairMain", { controlPointCount: 6, maxBranches: 4, gapRatio: 0.14 });
    expect(ext.trunk.pointCount).toBe(6);
    expect(ext.branches.length).toBeGreaterThanOrEqual(1);
    expect(ext.branches[0]!.parentPathId).toBe(ext.trunk.id);

    const info = previewDeformPath(project, ext.trunk.id);
    expect(info.totalArcLength).toBeGreaterThan(100);

    // 分叉左翼位于 [310..338]，向内侧 -10 仍处于网格内部，验证真实重心重绑定。
    const edited = editPathControlPoints(project, ext.trunk.id, { edits: [{ index: 5, x: info.worldPoints[5]![0] - 10, y: info.worldPoints[5]![1] }] });
    expect(edited.worldPoints[5]![0]).toBeCloseTo(info.worldPoints[5]![0] - 10, 0);

    const props = setPathProperties(project, ext.trunk.id, { rootLocked: true, segmentStiffness: [0.9, 0.6, 0.3, 0.1, 0] });
    expect(props.segmentStiffness[0]).toBe(0.9);

    const bound = bindPathToMeshes(project, ext.trunk.id, ["HairHighlight"]);
    expect(bound.path.boundMeshes).toEqual(["HairMain", "HairHighlight"]);
    expect(bound.cubismNote).toBeTruthy();

    const baked = shapeAndBakeBranchPath(project, ext.trunk.id, {
      controls: [
        { t: 0, normalOffset: 0 },
        { t: 0.5, normalOffset: 24 },
        { t: 1, normalOffset: -12 },
      ],
      blendShapeParam: "ParamTrunkBend",
      blendShapeKey: 1,
      preserveArcLength: true,
      preserveCrossSection: true,
    });
    expect(baked.bakedMeshes).toEqual(["HairMain", "HairHighlight"]);
    expect(baked.diagnostics.flippedTriangles).toBe(0);
    expect(project.meshes[1]!.shapes.some((s) => s.parameter === "ParamTrunkBend")).toBe(true);

    const follow = createPathFollowChain(project, ext.trunk.id, { segments: 2, createPhysics: true, amplitudePx: 18 });
    expect(follow.parameterIds).toHaveLength(2);
    expect(follow.physicsGroupId).toBeTruthy();
    expect(project.physics.groups.some((g) => g.id === follow.physicsGroupId)).toBe(true);

    const split = splitDeformPath(project, ext.trunk.id, { index: 3 });
    expect(split.second.parentPathId).toBe(split.first.id);
    expect(split.first.segmentStiffness).toEqual([0.9, 0.6, 0.3]);
    expect(split.second.segmentStiffness).toEqual([0.1, 0]);
    // 禁止 ID 冲突静默覆盖已有分支路径
    expect(() => splitDeformPath(project, split.first.id, { index: 1, ids: [split.second.id, "UniqueId_X"] })).toThrow(/已存在/);

    const joined = joinDeformPaths(project, split.first.id, split.second.id, "RejoinedTrunk");
    expect(joined.id).toBe("RejoinedTrunk");
    expect(joined.pointCount).toBe(6);
    expect(joined.segmentStiffness).toEqual([0.9, 0.6, 0.3, 0.1, 0]);
    // join 弧长 attachT 重映射与 delete_path 提升/级联策略
    const delPromote = deleteDeformPath(project, joined.id);
    expect(delPromote.removed).toBe(true);
    expect(delPromote.promotedChildIds.length).toBeGreaterThanOrEqual(1);
    for (const cid of delPromote.promotedChildIds) {
      expect(project.authoring.paths.find((p) => p.id === cid)?.parentPathId).toBeNull();
    }
  });
});

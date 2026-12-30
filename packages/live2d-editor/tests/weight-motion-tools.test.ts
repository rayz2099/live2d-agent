import { describe, expect, test } from 'bun:test';
import {
  applyMultiSegmentSway,
  extractAutoCenterline,
  sculptSoftSelection,
  shapeMeshByDeformPathProfile,
} from '../src/core/curvatureRig';
import { evaluateProject } from '../src/core/eval';
import { createEmptyProject, type ArtMesh, type Clip, type Live2dProject } from '../src/core/model';
import {
  analyzeClipMotion,
  checkClipLoopContinuity,
  computeBezierSegmentExtrema,
  inspectClipCurve,
  smoothClipCurve,
} from '../src/core/motionAnalysis';
import { classifyMeshMotionRole, computeProcrustesNonRigidPct } from '../src/core/procrustesAudit';
import { projectToRigIr } from '../src/core/rigIr';
import { auditShowcaseQuality } from '../src/core/showcaseAudit';
import {
  computeGeodesicDistances,
  createWeightMap,
  migrateVertexGroupsAfterRemesh,
  mirrorWeightMap,
  smoothWeightMap,
  transferSurfaceDeformation,
} from '../src/core/weightMap';
import { applySceneFiltersAndAlignment } from '../src/render/capture';
import { buildCmo3Archive, writeCaff } from '../src/cubism';

function makeQuadStrip(id: string, name: string, x0: number, y0: number, w: number, h: number, rows = 6, cols = 2): ArtMesh {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      positions.push(x0 + (w * c) / cols, y0 + (h * r) / rows);
      uvs.push(c / cols, r / rows);
    }
  }
  const stride = cols + 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * stride + c;
      indices.push(a, a + 1, a + stride, a + 1, a + stride + 1, a + stride);
    }
  }
  return {
    id,
    name,
    parent: null,
    page: 0,
    tile: 'page-0',
    textureSource: null,
    drawOrder: 100,
    opacity: 1,
    visible: true,
    blend: 'NORMAL',
    alphaBlend: 'OVER',
    multiply: { red: 1, green: 1, blue: 1 },
    screen: { red: 0, green: 0, blue: 0 },
    maskedBy: [],
    invertMask: false,
    culling: false,
    geometry: { positions, uvs, indices },
    offsets: null,
    shapes: [],
    channels: {},
  };
}

function makeDualStrandMesh(id: string, name: string): ArtMesh {
  const left = makeQuadStrip('tmpL', 'L', 100, 100, 40, 240, 4, 1);
  const right = makeQuadStrip('tmpR', 'R', 145, 100, 40, 240, 4, 1);
  const offset = left.geometry!.positions.length / 2;
  return {
    ...left,
    id,
    name,
    geometry: {
      positions: [...left.geometry!.positions, ...right.geometry!.positions],
      uvs: [...left.geometry!.uvs, ...right.geometry!.uvs],
      indices: [...left.geometry!.indices, ...right.geometry!.indices.map((i) => i + offset)],
    },
  };
}

function makeBaseProject(meshes: ArtMesh[]): Live2dProject {
  const p = createEmptyProject(1000, 1000);
  p.meshes = meshes.map((m) => Object.assign(m, { part: 'PartRoot' }));
  p.textures.pages = [{ index: 0, path: 'textures/page-0.png', width: 512, height: 512 }];
  p.parts = [{ id: 'PartRoot', name: '根部件', parent: null, visible: true, selectable: true, drawOrder: 0, groupMode: 'PASS_THROUGH', composite: { opacity: 1, blend: 'NORMAL', alphaBlend: 'OVER', multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 }, maskedBy: [], maskedByParts: [], invertMask: false }, children: meshes.map((m) => ({ kind: 'mesh', id: m.id })), shapes: [], channels: {} }];
  p.rootChildren = [{ kind: 'part', id: 'PartRoot' }];
  p.renderRoot = {
    part: null,
    groupMode: 'PASS_THROUGH',
    drawOrder: 0,
    composite: null,
    channels: {},
    children: meshes.map((m) => ({ kind: 'mesh', id: m.id })),
  };
  return p;
}

describe('测地权重、表面附着、自动中轴与动态分析', () => {
  test('两条仅相距 5px 但拓扑断开的发束在测地权重与 sculpt_soft 下严格隔离', () => {
    const dual = makeDualStrandMesh('DualHair', '左侧长发');
    const p = makeBaseProject([dual]);
    const dists = computeGeodesicDistances(dual.geometry!.positions, dual.geometry!.indices, [9]);
    expect(Number.isFinite(dists[0]!)).toBe(true);
    expect(dists[10]!).toBe(Infinity);

    const g = createWeightMap(p, {
      mesh: 'DualHair',
      name: 'StrandLeftTip',
      mode: 'geodesic',
      seeds: [[140, 340]],
      radius: 260,
      falloff: 'smooth',
    });
    expect(g.weights[9]!).toBeCloseTo(1, 3);
    // 右束在 2D 上离左束仅 5px，但拓扑断开权重必须为 0
    for (let v = 10; v < 20; v++) expect(g.weights[v]).toBe(0);

    // 缺目标关键形且未显式 editStatic 时必须拒绝静默修改静态几何
    expect(() =>
      sculptSoftSelection(p, 'DualHair', [{ from: [120, 340], to: [190, 340], radius: 120 }], {
        weightMapName: 'StrandLeftTip',
      }),
    ).toThrow(/静默修改静态几何/);

    sculptSoftSelection(p, 'DualHair', [{ from: [120, 340], to: [190, 340], radius: 120 }], {
      blendShapeParam: 'ParamLeftTip',
      blendShapeKey: 1,
      weightMapName: 'StrandLeftTip',
    });
    const rest = evaluateProject(p, { ParamLeftTip: 0 });
    const bent = evaluateProject(p, { ParamLeftTip: 1 });
    expect(Math.abs(bent.meshes.DualHair!.positions[18]! - rest.meshes.DualHair!.positions[18]!)).toBeGreaterThan(20);
    // 右束全部顶点位移严格为 0
    for (let v = 10; v < 20; v++) {
      expect(Math.abs(bent.meshes.DualHair!.positions[v * 2]! - rest.meshes.DualHair!.positions[v * 2]!)).toBeLessThan(1e-4);
    }

    smoothWeightMap(p, 'DualHair', 'StrandLeftTip', 1, 0.5);
    const mir = mirrorWeightMap(p, 'DualHair', 'StrandLeftTip', 'StrandRightTip');
    expect(mir.weights[19]!).toBeGreaterThan(0.5);

    // 重布点权重迁移验证
    const migrated = migrateVertexGroupsAfterRemesh(p, 'DualHair', [
      { a: 0, b: 1, c: 2, u: 0.5, v: 0.5, w: 0 },
      { a: 19, b: 19, c: 19, u: 1, v: 0, w: 0 },
    ]);
    expect(migrated).toBe(2);
    expect(p.authoring.vertexGroups.find((x) => x.name === 'StrandRightTip')!.weights).toHaveLength(2);
  });

  test('表面附着 / 形变传递让高光精准跟随发束 BlendShape 且可零损耗导出 cmo3', () => {
    const hair = makeQuadStrip('HairMain', '左侧发', 200, 100, 120, 400, 8, 2);
    const highlight = makeQuadStrip('HairHL', '左鬓高光', 240, 220, 30, 120, 4, 1);
    const p = makeBaseProject([hair, highlight]);
    const sway = applyMultiSegmentSway(p, {
      targetId: 'HairMain',
      parameterIds: ['ParamHairL1', 'ParamHairL2'],
      segments: 2,
      material: 'hair',
      magnitude: 0.25,
      createPhysics: false,
    });
    expect(sway.parameterIds).toEqual(['ParamHairL1', 'ParamHairL2']);

    const tr = transferSurfaceDeformation(p, {
      sourceMeshId: 'HairMain',
      targetMeshId: 'HairHL',
      transferBlendShapes: true,
      followRotation: 1,
      followScale: 1,
    });
    expect(tr.transferredBlendShapes).toBe(4);
    expect(tr.maxWorldShiftPx).toBeGreaterThan(15);

    // 校验在 ParamHairL2=1 时高光顶点 0（240, 220）紧贴 HairMain 同坐标处的表面重心位置
    const restSc = evaluateProject(p, { ParamHairL1: 0, ParamHairL2: 0 });
    const poseSc = evaluateProject(p, { ParamHairL1: 0, ParamHairL2: 1 });
    // HairHL 顶点 2=(240, 250)，与 HairMain 第 3 行顶点 9=(200,250) / 10=(260,250) 同一水平面
    const expectedX = restSc.meshes.HairHL!.positions[2 * 2]! +
      ((poseSc.meshes.HairMain!.positions[9 * 2]! - restSc.meshes.HairMain!.positions[9 * 2]!) * (1 / 3) +
        (poseSc.meshes.HairMain!.positions[10 * 2]! - restSc.meshes.HairMain!.positions[10 * 2]!) * (2 / 3));
    expect(Math.abs(poseSc.meshes.HairHL!.positions[2 * 2]! - expectedX)).toBeLessThan(1.5);
    expect(computeProcrustesNonRigidPct(restSc.meshes.HairHL!.positions, poseSc.meshes.HairHL!.positions)).toBeGreaterThan(0.1);

    // 校验目标网格自带非零默认 offsets 时不会出现双倍偏移叠加
    const hair2 = makeQuadStrip('HairMain2', '右侧发', 200, 100, 120, 400, 8, 2);
    const hl2 = makeQuadStrip('HairHL2', '右鬓高光', 240, 220, 30, 120, 4, 1);
    hl2.offsets = {
      axes: [],
      cells: [{ coordinate: [], form: { deltas: hl2.geometry!.positions.map((_, i) => (i % 2 === 0 ? 12 : -5)) } }],
    };
    const p2 = makeBaseProject([hair2, hl2]);
    applyMultiSegmentSway(p2, {
      targetId: 'HairMain2',
      parameterIds: ['ParamHairR1'],
      segments: 1,
      material: 'hair',
      magnitude: 0.2,
      createPhysics: false,
    });
    const rest2 = evaluateProject(p2, { ParamHairR1: 0 });
    transferSurfaceDeformation(p2, {
      sourceMeshId: 'HairMain2',
      targetMeshId: 'HairHL2',
      transferBlendShapes: true,
      transferOffsets: false,
      followRotation: 1,
      followScale: 1,
    });
    const rest2After = evaluateProject(p2, { ParamHairR1: 0 });
    const pose2 = evaluateProject(p2, { ParamHairR1: 1 });
    // 默认姿态零跳变，且 ParamHairR1=1 的增量跟随 HairMain2 无双倍偏移
    expect(Math.abs(rest2After.meshes.HairHL2!.positions[0]! - rest2.meshes.HairHL2!.positions[0]!)).toBeLessThan(1e-3);
    const hair2Delta = pose2.meshes.HairMain2!.positions[12 * 2]! - rest2.meshes.HairMain2!.positions[12 * 2]!;
    const hl2Delta = pose2.meshes.HairHL2!.positions[4 * 2]! - rest2.meshes.HairHL2!.positions[4 * 2]!;
    expect(Math.abs(hl2Delta - hair2Delta)).toBeLessThan(8);

    // 校验纯 TS Cubism 5.3 cmo3 导出零损耗
    const ir = projectToRigIr(p);
    expect(ir.meshes.some((m) => m.id === 'HairHL')).toBe(true);
    const cmo3 = buildCmo3Archive(p, [{ width: 512, height: 512, png: new Uint8Array([137, 80, 78, 71]) }]);
    expect(cmo3.losses).toHaveLength(0);
    const bytes = writeCaff(cmo3.archive);
    expect(bytes.byteLength).toBeGreaterThan(100);
  });

  test('DeformPath auto_centerline + shapeMeshByDeformPathProfile 生成 S 弯零翻转', () => {
    const veil = makeQuadStrip('VeilMain', '头纱', 300, 100, 100, 420, 10, 2);
    const p = makeBaseProject([veil]);
    const auto = extractAutoCenterline(p, 'VeilMain', { controlPointCount: 6, pathId: 'VeilSpine' });
    expect(auto.worldPoints).toHaveLength(6);

    const diag = shapeMeshByDeformPathProfile(p, 'VeilSpine', {
      controls: [
        { t: 0, normalOffset: 0 },
        { t: 0.45, normalOffset: 42 },
        { t: 0.8, normalOffset: -20 },
        { t: 1, normalOffset: 28 },
      ],
      blendShapeParam: 'ParamVeilS',
      blendShapeKey: 1,
      preserveLength: true,
      pinRoot: true,
    });
    expect(diag.flippedTriangles).toBe(0);
    const rest = evaluateProject(p, { ParamVeilS: 0 });
    const bent = evaluateProject(p, { ParamVeilS: 1 });
    expect(computeProcrustesNonRigidPct(rest.meshes.VeilMain!.positions, bent.meshes.VeilMain!.positions)).toBeGreaterThan(1.0);
  });

  test('analyzeClipMotion 精准检出速度突变与循环断点，smoothClipCurve 降低 jerk 且保留区间外关键帧', () => {
    const hair = makeQuadStrip('HairWave', '右侧发', 200, 100, 100, 380, 6, 2);
    const p = makeBaseProject([hair]);
    p.parameters.push({ id: 'ParamX', name: '横摆', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null });
    hair.offsets = {
      axes: [{ parameter: 'ParamX', keys: [-30, 0, 30] }],
      cells: [
        { coordinate: [0], form: { deltas: hair.geometry!.positions.map((_, i) => (i % 2 === 0 ? -80 : 0)) } },
        { coordinate: [1], form: { deltas: hair.geometry!.positions.map(() => 0) } },
        { coordinate: [2], form: { deltas: hair.geometry!.positions.map((_, i) => (i % 2 === 0 ? 80 : 0)) } },
      ],
    };
    const clip: Clip = {
      id: 'ClipTest',
      name: '测试',
      group: '',
      file: '',
      duration: 4,
      fps: 30,
      loop: true,
      fadeIn: null,
      fadeOut: null,
      events: [],
      curves: [
        {
          parameter: 'ParamX',
          fadeIn: null,
          fadeOut: null,
          startTime: 0,
          startValue: 0,
          segments: [
            { kind: 'linear', time: 1.0, value: 0 },
            { kind: 'linear', time: 1.9, value: 0 },
            { kind: 'linear', time: 2.0, value: 28 },
            { kind: 'linear', time: 2.1, value: -24 },
            { kind: 'linear', time: 3.0, value: 12 },
            { kind: 'linear', time: 4.0, value: 20 },
          ],
        },
      ],
      targetCurves: [],
      restrictedBeziers: true,
    };
    p.clips.push(clip);

    const report = analyzeClipMotion(p, { clipId: 'ClipTest', fps: 30, includePhysics: false });
    const disc = report.issues.find((i) => i.type === 'velocity_discontinuity');
    expect(disc).toBeTruthy();
    expect(Math.abs(disc!.time - 2.0)).toBeLessThan(0.2);
    expect(report.issues.some((i) => i.type === 'loop_discontinuity')).toBe(true);

    const loopInfo = checkClipLoopContinuity(p, { clipId: 'ClipTest' });
    expect(loopInfo.brokenCount).toBe(1);

    const curveBefore = inspectClipCurve(p, { clipId: 'ClipTest', parameterId: 'ParamX' });
    expect(curveBefore.maxJerk).toBeGreaterThan(100);

    const sm = smoothClipCurve(p, {
      clipId: 'ClipTest',
      parameterId: 'ParamX',
      startTime: 1.0,
      endTime: 3.0,
      preserveExtrema: false,
      continuity: 'C2',
      windowSize: 5,
    });
    expect(sm.modified).toBe(true);
    expect(sm.maxJerkAfter).toBeLessThan(sm.maxJerkBefore * 0.6);
    // 区间外首尾关键帧严格保持原样
    expect(p.clips[0]!.curves[0]!.startValue).toBe(0);
    expect(p.clips[0]!.curves[0]!.segments[p.clips[0]!.curves[0]!.segments.length - 1]!.value).toBe(20);
  });

  test('语义化 MotionRole 排除高光/小花/珍珠，不误报为刚体木板层', () => {
    expect(classifyMeshMotionRole('顶发高光')).toBe('surface_detail');
    expect(classifyMeshMotionRole('左鬓高光')).toBe('surface_detail');
    expect(classifyMeshMotionRole('头纱小花')).toBe('attached');
    expect(classifyMeshMotionRole('珍珠串')).toBe('attached');
    expect(classifyMeshMotionRole('左侧发')).toBe('flexible');

    const hl = makeQuadStrip('M_HL', '顶发高光', 100, 100, 80, 180, 3, 1);
    const flower = makeQuadStrip('M_Flower', '头纱小花', 200, 100, 60, 60, 3, 1);
    const hair = makeQuadStrip('M_Hair', '左侧发', 300, 100, 80, 260, 4, 1);
    const p = makeBaseProject([hl, flower, hair]);
    p.parameters.push({ id: 'ParamMove', name: '移动', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null });
    for (const m of p.meshes) {
      m.offsets = {
        axes: [{ parameter: 'ParamMove', keys: [0, 1] }],
        cells: [
          { coordinate: [0], form: { deltas: m.geometry!.positions.map(() => 0) } },
          { coordinate: [1], form: { deltas: m.geometry!.positions.map((_, i) => (i % 2 === 0 ? 60 : 0)) } },
        ],
      };
    }
    p.clips.push({
      id: 'ClipAudit',
      name: 'Audit',
      group: '',
      file: '',
      duration: 2,
      fps: 30,
      loop: true,
      fadeIn: null,
      fadeOut: null,
      events: [],
      curves: [{ parameter: 'ParamMove', fadeIn: null, fadeOut: null, startTime: 0, startValue: 0, segments: [{ kind: 'linear', time: 1, value: 1 }, { kind: 'linear', time: 2, value: 0 }] }],
      targetCurves: [],
    });

    const audit = auditShowcaseQuality(p, { sampleSteps: 8 });
    expect(audit.rigidCardboardCount).toBe(1);
    expect(audit.rigidCardboardMeshes[0]!.name).toBe('左侧发');
    expect(audit.subScores.geometrySafety).toBe(100);
    expect(typeof audit.subScores.materialCurvature).toBe('number');
  });

  test('审查回归：smoothClipCurve 精确拆分保留区间外段、非零 restPose 对齐、offsets 保护与 nearest_tri', () => {
    // 1) smoothClipCurve 区间切在 1.5..2.5 且 preserveTiming=false，区间外 stepped/linear 完整保留
    const m = makeQuadStrip('M_Curve', '右侧发', 100, 100, 80, 200, 3, 1);
    const p = makeBaseProject([m]);
    p.parameters.push({ id: 'ParamC', name: 'C', min: -10, max: 10, default: 0, blend: false, repeat: false, keys: null });
    p.clips.push({
      id: 'ClipSplit',
      name: 'Split',
      group: '',
      file: '',
      duration: 4,
      fps: 30,
      loop: false,
      fadeIn: null,
      fadeOut: null,
      events: [],
      curves: [{
        parameter: 'ParamC',
        fadeIn: null,
        fadeOut: null,
        startTime: 0,
        startValue: 0,
        segments: [
          { kind: 'stepped', time: 1.0, value: 5 },
          { kind: 'linear', time: 2.0, value: 10 },
          { kind: 'linear', time: 3.0, value: -8 },
          { kind: 'stepped', time: 4.0, value: 2 },
        ],
      }],
      targetCurves: [],
      restrictedBeziers: true,
    });
    smoothClipCurve(p, { clipId: 'ClipSplit', parameterId: 'ParamC', startTime: 1.5, endTime: 2.5, preserveTiming: false });
    const segs = p.clips[0]!.curves[0]!.segments;
    expect(segs[0]).toEqual({ kind: 'stepped', time: 1.0, value: 5 });
    expect(segs[1]).toEqual({ kind: 'linear', time: 1.5, value: 7.5 });
    expect(segs[segs.length - 1]).toEqual({ kind: 'stepped', time: 4.0, value: 2 });
    expect(segs[segs.length - 2]!.kind).toBe('linear');
    expect(segs[segs.length - 2]!.time).toBe(3.0);

    // 2) 非零 project.restPose 下 removeParentMotion 基准严格对齐 restPose，零误移
    p.restPose = { ParamC: 8 };
    p.meshes[0]!.offsets = {
      axes: [{ parameter: 'ParamC', keys: [-10, 0, 10] }],
      cells: [
        { coordinate: [0], form: { deltas: m.geometry!.positions.map((_, i) => (i % 2 === 0 ? -50 : 0)) } },
        { coordinate: [1], form: { deltas: m.geometry!.positions.map(() => 0) } },
        { coordinate: [2], form: { deltas: m.geometry!.positions.map((_, i) => (i % 2 === 0 ? 50 : 0)) } },
      ],
    };
    const restScene = evaluateProject(p, p.restPose);
    const aligned = applySceneFiltersAndAlignment(restScene, restScene, { removeParentMotionTarget: 'M_Curve' });
    expect(Math.abs(aligned.meshes.M_Curve!.positions[0]! - restScene.meshes.M_Curve!.positions[0]!)).toBeLessThan(1e-4);

    // 3) transferSurfaceDeformation 默认不覆盖目标已有 offsets 并提示 warning，replaceOffsets=true 才覆盖；nearest_tri 生效
    const src = makeQuadStrip('Src', '左侧发', 100, 100, 120, 240, 4, 2);
    const dst = makeQuadStrip('Dst', '左鬓高光', 140, 140, 30, 60, 2, 1);
    const p3 = makeBaseProject([src, dst]);
    p3.parameters.push({ id: 'ParamS', name: 'S', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null });
    p3.meshes[0]!.offsets = {
      axes: [{ parameter: 'ParamS', keys: [-1, 0, 1] }],
      cells: [
        { coordinate: [0], form: { deltas: src.geometry!.positions.map((_, i) => (i % 2 === 0 ? -25 : 0)) } },
        { coordinate: [1], form: { deltas: src.geometry!.positions.map(() => 0) } },
        { coordinate: [2], form: { deltas: src.geometry!.positions.map((_, i) => (i % 2 === 0 ? 25 : 0)) } },
      ],
    };
    p3.meshes[1]!.offsets = {
      axes: [],
      cells: [{ coordinate: [], form: { deltas: dst.geometry!.positions.map((_, i) => (i % 2 === 0 ? 7 : 0)) } }],
    };
    const kept = transferSurfaceDeformation(p3, { sourceMeshId: 'Src', targetMeshId: 'Dst', mode: 'nearest_tri' });
    expect(kept.transferredOffsetCells).toBe(0);
    expect(kept.warnings.some((w) => w.includes('replaceOffsets'))).toBe(true);
    expect(p3.meshes[1]!.offsets!.cells[0]!.form.deltas[0]).toBe(7);

    const replaced = transferSurfaceDeformation(p3, { sourceMeshId: 'Src', targetMeshId: 'Dst', mode: 'nearest_tri', replaceOffsets: true });
    expect(replaced.transferredOffsetCells).toBe(3);
    expect(p3.meshes[1]!.offsets!.axes[0]!.parameter).toBe('ParamS');
  });

  test('五项修复回归：曲线单调防越界、纯网格隔离、花影分类与材质子评分、表面传递覆盖率与限幅', () => {
    // 1) computeBezierSegmentExtrema 检出段内过冲；smoothClipCurve 默认钳制并杜绝 ParamElbowL 越界 (-1.351)
    const ext = computeBezierSegmentExtrema(0, -1.6, -1.5, -1);
    expect(ext.min).toBeLessThan(-1);
    const mCurve = makeQuadStrip('M_Elbow', '左肘', 100, 100, 80, 160, 3, 1);
    const pCurve = makeBaseProject([mCurve]);
    pCurve.parameters.push({ id: 'ParamElbowL', name: '左肘', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null });
    pCurve.clips.push({
      id: 'ClipElbow',
      name: 'Elbow',
      group: '',
      file: '',
      duration: 2,
      fps: 30,
      loop: false,
      fadeIn: null,
      fadeOut: null,
      events: [],
      curves: [{
        parameter: 'ParamElbowL',
        fadeIn: null,
        fadeOut: null,
        startTime: 0,
        startValue: 1,
        segments: [
          { kind: 'linear', time: 0.3, value: -1 },
          { kind: 'linear', time: 0.6, value: -1 },
          { kind: 'linear', time: 0.9, value: 1 },
          { kind: 'linear', time: 1.5, value: -1 },
          { kind: 'linear', time: 2.0, value: 1 },
        ],
      }],
      targetCurves: [],
      restrictedBeziers: true,
    });
    const pUnsafe = structuredClone(pCurve);
    const unsafeRes = smoothClipCurve(pUnsafe, {
      clipId: 'ClipElbow',
      parameterId: 'ParamElbowL',
      continuity: 'C2',
      clampToParameterRange: false,
      preventOvershoot: false,
      preserveExtrema: true,
      windowSize: 3,
    });
    expect(unsafeRes.minValue).toBeLessThan(-1);
    expect(unsafeRes.outOfRangeCount).toBeGreaterThan(0);

    const safeRes = smoothClipCurve(pCurve, {
      clipId: 'ClipElbow',
      parameterId: 'ParamElbowL',
      preserveExtrema: true,
      windowSize: 3,
    });
    expect(safeRes.minValue).toBeGreaterThanOrEqual(-1 - 1e-4);
    expect(safeRes.maxValue).toBeLessThanOrEqual(1 + 1e-4);
    expect(safeRes.outOfRangeCount).toBe(0);
    expect(safeRes.paramMin).toBe(-1);
    expect(safeRes.paramMax).toBe(1);

    // 2) applySceneFiltersAndAlignment 隔离时过滤 renderCommands（裁剪空组）且保留/对齐外部蒙版
    const bg = makeQuadStrip('BG', '背景', 0, 0, 500, 500, 1, 1);
    const mask = makeQuadStrip('MaskExternal', '外部蒙版', 100, 100, 100, 200, 2, 1);
    const target = makeQuadStrip('Target', '左侧发', 100, 100, 100, 200, 2, 1);
    target.maskedBy = ['MaskExternal'];
    const pIso = makeBaseProject([bg, mask, target]);
    pIso.parts = [
      { id: 'PartBg', name: '背景组', parent: null, visible: true, selectable: true, drawOrder: 0, groupMode: 'PASS_THROUGH', composite: { opacity: 1, blend: 'NORMAL', alphaBlend: 'OVER', multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 }, maskedBy: [], maskedByParts: [], invertMask: false }, children: [{ kind: 'mesh', id: 'BG' }, { kind: 'mesh', id: 'MaskExternal' }], shapes: [], channels: {} },
      { id: 'PartHair', name: '头发组', parent: null, visible: true, selectable: true, drawOrder: 10, groupMode: 'ISOLATED', composite: { opacity: 0.9, blend: 'NORMAL', alphaBlend: 'OVER', multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 }, maskedBy: [], maskedByParts: [], invertMask: false }, children: [{ kind: 'mesh', id: 'Target' }], shapes: [], channels: {} },
    ];
    pIso.renderRoot = {
      part: null,
      groupMode: 'PASS_THROUGH',
      drawOrder: 0,
      composite: null,
      channels: {},
      children: [
        { kind: 'group', part: 'PartBg', groupMode: 'PASS_THROUGH', drawOrder: 0, composite: pIso.parts[0]!.composite, channels: {}, children: [{ kind: 'mesh', id: 'BG' }, { kind: 'mesh', id: 'MaskExternal' }] },
        { kind: 'group', part: 'PartHair', groupMode: 'ISOLATED', drawOrder: 10, composite: pIso.parts[1]!.composite, channels: {}, children: [{ kind: 'mesh', id: 'Target' }] },
      ],
    };
    pIso.parameters.push({ id: 'ParamShift', name: '平移', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null });
    for (const mm of [mask, target]) {
      mm.offsets = {
        axes: [{ parameter: 'ParamShift', keys: [0, 1] }],
        cells: [
          { coordinate: [0], form: { deltas: mm.geometry!.positions.map(() => 0) } },
          { coordinate: [1], form: { deltas: mm.geometry!.positions.map((_, i) => (i % 2 === 0 ? 120 : 40)) } },
        ],
      };
    }
    const restIso = evaluateProject(pIso, { ParamShift: 0 });
    const poseIso = evaluateProject(pIso, { ParamShift: 1 });
    const iso = applySceneFiltersAndAlignment(poseIso, restIso, {
      isolateMeshIds: new Set(['Target']),
      removeParentMotionTarget: 'Target',
    });
    expect(iso.orderedMeshes.map((x) => x.id)).toEqual(['Target']);
    const drawnIds = iso.renderCommands.filter((c) => c.kind === 'mesh').map((c) => c.meshId);
    expect(drawnIds).toEqual(['Target']);
    // 空的 PartBg 被裁剪，目标所属的 PartHair 组保留
    const openGroups = iso.renderCommands.filter((c) => c.kind === 'openGroup').map((c) => c.partId);
    expect(openGroups).toEqual(['PartHair']);
    // 外部蒙版未被裁出 meshes 字典且随 Procrustes 同步对齐回静止位置
    expect(Math.abs(iso.meshes.MaskExternal!.positions[0]! - restIso.meshes.MaskExternal!.positions[0]!)).toBeLessThan(1e-3);

    // 3) 顶发花影归类为 surface_detail，且柔性层有真实曲率时 materialCurvature > 0
    expect(classifyMeshMotionRole('顶发花影')).toBe('surface_detail');
    expect(classifyMeshMotionRole('发影左')).toBe('surface_detail');
    const flexA = makeQuadStrip('FlexA', '左侧发', 100, 100, 80, 300, 6, 1);
    const flexB = makeQuadStrip('FlexB', '后头纱', 220, 100, 100, 320, 6, 1);
    const shadow = makeQuadStrip('Shd', '顶发花影', 120, 120, 60, 80, 2, 1);
    const pMat = makeBaseProject([flexA, flexB, shadow]);
    pMat.parameters.push({ id: 'ParamBend', name: '弯曲', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null });
    flexA.offsets = {
      axes: [{ parameter: 'ParamBend', keys: [0, 1] }],
      cells: [
        { coordinate: [0], form: { deltas: flexA.geometry!.positions.map(() => 0) } },
        { coordinate: [1], form: { deltas: flexA.geometry!.positions.map((_, i) => (i % 2 === 0 ? Math.sin(i * 0.4) * 18 : 0)) } },
      ],
    };
    flexB.offsets = {
      axes: [{ parameter: 'ParamBend', keys: [0, 1] }],
      cells: [
        { coordinate: [0], form: { deltas: flexB.geometry!.positions.map(() => 0) } },
        { coordinate: [1], form: { deltas: flexB.geometry!.positions.map((_, i) => (i % 2 === 0 ? Math.sin(i * 0.4) * 6 : 0)) } },
      ],
    };
    shadow.offsets = {
      axes: [{ parameter: 'ParamBend', keys: [0, 1] }],
      cells: [
        { coordinate: [0], form: { deltas: shadow.geometry!.positions.map(() => 0) } },
        { coordinate: [1], form: { deltas: shadow.geometry!.positions.map((_, i) => (i % 2 === 0 ? 40 : 0)) } },
      ],
    };
    pMat.clips.push({
      id: 'ClipMat',
      name: 'Mat',
      group: '',
      file: '',
      duration: 2,
      fps: 30,
      loop: true,
      fadeIn: null,
      fadeOut: null,
      events: [],
      curves: [{ parameter: 'ParamBend', fadeIn: null, fadeOut: null, startTime: 0, startValue: 0, segments: [{ kind: 'linear', time: 1, value: 1 }, { kind: 'linear', time: 2, value: 0 }] }],
      targetCurves: [],
    });
    const matAudit = auditShowcaseQuality(pMat, { sampleSteps: 8 });
    expect(matAudit.subScores.materialCurvature).toBeGreaterThan(20);
    expect(matAudit.materialCurvatureDetail.flexibleCount).toBe(2);
    expect(matAudit.materialCurvatureDetail.topQuartileNonRigidPct).toBeGreaterThan(matAudit.materialCurvatureDetail.avgNonRigidPct);
    expect(matAudit.rigidCardboardMeshes.some((x) => x.name === '顶发花影')).toBe(false);

    // 4) transferSurfaceDeformation 低覆盖警告 + strength/maxAttachDistance/maxShiftPx 诊断与限幅
    const host = makeQuadStrip('HostHair', '左侧发', 100, 100, 100, 300, 4, 1);
    const farHL = makeQuadStrip('FarHL', '左鬓高光', 240, 180, 40, 100, 2, 1); // 距 host 右边界 40..80px
    const pTr = makeBaseProject([host, farHL]);
    pTr.parameters.push({ id: 'ParamW', name: '风', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null });
    host.offsets = {
      axes: [{ parameter: 'ParamW', keys: [0, 1] }],
      cells: [
        { coordinate: [0], form: { deltas: host.geometry!.positions.map(() => 0) } },
        { coordinate: [1], form: { deltas: host.geometry!.positions.map((_, i) => (i % 2 === 0 ? 80 : 0)) } },
      ],
    };
    const fullTr = transferSurfaceDeformation(structuredClone(pTr), { sourceMeshId: 'HostHair', targetMeshId: 'FarHL' });
    expect(fullTr.insideCoveragePct).toBe(0);
    expect(fullTr.outsideCount).toBe(6);
    expect(fullTr.maxOutDistPx).toBeGreaterThan(70);
    expect(fullTr.sourceMaxShiftPx).toBeCloseTo(80, 1);
    expect(fullTr.warnings.some((w) => w.includes('顶点落于源网格三角形内'))).toBe(true);

    const limitedTr = transferSurfaceDeformation(structuredClone(pTr), {
      sourceMeshId: 'HostHair',
      targetMeshId: 'FarHL',
      strength: 0.5,
      maxAttachDistance: 60,
      maxShiftPx: 12,
    });
    expect(limitedTr.maxWorldShiftPx).toBeLessThanOrEqual(12.01);
    expect(limitedTr.attachmentErrorPx).toBeGreaterThan(0);
  });

  test('cc-work 审查回归：真实 C2 二阶连续性与互斥校验、nearest_tri 包含三角形绑定、无柔性层 0 分与剪影分类', () => {
    // 1) 真实 C2 与 preventOvershoot 互斥校验 + 内部节点二阶导数连续 (< 1e-6)
    const mC2 = makeQuadStrip('M_C2', '右侧发', 100, 100, 80, 160, 2, 1);
    const pC2 = makeBaseProject([mC2]);
    pC2.parameters.push({ id: 'ParamWave', name: '波浪', min: -10, max: 10, default: 0, blend: false, repeat: false, keys: null });
    pC2.clips.push({
      id: 'ClipC2',
      name: 'C2',
      group: '',
      file: '',
      duration: 4,
      fps: 30,
      loop: false,
      fadeIn: null,
      fadeOut: null,
      events: [],
      curves: [{
        parameter: 'ParamWave',
        fadeIn: null,
        fadeOut: null,
        startTime: 0,
        startValue: 0,
        segments: [
          { kind: 'linear', time: 0.8, value: 4 },
          { kind: 'linear', time: 1.9, value: -3 },
          { kind: 'linear', time: 2.7, value: 6 },
          { kind: 'linear', time: 4.0, value: -1 },
        ],
      }],
      targetCurves: [],
      restrictedBeziers: true,
    });
    expect(() =>
      smoothClipCurve(structuredClone(pC2), {
        clipId: 'ClipC2',
        parameterId: 'ParamWave',
        continuity: 'C2',
        preventOvershoot: true,
      }),
    ).toThrow(/互斥/);
    const c2Out = smoothClipCurve(pC2, {
      clipId: 'ClipC2',
      parameterId: 'ParamWave',
      continuity: 'C2',
      preventOvershoot: false,
      clampToParameterRange: false,
      windowSize: 3,
    });
    expect(c2Out.effectiveContinuity).toBe('C2');
    const c2Curve = pC2.clips[0]!.curves[0]!;
    let prevT = c2Curve.startTime;
    let prevV = c2Curve.startValue;
    for (let i = 0; i < c2Curve.segments.length - 1; i++) {
      const sL = c2Curve.segments[i]!;
      const sR = c2Curve.segments[i + 1]!;
      if (sL.kind !== 'bezier' || sR.kind !== 'bezier') throw new Error('expected bezier');
      const hL = sL.time - prevT;
      const hR = sR.time - sL.time;
      const d2Left = (6 * (sL.c1Value - 2 * sL.c2Value + sL.value)) / (hL * hL);
      const d2Right = (6 * (sL.value - 2 * sR.c1Value + sR.c2Value)) / (hR * hR);
      expect(Math.abs(d2Left - d2Right)).toBeLessThan(1e-6);
      prevT = sL.time;
      prevV = sL.value;
    }
    expect(Number.isFinite(prevV)).toBe(true);

    // 2) nearest_tri 必须绑定到实际包含目标点的三角形（小三角形），而非质心更近的大三角形
    const hostTri: ArtMesh = {
      ...makeQuadStrip('HostTri', '宿主', 0, 0, 10, 10, 1, 1),
      geometry: {
        // 小三角形 (0,0)-(10,0)-(0,10)，大三角形 (10,0)-(110,0)-(0,10) 的质心 (40,3.3) 距点 (9, 1) 与另一大三角形 (10,0)-(10,10)-(0,10) 更近对比：
        // 构造 Tri0（包含点 (12, 2)：(0,0)-(100,0)-(0,10)，质心 (33.3, 3.3)），Tri1（不包含点：(10,0)-(14,0)-(12,10)，质心 (12, 3.3)）
        // 注意点 (8, 2) 在 Tri0 内部，但距 Tri1 质心 (12, 3.3) 仅 ~4.2px，距 Tri0 质心 (33.3, 3.3) 约 25.3px！
        positions: [
          0, 0, 100, 0, 0, 10,
          10, 0, 14, 0, 12, 10,
        ],
        uvs: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        indices: [0, 1, 2, 3, 4, 5],
      },
    };
    const probeDst: ArtMesh = {
      ...makeQuadStrip('ProbeDst', '附着点', 0, 0, 1, 1, 1, 1),
      geometry: {
        positions: [8, 2, 8.2, 2, 8, 2.2],
        uvs: [0, 0, 1, 0, 0, 1],
        indices: [0, 1, 2],
      },
    };
    const pNear = makeBaseProject([hostTri, probeDst]);
    pNear.parameters.push({ id: 'ParamTri', name: 'Tri', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null });
    hostTri.offsets = {
      axes: [{ parameter: 'ParamTri', keys: [0, 1] }],
      cells: [
        { coordinate: [0], form: { deltas: new Array<number>(12).fill(0) } },
        // 仅平移 Tri0（y+20），Tri1 不动（0）：若误绑 Tri1 则目标几乎不动
        { coordinate: [1], form: { deltas: [0, 20, 0, 20, 0, 20, 0, 0, 0, 0, 0, 0] } },
      ],
    };
    const nearOut = transferSurfaceDeformation(pNear, {
      sourceMeshId: 'HostTri',
      targetMeshId: 'ProbeDst',
      mode: 'nearest_tri',
    });
    expect(nearOut.insideCoveragePct).toBe(100);
    const nearRest = evaluateProject(pNear, { ParamTri: 0 });
    const nearPose = evaluateProject(pNear, { ParamTri: 1 });
    expect(nearPose.meshes.ProbeDst!.positions[1]! - nearRest.meshes.ProbeDst!.positions[1]!).toBeCloseTo(20, 2);

    // 3) 无柔性材质层时 materialCurvature 返回 0 且 applicable=false（杜绝虚报 100 分）
    const onlyBg = makeQuadStrip('OnlyBg', '背景层', 0, 0, 800, 800, 1, 1);
    const onlyPearl = makeQuadStrip('OnlyPearl', '珍珠串', 100, 100, 40, 40, 1, 1);
    const pNoFlex = makeBaseProject([onlyBg, onlyPearl]);
    const noFlexAudit = auditShowcaseQuality(pNoFlex, { sampleSteps: 4 });
    expect(noFlexAudit.materialCurvatureDetail.applicable).toBe(false);
    expect(noFlexAudit.materialCurvatureDetail.flexibleCount).toBe(0);
    expect(noFlexAudit.subScores.materialCurvature).toBe(0);

    // 4) 剪影 / 背景剪影不再被误伤为 surface_detail，顶发花影仍归类为 surface_detail
    expect(classifyMeshMotionRole('背景剪影')).toBe('background');
    expect(classifyMeshMotionRole('剪影')).not.toBe('surface_detail');
    expect(classifyMeshMotionRole('树影')).not.toBe('surface_detail');
    expect(classifyMeshMotionRole('顶发花影')).toBe('surface_detail');
  });
});

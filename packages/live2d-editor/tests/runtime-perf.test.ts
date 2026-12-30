import { describe, expect, test } from 'bun:test';
import {
  RGB_BLACK,
  RGB_WHITE,
  auditRuntimePerformance,
  createEmptyProject,
  evaluateProject,
  simulateCursorTracking,
  type ArtMesh,
} from '../src/core';
import { computeSceneMetricsLite } from '../src/core/perfAuditHelper';

function makeGridMesh(id: string, name: string, cols: number, rows: number, maskedBy: string[] = [], page = 0): ArtMesh {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      positions.push(c * 10, r * 10);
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
    blend: 'NORMAL',
    alphaBlend: 'OVER',
    maskedBy,
    invertMask: false,
    geometry: { positions, uvs, indices },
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
    page,
    tile: null,
    shapes: [],
    userData: '',
  };
}

describe('runtimePreview (simulateCursorTracking)', () => {
  test('gaze_grid / figure8 / nod_shake / custom 预设、呼吸眨眼与物理响应', () => {
    const p = createEmptyProject(1024, 1024);
    p.parameters = [
      { id: 'ParamAngleX', name: '转头X', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamAngleY', name: '转头Y', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamEyeBallX', name: '眼球X', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamBreath', name: '呼吸', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamEyeLOpen', name: '左眼开合', min: 0, max: 1, default: 1, blend: false, repeat: false, keys: null },
      { id: 'ParamHairX', name: '发摆', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    ];
    p.meshes = [makeGridMesh('MeshFace', '脸部', 2, 2)];
    p.renderRoot.children = [{ kind: 'mesh', id: 'MeshFace' }];
    p.physics.groups = [
      {
        id: 'PhysHair',
        name: '发物理',
        inputs: [{ parameter: 'ParamAngleX', weight: 100, source: 'ANGLE', reflect: false }],
        outputs: [{ parameter: 'ParamHairX', vertex: 1, scale: 1, weight: 100, source: 'ANGLE', reflect: false }],
        segments: [{ length: 12, mobility: 0.9, delay: 0.85, acceleration: 1 }],
        normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -30, angleDefault: 0, angleMax: 30 },
      },
    ];

    const gaze = simulateCursorTracking(p, { preset: 'gaze_grid', holdSec: 0.2, fps: 15 });
    expect(gaze.samples.length).toBe(9);
    expect(gaze.boundParameters).toEqual(['ParamAngleX', 'ParamAngleY', 'ParamEyeBallX']);
    expect(gaze.missingStandardParameters.length).toBe(5);
    expect(gaze.trackingCoveragePct).toBe(38);
    expect(gaze.includeBreath).toBe(true);
    expect(gaze.includeBlink).toBe(true);
    expect(gaze.summary.avgPhysicsDelta).toBeGreaterThanOrEqual(0);
    // 右下角样本 ParamAngleX 应为正，左上角应为负。
    expect(gaze.samples[0]!.params.ParamAngleX!).toBeLessThan(0);
    expect(gaze.samples[8]!.params.ParamAngleX!).toBeGreaterThan(0);

    const fig8 = simulateCursorTracking(p, { preset: 'figure8', holdSec: 0.1, fps: 10 });
    expect(fig8.samples.length).toBe(9);
    const nod = simulateCursorTracking(p, { preset: 'nod_shake', holdSec: 0.1, fps: 10 });
    expect(nod.samples.length).toBe(9);
    const custom = simulateCursorTracking(p, {
      preset: 'custom',
      cursorPoints: [[-0.5, 0.2], [0.8, -0.4]],
      holdSec: 0.1,
      fps: 10,
    });
    expect(custom.samples.length).toBe(2);

    expect(() => simulateCursorTracking(p, { preset: 'custom', cursorPoints: [] })).toThrow(/cursorPoints/);
    expect(() => simulateCursorTracking(p, { preset: 'custom', cursorPoints: [[1.5, 0]] })).toThrow(/超出/);
    expect(() =>
      simulateCursorTracking(p, { mapping: [{ parameter: 'MissingParam', axis: 'x' }] }),
    ).toThrow(/不存在的参数/);
  });

  test('M3/M6 回归：NaN/越界/退化三角安全检测、无效物理组跳过与呼吸范围夹持', () => {
    const p = createEmptyProject(1024, 1024);
    p.parameters = [
      { id: 'ParamBreath', name: '呼吸', min: 0.2, max: 0.8, default: 0.5, blend: false, repeat: false, keys: null },
      { id: 'ParamOut', name: '无效输出', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    ];
    p.meshes = [makeGridMesh('MeshA', '网格A', 1, 1)];
    p.renderRoot.children = [{ kind: 'mesh', id: 'MeshA' }];
    p.physics.groups = [
      {
        id: 'PhysEmpty',
        name: '空段物理',
        inputs: [{ parameter: 'ParamBreath', weight: 100, source: 'ANGLE', reflect: false }],
        outputs: [{ parameter: 'ParamOut', vertex: 1, scale: 1, weight: 100, source: 'ANGLE', reflect: false }],
        segments: [],
        normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -30, angleDefault: 0, angleMax: 30 },
      },
    ];

    const res = simulateCursorTracking(p, {
      preset: 'custom',
      cursorPoints: [[0, 0]],
      includePhysics: true,
      holdSec: 0.2,
      fps: 10,
    });
    expect(res.includePhysics).toBe(false);
    expect(res.physicsResponsiveness).toBe(0);
    const breathVal = res.samples[0]!.params.ParamBreath!;
    expect(breathVal).toBeGreaterThanOrEqual(0.2);
    expect(breathVal).toBeLessThanOrEqual(0.8);

    const restScene = evaluateProject(p, {}, { bypassCache: true });
    const nanScene = evaluateProject(p, {}, { bypassCache: true });
    nanScene.meshes.MeshA!.positions[0] = Number.NaN;
    const nanMetrics = computeSceneMetricsLite(nanScene, restScene);
    expect(nanMetrics.invalidGeometry).toBeGreaterThan(0);
    expect(nanMetrics.maxEdgeStretch).toBe(Infinity);

    const oobScene = evaluateProject(p, {}, { bypassCache: true });
    oobScene.meshes.MeshA!.indices = [0, 1, 99];
    const oobMetrics = computeSceneMetricsLite(oobScene, restScene);
    expect(oobMetrics.invalidGeometry).toBe(1);
    expect(oobMetrics.maxEdgeStretch).toBe(Infinity);

    const degenScene = evaluateProject(p, {}, { bypassCache: true });
    degenScene.meshes.MeshA!.positions = [0, 0, 10, 0, 20, 0, 30, 0];
    const degenMetrics = computeSceneMetricsLite(degenScene, restScene);
    expect(degenMetrics.degenerateTriangles).toBeGreaterThan(0);
  });
});

describe('perfAudit (auditRuntimePerformance)', () => {
  test('4 平台预算分级差异、独立遮罩组、超 2 轴、未用图集页与 CPU 基准', () => {
    const p = createEmptyProject(2048, 2048);
    p.parameters = [
      { id: 'P1', name: 'P1', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 1] },
      { id: 'P2', name: 'P2', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 1] },
      { id: 'P3', name: 'P3', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 1] },
    ];
    // 构造较重模型（约 18000 三角面 + 1 个 3 轴网格 + 2 个独立遮罩组 + 1 张未使用 4K 页）
    const base = makeGridMesh('MeshBase', '底图', 10, 10, [], 0);
    const heavy = makeGridMesh('MeshHeavy', '重网格', 95, 95, ['MeshBase'], 0);
    const heavyMask2 = makeGridMesh('MeshMask2', '独立遮罩', 5, 5, ['MeshHeavy', 'MeshBase'], 0);
    heavy.offsets = {
      axes: [
        { parameter: 'P1', keys: [-1, 1] },
        { parameter: 'P2', keys: [-1, 1] },
        { parameter: 'P3', keys: [-1, 1] },
      ],
      cells: [],
    };
    p.meshes = [base, heavy, heavyMask2];
    p.renderRoot.children = p.meshes.map((m) => ({ kind: 'mesh', id: m.id }));
    p.textures.pages = [
      { width: 4096, height: 4096 },
      { width: 4096, height: 4096 }, // 未使用
    ];

    expect(() => auditRuntimePerformance(p, { platform: 'ps5' as never })).toThrow(/platform 非法/);
    expect(() => auditRuntimePerformance(p, { benchIterations: 2 })).toThrow(/5\.\.60/);

    const mobile = auditRuntimePerformance(p, { platform: 'mobile', benchIterations: 8 });
    const broadcast = auditRuntimePerformance(p, { platform: 'broadcast_4k', benchIterations: 8 });

    expect(mobile.geometry.totalTriangles).toBeGreaterThan(18_000);
    expect(mobile.rendering.uniqueMaskGroups).toBe(2);
    expect(mobile.rigging.over2AxisCount).toBe(1);
    expect(mobile.textures.unusedAtlasPages).toBe(1);
    expect(mobile.benchmark.avgEvalMs).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(mobile.benchmark.p95EvalMs)).toBe(true);
    expect(mobile.score).toBeLessThan(broadcast.score);
    expect(mobile.checks.some((c) => c.metric === 'maxTriangles' && c.status === 'exceeded')).toBe(true);
    expect(mobile.recommendations.length).toBeGreaterThan(0);
  });

  test('M4/M5/M6 回归：父级 Part 隐藏级联、textureSource 重定向、invertMask 与隔离组遮罩、无效物理组', () => {
    const p = createEmptyProject(1024, 1024);
    p.parameters = [{ id: 'P1', name: 'P1', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null }];
    const hiddenChild = makeGridMesh('MeshHidden', '父隐藏网格', 1, 1, ['MeshSrc'], 0);
    const srcMesh = makeGridMesh('MeshSrc', '贴图源', 1, 1, [], 1);
    const aliasMesh = makeGridMesh('MeshAlias', '借用贴图', 1, 1, ['MeshSrc'], 0);
    aliasMesh.textureSource = 'MeshSrc';
    const invMesh = makeGridMesh('MeshInv', '反向遮罩', 1, 1, ['MeshSrc'], 1);
    invMesh.invertMask = true;
    const partChild = makeGridMesh('MeshInPart', '隔离组子项', 1, 1, [], 1);
    p.meshes = [hiddenChild, srcMesh, aliasMesh, invMesh, partChild];
    p.parts = [
      {
        id: 'PartHidden',
        name: '隐藏组',
        visible: false,
        groupMode: 'TRANSPARENT',
        drawOrder: 100,
        children: [{ kind: 'mesh', id: 'MeshHidden' }],
        composite: {
          opacity: 1,
          multiply: { ...RGB_WHITE },
          screen: { ...RGB_BLACK },
          blend: 'NORMAL',
          alphaBlend: 'OVER',
          maskedBy: [],
          maskedByParts: [],
          invertMask: false,
        },
        channels: {},
        shapes: [],
      },
      {
        id: 'PartIso',
        name: '隔离组',
        visible: true,
        groupMode: 'ISOLATED',
        drawOrder: 200,
        children: [{ kind: 'mesh', id: 'MeshInPart' }],
        composite: {
          opacity: 1,
          multiply: { ...RGB_WHITE },
          screen: { ...RGB_BLACK },
          blend: 'NORMAL',
          alphaBlend: 'OVER',
          maskedBy: ['MeshAlias'],
          maskedByParts: [],
          invertMask: false,
        },
        channels: {},
        shapes: [],
      },
    ];
    p.renderRoot.children = [
      { kind: 'mesh', id: 'MeshSrc' },
      { kind: 'mesh', id: 'MeshAlias' },
      { kind: 'mesh', id: 'MeshInv' },
      {
        kind: 'group',
        part: 'PartHidden',
        drawOrder: 100,
        children: [{ kind: 'mesh', id: 'MeshHidden' }],
        channels: {},
        composite: null,
      },
      {
        kind: 'group',
        part: 'PartIso',
        drawOrder: 200,
        children: [{ kind: 'mesh', id: 'MeshInPart' }],
        channels: {},
        composite: p.parts[1]!.composite,
      },
    ];
    p.textures.pages = [
      { width: 512, height: 512 }, // page 0：仅隐藏网格与 alias 自身标记，textureSource 实际指向 page 1
      { width: 512, height: 512 }, // page 1：被 src 与 partChild 使用
    ];
    p.physics.groups = [
      {
        id: 'PhysBad',
        name: '越界输出物理',
        inputs: [],
        outputs: [{ parameter: 'P1', vertex: 5, scale: 1, weight: 100, source: 'ANGLE', reflect: false }],
        segments: [{ length: 10, mobility: 0.9, delay: 0.8, acceleration: 1 }],
        normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -30, angleDefault: 0, angleMax: 30 },
      },
    ];

    const report = auditRuntimePerformance(p, { platform: 'web', benchIterations: 6 });
    expect(report.geometry.totalMeshes).toBe(5);
    expect(report.geometry.visibleMeshes).toBe(4);
    expect(report.textures.unusedAtlasPages).toBe(1);
    // MeshAlias(norm:MeshSrc), MeshInv(inv:MeshSrc), PartIso(norm:MeshAlias) 共 3 个独立遮罩组
    expect(report.rendering.uniqueMaskGroups).toBe(3);
    expect(report.rendering.isolatedGroupCount).toBe(1);
    expect(report.physics.groups).toBe(1);
    expect(report.physics.executableGroups).toBe(0);
    expect(report.benchmark.avgPhysicsStepMs).toBe(0);
  });
});

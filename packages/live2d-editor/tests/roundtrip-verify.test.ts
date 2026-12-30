import { describe, expect, test } from 'bun:test';
import {
  RGB_BLACK,
  RGB_WHITE,
  createDefaultComposite,
  createEmptyProject,
  type ArtMesh,
  type Live2dProject,
  type RotationDeformer,
  type WarpDeformer,
} from '../src/core/model';
import { deriveRenderRoot } from '../src/core/renderRoot';
import { verifyCubismRoundtrip } from '../src/cubism/roundtrip';

function makeFullRoundtripProject(): Live2dProject {
  const p = createEmptyProject(1024, 1024);
  p.authoring.runtime = 'Cubism53';
  p.parameters = [
    { id: 'ParamAngleX', name: '角度X', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] },
    { id: 'ParamHair', name: '发摆', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] },
    { id: 'ParamSmile', name: '微笑', min: 0, max: 1, default: 0, blend: true, repeat: false, keys: null },
  ];
  p.parameterTree = [
    {
      kind: 'group',
      id: 'Head',
      name: '头部',
      open: true,
      label: { kind: 'none' },
      children: [
        { kind: 'param', id: 'ParamAngleX' },
        { kind: 'param', id: 'ParamHair' },
        { kind: 'param', id: 'ParamSmile' },
      ],
    },
  ];
  const warp: WarpDeformer = {
    id: 'WarpHead',
    name: '头控',
    kind: 'warp',
    parent: null,
    part: 'PartHead',
    channels: {},
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: true,
    visible: true,
    enabled: true,
    rows: 1,
    columns: 1,
    bilinear: true,
    shapes: [],
    lattice: {
      axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
      cells: [
        { coordinate: [0], form: { points: [160, 200, 660, 200, 160, 700, 660, 700] } },
        { coordinate: [1], form: { points: [200, 200, 700, 200, 200, 700, 700, 700] } },
        { coordinate: [2], form: { points: [240, 200, 740, 200, 240, 700, 740, 700] } },
      ],
    },
  };
  const rot: RotationDeformer = {
    id: 'RotHair',
    name: '发根',
    kind: 'rotation',
    parent: 'WarpHead',
    part: 'PartHead',
    channels: {},
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: true,
    visible: true,
    enabled: true,
    baseAngle: 0,
    flipX: false,
    flipY: false,
    shapes: [],
    pivot: {
      axes: [{ parameter: 'ParamHair', keys: [-1, 0, 1] }],
      cells: [
        { coordinate: [0], form: { x: 0.5, y: 0.1, angle: -18, scale: 1 } },
        { coordinate: [1], form: { x: 0.5, y: 0.1, angle: 0, scale: 1 } },
        { coordinate: [2], form: { x: 0.5, y: 0.1, angle: 18, scale: 1 } },
      ],
    },
  };
  const meshA: ArtMesh = {
    id: 'MeshFace',
    name: '脸部',
    parent: 'WarpHead',
    blend: 'NORMAL',
    alphaBlend: 'OVER',
    maskedBy: [],
    invertMask: false,
    geometry: {
      positions: [0.1, 0.1, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9],
      uvs: [0, 0, 1, 0, 1, 1, 0, 1],
      indices: [0, 1, 2, 0, 2, 3],
    },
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
    shapes: [
      {
        parameter: 'ParamSmile',
        keys: [0, 1],
        neutralIndex: 0,
        shapes: [
          null,
          { deltas: [0, 0, 0, 0, 0, -0.05, 0, -0.05], drawOrder: 500, opacity: 1, multiply: { ...RGB_WHITE }, screen: { ...RGB_BLACK } },
        ],
        limits: [],
      },
    ],
    userData: '',
  };
  const meshB: ArtMesh = {
    ...meshA,
    id: 'MeshHair',
    name: '刘海',
    parent: 'RotHair',
    geometry: {
      positions: [-40, 0, 40, 0, 40, 80, -40, 80],
      uvs: [0, 0, 1, 0, 1, 1, 0, 1],
      indices: [0, 1, 2, 0, 2, 3],
    },
    shapes: [],
    drawOrder: 520,
  };
  p.deformers = [warp, rot];
  p.meshes = [meshA, meshB];
  p.parts = [
    {
      id: 'PartHead',
      name: '头部部件',
      children: [{ kind: 'mesh', id: 'MeshFace' }, { kind: 'mesh', id: 'MeshHair' }],
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: 'PASS_THROUGH',
      drawOrder: 500,
      channels: {},
      composite: createDefaultComposite(),
      shapes: [],
    },
  ];
  p.rootChildren = [{ kind: 'part', id: 'PartHead' }];
  p.renderRoot.children = [{ kind: 'mesh', id: 'MeshFace' }, { kind: 'mesh', id: 'MeshHair' }];
  p.textures.pages = [{ width: 1024, height: 1024 }];
  p.physics.groups = [
    {
      id: 'PhysHair',
      name: '头发物理',
      inputs: [{ parameter: 'ParamAngleX', weight: 100, source: 'ANGLE', reflect: false }],
      outputs: [{ parameter: 'ParamHair', vertex: 1, scale: 1, weight: 100, source: 'ANGLE', reflect: false }],
      segments: [{ length: 10, mobility: 0.85, delay: 0.8, acceleration: 1 }],
      normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -30, angleDefault: 0, angleMax: 30 },
    },
  ];
  p.advanced.expressions = [
    { id: 'Smile', name: '微笑', fadeIn: 0.3, fadeOut: 0.3, parameters: [{ parameter: 'ParamSmile', blend: 'OVERWRITE', value: 1 }] },
  ];
  p.advanced.pose = { fadeIn: 0.5, groups: [[{ part: 'PartHead', links: [] }]] };
  p.hitAreas = [{ id: 'HitHead', name: '头部', meshes: ['MeshFace'] }];
  p.advanced.hitAreas = [{ id: 'HitHead', name: '头部', meshes: ['MeshFace'] }];
  p.clips = [
    {
      id: 'ClipIdle',
      name: 'Idle',
      group: 'Default',
      file: 'Idle.motion3.json',
      duration: 2,
      fps: 30,
      loop: true,
      fadeIn: null,
      fadeOut: null,
      curves: [
        {
          parameter: 'ParamAngleX',
          startTime: 0,
          startValue: 0,
          segments: [
            { kind: 'linear', time: 1, value: 20 },
            { kind: 'linear', time: 2, value: 0 },
          ],
          fadeIn: null,
          fadeOut: null,
        },
        // 刻意加入未知参数曲线，检验 can3Losses 显式报告。
        {
          parameter: 'ParamUnknownGhost',
          startTime: 0,
          startValue: 0,
          segments: [{ kind: 'linear', time: 1, value: 1 }],
          fadeIn: null,
          fadeOut: null,
        },
      ],
      events: [],
      targetCurves: [],
    },
  ];
  return p;
}

describe('Cubism roundtrip verifier', () => {
  test('完整合成工程 .cmo3/.moc3/.can3 往返通过并显式汇总 losses', () => {
    const p = makeFullRoundtripProject();
    const res = verifyCubismRoundtrip(p, { formats: ['cmo3', 'moc3', 'can3'], baseName: 'demo' });
    expect(res.passed).toBe(true);
    expect(res.cmo3?.ok).toBe(true);
    expect(res.cmo3?.caffValid).toBe(true);
    expect(res.cmo3?.maxVertexDriftPx).toBeLessThan(0.05);
    expect(res.cmo3?.maxOpacityDrift).toBeLessThan(0.001);
    expect(res.cmo3?.renderOrderMismatchCount).toBe(0);
    expect(res.cmo3?.renderOrderMismatches).toEqual([]);
    expect(res.cmo3?.entityDiffs.parameters.missingIds).toEqual([]);
    expect(res.cmo3?.entityDiffs.parts.missingIds).toEqual([]);
    expect(res.cmo3?.entityDiffs.deformers.missingIds).toEqual([]);
    expect(res.cmo3?.entityDiffs.meshes.missingIds).toEqual([]);
    // .cmo3 规范仅承载建模源数据，不内嵌运行时 sidecar（HitArea/Expression/Pose 由 .moc3 导出包承载）。
    expect(res.cmo3?.entityDiffs.hitAreas.missingIds).toEqual(['HitHead']);
    expect(res.cmo3?.entityDiffs.expressions.missingIds).toEqual(['Smile']);
    expect(res.moc3?.ok).toBe(true);
    expect(res.moc3?.aligned64).toBe(true);
    expect(res.moc3?.missingFileRefs).toEqual([]);
    expect(res.moc3?.sidecars.every((s) => s.jsonValid)).toBe(true);
    expect(res.moc3?.sidecars.some((s) => s.name.endsWith('.exp3.json'))).toBe(true);
    expect(res.moc3?.sidecars.some((s) => s.name.endsWith('.pose3.json'))).toBe(true);
    expect(res.can3?.ok).toBe(true);
    expect(res.can3?.caffValid).toBe(true);
    expect(res.can3?.losses.some((l) => l.note.includes('ParamUnknownGhost'))).toBe(true);
  });

  test('非法参数拒绝与无 clips 时 can3 显式 skipped', () => {
    const p = makeFullRoundtripProject();
    p.clips = [];
    expect(() => verifyCubismRoundtrip(p, { formats: [] })).toThrow(/非空/);
    expect(() => verifyCubismRoundtrip(p, { runtime: 'Cubism40' as never })).toThrow(/Cubism53\/Cubism50/);
    expect(() => verifyCubismRoundtrip(p, { vertexTolPx: -1 })).toThrow(/>= 0/);

    const res = verifyCubismRoundtrip(p, { formats: ['can3'] });
    expect(res.passed).toBe(true);
    expect(res.can3?.skipped).toBe(true);
    expect(res.can3?.reason).toBe('no_clips');
  });

  test('Batch 3A 审查回归：poses 严格校验、Glue ID Diff、Cubism50 版本核对与 visualDiff gating', async () => {
    const p = makeFullRoundtripProject();
    expect(() => verifyCubismRoundtrip(p, { poses: [{ ParamAngleX: Number.NaN }] })).toThrow(/INVALID_ROUNDTRIP_POSES/);
    expect(() => verifyCubismRoundtrip(p, { poses: [null as never] })).toThrow(/INVALID_ROUNDTRIP_POSES/);

    const c50 = verifyCubismRoundtrip(p, { formats: ['moc3', 'cmo3'], runtime: 'Cubism50', baseName: 'v50demo' });
    expect(c50.passed).toBe(true);
    expect(c50.moc3?.mocVersion).toBe(5);
    expect(Array.isArray(c50.cmo3?.entityDiffs.glues.missingIds)).toBe(true);
    expect(c50.cmo3?.topologyMismatches).toEqual([]);

    const { projectToRigIr } = await import('../src/core/rigIr');
    const { runCubismRoundtripCheck } = await import('../../../src/live2d-editor/roundtrip-service');
    const rigIr = projectToRigIr(p);

    expect(() =>
      runCubismRoundtripCheck(rigIr, { formats: ['moc3'], includeVisualDiff: true }),
    ).toThrow(/formats 包含 cmo3/);
    expect(() =>
      runCubismRoundtripCheck(rigIr, { poses: [{ ParamAngleX: Number.NaN }] }),
    ).toThrow(/有限数字/);

    // 刻意注入极端非法场景验证 visualDiff 不会在 cmo3 失败时静默回传。
    const badRig = structuredClone(rigIr);
    badRig.meshes[0]!.opacity = 0.5;
    const okCheck = runCubismRoundtripCheck(badRig, { formats: ['cmo3'], includeVisualDiff: true });
    expect(okCheck.report.cmo3?.ok).toBe(true);
    expect(okCheck.roundtripRigIr).toBeDefined();
  });

  test('绘制序回归：交错 PASS_THROUGH/ISOLATED 通过且失步 renderRoot 显式判失败', () => {
    const p = makeFullRoundtripProject();
    p.meshes[0]!.drawOrder = 159;
    p.meshes[1]!.drawOrder = 221;
    const midMesh: ArtMesh = { ...p.meshes[1]!, id: 'MeshMid', name: '中间层', parent: null, drawOrder: 168 };
    const isoMesh: ArtMesh = { ...p.meshes[1]!, id: 'MeshIso', name: '隔离层', parent: null, drawOrder: 300 };
    p.meshes.push(midMesh, isoMesh);
    p.parts = [
      {
        id: 'PartBow',
        name: '蝴蝶结穿透组',
        children: [{ kind: 'mesh', id: 'MeshHair' }, { kind: 'mesh', id: 'MeshFace' }],
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: 'PASS_THROUGH',
        drawOrder: 159,
        channels: {},
        composite: createDefaultComposite(),
        shapes: [],
      },
      {
        id: 'PartIso',
        name: '离屏隔离组',
        children: [{ kind: 'mesh', id: 'MeshIso' }],
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: 'ISOLATED',
        drawOrder: 300,
        channels: {},
        composite: { ...createDefaultComposite(), maskedByParts: ['PartBow'] },
        shapes: [],
      },
    ];
    p.rootChildren = [
      { kind: 'part', id: 'PartIso' },
      { kind: 'mesh', id: 'MeshMid' },
      { kind: 'part', id: 'PartBow' },
    ];
    p.renderRoot = deriveRenderRoot(p);
    const isoGroup = p.renderRoot.children.find((c) => c.kind === 'group' && c.part === 'PartIso');
    expect(isoGroup?.kind === 'group' ? isoGroup.composite?.maskedByParts : null).toEqual([]);
    expect(isoGroup?.kind === 'group' ? isoGroup.composite?.maskedBy.sort() : null).toEqual(['MeshFace', 'MeshHair']);

    const okRes = verifyCubismRoundtrip(p, { formats: ['cmo3', 'moc3'] });
    expect(okRes.passed).toBe(true);
    expect(okRes.cmo3?.renderOrderMismatchCount).toBe(0);
    expect(okRes.cmo3?.renderOrderMismatches).toEqual([]);
    expect(okRes.cmo3?.writeLosses.some((l) => l.code === 'PART_MASK_PARTS_DROPPED')).toBe(false);
    expect(
      okRes.cmo3?.reimportedProject?.parts.find((pt) => pt.id === 'PartIso')?.composite.maskedBy.slice().sort(),
    ).toEqual(['MeshFace', 'MeshHair']);
    expect(okRes.moc3?.topologyMismatches).toEqual([]);

    // H1 负向用例：不可解析的 maskedByParts 必须记录 PART_MASK_PARTS_DROPPED 并令 cmo3.ok/passed 失败。
    const badMask = structuredClone(p);
    badMask.parts.find((pt) => pt.id === 'PartIso')!.composite.maskedByParts = ['NonExistentPart'];
    const badMaskRes = verifyCubismRoundtrip(badMask, { formats: ['cmo3'] });
    expect(badMaskRes.passed).toBe(false);
    expect(badMaskRes.cmo3?.ok).toBe(false);
    expect(badMaskRes.cmo3?.writeLosses.some((l) => l.code === 'PART_MASK_PARTS_DROPPED')).toBe(true);

    // 反向用例：人为令 renderRoot 与 parts 失步，verifyCubismRoundtrip 必须判失败而非静默放行。
    const desynced = structuredClone(p);
    desynced.renderRoot.children = [
      {
        kind: 'group',
        part: 'PartBow',
        drawOrder: 159,
        channels: {},
        composite: null,
        children: [{ kind: 'mesh', id: 'MeshFace' }, { kind: 'mesh', id: 'MeshHair' }],
      },
      { kind: 'mesh', id: 'MeshMid' },
      {
        kind: 'group',
        part: 'PartIso',
        drawOrder: 300,
        channels: {},
        composite: { ...createDefaultComposite(), maskedBy: ['MeshFace', 'MeshHair'] },
        children: [{ kind: 'mesh', id: 'MeshIso' }],
      },
    ];
    const badRes = verifyCubismRoundtrip(desynced, { formats: ['cmo3'] });
    expect(badRes.passed).toBe(false);
    expect(badRes.cmo3?.ok).toBe(false);
    expect(badRes.cmo3?.renderOrderMismatchCount).toBeGreaterThan(0);
    expect(badRes.summary.failureReasons.some((r) => r.includes('renderOrder='))).toBe(true);
  });
});

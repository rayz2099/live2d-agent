import { describe, expect, test } from 'bun:test';
import {
  applyTwoBoneIkToKeyform,
  bakeTwoBoneIkToClip,
  createEmptyProject,
  createVariantSwitch,
  deleteExpression,
  deleteHitArea,
  evaluateExpressionParams,
  evaluateProject,
  getPoseDef,
  listExpressions,
  listHitAreas,
  resolvePosePartOpacities,
  setPoseDef,
  solveTwoBoneIk2d,
  upsertExpression,
  upsertHitArea,
  type ArtMesh,
  type Part,
  type RotationDeformer,
} from '../src/core';

function makeMesh(id: string, parent: string | null = null): ArtMesh {
  return {
    id,
    name: id,
    parent,
    blend: 'NORMAL',
    alphaBlend: 'OVER',
    maskedBy: [],
    invertMask: false,
    geometry: {
      positions: [0, 0, 20, 0, 20, 20, 0, 20],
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
    page: 0,
    tile: null,
    shapes: [],
    userData: '',
  };
}

function makePart(id: string, children: Part['children']): Part {
  return {
    id,
    name: id,
    children,
    visible: true,
    sketch: false,
    selectable: true,
    groupMode: 'PASS_THROUGH',
    drawOrder: 500,
    channels: {},
    composite: {
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      maskedByParts: [],
      invertMask: false,
      opacity: 1,
      multiply: { red: 1, green: 1, blue: 1 },
      screen: { red: 0, green: 0, blue: 0 },
    },
    shapes: [],
  };
}

function makeRot(
  id: string,
  parent: string | null,
  x: number,
  y: number,
  opts?: { flipX?: boolean; flipY?: boolean; scale?: number; angle?: number; param?: string; minDeg?: number; maxDeg?: number },
): RotationDeformer {
  const param = opts?.param;
  return {
    id,
    name: id,
    kind: 'rotation',
    parent,
    part: null,
    channels: {},
    opacity: 1,
    multiply: { red: 1, green: 1, blue: 1 },
    screen: { red: 0, green: 0, blue: 0 },
    selectable: true,
    visible: true,
    enabled: true,
    baseAngle: 0,
    flipX: opts?.flipX ?? false,
    flipY: opts?.flipY ?? false,
    shapes: [],
    pivot: param
      ? {
          axes: [{ parameter: param, keys: [-1, 0, 1] }],
          cells: [
            { coordinate: [0], form: { x, y, angle: opts?.minDeg ?? -90, scale: opts?.scale ?? 1 } },
            { coordinate: [1], form: { x, y, angle: opts?.angle ?? 0, scale: opts?.scale ?? 1 } },
            { coordinate: [2], form: { x, y, angle: opts?.maxDeg ?? 90, scale: opts?.scale ?? 1 } },
          ],
        }
      : { axes: [], cells: [{ coordinate: [], form: { x, y, angle: opts?.angle ?? 0, scale: opts?.scale ?? 1 } }] },
  };
}

function makeArmProject(opts?: { flipX?: boolean; flipY?: boolean; scale?: number; withParams?: boolean }) {
  const p = createEmptyProject();
  p.parameters = [
    { id: 'ParamArmL', name: '左臂', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] },
    { id: 'ParamElbowL', name: '左肘', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] },
    { id: 'ParamWristL', name: '左腕', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] },
  ];
  p.deformers = [
    makeRot('ShoulderL', null, 100, 100, {
      flipX: opts?.flipX,
      flipY: opts?.flipY,
      scale: opts?.scale,
      param: opts?.withParams ? 'ParamArmL' : undefined,
      minDeg: -120,
      maxDeg: 120,
    }),
    makeRot('JointL', 'ShoulderL', 100, 0, {
      param: opts?.withParams ? 'ParamElbowL' : undefined,
      minDeg: -140,
      maxDeg: 140,
    }),
    makeRot('WristL', 'JointL', 80, 0, {
      param: opts?.withParams ? 'ParamWristL' : undefined,
      minDeg: -180,
      maxDeg: 180,
    }),
  ];
  return p;
}

describe('variantOps (expressions / pose / variant switch / hitAreas)', () => {
  test('表情 CRUD、路径穿越防护与 ADD/MULTIPLY/OVERWRITE 混合语义', () => {
    const p = createEmptyProject();
    p.parameters = [
      { id: 'ParamSmile', name: '微笑', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamEyeOpen', name: '睁眼', min: 0, max: 1, default: 1, blend: false, repeat: false, keys: null },
      { id: 'ParamBlush', name: '脸红', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null },
    ];
    p.restPose = { ParamSmile: 0.2, ParamEyeOpen: 0.8, ParamBlush: 0 };

    expect(() => upsertExpression(p, { id: '../evil', parameters: [] })).toThrow(/非法路径字符/);
    expect(() =>
      upsertExpression(p, { id: 'BadParam', parameters: [{ parameter: 'Missing', blend: 'ADD', value: 1 }] }),
    ).toThrow(/不存在的参数/);

    const created = upsertExpression(p, {
      id: 'Smile',
      name: '开心',
      fadeIn: 0.3,
      fadeOut: 0.2,
      parameters: [
        { parameter: 'ParamSmile', blend: 'ADD', value: 0.5 },
        { parameter: 'ParamEyeOpen', blend: 'MULTIPLY', value: 0.5 },
        { parameter: 'ParamBlush', blend: 'OVERWRITE', value: 2 },
      ],
    });
    expect(created.created).toBe(true);
    expect(created.warnings.length).toBe(1);
    expect(() => upsertExpression(p, { id: 'Smile', parameters: [], replace: false })).toThrow(/已存在/);
    expect(listExpressions(p).count).toBe(1);

    const evalHalf = evaluateExpressionParams(p, 'Smile', { weight: 0.5 });
    expect(evalHalf.parameters.ParamSmile).toBeCloseTo(0.45, 5);
    expect(evalHalf.parameters.ParamEyeOpen).toBeCloseTo(0.6, 5);
    expect(evalHalf.parameters.ParamBlush).toBeCloseTo(1, 5);

    const evalFull = evaluateExpressionParams(p, 'Smile', { weight: 1 });
    expect(evalFull.parameters.ParamEyeOpen).toBeCloseTo(0.4, 5);

    expect(deleteExpression(p, 'Smile').deleted).toBe(true);
    expect(listExpressions(p).count).toBe(0);
  });

  test('Pose 互斥组校验与共享 link 优先级解析', () => {
    const p = createEmptyProject();
    p.parts = [
      makePart('ArmA', []),
      makePart('ArmB', []),
      makePart('SleeveShared', []),
      makePart('HandB', []),
    ];
    expect(getPoseDef(p).hasPose).toBe(false);
    expect(resolvePosePartOpacities(p, ['ArmA']).hasPose).toBe(false);

    expect(() =>
      setPoseDef(p, {
        groups: [[{ part: 'ArmA' }, { part: 'ArmA' }]],
      }),
    ).toThrow(/重复出现/);

    setPoseDef(p, {
      fadeIn: 0.4,
      groups: [[{ part: 'ArmA', links: ['SleeveShared'] }, { part: 'ArmB', links: ['SleeveShared', 'HandB'] }]],
    });
    const resB = resolvePosePartOpacities(p, ['ArmB']);
    expect(resB.partOpacities.ArmA).toBe(0);
    expect(resB.partOpacities.ArmB).toBe(1);
    expect(resB.partOpacities.HandB).toBe(1);
    // 共享 link 必须保持 1，不能被互斥项 ArmA 的置零覆盖。
    expect(resB.partOpacities.SleeveShared).toBe(1);

    const conflict = resolvePosePartOpacities(p, ['ArmA', 'ArmB']);
    expect(conflict.warnings.some((w) => w.includes('多个互斥部件'))).toBe(true);
  });

  test('跨 Pose 组共享 link 保持激活、setPoseDef 拒绝跨组主项 link 与 syncPose 清理旧主项冲突', () => {
    const p = createEmptyProject();
    p.parts = [
      makePart('GroupA', []),
      makePart('GroupB', []),
      makePart('GroupC', []),
      makePart('GroupD', []),
      makePart('SharedLink', []),
    ];
    p.meshes = [makeMesh('MeshA'), makeMesh('MeshB'), makeMesh('MeshC')];
    p.parts[0]!.children = [{ kind: 'mesh', id: 'MeshA' }];
    p.parts[1]!.children = [{ kind: 'mesh', id: 'MeshB' }];
    p.parts[2]!.children = [{ kind: 'mesh', id: 'MeshC' }];

    // 跨 Pose 组共享 link：后序组不能清零前序组选中的 SharedLink。
    setPoseDef(p, {
      groups: [
        [{ part: 'GroupA', links: ['SharedLink'] }, { part: 'GroupB', links: [] }],
        [{ part: 'GroupC', links: ['SharedLink'] }, { part: 'GroupD', links: [] }],
      ],
    });
    const resolved = resolvePosePartOpacities(p, ['GroupA', 'GroupD']);
    expect(resolved.partOpacities.GroupA).toBe(1);
    expect(resolved.partOpacities.GroupD).toBe(1);
    expect(resolved.partOpacities.SharedLink).toBe(1);

    // 禁止把别组主项作为 link。
    expect(() =>
      setPoseDef(p, {
        groups: [
          [{ part: 'GroupA', links: ['GroupC'] }],
          [{ part: 'GroupC', links: [] }],
        ],
      }),
    ).toThrow(/主项冲突/);

    // syncPose 需同步清理主项命中新组 links 的既有旧组。
    setPoseDef(p, { groups: [[{ part: 'GroupB', links: [] }]] });
    const switched = createVariantSwitch(p, {
      parameterId: 'ParamVarSync',
      variants: [{ parts: ['GroupA', 'GroupB'] }, { parts: ['GroupC'] }],
      syncPose: true,
    });
    expect(switched.poseSynced).toBe(true);
    expect(p.advanced.pose?.groups.length).toBe(1);
    expect(p.advanced.pose?.groups[0]![0]!.links).toEqual(['GroupB']);
  });

  test('createVariantSwitch 展开嵌套 Part 下属 ArtMesh 并在求值中真正切换显隐', () => {
    const p = createEmptyProject();
    p.meshes = [makeMesh('MeshA1'), makeMesh('MeshA2'), makeMesh('MeshB1')];
    p.parts = [
      makePart('PartASub', [{ kind: 'mesh', id: 'MeshA2' }]),
      makePart('PartA', [
        { kind: 'mesh', id: 'MeshA1' },
        { kind: 'part', id: 'PartASub' },
      ]),
      makePart('PartB', [{ kind: 'mesh', id: 'MeshB1' }]),
    ];
    p.renderRoot.children = [
      { kind: 'mesh', id: 'MeshA1' },
      { kind: 'mesh', id: 'MeshA2' },
      { kind: 'mesh', id: 'MeshB1' },
    ];

    const out = createVariantSwitch(p, {
      parameterId: 'ParamOutfit',
      variants: [
        { label: '常服', parts: ['PartA'] },
        { label: '礼服', parts: ['PartB'] },
      ],
      syncPose: true,
    });
    expect(out.meshCount).toBe(3);
    expect(out.poseSynced).toBe(true);

    const scene0 = evaluateProject(p, { ParamOutfit: 0 }, { bypassCache: true });
    expect(scene0.meshes.MeshA1!.opacity).toBe(1);
    expect(scene0.meshes.MeshA2!.opacity).toBe(1);
    expect(scene0.meshes.MeshB1!.opacity).toBe(0);

    const scene1 = evaluateProject(p, { ParamOutfit: 1 }, { bypassCache: true });
    expect(scene1.meshes.MeshA1!.opacity).toBe(0);
    expect(scene1.meshes.MeshA2!.opacity).toBe(0);
    expect(scene1.meshes.MeshB1!.opacity).toBe(1);

    expect(() =>
      createVariantSwitch(p, {
        parameterId: 'ParamOutfit2',
        variants: [{ meshes: ['MeshA1'] }, { meshes: ['MeshB1'] }],
      }),
    ).toThrow(/已被/);
  });

  test('HitArea CRUD 严格保持 project.hitAreas 与 advanced.hitAreas 同步', () => {
    const p = createEmptyProject();
    p.meshes = [makeMesh('Head'), makeMesh('Body')];
    expect(() => upsertHitArea(p, { id: '1Bad', meshes: ['Head'] })).toThrow(/Cubism ID/);
    upsertHitArea(p, { id: 'HitHead', name: '头部', meshes: ['Head'] });
    expect(listHitAreas(p).synced).toBe(true);
    expect(p.advanced.hitAreas).toEqual([{ id: 'HitHead', name: '头部', meshes: ['Head'] }]);

    deleteHitArea(p, 'HitHead');
    expect(listHitAreas(p).count).toBe(0);
    expect(p.advanced.hitAreas).toEqual([]);
  });
});

describe('ik2d (2-bone analytic IK)', () => {
  test('标准链路、flipY 与负缩放下 FK 残差 < 0.05px 且 keepEndWorldAngle 保持末端世界角', () => {
    for (const cfg of [
      { flipX: false, flipY: false, scale: 1 },
      { flipX: false, flipY: true, scale: 1 },
      { flipX: true, flipY: false, scale: -1 },
    ]) {
      const p = makeArmProject(cfg);
      const restScene = evaluateProject(p, {}, { bypassCache: true });
      const rootWorld = restScene.deformers.ShoulderL!.worldPivot!;
      const endWorldBefore = restScene.deformers.WristL!.angle;
      const target: [number, number] = [rootWorld[0] + 110 * cfg.scale, rootWorld[1] + 90 * (cfg.flipY ? -1 : 1)];

      const sol = solveTwoBoneIk2d(p, {
        rootId: 'ShoulderL',
        midId: 'JointL',
        endId: 'WristL',
        target,
        bendDirection: 'cw',
        keepEndWorldAngle: true,
      });
      expect(sol.reached).toBe(true);
      expect(sol.residualPx).toBeLessThan(0.05);
      expect((sol.solvedAngles.root - sol.baseAngles.root) + (sol.solvedAngles.mid - sol.baseAngles.mid) + (sol.solvedAngles.end! - sol.baseAngles.end!)).toBeCloseTo(0, 5);
      expect(Number.isFinite(endWorldBefore)).toBe(true);
    }
  });

  test('limits 截断、超距 unreachable 警告与 apply_ik 互斥校验', () => {
    const p = makeArmProject({ withParams: true });
    const far = solveTwoBoneIk2d(p, {
      rootId: 'ShoulderL',
      midId: 'JointL',
      endId: 'WristL',
      target: [900, 100],
    });
    expect(far.reached).toBe(false);
    expect(far.warnings.length).toBeGreaterThan(0);

    const limited = solveTwoBoneIk2d(p, {
      rootId: 'ShoulderL',
      midId: 'JointL',
      endId: 'WristL',
      target: [150, 220],
      limits: { rootMinDeg: -10, rootMaxDeg: 10 },
    });
    expect(limited.clampedByLimits).toBe(true);
    expect(Math.abs(limited.solvedAngles.root)).toBeLessThanOrEqual(10 + 1e-6);

    expect(() =>
      applyTwoBoneIkToKeyform(p, {
        rootId: 'ShoulderL',
        midId: 'JointL',
        endId: 'WristL',
        target: [200, 180],
      }),
    ).toThrow(/只能指定/);
    expect(() =>
      applyTwoBoneIkToKeyform(p, {
        rootId: 'ShoulderL',
        midId: 'JointL',
        endId: 'WristL',
        target: [200, 180],
        targetParams: { ParamArmL: 0.5 },
        blendShapeParam: 'ParamIk',
      }),
    ).toThrow(/只能指定/);
    expect(() =>
      applyTwoBoneIkToKeyform(p, {
        rootId: 'ShoulderL',
        midId: 'JointL',
        endId: 'WristL',
        target: [200, 180],
        targetParams: { ParamArmL: 0.5 },
      }),
    ).toThrow(/不存在关键点/);

    const applied = applyTwoBoneIkToKeyform(p, {
      rootId: 'ShoulderL',
      midId: 'JointL',
      endId: 'WristL',
      target: [200, 180],
      blendShapeParam: 'ParamIkReach',
    });
    expect(applied.targetMode).toBe('blendshape');
    expect(applied.writtenDeformers).toEqual(['ShoulderL', 'JointL']);
  });

  test('bakeTwoBoneIkToClip 逆解写入曲线并拒绝越界非循环时间范围', () => {
    const p = makeArmProject({ withParams: true });
    p.clips = [
      {
        id: 'ClipArm',
        name: 'ArmWave',
        group: 'Default',
        file: 'ArmWave.motion3.json',
        duration: 2,
        fps: 10,
        loop: false,
        fadeIn: null,
        fadeOut: null,
        curves: [],
        events: [],
        targetCurves: [],
      },
    ];
    expect(() =>
      bakeTwoBoneIkToClip(p, {
        clipId: 'ClipArm',
        rootId: 'ShoulderL',
        midId: 'JointL',
        endId: 'WristL',
        keyframes: [
          { time: 0, x: 240, y: 120 },
          { time: 3, x: 200, y: 180 },
        ],
      }),
    ).toThrow(/超出非循环片段时长/);

    const baked = bakeTwoBoneIkToClip(p, {
      clipId: 'ArmWave',
      rootId: 'ShoulderL',
      midId: 'JointL',
      endId: 'WristL',
      keepEndWorldAngle: true,
      keyframes: [
        { time: 0, x: 240, y: 140 },
        { time: 1, x: 200, y: 190 },
      ],
      fps: 10,
    });
    expect(baked.clipId).toBe('ClipArm');
    expect(baked.replacedParams).toEqual(['ParamArmL', 'ParamElbowL', 'ParamWristL']);
    expect(baked.maxResidualPx).toBeLessThan(0.1);
    expect(p.clips[0]!.curves.length).toBe(3);
  });

  test('H1/M6/H4 回归：独立关节参数 KeyGrid 写入、endLimits 门禁与 BlendShape-only 关键值采样', () => {
    const p = makeArmProject({ withParams: true });
    // M6：keepEndWorldAngle=false 时传 endMinDeg/endMaxDeg 必须显式报错。
    expect(() =>
      solveTwoBoneIk2d(p, {
        rootId: 'ShoulderL',
        midId: 'JointL',
        endId: 'WristL',
        target: [200, 180],
        keepEndWorldAngle: false,
        limits: { endMinDeg: 10, endMaxDeg: 20 },
      }),
    ).toThrow(/keepEndWorldAngle=true/);

    // H1：独立参数 ParamArmL/ParamElbowL 同时传入 targetParams 可分别写入各自变形器。
    const appliedGrid = applyTwoBoneIkToKeyform(p, {
      rootId: 'ShoulderL',
      midId: 'JointL',
      endId: 'WristL',
      target: [200, 180],
      targetParams: { ParamArmL: 1, ParamElbowL: 1 },
    });
    expect(appliedGrid.targetMode).toBe('keygrid');
    expect(appliedGrid.writtenDeformers).toEqual(['ShoulderL', 'JointL']);

    // 只命中 root 未命中 mid 应报错。
    expect(() =>
      applyTwoBoneIkToKeyform(p, {
        rootId: 'ShoulderL',
        midId: 'JointL',
        endId: 'WristL',
        target: [200, 180],
        targetParams: { ParamArmL: 1 },
      }),
    ).toThrow(/未命中任何 targetParams/);

    // 无关参数应报错。
    expect(() =>
      applyTwoBoneIkToKeyform(p, {
        rootId: 'ShoulderL',
        midId: 'JointL',
        endId: 'WristL',
        target: [200, 180],
        targetParams: { ParamArmL: 1, ParamElbowL: 1, ParamWristL: 1 },
      }),
    ).toThrow(/未绑定在目标关节链/);

    // H4：在 ParamArmL 上挂接 0.5 独有关键值的 BlendShape 角度尖峰，验证 bake 准确采集并反解。
    const p2 = makeArmProject({ withParams: true });
    p2.parameters[0]!.blend = true;
    const rootRot = p2.deformers[0] as RotationDeformer;
    // 在 0.5 处增加 +60° 额外角度 delta，使角度表在 0.5 出现显著拐点。
    rootRot.shapes = [
      {
        parameter: 'ParamArmL',
        keys: [0, 0.5],
        neutralIndex: 0,
        shapes: [
          null,
          { x: 100, y: 100, angle: 60, scale: 1, flipX: false, flipY: false, opacity: 1, multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 } },
        ],
        limits: [],
      },
    ];
    p2.clips = [
      {
        id: 'ClipBlend',
        name: 'Blend',
        group: 'Default',
        file: 'Blend.motion3.json',
        duration: 1,
        fps: 5,
        loop: false,
        fadeIn: null,
        fadeOut: null,
        curves: [],
        events: [],
        targetCurves: [],
      },
    ];
    // 目标设为大臂约 120° 的可达点，检查角度表包含 0.5 处叠加后的 +120°（Pivot=60 + Blend=+60）。
    const rad120 = (120 * Math.PI) / 180;
    const targetX = 100 + Math.cos(rad120) * 180;
    const targetY = 100 + Math.sin(rad120) * 180;
    bakeTwoBoneIkToClip(p2, {
      clipId: 'ClipBlend',
      rootId: 'ShoulderL',
      midId: 'JointL',
      endId: 'WristL',
      keyframes: [
        { time: 0, x: targetX, y: targetY },
        { time: 0.5, x: targetX, y: targetY },
      ],
      fps: 5,
    });
    const rootCurve = p2.clips[0]!.curves.find((c) => c.parameter === 'ParamArmL')!;
    expect(rootCurve.startValue).toBeCloseTo(0.5, 2);
  });
});

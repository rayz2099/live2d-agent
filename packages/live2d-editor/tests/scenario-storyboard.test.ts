import { describe, expect, test } from 'bun:test';
import {
  SCENARIO_WEIGHT_PROFILES,
  SCORING_SCENARIOS,
  createEmptyProject,
  evaluateScenarioScore,
  type ArtMesh,
  type WarpDeformer,
} from '../src/core';
import { selectStoryboardFrames } from '../src/render/motionStoryboard';

function makeWarp(id: string, paramId: string, shiftX: number, bendMidY = 0): WarpDeformer {
  return {
    id,
    name: id,
    kind: 'warp',
    parent: null,
    part: null,
    channels: {},
    opacity: 1,
    multiply: { red: 1, green: 1, blue: 1 },
    screen: { red: 0, green: 0, blue: 0 },
    selectable: true,
    visible: true,
    enabled: true,
    rows: 2,
    columns: 2,
    bilinear: false,
    shapes: [],
    lattice: {
      axes: [{ parameter: paramId, keys: [-1, 0, 1] }],
      cells: [-1, 0, 1].map((k, ki) => ({
        coordinate: [ki],
        form: {
          points: (() => {
            const pts: number[] = [];
            for (let r = 0; r <= 2; r++) {
              for (let c = 0; c <= 2; c++) {
                const u = c / 2;
                const v = r / 2;
                const dx = k * shiftX * v;
                // 中段鼓起造成明显去刚体非刚性内部曲率变化。
                const dy = k * bendMidY * (v === 0.5 ? 1 : 0);
                pts.push(100 + u * 200 + dx, 100 + v * 300 + dy);
              }
            }
            return pts;
          })(),
        },
      })),
    },
  };
}

function makeQuadInWarp(id: string, name: string, parent: string): ArtMesh {
  return {
    id,
    name,
    parent,
    blend: 'NORMAL',
    alphaBlend: 'OVER',
    maskedBy: [],
    invertMask: false,
    geometry: {
      positions: [0, 0, 1, 0, 1, 1, 0, 1, 0.5, 0.5],
      uvs: [0, 0, 1, 0, 1, 1, 0, 1, 0.5, 0.5],
      indices: [0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4],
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

function makeDemoProject() {
  const p = createEmptyProject(1024, 1024);
  p.parameters = [
    { id: 'ParamHair', name: '头发摆动', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] },
    { id: 'ParamEyeOpen', name: '睁眼', min: 0, max: 1, default: 1, blend: false, repeat: false, keys: [0, 1] },
  ];
  p.deformers = [makeWarp('WarpHair', 'ParamHair', 60, 45)];
  p.meshes = [
    makeQuadInWarp('MeshHair', '长卷发', 'WarpHair'),
    makeQuadInWarp('MeshEye', '左眼睑', 'WarpHair'),
  ];
  p.renderRoot.children = [
    { kind: 'mesh', id: 'MeshHair' },
    { kind: 'mesh', id: 'MeshEye' },
  ];
  p.clips = [
    {
      id: 'ClipWind',
      name: 'WindTest',
      group: 'Default',
      file: 'WindTest.motion3.json',
      duration: 4,
      fps: 15,
      loop: true,
      fadeIn: null,
      fadeOut: null,
      curves: [
        {
          parameter: 'ParamHair',
          startTime: 0,
          startValue: 0,
          segments: [
            { kind: 'linear', time: 1.5, value: 0.2 },
            // 在 1.6s 制造明显速度突变，便于 anomalies 命中。
            { kind: 'linear', time: 1.65, value: 1 },
            { kind: 'linear', time: 2.2, value: -0.9 },
            { kind: 'linear', time: 4, value: 0 },
          ],
          fadeIn: null,
          fadeOut: null,
        },
      ],
      events: [],
      targetCurves: [],
    },
    {
      id: 'ClipStill',
      name: 'Still',
      group: 'Default',
      file: 'Still.motion3.json',
      duration: 2,
      fps: 15,
      loop: false,
      fadeIn: null,
      fadeOut: null,
      curves: [
        {
          parameter: 'ParamHair',
          startTime: 0,
          startValue: 0,
          segments: [{ kind: 'linear', time: 2, value: 0.05 }],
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

describe('scenarioScoring', () => {
  test('4 种预设权重归一化为 1；wind_showcase 与 facial_closeup 区分明显且按指定 clip 计算 motionDynamics', () => {
    for (const s of SCORING_SCENARIOS) {
      const w = SCENARIO_WEIGHT_PROFILES[s];
      const sum =
        w.geometrySafety +
        w.anatomyIntegrity +
        w.materialCurvature +
        w.motionDynamics +
        w.facialExpressiveness +
        w.motionSmoothness;
      expect(sum).toBeCloseTo(1, 5);
    }

    const p = makeDemoProject();
    expect(() => evaluateScenarioScore(p, 'bad_scenario' as never)).toThrow(/未知评分场景/);

    const wind = evaluateScenarioScore(p, 'wind_showcase', { clipId: 'ClipWind' });
    const facial = evaluateScenarioScore(p, 'facial_closeup', { clipId: 'ClipWind' });
    const still = evaluateScenarioScore(p, 'commercial_promo', { clipId: 'ClipStill' });
    const active = evaluateScenarioScore(p, 'commercial_promo', { clipId: 'ClipWind' });

    expect(wind.clipId).toBe('ClipWind');
    expect(wind.subScores.materialCurvature).toBeGreaterThan(facial.subScores.facialExpressiveness);
    expect(wind.score).toBeGreaterThan(facial.score);
    expect(active.subScores.motionDynamics).toBeGreaterThan(still.subScores.motionDynamics);
    expect(wind.roleBreakdown.some((r) => r.role === 'flexible')).toBe(true);
    expect(wind.roleBreakdown.some((r) => r.role === 'facial')).toBe(true);
  });

  test('无面部参数与柔性层时不误罚分，自动重归一化 effectiveWeights', () => {
    const p = createEmptyProject(512, 512);
    p.parameters = [{ id: 'ParamBox', name: '箱子', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] }];
    p.deformers = [makeWarp('WarpBox', 'ParamBox', 20, 0)];
    p.meshes = [makeQuadInWarp('MeshBox', '木箱', 'WarpBox')];
    const report = evaluateScenarioScore(p, 'facial_closeup');
    expect(report.facialDetail.applicable).toBe(false);
    expect(report.effectiveWeights.facialExpressiveness).toBe(0);
    expect(report.effectiveWeights.materialCurvature).toBe(0);
    const activeSum =
      report.effectiveWeights.geometrySafety +
      report.effectiveWeights.anatomyIntegrity +
      report.effectiveWeights.motionDynamics +
      report.effectiveWeights.motionSmoothness;
    expect(activeSum).toBeCloseTo(1, 2);
  });
});

describe('motionStoryboard selectStoryboardFrames', () => {
  test('anomalies/peaks/uniform 三模式、时间升序与非法参数拦截', () => {
    const p = makeDemoProject();

    expect(() => selectStoryboardFrames(p, { clipId: 'MissingClip' })).toThrow(/未找到动作片段/);
    expect(() => selectStoryboardFrames(p, { clipId: 'ClipWind', count: 1 })).toThrow(/2\.\.16/);
    expect(() => selectStoryboardFrames(p, { clipId: 'ClipWind', fps: 0 })).toThrow(/0, 60/);
    expect(() => selectStoryboardFrames(p, { clipId: 'ClipStill', startTime: 0, endTime: 3 })).toThrow(/超出非循环片段时长/);
    expect(() => selectStoryboardFrames(p, { clipId: 'ClipWind', startTime: 2, endTime: 1 })).toThrow(/无效/);

    const uniform = selectStoryboardFrames(p, { clipId: 'ClipWind', focus: 'uniform', count: 5, fps: 10 });
    expect(uniform.frames.length).toBe(5);
    expect(uniform.frames[0]!.time).toBe(0);
    expect(uniform.frames[4]!.time).toBe(4);
    expect(uniform.frames.every((f) => f.severity === 'uniform')).toBe(true);

    const peaks = selectStoryboardFrames(p, { clipId: 'ClipWind', focus: 'peaks', count: 4, fps: 15, target: 'MeshHair' });
    expect(peaks.frames.length).toBe(4);
    for (let i = 1; i < peaks.frames.length; i++) {
      expect(peaks.frames[i]!.time).toBeGreaterThan(peaks.frames[i - 1]!.time);
    }

    const anomalies = selectStoryboardFrames(p, { clipId: 'ClipWind', focus: 'anomalies', count: 6, fps: 20, target: 'MeshHair' });
    expect(anomalies.frames.length).toBe(6);
    expect(anomalies.issueCount).toBeGreaterThan(0);
    expect(anomalies.frames.some((f) => f.severity === 'high' || f.severity === 'medium')).toBe(true);
    // 验证顿挫高发窗口（1.4s ~ 2.4s）被选中。
    expect(anomalies.frames.some((f) => f.time >= 1.4 && f.time <= 2.4)).toBe(true);
  });

  test('Batch 2B 审查回归：H1 末帧残余 dt、M1 analyzedCount、M2 Bezier 极值、M3 去重、M7 采样上限、L1 权重精确归一化、L2 非法 columns', async () => {
    const p = makeDemoProject();
    // M3：短时间轴不足 count 时报错拒绝重复帧。
    expect(() =>
      selectStoryboardFrames(p, { clipId: 'ClipWind', startTime: 0, endTime: 0.1, fps: 1, focus: 'uniform', count: 5 }),
    ).toThrow(/超过区间可用采样帧数/);
    // M7：循环片段超大区间被采样上限拦截。
    expect(() =>
      selectStoryboardFrames(p, { clipId: 'ClipWind', startTime: 0, endTime: 100_000, fps: 60 }),
    ).toThrow(/超出上限/);
    // L2：captureMotionStoryboard 自身拒绝非整数 columns。
    const { captureMotionStoryboard } = await import('../src/render/motionStoryboard');
    expect(() =>
      captureMotionStoryboard(p, { pageCount: 0, getCanvas: () => null } as never, { clipId: 'ClipWind', columns: 2.5 }),
    ).toThrow(/1\.\.6/);

    // H1：非整数末尾 [0, 0.25] @ 10fps 下含物理步进（0.1, 0.1, 0.05）不越界。
    p.physics.groups = [
      {
        id: 'PgHair',
        name: 'HairPhys',
        inputs: [{ parameter: 'ParamHair', weight: 100, source: 'ANGLE', reflect: false }],
        outputs: [{ parameter: 'ParamHair', vertex: 1, scale: 1, weight: 100, source: 'ANGLE', reflect: false }],
        segments: [{ length: 10, mobility: 0.85, delay: 0.8, acceleration: 1 }],
        normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -30, angleDefault: 0, angleMax: 30 },
      },
    ];
    const fineRef = selectStoryboardFrames(p, {
      clipId: 'ClipWind',
      startTime: 0,
      endTime: 0.25,
      fps: 20,
      focus: 'uniform',
      count: 6,
      includePhysics: true,
    });
    const nonInt = selectStoryboardFrames(p, {
      clipId: 'ClipWind',
      startTime: 0,
      endTime: 0.25,
      fps: 10,
      focus: 'uniform',
      count: 4,
      includePhysics: true,
    });
    expect(nonInt.frames[nonInt.frames.length - 1]!.time).toBe(0.25);
    expect(Math.abs(nonInt.frames[nonInt.frames.length - 1]!.params.ParamHair! - fineRef.frames[fineRef.frames.length - 1]!.params.ParamHair!)).toBeLessThan(0.05);

    // M2：Bezier 曲线起止皆 0 但内部极值非零时正确计算面部行程。
    const pFacial = createEmptyProject(512, 512);
    pFacial.parameters = [
      { id: 'ParamSmile', name: '微笑', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    ];
    pFacial.deformers = [makeWarp('WarpF', 'ParamSmile', 20, 0)];
    pFacial.meshes = [makeQuadInWarp('MeshEye', '左眼睑', 'WarpF')];
    pFacial.renderRoot.children = [{ kind: 'mesh', id: 'MeshEye' }];
    pFacial.clips = [
      {
        id: 'ClipFace',
        name: 'Face',
        group: 'Default',
        file: 'Face.motion3.json',
        duration: 2,
        fps: 15,
        loop: false,
        fadeIn: null,
        fadeOut: null,
        curves: [
          {
            parameter: 'ParamSmile',
            startTime: 0,
            startValue: 0,
            segments: [{ kind: 'bezier', c1Time: 0.6, c1Value: 1, c2Time: 1.4, c2Value: 1, time: 2, value: 0 }],
            fadeIn: null,
            fadeOut: null,
          },
        ],
        events: [],
        targetCurves: [],
      },
    ];
    const facialReport = evaluateScenarioScore(pFacial, 'facial_closeup', { clipId: 'ClipFace' });
    expect(facialReport.facialDetail.avgFacialRangePct).toBeGreaterThan(30);
    // L1：effectiveWeights 之和精确归一化为 1。
    const wSum = Object.values(facialReport.effectiveWeights).reduce((s, v) => s + v, 0);
    expect(wSum).toBeCloseTo(1, 5);

    // M1：30 个 flexible 网格但 analyzeClipMotion 仅采样上限时，avgDispPx 分母使用 analyzedCount。
    const pMany = createEmptyProject(512, 512);
    pMany.parameters = [{ id: 'ParamHair', name: '发', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] }];
    pMany.deformers = [makeWarp('WarpH', 'ParamHair', 40, 20)];
    pMany.meshes = Array.from({ length: 30 }, (_, i) => makeQuadInWarp(`Hair${i}`, `发丝${i}`, 'WarpH'));
    pMany.renderRoot.children = pMany.meshes.map((m) => ({ kind: 'mesh', id: m.id }));
    pMany.clips = [p.clips[0]!];
    const manyReport = evaluateScenarioScore(pMany, 'wind_showcase', { clipId: 'ClipWind' });
    const flexRole = manyReport.roleBreakdown.find((r) => r.role === 'flexible')!;
    expect(flexRole.count).toBe(30);
    expect(flexRole.analyzedCount).toBeLessThanOrEqual(24);
    expect(flexRole.analyzedCount).toBeGreaterThan(0);
    expect(flexRole.avgDispPx).toBeGreaterThan(0);
  });
});

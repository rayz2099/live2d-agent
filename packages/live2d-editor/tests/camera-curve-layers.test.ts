import { describe, expect, test } from 'bun:test';
import {
  bakeAnimationLayersToClip,
  createAnimationLayer,
  deleteAnimationLayer,
  listAnimationLayers,
  setLayerCurve,
  updateAnimationLayer,
} from '../src/core/animationLayers';
import {
  evaluateCameraAtTime,
  findCameraTrack,
  findCameraTrackForClip,
  roiToCameraView,
  rotateEvaluatedSceneAround,
  sampleCameraPose,
  validateWorldRoi,
} from '../src/core/camera';
import { editCurveSegmentHandles, readFullClipCurve, smoothClipCurve } from '../src/core/curveEdit';
import { evaluateProject } from '../src/core/eval';
import { createEmptyProject, type Live2dProject } from '../src/core/model';
import { evaluateClip, evaluateCurve, isClipBezierRestricted } from '../src/core/motion';
import { readCaff } from '../src/cubism/caff/caff';
import { collectCan3Losses, writeCan3 } from '../src/cubism/can3/can3-writer';
import {
  buildPixelCoverageSchedule,
  coalesceExposedTimeRanges,
  findLargestOpaqueInsetRect,
} from '../src/render/pixelCoverage';

function makeProject(): Live2dProject {
  const project = createEmptyProject();
  project.canvas = { ...project.canvas, width: 1000, height: 1000 };
  project.parameters = [
    {
      id: 'ParamBodyX',
      name: '身体左右',
      min: -10,
      max: 10,
      default: 0,
      blend: false,
      repeat: false,
      keys: null,
    },
    {
      id: 'ParamHair',
      name: '发丝摆动',
      min: -1,
      max: 1,
      default: 0,
      blend: false,
      repeat: false,
      keys: null,
    },
  ];
  project.clips = [
    {
      id: 'Clip_Test',
      name: 'Test',
      group: 'Default',
      file: 'Test.motion3.json',
      duration: 4,
      fps: 30,
      loop: false,
      fadeIn: null,
      fadeOut: null,
      restrictedBeziers: true,
      curves: [
        {
          parameter: 'ParamBodyX',
          startTime: 0,
          startValue: 0,
          segments: [
            // 0 -> 1s 斜率 = +6
            { kind: 'linear', time: 1, value: 6 },
            // 1 -> 2s 尖峰抖动
            { kind: 'linear', time: 2, value: -2 },
            // 2 -> 3s 回到高值
            { kind: 'linear', time: 3, value: 4 },
            // 3 -> 4s 斜率 = -4
            { kind: 'linear', time: 4, value: 0 },
          ],
          fadeIn: null,
          fadeOut: null,
        },
      ],
      events: [],
      targetCurves: [],
    },
  ];
  return project;
}

describe('curveEdit: readFullClipCurve / editCurveSegmentHandles / boundary slope continuity', () => {
  test('smoothClipCurve 默认保护区间边界斜率且不改动区间外线段', () => {
    const project = makeProject();
    const origSeg0 = structuredClone(project.clips[0]!.curves[0]!.segments[0]!);
    const origSeg3 = structuredClone(project.clips[0]!.curves[0]!.segments[3]!);

    const out = smoothClipCurve(project, {
      clipId: 'Clip_Test',
      parameterId: 'ParamBodyX',
      startTime: 1,
      endTime: 3,
      continuity: 'C2',
      preventOvershoot: false,
      preserveBoundaryContinuity: true,
    });

    expect(out.modified).toBe(true);
    expect(out.boundaryContinuity?.leftPreserved).toBe(true);
    expect(out.boundaryContinuity?.rightPreserved).toBe(true);
    expect(Math.abs(out.boundaryContinuity!.leftSlopeActual! - out.boundaryContinuity!.leftSlopeTarget!)).toBeLessThan(1e-3);
    expect(Math.abs(out.boundaryContinuity!.rightSlopeActual! - out.boundaryContinuity!.rightSlopeTarget!)).toBeLessThan(1e-3);
    expect(out.boundaryContinuity!.leftSlopeTarget).toBeCloseTo(6, 3);
    expect(out.boundaryContinuity!.rightSlopeTarget).toBeCloseTo(-4, 3);

    const segs = project.clips[0]!.curves[0]!.segments;
    expect(segs[0]).toEqual(origSeg0);
    expect(segs[segs.length - 1]).toEqual(origSeg3);
  });

  test('readFullClipCurve 与 editCurveSegmentHandles 严格遵守 restrictedBeziers 契约与参数范围钳制', () => {
    const project = makeProject();
    const full = readFullClipCurve(project, { clipId: 'Clip_Test', parameterId: 'ParamBodyX', startTime: 0.5, endTime: 2.5 });
    expect(full.restrictedBeziers).toBe(true);
    expect(full.segments.length).toBeGreaterThanOrEqual(2);

    // 默认开启 restrictedBeziers 时拒绝偏离 1/3 时间的控制柄
    expect(() =>
      editCurveSegmentHandles(project, {
        clipId: 'Clip_Test',
        parameterId: 'ParamBodyX',
        edits: [{ segmentIndex: 0, kind: 'bezier', c1Time: 0.1, c1Value: 2, c2Time: 0.9, c2Value: 4 }],
      }),
    ).toThrow(/restrictedBeziers/);

    // 显式省略 c1Time/c2Time 仅改控制柄纵坐标并钳制至 [-10, 10]
    const clamped = editCurveSegmentHandles(project, {
      clipId: 'Clip_Test',
      parameterId: 'ParamBodyX',
      edits: [{ segmentIndex: 0, kind: 'bezier', c1Value: 99, c2Value: -50, value: 15 }],
    });
    expect(clamped.maxValue).toBeLessThanOrEqual(10);
    expect(clamped.minValue).toBeGreaterThanOrEqual(-10);
    const s0 = project.clips[0]!.curves[0]!.segments[0]!;
    expect(s0.kind).toBe('bezier');
    if (s0.kind === 'bezier') {
      expect(s0.c1Time).toBeCloseTo(1 / 3, 4);
      expect(s0.c2Time).toBeCloseTo(2 / 3, 4);
      expect(s0.c1Value).toBe(10);
      expect(s0.c2Value).toBe(-10);
      expect(s0.value).toBe(10);
    }

    // allowUnrestricted=true 允许自由时间控制柄并关闭 restrictedBeziers
    editCurveSegmentHandles(project, {
      clipId: 'Clip_Test',
      parameterId: 'ParamBodyX',
      allowUnrestricted: true,
      edits: [{ segmentIndex: 1, kind: 'bezier', c1Time: 1.15, c1Value: 2, c2Time: 1.85, c2Value: -1 }],
    });
    expect(project.clips[0]!.restrictedBeziers).toBe(false);
  });

  test('H1/M4：未设置 restrictedBeziers 默认一致为 true，且非法字符串控制柄预校验拒写不产生半修改', () => {
    const project = makeProject();
    delete project.clips[0]!.restrictedBeziers;
    expect(isClipBezierRestricted(project.clips[0]!)).toBe(true);
    const full = readFullClipCurve(project, { clipId: 'Clip_Test', parameterId: 'ParamBodyX' });
    expect(full.restrictedBeziers).toBe(true);

    // 非均匀控制柄在未设 restrictedBeziers 时按限制型 1/3、2/3 求解，与 evaluateClip 一致
    project.clips[0]!.curves[0]!.segments[0] = {
      kind: 'bezier',
      c1Time: 0.05,
      c1Value: 5,
      c2Time: 0.95,
      c2Value: 5,
      time: 1,
      value: 6,
    };
    const clipEval = evaluateClip(project.clips[0]!, 0.5, {});
    const directEval = evaluateCurve(project.clips[0]!.curves[0]!, 0.5, true);
    expect(clipEval.parameters.ParamBodyX).toBeCloseTo(directEval, 6);

    // M4：第 2 项非法字符串时，第 1 项不得提前落盘，曲线保持原样
    const before = structuredClone(project.clips[0]!.curves[0]!.segments);
    expect(() =>
      editCurveSegmentHandles(project, {
        clipId: 'Clip_Test',
        parameterId: 'ParamBodyX',
        edits: [
          { segmentIndex: 0, kind: 'linear', value: 2 },
          { segmentIndex: 1, kind: 'bezier', c1Value: 'invalid' as unknown as number },
        ],
      }),
    ).toThrow(/有限数字/);
    expect(project.clips[0]!.curves[0]!.segments).toEqual(before);
  });
});

describe('camera: ROI mapping / interpolation / scene rotation / .can3 sync', () => {
  test('validateWorldRoi 与 roiToCameraView 区分 cover 与 contain 缩放', () => {
    const roi = validateWorldRoi({ x: 100, y: 200, width: 400, height: 200 });
    const cover = roiToCameraView(roi, 400, 400, 'cover');
    const contain = roiToCameraView(roi, 400, 400, 'contain');
    expect(cover.x).toBe(300);
    expect(cover.y).toBe(300);
    expect(cover.scale).toBeCloseTo(2, 5);
    expect(contain.scale).toBeCloseTo(1, 5);
    expect(() => validateWorldRoi({ x: 0, y: 0, width: 0, height: 10 })).toThrow();
  });

  test('CameraTrack 关键帧缓动插值、场景旋转与 .can3 首帧构图同步', () => {
    const project = makeProject();
    project.meshes.push({
      id: 'MeshA',
      name: '主体',
      parent: null,
      tile: '',
      drawOrder: 100,
      opacity: 1,
      visible: true,
      blend: 'NORMAL',
      alphaBlend: 'NORMAL',
      maskedBy: [],
      invertMask: false,
      culling: false,
      geometry: { positions: [100, 0, 100, 10, 110, 0], uvs: [0, 0, 0, 1, 1, 0], indices: [0, 1, 2] },
      offsets: null,
      shapes: [],
      channels: {},
    });
    project.authoring.cameras = [
      {
        id: 'Cam_Main',
        name: '主镜头',
        width: 1080,
        height: 1920,
        clipId: 'Clip_Test',
        keyframes: [
          { time: 0, x: 520, y: 480, zoom: 1.5, rotation: 15, easing: 'linear' },
          { time: 2, x: 600, y: 500, zoom: 2.0, rotation: 0, easing: 'stepped' },
        ],
      },
    ];

    expect(findCameraTrack(project, '主镜头')?.id).toBe('Cam_Main');
    expect(findCameraTrackForClip(project, 'Clip_Test')?.id).toBe('Cam_Main');

    const p0 = sampleCameraPose(project.authoring.cameras[0]!, 0);
    expect(p0.zoom).toBe(1.5);
    expect(sampleCameraPose(project.authoring.cameras[0]!, 1.5).x).toBe(520); // stepped 在末帧前保持首值
    expect(sampleCameraPose(project.authoring.cameras[0]!, 2).x).toBe(600);

    const evalCam = evaluateCameraAtTime(project.authoring.cameras[0]!, project, 0, 540, 960);
    expect(evalCam.camera.scale).toBeCloseTo(0.75, 4);
    expect(evalCam.rotationDeg).toBe(15);

    const scene = evaluateProject(project, {});
    const rotated = rotateEvaluatedSceneAround(scene, 0, 0, 90);
    // 场景绕 (0,0) 反向旋转 -90°：(100,0) -> (0,-100)
    expect(rotated.meshes.MeshA!.positions[0]).toBeCloseTo(0, 4);
    expect(rotated.meshes.MeshA!.positions[1]).toBeCloseTo(-100, 4);

    // .can3 写出首帧 CImageCanvas 与 CMvEffect_VisualDefault，且记录多关键帧镜头损失
    const can3Bytes = writeCan3(project, 'demo.cmo3');
    expect(can3Bytes).not.toBeNull();
    const archive = readCaff(can3Bytes!);
    const mainXml = new TextDecoder().decode(archive.entries[0]!.content);
    expect(mainXml).toContain('<i xs.n="pixelWidth">1080</i>');
    expect(mainXml).toContain('<i xs.n="pixelHeight">1920</i>');
    // basePt = (canvasWidth*0.5 - initCam.x) * zoom = (500-520)*1.5 = -30, (500-480)*1.5 = 30
    expect(mainXml).toContain('<GVector2 xs.n="basePt"><f xs.n="x">-30.0</f><f xs.n="y">30.0</f></GVector2>');

    const losses = collectCan3Losses(project);
    expect(losses.some((l) => l.clipId === 'Clip_Test' && l.handling === 'DROPPED' && l.note.includes('Cam_Main'))).toBe(true);
  });
});

describe('animationLayers: 非破坏分层与 Cubism 兼容烘焙', () => {
  test('override / additive / weight / solo / locked 及 bake 零导出损耗', () => {
    const project = makeProject();
    const created = createAnimationLayer(project, { clipId: 'Clip_Test', name: 'AddWave', mode: 'additive', weight: 0.5 });
    expect(listAnimationLayers(project, 'Clip_Test').layerCount).toBe(2); // 自动迁入 Base + AddWave

    setLayerCurve(project, {
      clipId: 'Clip_Test',
      layerId: created.layer.id,
      curve: {
        parameter: 'ParamBodyX',
        startTime: 0,
        startValue: 2,
        segments: [{ kind: 'linear', time: 4, value: 2 }],
        fadeIn: null,
        fadeOut: null,
      },
    });

    // 锁定后拒绝修改曲线或删除
    updateAnimationLayer(project, { clipId: 'Clip_Test', layerId: created.layer.id, locked: true });
    expect(() => deleteAnimationLayer(project, { clipId: 'Clip_Test', layerId: created.layer.id })).toThrow(/已锁定/);
    expect(() =>
      setLayerCurve(project, {
        clipId: 'Clip_Test',
        layerId: created.layer.id,
        curve: { parameter: 'ParamBodyX', startTime: 0, startValue: 0, segments: [{ kind: 'linear', time: 4, value: 0 }], fadeIn: null, fadeOut: null },
      }),
    ).toThrow(/已锁定/);

    // Base(t=0)=0 + AddWave(2)*0.5 = 1
    const baked = bakeAnimationLayersToClip(project, { clipId: 'Clip_Test', sampleRate: 10 });
    expect(baked.bakedParameters).toBe(1);
    const bodyCurve = project.clips[0]!.curves.find((c) => c.parameter === 'ParamBodyX')!;
    expect(evaluateCurve(bodyCurve, 0, true)).toBeCloseTo(1, 2);

    // 开启 solo 仅保留 AddWave * 0.5 = 1（忽略 Base 在 t=1 的 6）
    updateAnimationLayer(project, { clipId: 'Clip_Test', layerId: created.layer.id, solo: true });
    bakeAnimationLayersToClip(project, { clipId: 'Clip_Test', sampleRate: 10 });
    const soloCurve = project.clips[0]!.curves.find((c) => c.parameter === 'ParamBodyX')!;
    expect(evaluateCurve(soloCurve, 1, true)).toBeCloseTo(1, 2);

    // 烘焙后 .can3 导出零动画层相关损失
    const losses = collectCan3Losses(project);
    expect(losses.length).toBe(0);
    expect(writeCan3(project, 'demo.cmo3')).not.toBeNull();

    // M2：解锁后未知参数仍不得写入动画层曲线
    updateAnimationLayer(project, { clipId: 'Clip_Test', layerId: created.layer.id, locked: false });
    expect(() =>
      setLayerCurve(project, {
        clipId: 'Clip_Test',
        layerId: created.layer.id,
        curve: { parameter: 'ParamTypo', startTime: 0, startValue: 0, segments: [{ kind: 'linear', time: 1, value: 1 }], fadeIn: null, fadeOut: null },
      }),
    ).toThrow(/不存在的参数/);
  });
});

describe('pixelCoverage: findLargestOpaqueInsetRect / schedule / ranges', () => {
  test('从带漏边透明框的全时域掩码收缩求解最大不透明内接框', () => {
    const w = 64;
    const h = 64;
    const mask = new Uint8Array(w * h);
    for (let y = 6; y <= 55; y++) {
      for (let x = 4; x <= 59; x++) {
        mask[y * w + x] = 1;
      }
    }
    const rect = findLargestOpaqueInsetRect(mask, w, h, 0.99);
    expect(rect).not.toBeNull();
    expect(rect!.x0).toBe(4);
    expect(rect!.x1).toBe(59);
    expect(rect!.y0).toBe(6);
    expect(rect!.y1).toBe(55);
  });

  test('buildPixelCoverageSchedule 支持逐帧 451 帧全扫、区间切片、超限报错与 sampled 模式', () => {
    const full = buildPixelCoverageSchedule({ duration: 15, fps: 30 }, { scanMode: 'frame_by_frame', fps: 30 });
    expect(full.scanMode).toBe('frame_by_frame');
    expect(full.fps).toBe(30);
    expect(full.times.length).toBe(451);
    expect(full.times[0]).toBe(0);
    expect(full.times[450]).toBe(15);

    const sliced = buildPixelCoverageSchedule({ duration: 15, fps: 30 }, { startTime: 2, endTime: 5, fps: 30 });
    expect(sliced.scanMode).toBe('frame_by_frame');
    expect(sliced.times.length).toBe(91);
    expect(sliced.range).toEqual([2, 5]);

    const sampled = buildPixelCoverageSchedule({ duration: 15, fps: 30 }, { scanMode: 'sampled', sampleCount: 16 });
    expect(sampled.scanMode).toBe('sampled');
    expect(sampled.times.length).toBe(16);

    expect(() =>
      buildPixelCoverageSchedule({ duration: 40, fps: 60 }, { scanMode: 'frame_by_frame', fps: 60 }),
    ).toThrow(/超出上限/);
  });

  test('coalesceExposedTimeRanges 正确合并连续漏边区间与边缘集合', () => {
    const ranges = coalesceExposedTimeRanges([
      { time: 0, edges: [] },
      { time: 0.1, edges: ['left'] },
      { time: 0.2, edges: ['left', 'top'] },
      { time: 0.3, edges: [] },
      { time: 1.0, edges: ['right'] },
    ]);
    expect(ranges.length).toBe(2);
    expect(ranges[0]!.start).toBe(0.1);
    expect(ranges[0]!.end).toBe(0.2);
    expect(ranges[0]!.edges.sort()).toEqual(['left', 'top']);
    expect(ranges[1]).toEqual({ start: 1, end: 1, edges: ['right'] });
  });
});

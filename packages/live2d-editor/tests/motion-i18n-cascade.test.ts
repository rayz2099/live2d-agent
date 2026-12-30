import { describe, expect, test } from 'bun:test';
import { evaluateProject } from '../src/core/eval';
import {
  ALPHA_BLEND_VALUES,
  COLOR_BLEND_VALUES,
  RGB_BLACK,
  RGB_WHITE,
  createEmptyProject,
} from '../src/core/model';
import type { ArtMesh, GroupMode, Part } from '../src/core/model';
import {
  ALPHA_BLEND_LABELS,
  BACKDROP_LABELS,
  COLOR_BLEND_LABELS,
  DEFORMER_KIND_LABELS,
  EASING_LABELS,
  GROUP_MODE_LABELS,
} from '../src/editor/i18n';
import { buildCurveSvgPath } from '../src/editor/panels/TimelinePanel';
import {
  createClip,
  findEnclosingSegmentIndex,
  moveKeyframe,
  upsertKeyframe,
} from '../src/store/actions/motion';
import type { EasingMode } from '../src/store/actions/motion';
import { docStore } from '../src/store/doc';
import type { BackdropMode } from '../src/store/types';

function makeMesh(id: string): ArtMesh {
  return {
    id,
    name: id,
    parent: null,
    blend: 'NORMAL',
    alphaBlend: 'OVER',
    maskedBy: [],
    invertMask: false,
    geometry: {
      positions: [0, 0, 10, 0, 10, 10],
      uvs: [0, 0, 1, 0, 1, 1],
      indices: [0, 1, 2],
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
    shapes: [],
    userData: '',
  };
}

function makePart(id: string, groupMode: GroupMode, children: Part['children']): Part {
  return {
    id,
    name: id,
    children,
    visible: true,
    selectable: true,
    drawOrder: 500,
    channels: {},
    shapes: [],
    groupMode,
    composite: {
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      opacity: 1,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
      maskedBy: [],
      maskedByParts: [],
      invertMask: false,
    },
  };
}

function assertBezierMonotonic(curve: ReturnType<typeof docStore.get>['clips'][number]['curves'][number]) {
  let prevTime = curve.startTime;
  for (const seg of curve.segments) {
    expect(seg.time).toBeGreaterThan(prevTime);
    if (seg.kind === 'bezier') {
      expect(seg.c1Time).toBeGreaterThanOrEqual(prevTime - 1e-9);
      expect(seg.c1Time).toBeLessThanOrEqual(seg.time + 1e-9);
      expect(seg.c2Time).toBeGreaterThanOrEqual(prevTime - 1e-9);
      expect(seg.c2Time).toBeLessThanOrEqual(seg.time + 1e-9);
    }
    prevTime = seg.time;
  }
}

describe('i18n 中文字典完整性', () => {
  test('完整覆盖颜色混合、透明混合、缓动、分组与背景模式且无空值', () => {
    for (const m of COLOR_BLEND_VALUES) {
      expect(COLOR_BLEND_LABELS[m]?.trim().length).toBeGreaterThan(0);
    }
    for (const m of ALPHA_BLEND_VALUES) {
      expect(ALPHA_BLEND_LABELS[m]?.trim().length).toBeGreaterThan(0);
    }
    for (const m of ['linear', 'bezier', 'stepped', 'inverseStepped'] as EasingMode[]) {
      expect(EASING_LABELS[m]?.trim().length).toBeGreaterThan(0);
    }
    for (const m of ['PASS_THROUGH', 'GROUPED', 'ISOLATED'] as GroupMode[]) {
      expect(GROUP_MODE_LABELS[m]?.trim().length).toBeGreaterThan(0);
    }
    for (const m of ['checker', 'light', 'dark'] as BackdropMode[]) {
      expect(BACKDROP_LABELS[m]?.trim().length).toBeGreaterThan(0);
    }
    expect(DEFORMER_KIND_LABELS.warp).toBe('弯曲');
    expect(DEFORMER_KIND_LABELS.rotation).toBe('旋转');
  });
});

describe('motion 关键帧编辑与贝塞尔手柄单调性', () => {
  test('moveKeyframe 钳制在相邻帧间、不打乱下标且等比缩放左右手柄', () => {
    docStore.replaceProject(createEmptyProject(512, 512));
    const clipId = createClip('Test', 4, 30);
    upsertKeyframe(clipId, 'ParamAngleX', 0, 0, 'bezier');
    upsertKeyframe(clipId, 'ParamAngleX', 1, 10, 'bezier');
    upsertKeyframe(clipId, 'ParamAngleX', 3, -10, 'bezier');

    // 0.0 为 startTime，segments[0]=1.0 为中间帧，segments[1]=3.0 为末帧
    // 尝试将中间帧越过右侧帧 3.0，应被钳制在 2.995 且不打乱顺序
    moveKeyframe(clipId, 0, 0, 3.8);
    let curve = docStore.get().clips[0]!.curves[0]!;
    expect(curve.segments[0]!.time).toBeCloseTo(2.995, 3);
    expect(curve.segments[1]!.time).toBeCloseTo(3.0, 3);
    assertBezierMonotonic(curve);
    // 将起始帧拖动至 0.5，并拖动中间帧回 1.5
    moveKeyframe(clipId, 0, -1, 0.5);
    moveKeyframe(clipId, 0, 0, 1.5);
    curve = docStore.get().clips[0]!.curves[0]!;
    expect(curve.startTime).toBeCloseTo(0.5, 3);
    expect(curve.segments[0]!.time).toBeCloseTo(1.5, 3);
    assertBezierMonotonic(curve);
  });

  test('upsertKeyframe 中间插帧不产生时间反折，覆盖值保留缓动并平移手柄', () => {
    docStore.replaceProject(createEmptyProject(512, 512));
    const clipId = createClip('InsertTest', 4, 30);
    upsertKeyframe(clipId, 'ParamX', 0, 0, 'bezier');
    upsertKeyframe(clipId, 'ParamX', 2, 20, 'bezier');

    // 在 [0, 2] 中间 1.0 插入新帧
    upsertKeyframe(clipId, 'ParamX', 1, 30, 'bezier');
    let curve = docStore.get().clips[0]!.curves[0]!;
    expect(curve.segments).toHaveLength(2);
    assertBezierMonotonic(curve);
    const seg1 = curve.segments[1]!;
    expect(seg1.kind).toBe('bezier');
    if (seg1.kind === 'bezier') expect(seg1.c1Value).toBeCloseTo(30, 6);

    // 覆盖 t=1.0 的值应保留贝塞尔类型并平移左右手柄
    const prevC2 = curve.segments[0]!.kind === 'bezier' ? curve.segments[0]!.c2Value : 0;
    const prevNextC1 = seg1.kind === 'bezier' ? seg1.c1Value : 0;
    upsertKeyframe(clipId, 'ParamX', 1, 12, 'linear');
    curve = docStore.get().clips[0]!.curves[0]!;
    expect(curve.segments[0]!.kind).toBe('bezier');
    if (curve.segments[0]!.kind === 'bezier') {
      expect(curve.segments[0]!.c2Value - prevC2).toBeCloseTo(-18, 6);
    }
    if (curve.segments[1]!.kind === 'bezier') {
      expect(curve.segments[1]!.c1Value - prevNextC1).toBeCloseTo(-18, 6);
    }
    expect(findEnclosingSegmentIndex(curve, 0.5)).toBe(0);
    expect(findEnclosingSegmentIndex(curve, 1.5)).toBe(1);
  });

  test('buildCurveSvgPath 区分 linear / bezier / stepped / inverseStepped 形态', () => {
    const base = {
      parameter: 'P',
      startTime: 0,
      startValue: 0,
      fadeIn: null,
      fadeOut: null,
    };
    const linear = buildCurveSvgPath(
      { ...base, segments: [{ kind: 'linear', time: 1, value: 1 }] },
      0, 1, 28, 100, false,
    );
    const stepped = buildCurveSvgPath(
      { ...base, segments: [{ kind: 'stepped', time: 1, value: 1 }] },
      0, 1, 28, 100, false,
    );
    const inv = buildCurveSvgPath(
      { ...base, segments: [{ kind: 'inverseStepped', time: 1, value: 1 }] },
      0, 1, 28, 100, false,
    );
    const bezier = buildCurveSvgPath(
      {
        ...base,
        segments: [{ kind: 'bezier', c1Time: 0.3, c1Value: 0, c2Time: 0.7, c2Value: 1, time: 1, value: 1 }],
      },
      0, 1, 28, 100, false,
    );
    expect(linear).toBe('M 0.0 24.0 L 100.0 4.0');
    expect(stepped).toBe('M 0.0 24.0 L 100.0 24.0 L 100.0 4.0');
    expect(inv).toBe('M 0.0 24.0 L 0.0 4.0 L 100.0 4.0');
    expect(bezier.split('L').length - 1).toBe(8);
  });
});

describe('PartOpacity 祖先级联与离屏分组不双重相乘', () => {
  test('父部件 PartOpacity 累乘到子部件网格，且 ISOLATED 部件本身不被二次乘算', () => {
    const project = createEmptyProject(512, 512);
    project.meshes.push(makeMesh('ChildMesh'), makeMesh('IsoMesh'));
    project.parts.push(
      makePart('ParentArm', 'PASS_THROUGH', [{ kind: 'part', id: 'SubArm' }]),
      makePart('SubArm', 'PASS_THROUGH', [{ kind: 'mesh', id: 'ChildMesh' }]),
      makePart('IsoPart', 'ISOLATED', [{ kind: 'mesh', id: 'IsoMesh' }]),
    );
    project.rootChildren = [
      { kind: 'part', id: 'ParentArm' },
      { kind: 'part', id: 'IsoPart' },
    ];

    const scene = evaluateProject(project, {}, {
      partOpacities: { ParentArm: 0.5, SubArm: 0.4, IsoPart: 0.6 },
    });
    expect(scene.meshes['ChildMesh']!.opacity).toBeCloseTo(0.2, 6);
    expect(scene.meshes['IsoMesh']!.opacity).toBeCloseTo(0.6, 6);
    expect(scene.parts['IsoPart']!.opacity).toBeCloseTo(1, 6);
  });
});

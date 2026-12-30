/**
 * 校验导出损耗预览选项（runtime / exportCmo3 / includeCan3）与浏览器端预估条目一致性。
 */

import { describe, expect, test } from 'bun:test';
import { createDefaultComposite, createEmptyProject, RGB_BLACK, RGB_WHITE } from '../src/core/model';
import { validateProject } from '../src/core/validate';

function makePreviewProject() {
  const project = createEmptyProject(1024, 1024);
  project.authoring.runtime = 'Cubism53';
  project.parameters.push({
    id: 'ParamEyeLOpen',
    name: '左眼开闭',
    min: 0,
    max: 1,
    default: 1,
    blend: false,
    repeat: false,
    keys: [0, 1],
  });
  project.parts.push({
    id: 'PartMaskMissing',
    name: '缺失遮罩部件',
    children: [],
    visible: true,
    sketch: false,
    selectable: true,
    groupMode: 'ISOLATED',
    drawOrder: 500,
    channels: {},
    composite: { ...createDefaultComposite(), maskedByParts: ['NoSuchPart'] },
    shapes: [],
  });
  project.meshes.push({
    id: 'MeshFx',
    name: '叠加层',
    parent: null,
    blend: 'OVERLAY',
    alphaBlend: 'OVER',
    maskedBy: [],
    invertMask: false,
    geometry: {
      positions: [0, 0, 100, 0, 100, 100],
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
  });
  project.authoring.physicsBlendOverrides = [
    { groupId: 'PhysHair', mode: 'animation_only', enabled: false },
  ];
  project.clips.push({
    id: 'ClipHero',
    name: '宣传演绎',
    group: 'Hero',
    file: 'hero.motion3.json',
    duration: 4,
    fps: 30,
    loop: false,
    fadeIn: 0,
    fadeOut: 0,
    curves: [
      {
        parameter: 'ParamUnknown',
        startTime: 0,
        startValue: 0,
        segments: [{ kind: 'linear', endTime: 1, value: 1 }],
        fadeIn: null,
        fadeOut: null,
      },
    ],
    events: [],
    targetCurves: [
      {
        target: { kind: 'partOpacity', part: 'PartGhost' },
        startTime: 0,
        startValue: 1,
        segments: [{ kind: 'linear', endTime: 1, value: 0 }],
        fadeIn: null,
        fadeOut: null,
      },
      {
        target: { kind: 'eyeBlink' },
        startTime: 0,
        startValue: 1,
        segments: [{ kind: 'linear', endTime: 1, value: 0 }],
        fadeIn: null,
        fadeOut: null,
      },
    ],
  });
  project.authoring.cameras = [
    {
      id: 'CamMain',
      name: '主镜',
      width: 1080,
      height: 1080,
      clipId: 'ClipHero',
      keyframes: [
        { time: 0, x: 512, y: 512, zoom: 1 },
        { time: 4, x: 512, y: 420, zoom: 1.2 },
      ],
    },
  ];
  return project;
}

describe('validateProject export loss preview', () => {
  test('按 runtime / exportCmo3 / includeCan3 准确预览损耗条目', () => {
    const project = makePreviewProject();

    const full53 = validateProject(project, { runtime: 'Cubism53', exportCmo3: true, includeCan3: true });
    expect(full53.lossPreview.some((s) => s.includes('PARAM_DISCRETE_KEYS_DROPPED'))).toBe(true);
    expect(full53.lossPreview.some((s) => s.includes('PART_MASK_PARTS_DROPPED'))).toBe(true);
    expect(full53.lossPreview.some((s) => s.includes('PHYSICS_BLEND_MODE_APPROXIMATED'))).toBe(true);
    expect(full53.lossPreview.some((s) => s.includes('未知参数曲线'))).toBe(true);
    expect(full53.lossPreview.some((s) => s.includes('PartGhost'))).toBe(true);
    expect(full53.lossPreview.some((s) => s.includes('eyeBlink'))).toBe(true);
    expect(full53.lossPreview.some((s) => s.includes('动态运镜'))).toBe(true);
    expect(full53.lossPreview.some((s) => s.includes('将降级'))).toBe(false);
    expect(full53.lossPreview.some((s) => s.includes('将拍平'))).toBe(false);

    const full50 = validateProject(project, { runtime: 'Cubism50', exportCmo3: true, includeCan3: true });
    expect(full50.lossPreview.some((s) => s.includes('Cubism50') && s.includes('将降级'))).toBe(true);
    expect(full50.lossPreview.some((s) => s.includes('Cubism50') && s.includes('将拍平'))).toBe(true);

    const noCan3 = validateProject(project, { runtime: 'Cubism53', exportCmo3: true, includeCan3: false });
    expect(noCan3.lossPreview.some((s) => s.includes('[can3/TIMELINE]'))).toBe(false);
    expect(noCan3.lossPreview.some((s) => s.includes('PARAM_DISCRETE_KEYS_DROPPED'))).toBe(true);

    const mocOnly = validateProject(project, { runtime: 'Cubism53', exportCmo3: false, includeCan3: false });
    expect(mocOnly.lossPreview.some((s) => s.includes('[cmo3/'))).toBe(false);
    expect(mocOnly.lossPreview.some((s) => s.includes('[can3/'))).toBe(false);
  });
});

import { beforeEach, describe, expect, test } from 'bun:test';
import { createEmptyProject, RGB_BLACK, RGB_WHITE } from '../src/core/model';
import {
  applyBoxScaleOrRotate,
  applyRotationDelta,
  applyRotationPivotDelta,
  hitMeshTriangles,
  isMeshSelectable,
  nudgeSelection,
} from '../src/editor/viewport/transformOps';
import { deleteMesh } from '../src/store/actions/mesh';
import { deleteClip, deleteCurve, duplicateClip } from '../src/store/actions/motion';
import { addParameter, deleteParameter } from '../src/store/actions/parameter';
import { docStore } from '../src/store/doc';
import { createEmptySelection, uiStore } from '../src/store/ui';

function seedSampleProject() {
  const proj = createEmptyProject(1024, 1024);
  proj.parameters.push({
    id: 'ParamAngleX',
    name: '转头',
    min: -30,
    max: 30,
    default: 0,
    blend: false,
    repeat: false,
    keys: [-30, 0, 30],
  });
  proj.parameterTree.push({ kind: 'param', id: 'ParamAngleX' });
  proj.parts.push({
    id: 'PartLocked',
    name: '锁定组',
    children: [{ kind: 'mesh', id: 'MeshLockedChild' }],
    drawOrder: 500,
    visible: true,
    sketch: false,
    selectable: false,
    groupMode: 'PASS_THROUGH',
    composite: {
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      maskedByParts: [],
      invertMask: false,
      opacity: 1,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
    },
    channels: {},
    shapes: [],
  });
  proj.meshes.push(
    {
      id: 'MeshTri',
      name: '三角测试',
      parent: null,
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      invertMask: false,
      geometry: {
        positions: [0, 0, 100, 0, 0, 100],
        uvs: [0, 0, 1, 0, 0, 1],
        indices: [0, 1, 2],
      },
      offsets: {
        axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
        cells: [
          { coordinate: [0], form: { deltas: [0, 0, 0, 0, 0, 0] } },
          { coordinate: [1], form: { deltas: [0, 0, 0, 0, 0, 0] } },
          { coordinate: [2], form: { deltas: [0, 0, 0, 0, 0, 0] } },
        ],
      },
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
    },
    {
      id: 'MeshLockedChild',
      name: '锁定子网格',
      parent: null,
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: ['MeshTri'],
      invertMask: false,
      geometry: {
        positions: [10, 10, 60, 10, 60, 60],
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
    },
  );
  proj.rootChildren.push({ kind: 'mesh', id: 'MeshTri' }, { kind: 'part', id: 'PartLocked' });
  proj.renderRoot.children.push({ kind: 'mesh', id: 'MeshTri' });
  proj.deformers.push({
    kind: 'rotation',
    id: 'RotHead',
    name: '头旋转',
    parent: null,
    part: null,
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
    handleLength: 80,
    pivot: {
      axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
      cells: [
        { coordinate: [0], form: { x: 100, y: 100, angle: -10, scale: 1 } },
        { coordinate: [1], form: { x: 100, y: 100, angle: 0, scale: 1 } },
        { coordinate: [2], form: { x: 100, y: 100, angle: 10, scale: 1 } },
      ],
    },
    shapes: [],
  });
  proj.glues.push({ id: 'Glue_1', meshA: 'MeshTri', meshB: 'MeshLockedChild', pairs: [], channels: {}, intensity: 1 });
  proj.physics.groups.push({
    id: 'Phys_1',
    name: 'Hair',
    inputs: [{ parameter: 'ParamAngleX', source: 'X', weight: 100, reflect: false }],
    outputs: [{ parameter: 'ParamAngleX', source: 'ANGLE', vertex: 1, scale: 1, weight: 100, reflect: false }],
    segments: [{ length: 10, mobility: 0.9, delay: 0.9, acceleration: 1 }],
    normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -10, angleDefault: 0, angleMax: 10 },
  });
  proj.clips.push({
    id: 'Clip_1',
    name: '待机',
    group: 'Default',
    file: 'idle.motion3.json',
    duration: 4,
    fps: 30,
    loop: true,
    fadeIn: 0.5,
    fadeOut: 0.5,
    curves: [
      {
        parameter: 'ParamAngleX',
        startTime: 0,
        startValue: 0,
        segments: [{ kind: 'linear', time: 2, value: 15 }],
        fadeIn: null,
        fadeOut: null,
      },
    ],
    events: [],
    targetCurves: [],
  });
  docStore.replaceProject(proj);
  uiStore.patch({ paramValues: { ParamAngleX: 0 }, selection: createEmptySelection() });
}

beforeEach(() => {
  seedSampleProject();
});

describe('editor P0 几何命中、直接操纵与完整 CRUD', () => {
  test('docStore savepoint 可一键回滚多步修改', () => {
    const sp = docStore.captureSavepoint();
    docStore.update('step-1', (d) => { d.meshes[0]!.drawOrder = 600; });
    docStore.update('step-2', (d) => { d.meshes[0]!.drawOrder = 700; });
    expect(docStore.undoDepth).toBe(2);

    const rolled = docStore.rollbackToSavepoint(sp.depth);
    expect(rolled).toBe(2);
    expect(docStore.get().meshes[0]?.drawOrder).toBe(500);
    expect(docStore.undoDepth).toBe(0);
  });

  test('hitMeshTriangles 精确区分三角形内外，isMeshSelectable 尊重父部件锁定', () => {
    const tri = [0, 0, 100, 0, 0, 100];
    const idx = [0, 1, 2];
    expect(hitMeshTriangles(tri, idx, 20, 20)).toBe(true);
    // (80, 80) 落在 AABB [0,100]^2 内，但在直角三角形外部。
    expect(hitMeshTriangles(tri, idx, 80, 80)).toBe(false);
    expect(isMeshSelectable(docStore.get(), 'MeshTri')).toBe(true);
    expect(isMeshSelectable(docStore.get(), 'MeshLockedChild')).toBe(false);
  });

  test('旋转臂调角、枢轴平移、绿框缩放/旋转与方向键微调', () => {
    applyRotationDelta('RotHead', 25, { ParamAngleX: 0 });
    applyRotationPivotDelta('RotHead', 12, -8, { ParamAngleX: 0 });
    const rot = docStore.get().deformers[0];
    expect(rot?.kind === 'rotation' ? rot.pivot?.cells[1]?.form : null).toEqual({
      x: 112,
      y: 92,
      angle: 25,
      scale: 1,
    });

    const meshSel = { ...createEmptySelection(), meshIds: ['MeshTri'] };
    expect(nudgeSelection(meshSel, 10, -5, { ParamAngleX: 0 })).toBe(true);
    const nudged = docStore.get().meshes[0]?.offsets?.cells[1]?.form.deltas;
    expect(nudged).toEqual([10, -5, 10, -5, 10, -5]);

    applyBoxScaleOrRotate(meshSel, [0, 0], 2, 1, 0, { ParamAngleX: 0 }, '缩放测试');
    const scaled = docStore.get().meshes[0]?.offsets?.cells[1]?.form.deltas;
    // 顶点 1 原世界 x=110，绕原点 2x 后应为 220（偏移增量 +110，累计 +120）。
    expect(scaled?.[2]).toBeCloseTo(120, 4);
    expect(scaled?.[0]).toBeCloseTo(20, 4);
  });

  test('Clip 复制/删除、曲线删除、Mesh 删除与 Parameter 删除均可撤销恢复', () => {
    const dupId = duplicateClip('Clip_1');
    expect(dupId).toBe('Clip_2');
    expect(docStore.get().clips).toHaveLength(2);
    expect(docStore.get().clips[1]?.name).toBe('待机 副本');

    expect(deleteCurve('Clip_1', 'ParamAngleX')).toBe(true);
    expect(docStore.get().clips[0]?.curves).toHaveLength(0);
    docStore.undo();
    expect(docStore.get().clips[0]?.curves).toHaveLength(1);

    const nextActive = deleteClip(dupId!);
    expect(nextActive).toBe('Clip_1');
    expect(docStore.get().clips).toHaveLength(1);
    docStore.undo();
    expect(docStore.get().clips).toHaveLength(2);

    expect(deleteMesh('MeshTri')).toBe(true);
    expect(docStore.get().meshes.some((m) => m.id === 'MeshTri')).toBe(false);
    expect(docStore.get().glues).toHaveLength(0);
    expect(docStore.get().meshes[0]?.maskedBy).toEqual([]);
    docStore.undo();
    expect(docStore.get().meshes.some((m) => m.id === 'MeshTri')).toBe(true);

    expect(addParameter({ id: 'ParamExtra', name: '附加', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: [0, 1] })).toBe(true);
    expect(deleteParameter('ParamAngleX')).toBe(true);
    expect(docStore.get().parameters.some((p) => p.id === 'ParamAngleX')).toBe(false);
    expect(docStore.get().clips[0]?.curves).toHaveLength(0);
    expect(docStore.get().meshes.find((m) => m.id === 'MeshTri')?.offsets?.axes).toHaveLength(0);
    expect(docStore.get().physics.groups[0]?.inputs).toHaveLength(0);
    expect(docStore.get().physics.groups[0]?.outputs).toHaveLength(0);
    docStore.undo();
    expect(docStore.get().parameters.some((p) => p.id === 'ParamAngleX')).toBe(true);
  });
});

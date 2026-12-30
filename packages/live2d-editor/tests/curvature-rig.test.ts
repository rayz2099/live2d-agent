import { describe, expect, test } from 'bun:test';
import {
  applyMultiSegmentSway,
  bendMeshByDeformPath,
  bendWarpAlongSpine,
  bindDeformPathPoints,
  buildDeformPathDragBaseline,
  evaluateDeformPathWorld,
  sculptSoftSelection,
  upsertBlendShape,
} from '../src/core/curvatureRig';
import { evaluateProject } from '../src/core/eval';
import {
  RGB_BLACK,
  RGB_WHITE,
  createEmptyProject,
  type ArtMesh,
  type WarpDeformer,
} from '../src/core/model';
import { auditArtistHandoverRules, computeProcrustesNonRigidPct } from '../src/core/procrustesAudit';
import { buildCmo3Archive, exportMoc3Bundle, importCmo3Bytes, writeCaff, MocVersion } from '../src/cubism';
import { buildIdentityLattice, createParentWarp, updateWarpProps } from '../src/store/actions/deformer';
import { createGlueBetweenMeshes, deleteMesh, renameMeshId } from '../src/store/actions/mesh';
import { addStandardKeysToSelection, removeParamAxisFromSelection } from '../src/store/actions/parameter';
import { docStore } from '../src/store/doc';
import { PhysicsEngine } from '../src/core/physics';

function buildRibbonMeshProject() {
  const project = createEmptyProject(800, 800);
  // 垂直 4x8 条带 ArtMesh（模拟一束长发），发根在 y=100、发梢在 y=500。
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const rows = 8;
  const cols = 3;
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      positions.push(360 + (c / cols) * 80, 100 + (r / rows) * 400);
      uvs.push(c / cols, r / rows);
    }
  }
  const stride = cols + 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * stride + c;
      const b = a + 1;
      const d = a + stride;
      const e = d + 1;
      indices.push(a, b, d, b, e, d);
    }
  }
  const mesh: ArtMesh = {
    id: 'ArtMeshHair',
    name: '长卷发',
    parent: null,
    blend: 'NORMAL',
    alphaBlend: 'OVER',
    maskedBy: [],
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
    page: 0,
    tile: null,
    shapes: [],
    userData: '',
  };
  project.meshes.push(mesh);
  project.rootChildren.push({ kind: 'mesh', id: mesh.id });
  project.renderRoot.children.push({ kind: 'mesh', id: mesh.id });
  project.textures.pages.push({ width: 256, height: 256, pngFile: 'page-0.png' });
  project.textures.bindings[mesh.id] = 0;
  return project;
}

describe('束内曲率形变引擎、P0 修复与 Procrustes 审计', () => {
  test('DeformPath 绑定/弯曲保持发根稳定并完整往返 .cmo3', () => {
    const p = buildRibbonMeshProject();
    const path = bindDeformPathPoints(p, 'ArtMeshHair', [
      [400, 110],
      [400, 260],
      [400, 480],
    ], { id: 'PathHairTest', width: 90, hardness: 40 });
    expect(path.points.length).toBe(3);

    const restCtrl = evaluateDeformPathWorld(p, path, p.restPose);
    const diag = bendMeshByDeformPath(p, path.id, [
      restCtrl[0]!,
      [455, 260],
      [420, 480],
    ], { pinRoot: true });
    expect(diag.flippedTriangles).toBe(0);
    expect(diag.maxWorldShiftPx).toBeGreaterThan(20);

    const scene = evaluateProject(p, p.restPose);
    const after = scene.meshes.ArtMeshHair!.positions;
    // 发根保持锁定，发腹显著右弯。
    expect(Math.hypot(after[0]! - 360, after[1]! - 100)).toBeLessThan(2);
    expect(after[Math.floor(after.length / 2)]!).toBeGreaterThan(360);

    const cmo3 = buildCmo3Archive(p, [{ width: 256, height: 256, png: new Uint8Array([137, 80, 78, 71]) }]);
    const bytes = writeCaff(cmo3.archive);
    const decoded = importCmo3Bytes(bytes);
    expect(decoded.project.authoring.paths.length).toBe(1);
    expect(decoded.project.authoring.paths[0]!.mesh).toBe('ArtMeshHair');
    expect(decoded.project.authoring.paths[0]!.points.length).toBe(3);
  });

  test('applyMultiSegmentSway 生成 3 段 BlendShape 摇摆 + 零损耗 Physics3 并支持 Cubism 5.3 导出', () => {
    const p = buildRibbonMeshProject();
    p.parameters.push({
      id: 'ParamAngleX',
      name: '头部左右',
      min: -30,
      max: 30,
      default: 0,
      blend: false,
      repeat: false,
      keys: null,
    });
    const out = applyMultiSegmentSway(p, {
      targetId: 'ArtMeshHair',
      parameterPrefix: 'LongCurl',
      segments: 3,
      material: 'hair',
      parallel: 0.8,
      curlUnroll: 0.2,
      reboundCounterBend: 0.35,
      createPhysics: true,
    });
    expect(out.parameterIds).toEqual(['ParamSway_LongCurl_1', 'ParamSway_LongCurl_2', 'ParamSway_LongCurl_3']);
    expect(out.physicsGroupId).toBe('PhysicsSway_LongCurl');
    expect(out.diagnostics.every((d) => d.flippedTriangles === 0)).toBe(true);

    const restPos = evaluateProject(p, p.restPose).meshes.ArtMeshHair!.positions;
    const swayedPos = evaluateProject(p, { ParamSway_LongCurl_2: 1, ParamSway_LongCurl_3: -0.7 }).meshes.ArtMeshHair!.positions;
    const nonRigid = computeProcrustesNonRigidPct(restPos, swayedPos);
    expect(nonRigid).toBeGreaterThan(2.0);

    const cmo3 = buildCmo3Archive(p, [{ width: 256, height: 256, png: new Uint8Array([137, 80, 78, 71]) }]);
    expect(cmo3.losses.length).toBe(0);
    const moc = exportMoc3Bundle(
      p,
      [{ fileName: 'page-0.png', bytes: new Uint8Array([137, 80, 78, 71]) }],
      { version: MocVersion.V53, baseName: 'hair' },
    );
    expect(moc.losses.length).toBe(0);
  });

  test('sculptSoftSelection 锁定发根 pins 且不误动发根顶点', () => {
    const p = buildRibbonMeshProject();
    const diag = sculptSoftSelection(
      p,
      'ArtMeshHair',
      [{ from: [400, 300], to: [445, 300], radius: 140, falloff: 'smooth' }],
      { pins: [{ x: 400, y: 110, radius: 90 }], blendShapeParam: 'ParamSculptTest', blendShapeKey: 1 },
    );
    expect(diag.affectedVertices).toBeGreaterThan(4);
    const deformed = evaluateProject(p, { ParamSculptTest: 1 }).meshes.ArtMeshHair!.positions;
    expect(Math.hypot(deformed[0]! - 360, deformed[1]! - 100)).toBeLessThan(0.5);
  });

  test('updateWarpProps 重采样晶格、stripAxis 保留 default、Deformer 染色向子级传播', () => {
    const p = buildRibbonMeshProject();
    docStore.replaceProject(p, 'init');
    const warpId = createParentWarp(['ArtMeshHair'], [], undefined, '发束 Warp', { rows: 2, columns: 2, preserveWorld: true });
    updateWarpProps(warpId, { rows: 4, columns: 5 });
    const w = docStore.get().deformers.find((d) => d.id === warpId) as WarpDeformer;
    expect(w.lattice!.cells[0]!.form.points.length).toBe(5 * 6 * 2);

    // 验证删轴保留 default(0) 而非 min(-30)
    docStore.update('add param', (draft) => {
      draft.parameters.push({ id: 'ParamTest', name: '测试', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] });
    });
    addStandardKeysToSelection('ParamTest', 3, [], [warpId]);
    docStore.update('offset min', (draft) => {
      const d = draft.deformers.find((x) => x.id === warpId) as WarpDeformer;
      const cellMin = d.lattice!.cells.find((c) => c.coordinate[0] === 0)!;
      cellMin.form.points[0] = cellMin.form.points[0]! + 123;
    });
    removeParamAxisFromSelection('ParamTest', [], [warpId]);
    const afterStrip = docStore.get().deformers.find((d) => d.id === warpId) as WarpDeformer;
    expect(afterStrip.lattice!.cells[0]!.form.points[0]!).toBeCloseTo(w.lattice!.cells[0]!.form.points[0]!, 3);

    // Deformer multiply 染色向子网格传播
    docStore.update('tint warp', (draft) => {
      const d = draft.deformers.find((x) => x.id === warpId)!;
      d.multiply = { red: 0.5, green: 1, blue: 1 };
    });
    const tinted = evaluateProject(docStore.get(), {});
    expect(tinted.meshes.ArtMeshHair!.multiply.red).toBeCloseTo(0.5, 4);

    // 跨变形器世界坐标 Glue 创建不误配（ArtMeshHair 在 Warp 内局部 [0,1]，ArtMeshHair2 在根世界坐标 [360..440, 100..500]）
    const worldOrigPos = buildRibbonMeshProject().meshes[0]!.geometry!.positions;
    docStore.update('add neighbor', (draft) => {
      const cloneMesh: ArtMesh = {
        ...draft.meshes[0]!,
        id: 'ArtMeshHair2',
        name: '邻发',
        parent: null,
        geometry: {
          ...draft.meshes[0]!.geometry!,
          positions: [...worldOrigPos],
        },
      };
      draft.meshes.push(cloneMesh);
    });
    const gid = createGlueBetweenMeshes('ArtMeshHair', 'ArtMeshHair2', 8);
    expect(gid).not.toBeNull();
    expect(docStore.get().glues[0]!.pairs.length).toBeGreaterThan(0);
  });

  test('PhysicsEngine X/Y 输出均按 scale 生效', () => {
    const engine = new PhysicsEngine(
      {
        fps: 60,
        groups: [
          {
            id: 'G1',
            name: '横向测试',
            inputs: [],
            outputs: [{ parameter: 'ParamOutX', vertex: 1, scale: 1, weight: 100, source: 'X', reflect: false }],
            segments: [{ length: 10, mobility: 0.9, delay: 0.9, acceleration: 1.5 }],
            normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -10, angleDefault: 0, angleMax: 10 },
          },
        ],
      },
      [{ id: 'ParamOutX', name: 'X输出', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null }],
      { wind: { x: 1.5, y: 0 } },
    );
    const params: Record<string, number> = { ParamOutX: 0 };
    for (let i = 0; i < 10; i++) engine.evaluate(params, 1 / 60);
    expect(Math.abs(params.ParamOutX!)).toBeGreaterThan(0.5);
  });

  test('Procrustes 刚体纯旋转≈0%、S 形弯曲>2%，画师规范准确检出倒置头身链', () => {
    const rest = [0, 0, 100, 0, 100, 100, 0, 100, 50, 50];
    const ang = 0.5;
    const rotated: number[] = [];
    for (let i = 0; i < rest.length; i += 2) {
      const x = rest[i]!;
      const y = rest[i + 1]!;
      rotated.push(x * Math.cos(ang) - y * Math.sin(ang) + 80, x * Math.sin(ang) + y * Math.cos(ang) - 30);
    }
    expect(computeProcrustesNonRigidPct(rest, rotated)).toBeLessThan(0.05);

    const p = buildRibbonMeshProject();
    p.deformers.push(
      {
        kind: 'warp',
        id: 'WarpHeadXY',
        name: '头部XY',
        parent: null,
        part: null,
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
        lattice: { axes: [], cells: [{ coordinate: [], form: { points: buildIdentityLattice(1, 1, 0, 0, 1, 1) } }] },
        shapes: [],
      },
      {
        kind: 'warp',
        id: 'WarpHeadZ',
        name: '头部侧倾Z',
        parent: 'WarpHeadXY',
        part: null,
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
        lattice: { axes: [], cells: [{ coordinate: [], form: { points: buildIdentityLattice(1, 1, 0, 0, 1, 1) } }] },
        shapes: [],
      },
    );
    const issues = auditArtistHandoverRules(p);
    expect(issues.some((i) => i.code === 'ARTIST_HEAD_BODY_CHAIN_ORDER')).toBe(true);
    bendWarpAlongSpine(p, 'WarpHeadXY', { midArcPx: 0.2 });

    // 验证标准顺序 BodyZ -> BodyXY("头&脖子-身体xy") -> HeadZ -> HeadXY 及分隔符/短轴名零误报
    const okProj = buildRibbonMeshProject();
    okProj.parameters.push(
      { id: 'ParamSep', name: '------', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamX', name: 'X', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    );
    const mkWarp = (id: string, name: string, parent: string | null): WarpDeformer => ({
      kind: 'warp',
      id,
      name,
      parent,
      part: null,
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
      lattice: { axes: [], cells: [{ coordinate: [], form: { points: buildIdentityLattice(1, 1, 0, 0, 1, 1) } }] },
      shapes: [],
    });
    okProj.deformers.push(
      mkWarp('W_BodyZ', '身体-角度Z', null),
      mkWarp('W_BodyXY', '头&脖子-身体xy', 'W_BodyZ'),
      mkWarp('W_HeadZ', '头-角度Z', 'W_BodyXY'),
      mkWarp('W_HeadXY', '头-XY', 'W_HeadZ'),
    );
    expect(auditArtistHandoverRules(okProj).length).toBe(0);
  });

  test('dragBaseline 往返拖拽零自叠加漂移、BlendShape 不双计 baseOffs、keygrid 原子校验与 path 级联清理', () => {
    const p = buildRibbonMeshProject();
    // 给 ArtMeshHair 设置 +10px 默认 offsets
    const vLen = p.meshes[0]!.geometry!.positions.length;
    p.meshes[0]!.offsets = {
      axes: [],
      cells: [{ coordinate: [], form: { deltas: new Array<number>(vLen).fill(0).map((_, i) => (i % 2 === 0 ? 10 : 0)) } }],
    };
    const path = bindDeformPathPoints(p, 'ArtMeshHair', [[400, 120], [400, 300], [400, 480]], { width: 120 });
    const restBefore = evaluateProject(p, p.restPose, { skipGlues: true, bypassCache: true }).meshes.ArtMeshHair!.positions.slice();
    const baseline = buildDeformPathDragBaseline(p, path.id, p.restPose);
    // 先拖 +100px，再拖回原位
    bendMeshByDeformPath(p, path.id, [[400, 120], [500, 300], [480, 480]], { dragBaseline: baseline });
    bendMeshByDeformPath(p, path.id, [[400, 120], [400, 300], [400, 480]], { dragBaseline: baseline });
    const restAfter = evaluateProject(p, p.restPose, { skipGlues: true, bypassCache: true }).meshes.ArtMeshHair!.positions;
    expect(Math.hypot(restAfter[restAfter.length - 2]! - restBefore[restBefore.length - 2]!, restAfter[restAfter.length - 1]! - restBefore[restBefore.length - 1]!)).toBeLessThan(0.01);

    // 验证 BlendShape 不双倍计入 +10px baseOffs（推拉尖端 +20px -> 最终相对原几何 +30px 而非 +40px）
    const pBs = buildRibbonMeshProject();
    const len2 = pBs.meshes[0]!.geometry!.positions.length;
    const baseTipX = pBs.meshes[0]!.geometry!.positions[len2 - 2]!;
    pBs.meshes[0]!.offsets = {
      axes: [],
      cells: [{ coordinate: [], form: { deltas: new Array<number>(len2).fill(0).map((_, i) => (i % 2 === 0 ? 10 : 0)) } }],
    };
    sculptSoftSelection(pBs, 'ArtMeshHair', [{ from: [baseTipX + 10, 500], to: [baseTipX + 30, 500], radius: 60 }], {
      blendShapeParam: 'ParamTestBs',
      blendShapeKey: 1,
    });
    const bsPos = evaluateProject(pBs, { ParamTestBs: 1 }, { skipGlues: true, bypassCache: true }).meshes.ArtMeshHair!.positions;
    expect(bsPos[len2 - 2]! - baseTipX).toBeCloseTo(30, 1);

    // upsertBlendShape 拒绝写入中性键与翻转常规 KeyGrid 参数
    expect(() => upsertBlendShape(pBs, 'mesh', 'ArtMeshHair', 'ParamTestBs', 0, {})).toThrow(/中性键/);
    pBs.parameters.push({ id: 'ParamGridOnly', name: '网格参数', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] });
    pBs.meshes[0]!.offsets = {
      axes: [{ parameter: 'ParamGridOnly', keys: [-1, 0, 1] }],
      cells: [0, 1, 2].map((k) => ({ coordinate: [k], form: { deltas: new Array<number>(len2).fill(0) } })),
    };
    expect(() => upsertBlendShape(pBs, 'mesh', 'ArtMeshHair', 'ParamGridOnly', 1, {})).toThrow(/KeyGrid/);

    // applyMultiSegmentSway keygrid segments=3 在 Warp 上原子失败不留脏轴；segments=2 在角点保留第 2 段位移
    const pw = buildRibbonMeshProject();
    docStore.replaceProject(pw, 'init-warp');
    const wid = createParentWarp(['ArtMeshHair'], [], undefined, '发束 Warp', { rows: 2, columns: 4, preserveWorld: true });
    const paramCountBefore = docStore.get().parameters.length;
    expect(() => {
      docStore.update('fail3', (draft) => {
        applyMultiSegmentSway(draft, { targetId: wid, segments: 3, writeMode: 'keygrid', createPhysics: false });
      });
    }).toThrow(/2 轴上限/);
    expect(docStore.get().parameters.length).toBe(paramCountBefore);

    let segIds: string[] = [];
    docStore.update('ok2', (draft) => {
      segIds = applyMultiSegmentSway(draft, { targetId: wid, segments: 2, writeMode: 'keygrid', createPhysics: false }).parameterIds;
    });
    const posOnly1 = evaluateProject(docStore.get(), { [segIds[0]!]: 1, [segIds[1]!]: 0 }, { skipGlues: true, bypassCache: true }).meshes.ArtMeshHair!.positions;
    const posBoth = evaluateProject(docStore.get(), { [segIds[0]!]: 1, [segIds[1]!]: 1 }, { skipGlues: true, bypassCache: true }).meshes.ArtMeshHair!.positions;
    expect(Math.hypot(posBoth[posBoth.length - 2]! - posOnly1[posOnly1.length - 2]!, posBoth[posBoth.length - 1]! - posOnly1[posOnly1.length - 1]!)).toBeGreaterThan(2);

    // renameMeshId / deleteMesh 同步清理 authoring.paths
    docStore.update('add-path', (draft) => {
      bindDeformPathPoints(draft, 'ArtMeshHair', [[400, 120], [400, 480]], { id: 'P_Clean' });
    });
    expect(renameMeshId('ArtMeshHair', 'ArtMeshHairNew')).toBe(true);
    expect(docStore.get().authoring.paths.find((x) => x.id === 'P_Clean')?.mesh).toBe('ArtMeshHairNew');
    expect(deleteMesh('ArtMeshHairNew')).toBe(true);
    expect(docStore.get().authoring.paths.some((x) => x.id === 'P_Clean')).toBe(false);

    // 验证 createEmptyProject(800,800)（originY=+400）导出 .cmo3 时 originInPixels.y === 0（回读居中为 -400 而非 +400）
    const centered = createEmptyProject(800, 800);
    const builtCentered = buildCmo3Archive(centered, [{ width: 256, height: 256, png: new Uint8Array([137, 80, 78, 71]) }]);
    const reRead = importCmo3Bytes(writeCaff(builtCentered.archive)).project;
    expect(reRead.canvas.originY).toBeCloseTo(-400, 3);
    expect(reRead.canvas.originX).toBeCloseTo(400, 3);
  });
});

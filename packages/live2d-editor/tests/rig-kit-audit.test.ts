import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateProject } from '../src/core/eval';
import { createDefaultComposite, createEmptyProject, type ArtMesh, type Live2dProject } from '../src/core/model';
import { evaluateClip } from '../src/core/motion';
import { bakePhysicsToClip } from '../src/core/physicsBake';
import {
  addMeshBlendShape,
  addMeshVertexKeyforms,
  applyBackdropOverscan,
  buildSmoothLoopCurve,
  createPhysicsPreset,
  createProximityGlue,
  createRotationDeformer,
  createWarpGrid,
  deformWarpKeyform,
  generateDenseMeshForLayer,
  setOpacityKeyforms,
  setRotationKeyforms,
} from '../src/core/rigKit';
import { auditShowcaseQuality } from '../src/core/showcaseAudit';
import { validateProject } from '../src/core/validate';
import {
  reparentDeformerPreserveWorld,
  reparentMeshPreserveWorld,
  sanitizeDeformerMotion,
  WorldRigBuilder,
} from '../src/core/worldRigBuilder';
import { decodeMoc3 } from '../src/cubism/moc3/decoder';
import { encodeMoc3 } from '../src/cubism/moc3/encoder';
import { projectToMocDocument } from '../src/cubism/moc3/lowering';
import { mapSlotUv, packLayersToAtlases } from '../../../src/live2d-editor/atlas-packer';
import { repackProjectAtlases } from '../../../src/live2d-editor/atlas-repack';
import { renderProjectStoryboard } from '../../../src/live2d-editor/storyboard-renderer';
import { decodePngRgba, encodePngRgba } from '../../../src/psd-doc';

function makeSolidRgba(w: number, h: number, r = 180, g = 210, b = 255, a = 255) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return { width: w, height: h, data };
}

function makeRichProject(largeMotion: boolean): Live2dProject {
  const project = createEmptyProject(1000, 1000);
  project.parameters.push(
    { id: 'ParamAngleX', name: '角度X', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null },
    { id: 'ParamSmile', name: '笑眼', min: 0, max: 1, default: 0, blend: true, repeat: false, keys: null },
    { id: 'ParamHair', name: '发丝物理', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
  );
  project.parts.push({
    id: 'PartMain',
    name: '主体',
    children: [{ kind: 'mesh', id: 'MeshRibbon' }, { kind: 'mesh', id: 'MeshBody' }],
    visible: true,
    sketch: false,
    selectable: true,
    groupMode: 'PASS_THROUGH',
    drawOrder: 500,
    channels: {},
    composite: createDefaultComposite(),
    shapes: [],
  });
  project.rootPart = 'PartMain';
  project.rootChildren.push({ kind: 'part', id: 'PartMain' });

  const rot = createRotationDeformer('RotRoot', '主旋转', 500, 500, null, 'PartMain');
  setRotationKeyforms(rot, [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }], (p) => ({
    x: 500 + (p.ParamAngleX ?? 0) * (largeMotion ? 2.5 : 0.1),
    y: 500,
    angle: (p.ParamAngleX ?? 0) * (largeMotion ? 0.5 : 0.02),
    scale: 1,
  }));

  const warp = createWarpGrid('WarpRibbon', '飘带变形', { x: 100, y: 200, width: 800, height: 240 }, 4, 6, 'RotRoot', 'PartMain');
  deformWarpKeyform(warp, { x: 100, y: 200, width: 800, height: 240 }, [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }], (u, _v, _x, _y, p) => {
    const k = (p.ParamAngleX ?? 0) / 30;
    const amp = largeMotion ? 160 : 8;
    return [k * amp * 0.4 * u, Math.sin(u * Math.PI * 1.5) * k * amp];
  });
  project.deformers.push(rot, warp);

  const ribbonRgba = makeSolidRgba(128, 32);
  const ribbonGeom = generateDenseMeshForLayer(ribbonRgba.data, 128, 32, { mode: 'ribbon', cols: 8, rows: 3, offsetX: 200, offsetY: 260 });
  const bodyGeom = generateDenseMeshForLayer(makeSolidRgba(64, 64).data, 64, 64, { mode: 'grid', cols: 4, rows: 4, offsetX: 300, offsetY: 260 });

  const meshRibbon: ArtMesh = {
    id: 'MeshRibbon',
    name: '长飘带',
    parent: 'WarpRibbon',
    blend: 'NORMAL',
    alphaBlend: 'OVER',
    maskedBy: [],
    invertMask: false,
    geometry: ribbonGeom,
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
  const meshBody: ArtMesh = {
    ...meshRibbon,
    id: 'MeshBody',
    name: '袖口',
    parent: 'RotRoot',
    geometry: bodyGeom,
    offsets: null,
    channels: {},
    shapes: [],
    drawOrder: 499,
  };

  if (largeMotion) {
    addMeshVertexKeyforms(meshBody, [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }], (_x, _y, u, _v, _i, p) => [
      ((p.ParamAngleX ?? 0) / 30) * 18 * u,
      0,
    ]);
    addMeshBlendShape(meshBody, 'ParamSmile', [0, 1], 0, (_x, _y, _u, v) => ({ dx: 0, dy: -12 * v }));
    setOpacityKeyforms(meshRibbon, 'ParamSmile', [0, 1], [1, 0.4]);
    const glue = createProximityGlue('GlueSleeve', meshRibbon, meshBody, { maxDistance: 40 });
    if (glue) project.glues.push(glue);
  }

  project.meshes.push(meshBody, meshRibbon);
  project.renderRoot.children.push({ kind: 'mesh', id: 'MeshBody' }, { kind: 'mesh', id: 'MeshRibbon' });
  project.physics.groups.push({
    id: 'PhysHair',
    name: '长发物理',
    normalization: {
      positionMin: -10,
      positionDefault: 0,
      positionMax: 10,
      angleMin: -10,
      angleDefault: 0,
      angleMax: 10,
    },
    inputs: [{ source: 'X', parameter: 'ParamAngleX', weight: 100, reflect: false }],
    outputs: [{ source: 'ANGLE', vertex: 1, parameter: 'ParamHair', scale: 20, weight: 100, reflect: false }],
    segments: [{ length: 10, mobility: 0.9, delay: 0.8, acceleration: 1 }],
  });

  project.clips.push({
    id: 'ClipShow',
    name: '商业展示',
    group: 'Idle',
    file: 'ClipShow.motion3.json',
    duration: 4,
    fps: 30,
    loop: true,
    fadeIn: 0,
    fadeOut: 0,
    curves: [
      buildSmoothLoopCurve(
        'ParamAngleX',
        4,
        [
          { time: 0, value: 0 },
          { time: 1, value: largeMotion ? 28 : 4, easing: 'overshoot' },
          { time: 2.4, value: largeMotion ? -26 : -4, easing: 'snappy' },
          { time: 4, value: 0 },
        ],
        { clampMin: -30, clampMax: 30 },
      ),
      buildSmoothLoopCurve('ParamSmile', 4, [
        { time: 0, value: 0 },
        { time: 1.5, value: largeMotion ? 1 : 0.1 },
        { time: 4, value: 0 },
      ]),
    ],
    events: [],
    targetCurves: [],
  });
  return project;
}

describe('rigKit / physicsBake / showcaseAudit / atlas-packer', () => {
  test('bakePhysicsToClip 产出首尾闭合的平滑物理曲线且保留已编排曲线', () => {
    const proj = makeRichProject(true);
    const clip = proj.clips[0]!;
    const baked = bakePhysicsToClip(proj, clip, { wind: { x: 0.4, y: 0 }, warmupLoops: 1, stride: 3 });
    expect(baked.bakedParams).toEqual(['ParamHair']);
    const hairCurve = baked.clip.curves.find((c) => c.parameter === 'ParamHair');
    expect(hairCurve).toBeDefined();
    expect(hairCurve!.segments.length).toBeGreaterThan(10);
    const lastVal = hairCurve!.segments[hairCurve!.segments.length - 1]!.value;
    expect(lastVal).toBeCloseTo(hairCurve!.startValue, 4);
    const mid = evaluateClip(baked.clip, 1.5, { ParamAngleX: 0, ParamSmile: 0, ParamHair: 0 });
    expect(Math.abs(mid.parameters.ParamHair!)).toBeGreaterThan(0.01);
  });

  test('auditShowcaseQuality 准确区分商业级活跃动画与保守动画', () => {
    const commercial = makeRichProject(true);
    const cautious = makeRichProject(false);
    expect(validateProject(commercial).valid).toBe(true);

    const repHigh = auditShowcaseQuality(commercial, { sampleSteps: 16 });
    const repLow = auditShowcaseQuality(cautious, { sampleSteps: 16 });
    expect(repHigh.score).toBeGreaterThan(repLow.score + 30);
    expect(repHigh.directOffsetMeshes).toBe(1);
    expect(repHigh.blendShapeTargets).toBe(1);
    expect(repHigh.glues).toBe(1);
    expect(repLow.recommendations.length).toBeGreaterThan(0);
  });

  test('packLayersToAtlases 紧凑装箱、边缘外扩无越界并输出正确 UV', () => {
    const res = packLayersToAtlases(
      [
        { id: 'layerA', rgba: makeSolidRgba(120, 80, 255, 0, 0, 255) },
        { id: 'layerB', rgba: makeSolidRgba(90, 90, 0, 255, 0, 255) },
      ],
      { maxPageSize: 512, padding: 4, extrude: 2 },
    );
    expect(res.pages.length).toBe(1);
    expect(res.pages[0]!.png.byteLength).toBeGreaterThan(20);
    const a = res.slots.layerA!;
    const b = res.slots.layerB!;
    expect(a.u0).toBeGreaterThanOrEqual(0);
    expect(a.u1).toBeLessThanOrEqual(1);
    expect(b.v0).toBeGreaterThanOrEqual(0);
    expect(b.v1).toBeLessThanOrEqual(1);
    const overlap = !(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y);
    expect(overlap).toBe(false);
  });

  test('Loop 3 回归：addMeshBlendShape 保留基线透明度/绘制序/色彩，绝不归零变黑', () => {
    const proj = makeRichProject(true);
    const mesh = proj.meshes.find((m) => m.id === 'MeshBody')!;
    mesh.opacity = 0.85;
    mesh.drawOrder = 612;
    mesh.multiply = { red: 0.9, green: 0.8, blue: 0.7 };
    mesh.shapes = [];
    addMeshBlendShape(mesh, 'ParamSmile', [0, 1], 0, (_x, _y, _u, v) => ({ dx: 0, dy: -8 * v }));
    const evaluated = evaluateProject(proj, { ParamSmile: 1 }, { bypassCache: true });
    const em = evaluated.meshes.MeshBody!;
    expect(em.opacity).toBeCloseTo(0.85, 4);
    expect(em.drawOrder).toBeCloseTo(612, 3);
    expect(em.multiply.red).toBeCloseTo(0.9, 4);
    expect(em.multiply.green).toBeCloseTo(0.8, 4);
    expect(em.multiply.blue).toBeCloseTo(0.7, 4);
  });

  test('Loop 3 回归：WorldRigBuilder 嵌套空间与 moc3 无双重反解 + validate 零误报 + 跨Deformer边界环Glue', () => {
    const proj = createEmptyProject(3000, 3000);
    proj.parameters.push(
      { id: 'ParamAngleX', name: '角度X', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamHairSwing', name: '发摆', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    );
    proj.parts.push({
      id: 'PartMain',
      name: '主部件',
      children: [{ kind: 'mesh', id: 'MeshSmall' }, { kind: 'mesh', id: 'MeshNeighbor' }],
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: 'PASS_THROUGH',
      drawOrder: 500,
      channels: {},
      composite: createDefaultComposite(),
      shapes: [],
    });
    proj.rootPart = 'PartMain';
    proj.rootChildren.push({ kind: 'part', id: 'PartMain' });

    const builder = new WorldRigBuilder(proj);
    builder.addRotationFromWorld('RotRoot', '根旋转', 1500, 1500, null, 'PartMain', {
      axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
      evaluate: (p) => ({ angle: (p.ParamAngleX ?? 0) * 0.2 }),
    });
    builder.addWarpFromWorldRect('WarpBig', '大弯曲', { x: 0, y: 0, width: 3000, height: 3000 }, 4, 4, 'RotRoot', 'PartMain');

    const smallGeom = generateDenseMeshForLayer(makeSolidRgba(30, 30).data, 30, 30, { mode: 'grid', cols: 4, rows: 4, offsetX: 1000, offsetY: 1000 });
    const neighborGeom = generateDenseMeshForLayer(makeSolidRgba(30, 30).data, 30, 30, { mode: 'grid', cols: 4, rows: 4, offsetX: 1028, offsetY: 1000 });
    const baseMesh: ArtMesh = {
      id: 'MeshSmall',
      name: '小高光',
      parent: null,
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      invertMask: false,
      geometry: null,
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
    const neighborMesh: ArtMesh = { ...baseMesh, id: 'MeshNeighbor', name: '相邻层', channels: {}, shapes: [] };
    proj.meshes.push(baseMesh, neighborMesh);
    proj.renderRoot.children.push({ kind: 'mesh', id: 'MeshSmall' }, { kind: 'mesh', id: 'MeshNeighbor' });

    // 验证原地 push 新 deformer 后 evaluateProject 缓存自动失效不报错
    const beforeLen = proj.deformers.length;
    builder.attachMeshFromWorld(baseMesh, 'WarpBig', smallGeom);
    expect(proj.deformers.length).toBe(beforeLen);
    builder.attachMeshFromWorld(neighborMesh, 'RotRoot', neighborGeom);
    builder.addWorldDeltaKeyforms(baseMesh, [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }], (_wx, _wy, _u, _v, _i, p) => [
      ((p.ParamAngleX ?? 0) / 30) * 6,
      0,
    ]);

    const rest = evaluateProject(proj, {});
    const maxErr = Math.max(
      ...rest.meshes.MeshSmall!.positions.map((v, i) => Math.abs(v - smallGeom.positions[i]!)),
    );
    expect(maxErr).toBeLessThan(1e-6);

    // 跨 Warp/Rot 边界环 Glue 匹配（neighbor.offsets === null）
    const glue = createProximityGlue('GlueCross', baseMesh, neighborMesh, {
      project: proj,
      maxDistance: 16,
      boundaryOnly: true,
    });
    expect(glue).not.toBeNull();
    expect(glue!.pairs.length).toBeGreaterThan(0);

    // 校验 30x30 挂在 3000x3000 Warp 下零 MESH_DEGENERATE_TRI 误报
    proj.physics.groups.push(createPhysicsPreset('hair', 'PhysHair', '发摆', ['ParamAngleX'], ['ParamHairSwing']));
    const repOk = validateProject(proj);
    expect(repOk.issues.filter((i) => i.code === 'MESH_DEGENERATE_TRI')).toEqual([]);
    expect(repOk.issues.filter((i) => i.code === 'PHYSICS_Y_UNSUPPORTED_IN_CMO3')).toEqual([]);

    // 故意加 Y 轴物理输入应触发警告
    proj.physics.groups[0]!.inputs.push({ parameter: 'ParamAngleX', source: 'Y', weight: 50, reflect: false });
    const repWarn = validateProject(proj);
    expect(repWarn.issues.some((i) => i.code === 'PHYSICS_Y_UNSUPPORTED_IN_CMO3')).toBe(true);

    // 无 offsets 且有 parent 的网格导出 moc3 时不可双重反解（检查解码后 MeshNeighbor 顶点仍与局部坐标对齐）
    const lowered = projectToMocDocument(proj, { baseName: 'test' });
    const decoded = decodeMoc3(encodeMoc3(lowered.document));
    const idx = decoded.document.artMeshes.findIndex((m) => m.id === 'MeshNeighbor');
    expect(idx).toBeGreaterThanOrEqual(0);
    const mocMesh = decoded.document.artMeshes[idx]!;
    expect(mocMesh.keyforms.length).toBeGreaterThan(0);
    const decodedPos = mocMesh.keyforms[0]!.vertexPositions;
    const localExpectedX = neighborMesh.geometry!.positions[0]!;
    const localExpectedY = neighborMesh.geometry!.positions[1]!;
    // Rotation 父级子网格在 MOC3 内直接保留局部画布像素坐标，无双重反解时应精确匹配。
    expect(decodedPos[0]!).toBeCloseTo(localExpectedX, 3);
    expect(decodedPos[1]!).toBeCloseTo(localExpectedY, 3);
  });

  test('Loop 3 回归：renderProjectStoryboard 离线生成合法 PNG 且尺寸正确', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'l2d-sb-test-'));
    try {
      const proj = makeRichProject(true);
      proj.textures.pages = [{ width: 64, height: 64, pngFile: 'page-0.png' }];
      await writeFile(join(tmp, 'page-0.png'), encodePngRgba(makeSolidRgba(64, 64, 120, 180, 255, 255)));
      const png = await renderProjectStoryboard(
        proj,
        tmp,
        [
          { label: 'rest', params: { ParamAngleX: 0 } },
          { label: 'right', clipId: 'ClipShow', time: 1.0 },
        ],
        { cols: 2, cellSize: 128, gap: 4 },
      );
      expect(png[0]).toBe(0x89);
      expect(png[1]).toBe(0x50);
      expect(png[2]).toBe(0x4e);
      expect(png[3]).toBe(0x47);
      const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
      expect(view.getUint32(16, false)).toBe(2 * 128 + 3 * 4);
      expect(view.getUint32(20, false)).toBe(128 + 2 * 4);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('Loop 4 回归：非对称四色角图 MaxRects+90° 旋转装箱经 mapSlotUv 采样像素零误差', () => {
    const mkFourCorner = (w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const right = x >= w / 2;
          const bottom = y >= h / 2;
          // 四象限完全不同色：左上红、右上绿、左下蓝、右下黄，可捕获任何旋转/镜像/转置错误。
          if (!right && !bottom) {
            data[i] = 255; data[i + 1] = 10; data[i + 2] = 20; data[i + 3] = 255;
          } else if (right && !bottom) {
            data[i] = 10; data[i + 1] = 240; data[i + 2] = 30; data[i + 3] = 255;
          } else if (!right && bottom) {
            data[i] = 20; data[i + 1] = 40; data[i + 2] = 250; data[i + 3] = 255;
          } else {
            data[i] = 245; data[i + 1] = 230; data[i + 2] = 15; data[i + 3] = 255;
          }
        }
      }
      return { width: w, height: h, data };
    };

    // 构造竖长阻塞块 + 200x60 宽条，迫使宽条顺时针旋转 90° 填入窄高空闲槽位。
    const blocker = makeSolidRgba(170, 240, 128, 128, 128, 255);
    const wide = mkFourCorner(200, 60);
    const res = packLayersToAtlases(
      [
        { id: 'blocker', rgba: blocker },
        { id: 'wide', rgba: wide },
      ],
      { maxPageSize: 256, padding: 4, extrude: 2, allowRotate: true },
    );
    expect(res.pages.length).toBe(1);
    const slot = res.slots.wide!;
    expect(slot.rotated).toBe(true);
    expect(slot.width).toBe(60);
    expect(slot.height).toBe(200);

    const decoded = decodePngRgba(res.pages[0]!.png);
    const sampleCorner = (nx: number, ny: number): [number, number, number, number] => {
      const [u, v] = mapSlotUv(slot, nx, ny);
      const px = Math.floor(u * decoded.width);
      const py = Math.floor(v * decoded.height);
      const idx = (py * decoded.width + px) * 4;
      return [decoded.data[idx]!, decoded.data[idx + 1]!, decoded.data[idx + 2]!, decoded.data[idx + 3]!];
    };
    expect(sampleCorner(0.5 / 200, 0.5 / 60)).toEqual([255, 10, 20, 255]);
    expect(sampleCorner(199.5 / 200, 0.5 / 60)).toEqual([10, 240, 30, 255]);
    expect(sampleCorner(0.5 / 200, 59.5 / 60)).toEqual([20, 40, 250, 255]);
    expect(sampleCorner(199.5 / 200, 59.5 / 60)).toEqual([245, 230, 15, 255]);
  });

  test('Loop 4 回归：repackProjectAtlases 多页合并缩减、采样零误差与 onlyIfSmaller 保护', () => {
    const mkQuadProj = (pageCount: number) => {
      const proj = createEmptyProject(512, 512);
      proj.textures.pages = [];
      const pageRgbas = [];
      for (let i = 0; i < pageCount; i++) {
        const r = 40 + i * 60;
        const g = 180 - i * 40;
        const b = 220 - i * 50;
        proj.textures.pages.push({ width: 256, height: 256, pngFile: `page-${i}.png` });
        pageRgbas.push(makeSolidRgba(256, 256, r, g, b, 255));
        proj.meshes.push({
          id: `Mesh${i}`,
          name: `层${i}`,
          parent: null,
          blend: 'NORMAL',
          alphaBlend: 'OVER',
          maskedBy: [],
          invertMask: false,
          geometry: {
            positions: [0, 0, 80, 0, 80, 80, 0, 80],
            uvs: [0, 0, 80 / 256, 0, 80 / 256, 80 / 256, 0, 80 / 256],
            indices: [0, 1, 2, 0, 2, 3],
          },
          offsets: null,
          channels: {},
          drawOrder: 100 + i,
          opacity: 1,
          multiply: { red: 1, green: 1, blue: 1 },
          screen: { red: 0, green: 0, blue: 0 },
          culling: false,
          visible: true,
          selectable: true,
          textureSource: null,
          page: i,
          tile: null,
          shapes: [],
          userData: '',
        });
      }
      return { proj, pageRgbas };
    };

    const { proj, pageRgbas } = mkQuadProj(3);
    const repacked = repackProjectAtlases(proj, pageRgbas, { maxPageSize: 256, padding: 4, extrude: 2, allowRotate: true });
    expect(repacked.changed).toBe(true);
    expect(repacked.stats.oldPages).toBe(3);
    expect(repacked.stats.newPages).toBe(1);
    expect(repacked.stats.savedPct).toBeGreaterThan(60);

    const outDecoded = decodePngRgba(repacked.pages[0]!.png);
    for (let i = 0; i < 3; i++) {
      const m = repacked.project.meshes.find((x) => x.id === `Mesh${i}`)!;
      const u = (m.geometry!.uvs[0]! + m.geometry!.uvs[4]!) * 0.5;
      const v = (m.geometry!.uvs[1]! + m.geometry!.uvs[5]!) * 0.5;
      const idx = (Math.floor(v * outDecoded.height) * outDecoded.width + Math.floor(u * outDecoded.width)) * 4;
      expect(outDecoded.data[idx]).toBe(40 + i * 60);
      expect(outDecoded.data[idx + 1]).toBe(180 - i * 40);
      expect(outDecoded.data[idx + 2]).toBe(220 - i * 50);
    }

    // 已经是最优单页时，onlyIfSmaller 默认不改写。
    const noop = repackProjectAtlases(repacked.project, [outDecoded], { maxPageSize: 256, padding: 4, extrude: 2 });
    expect(noop.changed).toBe(false);
  });

  test('Loop 4 回归：showcaseAudit 满幅漏边检测 + applyBackdropOverscan 自动修复 + 框画背景零误报', () => {
    const buildBackdropProj = (insetPct: number) => {
      const proj = createEmptyProject(1000, 1000);
      proj.parameters.push({ id: 'ParamTilt', name: '倾角', min: -10, max: 10, default: 0, blend: false, repeat: false, keys: null });
      proj.parts.push({
        id: 'PartBg',
        name: '背景',
        children: [{ kind: 'mesh', id: 'MeshBg' }],
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: 'PASS_THROUGH',
        drawOrder: 100,
        channels: {},
        composite: createDefaultComposite(),
        shapes: [],
      });
      proj.rootPart = 'PartBg';
      proj.rootChildren.push({ kind: 'part', id: 'PartBg' });

      const rot = createRotationDeformer('RotCam', '镜头', 500, 500, null, 'PartBg');
      setRotationKeyforms(rot, [{ parameter: 'ParamTilt', keys: [-10, 0, 10] }], (p) => ({
        x: 500,
        y: 500,
        angle: p.ParamTilt ?? 0,
        scale: 1,
      }));
      proj.deformers.push(rot);

      const pad = 1000 * insetPct;
      const bgMesh: ArtMesh = {
        id: 'MeshBg',
        name: '背景图',
        parent: null,
        blend: 'NORMAL',
        alphaBlend: 'OVER',
        maskedBy: [],
        invertMask: false,
        geometry: null,
        offsets: null,
        channels: {},
        drawOrder: 100,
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
      proj.meshes.push(bgMesh);
      new WorldRigBuilder(proj).attachMeshFromWorld(bgMesh, 'RotCam', {
        positions: [pad, pad, 1000 - pad, pad, 1000 - pad, 1000 - pad, pad, 1000 - pad],
        uvs: [0, 0, 1, 0, 1, 1, 0, 1],
        indices: [0, 1, 2, 0, 2, 3],
      });
      proj.renderRoot.children.push({ kind: 'mesh', id: 'MeshBg' });
      proj.clips.push({
        id: 'ClipTilt',
        name: '倾角展示',
        group: 'Idle',
        file: 'ClipTilt.motion3.json',
        duration: 4,
        fps: 30,
        loop: true,
        fadeIn: 0,
        fadeOut: 0,
        curves: [
          buildSmoothLoopCurve('ParamTilt', 4, [
            { time: 0, value: 0 },
            { time: 1.5, value: 6 },
            { time: 3, value: -6 },
            { time: 4, value: 0 },
          ]),
        ],
        events: [],
        targetCurves: [],
      });
      return proj;
    };

    const bleedProj = buildBackdropProj(0);
    const before = auditShowcaseQuality(bleedProj, { sampleSteps: 16 });
    expect(before.fullBleedBackdropMeshes).toBe(1);
    expect(before.canvasEdgeBleedCount).toBeGreaterThan(0);
    expect(before.recommendations.some((t) => t.includes('applyBackdropOverscan'))).toBe(true);

    const fixed = applyBackdropOverscan(bleedProj, { maxTiltDeg: 6, maxPanPct: 0.01, marginPct: 0.03 });
    expect(fixed.affectedMeshes).toEqual(['MeshBg']);
    expect(fixed.appliedScale).toBeGreaterThan(1.1);

    const after = auditShowcaseQuality(bleedProj, { sampleSteps: 16 });
    expect(after.canvasEdgeBleedCount).toBe(0);

    // 框画背景（约 81% 覆盖）不应误报满幅漏边。
    const framedProj = buildBackdropProj(0.095);
    const framed = auditShowcaseQuality(framedProj, { sampleSteps: 16 });
    expect(framed.fullBleedBackdropMeshes).toBe(0);
    expect(framed.canvasEdgeBleedCount).toBe(0);
  });

  test('Loop 5 回归：addHingeRotationFromWorld 锁死平移与转角上限', () => {
    const proj = createEmptyProject(1000, 1000);
    proj.parameters.push({ id: 'ParamElbow', name: '肘部', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null });
    const builder = new WorldRigBuilder(proj);
    const hinge = builder.addHingeRotationFromWorld('RotElbow', '肘关节', 400, 420, null, null, {
      maxAngle: 12,
      axes: [{ parameter: 'ParamElbow', keys: [-1, 0, 1] }],
      evaluate: (p) => {
        const k = p.ParamElbow ?? 0;
        // 即便运行时强行塞入 dx/dy 与越界角度，也应被铰链原语丢弃平移并钳制转角。
        return { dx: k * 80, dy: k * 60, angle: k * 45, scale: 1 } as { angle: number; scale: number };
      },
    });
    expect(hinge.pivot!.cells.every((c) => c.form.x === 400 && c.form.y === 420)).toBe(true);
    expect(hinge.pivot!.cells[0]!.form.angle).toBe(-12);
    expect(hinge.pivot!.cells[2]!.form.angle).toBe(12);
  });

  test('Loop 5 回归：reparentDeformerPreserveWorld / reparentMeshPreserveWorld 保世界坐标且拒环，BlendBinding 同步换算', () => {
    const proj = createEmptyProject(1000, 1000);
    proj.parameters.push(
      { id: 'ParamAngleX', name: '角度X', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamSmile', name: '笑眼', min: 0, max: 1, default: 0, blend: true, repeat: false, keys: null },
    );
    const builder = new WorldRigBuilder(proj);
    const rotA = builder.addRotationFromWorld('RotA', '旋转A', 500, 500, null, null, {
      baseAngle: 15,
      axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
      evaluate: (p) => ({ angle: (p.ParamAngleX ?? 0) * 0.2 }),
    });
    const rotB = builder.addRotationFromWorld('RotB', '旋转B', 300, 400, 'RotA', null, {
      baseAngle: -10,
      axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
      evaluate: (p) => ({ angle: (p.ParamAngleX ?? 0) * 0.3 }),
    });
    rotB.shapes.push({
      parameter: 'ParamSmile',
      keys: [0, 1],
      neutralIndex: 0,
      limits: [],
      shapes: [null, { x: 310, y: 405, angle: 5, scale: 1, flipX: false, flipY: false, opacity: 1, multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 } }],
    });
    const warp = builder.addWarpFromWorldRect('WarpChild', '子弯曲', { x: 260, y: 260, width: 200, height: 200 }, 2, 2, null, null, {
      axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
      evaluate: (u, _v, _x, _y, p) => [((p.ParamAngleX ?? 0) / 30) * 20 * u, 0],
    });
    warp.shapes.push({
      parameter: 'ParamSmile',
      keys: [0, 1],
      neutralIndex: 0,
      limits: [],
      shapes: [null, { points: warp.lattice!.cells[1]!.form.points.map((v, i) => (i % 2 === 0 ? v + 4 : v)), opacity: 1, multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 } }],
    });
    const mesh: ArtMesh = {
      id: 'MeshFace',
      name: '脸_主脸',
      parent: null,
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      invertMask: false,
      geometry: null,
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
    proj.meshes.push(mesh);
    builder.attachMeshFromWorld(mesh, null, {
      positions: [320, 320, 420, 320, 420, 420, 320, 420],
      uvs: [0, 0, 1, 0, 1, 1, 0, 1],
      indices: [0, 1, 2, 0, 2, 3],
    });
    addMeshBlendShape(mesh, 'ParamSmile', [0, 1], 0, () => ({ dx: 6, dy: -4 }));

    const before = evaluateProject(proj, {}, { skipGlues: true, bypassCache: true });
    expect(() => reparentDeformerPreserveWorld(proj, 'RotA', 'RotB')).toThrow(/环/);
    reparentDeformerPreserveWorld(proj, 'WarpChild', 'RotA');
    reparentDeformerPreserveWorld(proj, 'RotB', 'WarpChild');
    reparentMeshPreserveWorld(proj, 'MeshFace', 'RotB');
    const after = evaluateProject(proj, {}, { skipGlues: true, bypassCache: true });

    const maxErr = Math.max(...after.meshes.MeshFace!.positions.map((v, i) => Math.abs(v - before.meshes.MeshFace!.positions[i]!)));
    expect(maxErr).toBeLessThan(1e-6);
    expect(rotA.id).toBe('RotA');
    expect(warp.parent).toBe('RotA');
    expect(rotB.parent).toBe('WarpChild');
    expect(mesh.parent).toBe('RotB');
  });

  test('Loop 5 回归：auditShowcaseQuality 检出铰链脱臼与解剖撕裂并封顶 <=55，经核心修复后转绿', () => {
    const proj = createEmptyProject(1000, 1000);
    proj.parameters.push(
      { id: 'ParamHeadZ', name: '歪头', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamElbow', name: '肘部', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    );
    proj.parts.push({
      id: 'PartMain',
      name: '角色',
      children: [{ kind: 'mesh', id: 'MeshFace' }, { kind: 'mesh', id: 'MeshBackHair' }],
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: 'PASS_THROUGH',
      drawOrder: 500,
      channels: {},
      composite: createDefaultComposite(),
      shapes: [],
    });
    proj.rootPart = 'PartMain';
    proj.rootChildren.push({ kind: 'part', id: 'PartMain' });

    const builder = new WorldRigBuilder(proj);
    builder.addRotationFromWorld('RotHeadZ', '头部旋转', 500, 420, null, 'PartMain', {
      axes: [{ parameter: 'ParamHeadZ', keys: [-1, 0, 1] }],
      evaluate: (p) => ({ dx: (p.ParamHeadZ ?? 0) * 60, dy: 0, angle: (p.ParamHeadZ ?? 0) * 28 }),
    });
    // 故意制造错误父级（后发挂根部而非头控）与铰链平移脱臼（肘部 dx=40 => 4%）
    builder.addRotationFromWorld('RotArmElbow', '右肘关节', 580, 520, 'RotHeadZ', 'PartMain', {
      axes: [{ parameter: 'ParamElbow', keys: [-1, 0, 1] }],
      evaluate: (p) => ({ dx: (p.ParamElbow ?? 0) * 40, dy: 0, angle: (p.ParamElbow ?? 0) * 30 }),
    });
    builder.addWarpFromWorldRect('WarpBackHair', '后发主控', { x: 400, y: 200, width: 200, height: 320 }, 2, 2, null, 'PartMain');

    const faceMesh: ArtMesh = {
      id: 'MeshFace',
      name: '脸_主脸',
      parent: null,
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      invertMask: false,
      geometry: null,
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
    const hairMesh: ArtMesh = { ...faceMesh, id: 'MeshBackHair', name: '后发_主层', channels: {}, shapes: [], drawOrder: 400 };
    proj.meshes.push(faceMesh, hairMesh);
    proj.renderRoot.children.push({ kind: 'mesh', id: 'MeshBackHair' }, { kind: 'mesh', id: 'MeshFace' });
    builder.attachMeshFromWorld(faceMesh, 'RotHeadZ', {
      positions: [440, 260, 560, 260, 560, 400, 440, 400],
      uvs: [0, 0, 1, 0, 1, 1, 0, 1],
      indices: [0, 1, 2, 0, 2, 3],
    });
    builder.attachMeshFromWorld(hairMesh, 'WarpBackHair', {
      positions: [430, 250, 570, 250, 570, 480, 430, 480],
      uvs: [0, 0, 1, 0, 1, 1, 0, 1],
      indices: [0, 1, 2, 0, 2, 3],
    });
    proj.clips.push({
      id: 'ClipTest',
      name: '测试',
      group: 'Idle',
      file: 'ClipTest.motion3.json',
      duration: 2,
      fps: 30,
      loop: true,
      fadeIn: 0,
      fadeOut: 0,
      curves: [
        buildSmoothLoopCurve('ParamHeadZ', 2, [{ time: 0, value: 0 }, { time: 0.6, value: 1 }, { time: 1.4, value: -1 }, { time: 2, value: 0 }]),
        buildSmoothLoopCurve('ParamElbow', 2, [{ time: 0, value: 0 }, { time: 0.6, value: 1 }, { time: 1.4, value: -1 }, { time: 2, value: 0 }]),
      ],
      events: [],
      targetCurves: [],
    });

    const before = auditShowcaseQuality(proj, { sampleSteps: 12 });
    expect(before.jointDislocations.length).toBeGreaterThanOrEqual(1);
    expect(before.maxSeamTearPct).toBeGreaterThan(3.5);
    expect(before.score).toBeLessThanOrEqual(55);

    const restBefore = evaluateProject(proj, {}, { skipGlues: true, bypassCache: true });
    reparentDeformerPreserveWorld(proj, 'WarpBackHair', 'RotHeadZ');
    sanitizeDeformerMotion(proj, {
      RotHeadZ: { zeroTranslation: true, maxAngle: 12 },
      RotArmElbow: { zeroTranslation: true, maxAngle: 10 },
    });
    const restAfter = evaluateProject(proj, {}, { skipGlues: true, bypassCache: true });
    const restDrift = Math.max(
      ...restAfter.meshes.MeshBackHair!.positions.map((v, i) => Math.abs(v - restBefore.meshes.MeshBackHair!.positions[i]!)),
    );
    expect(restDrift).toBeLessThan(1e-6);

    const after = auditShowcaseQuality(proj, { sampleSteps: 12 });
    expect(after.jointDislocations.length).toBe(0);
    expect(after.maxSeamTearPct).toBeLessThanOrEqual(0.5);
    expect(after.orphanVisibleMeshes).toBe(0);
  });
});

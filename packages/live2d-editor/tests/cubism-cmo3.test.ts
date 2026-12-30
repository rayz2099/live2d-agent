/**
 * CMO3 纯 TypeScript 编解码验收测试。
 *
 * 覆盖：XML 编解码原语、合成全特性模型 5.3/5.0 往返、本地工程往返（可选）、
 * 以及官方商业样本 Epsilon_t02.cmo3 解包解码与 evaluateProject 求值校验。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateProject } from '../src/core/eval';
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
import { validateProject } from '../src/core/validate';
import {
  CAFF_COLOR_TYPE_NONE,
  CAFF_IMAGE_TYPE_NONE,
  type CaffArchive,
} from '../src/cubism/caff/types';
import { readCaff } from '../src/cubism/caff/caff';
import {
  buildCmo3Archive,
  parseCmo3Archive,
  parseCmo3Xml,
  serializeCmo3Xml,
  xmlNode,
} from '../src/cubism/cmo3';

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..');
const FIXTURE_DATA_DIR = process.env.LIVE2D_FIXTURE_DATA_DIR ?? join(REPO_ROOT, 'data');
const QIQI_DIR = join(FIXTURE_DATA_DIR, 'sessions/20261220-215009-ba34/live2d-editor');
const EPSILON_CMO3 = join(REPO_ROOT, 'data/example/epsilon_ja/epsilon_pro/Epsilon_t02.cmo3');
const CAFF_UNPACK_PY = process.env.CAFF_UNPACK_SCRIPT ?? '';

// 最小 1×1 透明 PNG，用于合成模型测试。
const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeSyntheticProject(): Live2dProject {
  const project = createEmptyProject(1024, 1024);
  project.canvas.originY = -512;
  project.canvas.pixelsPerUnit = 2;
  project.authoring.runtime = 'Cubism53';
  project.authoring.rendersFromSourceLayers = true;
  project.authoring.sources = [
    {
      id: 'SrcMain',
      name: 'character.psd',
      path: '/assets/character.psd',
      format: 'psd',
      lastModified: 1700000000000,
      layers: [
        {
          key: 'lyid:10',
          name: 'FaceBase',
          groupPath: 'Head',
          left: 100,
          top: 120,
          width: 300,
          height: 320,
          visible: true,
          present: true,
        },
      ],
    },
  ];

  project.parameters = [
    { id: 'ParamAngleX', name: '角度 X', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null },
    { id: 'ParamAngleY', name: '角度 Y', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null },
    { id: 'ParamHairX', name: '发摇 X', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    { id: 'ParamSmile', name: '微笑混合', min: 0, max: 1, default: 0, blend: true, repeat: false, keys: null },
  ];
  project.parameterLinks = [{ horizontal: 'ParamAngleX', vertical: 'ParamAngleY' }];
  project.parameterTree = [
    {
      kind: 'group',
      id: 'GroupHead',
      name: '头部',
      open: true,
      label: { kind: 'preset', name: 'BLUE' },
      children: [
        { kind: 'param', id: 'ParamAngleX' },
        { kind: 'param', id: 'ParamAngleY' },
      ],
    },
    {
      kind: 'group',
      id: 'GroupCustom',
      name: '表情',
      open: false,
      label: { kind: 'custom', argb: -65536 },
      children: [
        { kind: 'param', id: 'ParamSmile' },
        { kind: 'param', id: 'ParamHairX' },
      ],
    },
  ];

  const warp: WarpDeformer = {
    kind: 'warp',
    id: 'WarpHead',
    name: '头变形',
    parent: 'RotBody',
    part: 'PartHead',
    rows: 2,
    columns: 2,
    bilinear: true,
    lattice: {
      axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
      cells: [
        { coordinate: [0], form: { points: [-10, 0, 90, 0, -10, 100, 90, 100] } },
        { coordinate: [1], form: { points: [0, 0, 100, 0, 0, 100, 100, 100] } },
        { coordinate: [2], form: { points: [10, 0, 110, 0, 10, 100, 110, 100] } },
      ],
    },
    channels: {
      OPACITY: {
        axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
        cells: [
          { coordinate: [0], form: { kind: 'scalar', value: 0.8 } },
          { coordinate: [1], form: { kind: 'scalar', value: 1.0 } },
          { coordinate: [2], form: { kind: 'scalar', value: 0.9 } },
        ],
      },
    },
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: true,
    visible: true,
    enabled: true,
    shapes: [
      {
        parameter: 'ParamSmile',
        keys: [0, 1],
        neutralIndex: 0,
        shapes: [
          null,
          {
            points: [0, -5, 100, -5, 0, 105, 100, 105],
            opacity: 1,
            multiply: { red: 1, green: 0.95, blue: 0.95 },
            screen: { ...RGB_BLACK },
          },
        ],
        limits: [{ parameter: 'ParamAngleX', points: [{ value: -30, weight: 0.5 }, { value: 30, weight: 1 }] }],
      },
    ],
  };

  const rot: RotationDeformer = {
    kind: 'rotation',
    id: 'RotBody',
    name: '身体旋转',
    parent: null,
    part: 'PartRootGroup',
    baseAngle: 12.5,
    handleLength: 180,
    pivot: {
      axes: [{ parameter: 'ParamAngleY', keys: [-30, 0, 30] }],
      cells: [
        { coordinate: [0], form: { x: 500, y: 600, angle: -5, scale: 1 } },
        { coordinate: [1], form: { x: 500, y: 600, angle: 0, scale: 1 } },
        { coordinate: [2], form: { x: 500, y: 600, angle: 5, scale: 1.05 } },
      ],
    },
    flipX: false,
    flipY: false,
    channels: {
      FLIP_X: {
        axes: [{ parameter: 'ParamAngleY', keys: [-30, 0, 30] }],
        cells: [
          { coordinate: [0], form: { kind: 'flag', value: false } },
          { coordinate: [1], form: { kind: 'flag', value: false } },
          { coordinate: [2], form: { kind: 'flag', value: true } },
        ],
      },
    },
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: false,
    visible: true,
    enabled: true,
    shapes: [],
  };

  const maskMesh: ArtMesh = {
    id: 'ArtMeshMask',
    name: '脸底',
    parent: 'WarpHead',
    blend: 'NORMAL',
    alphaBlend: 'OVER',
    maskedBy: [],
    invertMask: false,
    geometry: {
      positions: [0, 0, 100, 0, 100, 100, 0, 100],
      uvs: [0, 0, 1, 0, 1, 1, 0, 1],
      indices: [0, 1, 2, 0, 2, 3],
    },
    offsets: {
      axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
      cells: [
        { coordinate: [0], form: { deltas: [-4, 0, -4, 0, -4, 0, -4, 0] } },
        { coordinate: [1], form: { deltas: [0, 0, 0, 0, 0, 0, 0, 0] } },
        { coordinate: [2], form: { deltas: [4, 0, 4, 0, 4, 0, 4, 0] } },
      ],
    },
    channels: {},
    drawOrder: 400,
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    culling: false,
    visible: true,
    selectable: true,
    textureSource: null,
    page: 0,
    tile: 'tile_face',
    shapes: [],
    userData: 'mask-data',
  };

  const fxMesh: ArtMesh = {
    id: 'ArtMeshFx',
    name: '高光 & <特效>',
    parent: 'WarpHead',
    blend: 'OVERLAY',
    alphaBlend: 'DISJOINT',
    maskedBy: ['ArtMeshMask'],
    invertMask: true,
    geometry: {
      positions: [10, 10, 90, 10, 90, 90, 10, 90],
      uvs: [0.1, 0.1, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9],
      indices: [0, 1, 2, 0, 2, 3],
    },
    offsets: null,
    channels: {
      OPACITY: {
        axes: [{ parameter: 'ParamAngleY', keys: [-30, 30] }],
        cells: [
          { coordinate: [0], form: { kind: 'scalar', value: 0.3 } },
          { coordinate: [1], form: { kind: 'scalar', value: 0.9 } },
        ],
      },
    },
    drawOrder: 520,
    opacity: 0.9,
    multiply: { red: 0.9, green: 0.8, blue: 1 },
    screen: { red: 0.1, green: 0.05, blue: 0 },
    culling: true,
    visible: true,
    selectable: true,
    textureSource: null,
    page: 0,
    tile: 'tile_fx',
    shapes: [
      {
        parameter: 'ParamSmile',
        keys: [0, 1],
        neutralIndex: 0,
        shapes: [
          null,
          {
            deltas: [0, -2, 0, -2, 0, 2, 0, 2],
            drawOrder: 550,
            opacity: 1,
            multiply: { ...RGB_WHITE },
            screen: { ...RGB_BLACK },
          },
        ],
        limits: [],
      },
    ],
    userData: 'fx-note="ok"',
  };

  project.deformers = [rot, warp];
  project.meshes = [maskMesh, fxMesh];
  project.parts = [
    {
      id: 'PartRootGroup',
      name: '角色',
      children: [{ kind: 'part', id: 'PartHead' }],
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: 'PASS_THROUGH',
      drawOrder: 500,
      channels: {},
      composite: createDefaultComposite(),
      shapes: [],
    },
    {
      id: 'PartHead',
      name: '头部离屏',
      children: [
        { kind: 'mesh', id: 'ArtMeshMask' },
        { kind: 'mesh', id: 'ArtMeshFx' },
      ],
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: 'ISOLATED',
      drawOrder: 510,
      channels: {},
      composite: {
        blend: 'LINEAR_BURN',
        alphaBlend: 'CONJOINT',
        maskedBy: ['ArtMeshMask'],
        maskedByParts: [],
        invertMask: true,
        opacity: 0.85,
        multiply: { red: 1, green: 0.9, blue: 0.9 },
        screen: { ...RGB_BLACK },
      },
      shapes: [],
    },
  ];
  project.rootChildren = [{ kind: 'part', id: 'PartRootGroup' }];
  project.glues = [
    {
      id: 'GlueFaceFx',
      meshA: 'ArtMeshMask',
      meshB: 'ArtMeshFx',
      pairs: [
        { a: 0, b: 0, weightA: 0.5, weightB: 0.5 },
        { a: 1, b: 1, weightA: 0.75, weightB: 0.25 },
      ],
      channels: {
        GLUE_INTENSITY: {
          axes: [{ parameter: 'ParamAngleX', keys: [-30, 30] }],
          cells: [
            { coordinate: [0], form: { kind: 'scalar', value: 0.4 } },
            { coordinate: [1], form: { kind: 'scalar', value: 1 } },
          ],
        },
      },
      intensity: 1,
    },
  ];
  project.physics = {
    fps: 60,
    groups: [
      {
        id: 'PhysicsHair',
        name: '前发',
        inputs: [{ parameter: 'ParamAngleX', weight: 60, source: 'X', reflect: false }],
        outputs: [{ parameter: 'ParamHairX', vertex: 1, scale: 12, weight: 100, source: 'ANGLE', reflect: true }],
        segments: [
          { length: 15, mobility: 0.9, delay: 0.8, acceleration: 1.2 },
          { length: 20, mobility: 0.85, delay: 0.9, acceleration: 1.0 },
        ],
        normalization: {
          positionMin: -10,
          positionDefault: 0,
          positionMax: 10,
          angleMin: -10,
          angleDefault: 0,
          angleMax: 10,
        },
      },
    ],
  };
  project.textures = {
    pages: [{ width: 1024, height: 1024 }],
    bindings: { ArtMeshMask: 0, ArtMeshFx: 0 },
    tilePages: [{ width: 1024, height: 1024 }],
    tiles: [
      {
        id: 'tile_face',
        name: 'Face',
        width: 300,
        height: 320,
        placement: { page: 0, x: 10, y: 20, scaleX: 1, scaleY: 1, rotation: 0 },
        source: null,
        pinned: false,
        replaces: null,
      },
      {
        id: 'tile_fx',
        name: 'Fx',
        width: 128,
        height: 128,
        placement: { page: 0, x: 320, y: 20, scaleX: 0.5, scaleY: 0.5, rotation: 90 },
        source: null,
        pinned: false,
        replaces: null,
      },
    ],
    uvsAddressPages: true,
    alphaThreshold: 1,
    extrude: 2,
    tileArt: [],
  };
  return project;
}

describe('CMO3 XML codec', () => {
  test('实体转义、PI 头保留与拒绝 DOCTYPE', () => {
    const doc = {
      pis: [
        { target: 'version', data: 'SerializeFormatVersion:2' },
        { target: 'import', data: 'com.live2d.cubism.doc.model.CModelSource' },
      ],
      root: xmlNode('root', { fileFormatVersion: '503000000' }, [
        xmlNode('s', { 'xs.n': 'note' }, undefined, '高光 & <"特效">\'ok\''),
      ]),
    };
    const bytes = serializeCmo3Xml(doc);
    const parsed = parseCmo3Xml(bytes);
    expect(parsed.pis).toHaveLength(2);
    expect(parsed.root.attrs['fileFormatVersion']).toBe('503000000');
    expect(parsed.root.children[0]!.text).toBe('高光 & <"特效">\'ok\'');
    expect(() => parseCmo3Xml('<?xml version="1.0"?><!DOCTYPE foo><root/>')).toThrow(/DOCTYPE/);
  });
});

describe('CMO3 编解码往返', () => {
  test('合成全特性模型 Cubism 5.3 与 5.0 无损往返', () => {
    const project = makeSyntheticProject();
    const pages = [{ width: 1024, height: 1024, png: TINY_PNG }];
    const written = buildCmo3Archive(project, pages, { modelName: 'SynthGirl' });

    expect(written.fileFormatVersion).toBe('503000005');
    expect(written.losses).toHaveLength(0);
    expect(Object.keys(written.partGuids).sort()).toEqual(['PartHead', 'PartRootGroup']);
    expect(written.archive.formatIdentifier).toBe('----');

    const mainEntry = written.archive.entries.find((e) => e.tag === 'main_xml');
    expect(mainEntry).toBeDefined();
    expect(mainEntry!.compression).toBe('fast');
    expect(mainEntry!.obfuscated).toBe(true);
    const pngEntry = written.archive.entries.find((e) => e.path.endsWith('.png'));
    expect(pngEntry).toBeDefined();
    expect(pngEntry!.compression).toBe('raw');
    expect(pngEntry!.obfuscated).toBe(true);

    const parsed = parseCmo3Archive(written.archive);
    expect(parsed.fileFormatVersion).toBe('503000005');
    expect(parsed.images.length).toBeGreaterThanOrEqual(1);
    const p2 = parsed.project;

    const val = validateProject(p2);
    expect(val.issues.filter((i) => i.severity === 'error')).toEqual([]);

    expect(p2.canvas.width).toBe(1024);
    expect(p2.canvas.height).toBe(1024);
    // 官方 .cmo3 固定写 pixelsPerUnit=1.0，不泄漏 .moc3 缩放比例。
    expect(p2.canvas.pixelsPerUnit).toBe(1);
    expect(p2.parameters).toHaveLength(4);
    expect(p2.parameters.find((p) => p.id === 'ParamSmile')?.blend).toBe(true);
    expect(p2.parameterLinks).toEqual([{ horizontal: 'ParamAngleX', vertical: 'ParamAngleY' }]);
    expect(p2.parameterTree).toHaveLength(2);
    expect(p2.parts).toHaveLength(2);
    const headPart = p2.parts.find((p) => p.id === 'PartHead')!;
    expect(headPart.groupMode).toBe('ISOLATED');
    expect(headPart.composite.blend).toBe('LINEAR_BURN');
    expect(headPart.composite.alphaBlend).toBe('CONJOINT');
    expect(headPart.composite.invertMask).toBe(true);
    expect(headPart.composite.maskedBy).toEqual(['ArtMeshMask']);

    expect(p2.deformers).toHaveLength(2);
    const warp2 = p2.deformers.find((d) => d.id === 'WarpHead') as WarpDeformer;
    expect(warp2.shapes).toHaveLength(1);
    expect(warp2.shapes[0]!.limits).toHaveLength(1);
    const rot2 = p2.deformers.find((d) => d.id === 'RotBody') as RotationDeformer;
    expect(rot2.baseAngle).toBeCloseTo(12.5, 5);
    expect(rot2.handleLength).toBeCloseTo(180, 5);
    expect(rot2.channels.FLIP_X?.cells).toHaveLength(3);

    expect(p2.meshes).toHaveLength(2);
    const fx2 = p2.meshes.find((m) => m.id === 'ArtMeshFx')!;
    expect(fx2.name).toBe('高光 & <特效>');
    expect(fx2.userData).toBe('fx-note="ok"');
    expect(fx2.blend).toBe('OVERLAY');
    expect(fx2.alphaBlend).toBe('DISJOINT');
    expect(fx2.invertMask).toBe(true);
    expect(fx2.culling).toBe(true);
    expect(fx2.maskedBy).toEqual(['ArtMeshMask']);
    expect(fx2.shapes).toHaveLength(1);
    expect(fx2.channels.OPACITY?.cells).toHaveLength(2);

    expect(p2.glues).toHaveLength(1);
    expect(p2.glues[0]!.pairs).toHaveLength(2);
    expect(p2.glues[0]!.channels.GLUE_INTENSITY?.cells).toHaveLength(2);

    expect(p2.physics.fps).toBe(60);
    expect(p2.physics.groups).toHaveLength(1);
    expect(p2.physics.groups[0]!.segments).toHaveLength(2);
    expect(p2.physics.groups[0]!.outputs[0]!.reflect).toBe(true);

    expect(p2.textures.pages).toHaveLength(1);
    expect(p2.textures.tiles).toHaveLength(2);
    expect(p2.textures.tiles.find((t) => t.id === 'tile_fx')?.placement?.rotation).toBe(90);

    const scene = evaluateProject(p2, { ParamAngleX: 15, ParamSmile: 0.5 });
    expect(scene.orderedMeshes.length).toBe(2);

    // 验证 Cubism 5.0 PI 表（CModelSource:14, CArtMeshSource:4）。
    const written50 = buildCmo3Archive(project, pages, { fileFormatVersion: '500000000' });
    expect(written50.fileFormatVersion).toBe('500000000');
    const xml50 = parseCmo3Xml(written50.archive.entries.find((e) => e.tag === 'main_xml')!.content);
    const verList = xml50.pis.filter((pi) => pi.target === 'version').map((pi) => pi.data);
    expect(verList).toContain('CModelSource:14');
    expect(verList).toContain('CArtMeshSource:4');
  });

  test('Cubism 5.3 兼容性修复：版本表、FilterWeb、画布坐标、Part 父链与稀疏 3x3 补角', () => {
    const project = makeSyntheticProject();
    project.parameterRoles = [
      { role: 'EyeBlink', parameters: ['ParamSmile'] },
      { role: 'LipSync', parameters: ['ParamHairX'] },
    ];
    const warp = project.deformers.find((d) => d.id === 'WarpHead') as WarpDeformer;
    // 构造典型稀疏 3x3 十字（5 个实点，缺 4 个对角点）
    const basePts = [0, 0, 100, 0, 0, 100, 100, 100];
    warp.lattice = {
      axes: [
        { parameter: 'ParamAngleX', keys: [-30, 0, 30] },
        { parameter: 'ParamAngleY', keys: [-30, 0, 30] },
      ],
      cells: [
        { coordinate: [1, 1], form: { points: [...basePts] } },
        { coordinate: [0, 1], form: { points: basePts.map((v, i) => (i % 2 === 0 ? v - 10 : v)) } },
        { coordinate: [2, 1], form: { points: basePts.map((v, i) => (i % 2 === 0 ? v + 10 : v)) } },
        { coordinate: [1, 0], form: { points: basePts.map((v, i) => (i % 2 === 1 ? v - 8 : v)) } },
        { coordinate: [1, 2], form: { points: basePts.map((v, i) => (i % 2 === 1 ? v + 8 : v)) } },
      ],
    };
    const pages = [{ width: 1024, height: 1024, png: TINY_PNG }];
    const written = buildCmo3Archive(project, pages, { modelName: 'Compat53' });
    const xmlEntry = written.archive.entries.find((e) => e.tag === 'main_xml')!;
    const xmlText = new TextDecoder().decode(xmlEntry.content);
    const doc = parseCmo3Xml(xmlEntry.content);
    const verList = doc.pis.filter((pi) => pi.target === 'version').map((pi) => pi.data);

    // 503000005 下禁止泄漏 Cubism 5.4 类版本声明
    expect(verList).not.toContain('ModelStateSet:1');
    expect(verList).not.toContain('ModelImageEntry:2');
    expect(xmlText).not.toContain('<CModelStateSetSet');

    const findNodes = (root: typeof doc.root, pred: (n: typeof doc.root) => boolean): Array<typeof doc.root> => {
      const out: Array<typeof doc.root> = [];
      const walk = (n: typeof doc.root) => {
        if (pred(n)) out.push(n);
        for (const c of n.children) walk(c);
      };
      walk(root);
      return out;
    };
    const sharedById = new Map<string, typeof doc.root>();
    for (const n of findNodes(doc.root, (x) => Boolean(x.attrs['xs.id']))) {
      sharedById.set(n.attrs['xs.id']!, n);
    }
    const deref = (n: typeof doc.root | undefined) => (n?.attrs['xs.ref'] ? sharedById.get(n.attrs['xs.ref']) : n);

    // modelInfo: pixelsPerUnit=1.0, originInPixels 用整数 <i>, _effectParameterGroups 含 EYE_BLINK/LIPSYNC
    const modelInfo = findNodes(doc.root, (n) => n.attrs['xs.n'] === 'modelInfo')[0]!;
    expect(modelInfo.children.find((c) => c.attrs['xs.n'] === 'pixelsPerUnit')?.text).toBe('1.0');
    const originNode = modelInfo.children.find((c) => c.attrs['xs.n'] === 'originInPixels')!;
    expect(originNode.children.map((c) => c.tag)).toEqual(['i', 'i']);
    expect(xmlText).toContain('v="EYE_BLINK"');
    expect(xmlText).toContain('v="LIPSYNC"');
    const guides = findNodes(doc.root, (n) => n.attrs['xs.n'] === 'guidesModeling')[0]!;
    expect(guides.tag).toBe('carray_list');

    // CModelImage / CLayer / LayeredImageWrapper / CCachedImage
    const modelImages = findNodes(doc.root, (n) => n.tag === 'CModelImage');
    expect(modelImages.length).toBeGreaterThan(0);
    for (const mi of modelImages) {
      const inputFilter = deref(mi.children.find((c) => c.attrs['xs.n'] === 'inputFilter'));
      expect(inputFilter?.tag).toBe('ModelImageFilterSet');
      const filterEnv = mi.children.find((c) => c.attrs['xs.n'] === 'inputFilterEnv');
      expect(filterEnv?.tag).toBe('ModelImageFilterEnv');
    }
    const layers = findNodes(doc.root, (n) => n.tag === 'CLayer' && !n.attrs['xs.ref']);
    expect(layers.length).toBeGreaterThan(0);
    expect(layers.every((l) => findNodes(l, (c) => c.attrs['xs.n'] === 'isTransparencyShapesLayer')[0]?.text === 'true')).toBe(true);
    const wrappers = findNodes(doc.root, (n) => n.tag === 'LayeredImageWrapper');
    expect(wrappers.length).toBeGreaterThan(0);
    for (const w of wrappers) {
      const fields = w.children.map((c) => c.attrs['xs.n']);
      expect(fields).toContain('importedTimeMSec');
      expect(fields).toContain('lastModifiedTimeMSec');
      expect(fields).toContain('isReplaced');
    }
    const cached = findNodes(doc.root, (n) => n.tag === 'CCachedImage' && !n.attrs['xs.ref'])[0]!;
    const rawSize = cached.children.find((c) => c.attrs['xs.n'] === 'rawImageSize')!;
    const cw = Number(rawSize.attrs['width'] ?? '0');
    const transform = cached.children.find((c) => c.attrs['xs.n'] === 'transformRawImageToCachedImage')!;
    const sx = Number(transform.attrs['m00'] ?? '0');
    expect(cw).toBeGreaterThan(0);
    expect(sx).toBeCloseTo(cw / (Math.ceil(cw / 64) * 64), 5);

    // 挂在变形器下的网格：CArtMeshSource.positions 与 GEditableMesh2.point 为画布像素坐标，CArtMeshForm.positions 保留局部坐标
    const maskNode = findNodes(
      doc.root,
      (n) =>
        n.tag === 'CArtMeshSource' &&
        !n.attrs['xs.ref'] &&
        findNodes(n, (c) => c.attrs['xs.n'] === 'localName' && c.text === '脸底').length > 0,
    )[0]!;
    const expectedWorld = evaluateProject(project, {}, { skipGlues: true, bypassCache: true }).meshes['ArtMeshMask']!.positions;
    const srcPos = (maskNode.children.find((c) => c.attrs['xs.n'] === 'positions')?.text ?? '').trim().split(/\s+/).map(Number);
    expect(srcPos[0]).toBeCloseTo(expectedWorld[0]!, 3);
    expect(srcPos[1]).toBeCloseTo(expectedWorld[1]!, 3);
    expect(Math.abs(srcPos[0]! - 0)).toBeGreaterThan(100);
    const meshForm = findNodes(
      doc.root,
      (n) =>
        n.tag === 'CArtMeshForm' &&
        !n.attrs['xs.ref'] &&
        findNodes(n, (c) => c.attrs['xs.n'] === '_source').some((sc) => deref(sc) === maskNode),
    )[0]!;
    const formPos = (meshForm.children.find((c) => c.attrs['xs.n'] === 'positions')?.text ?? '').trim().split(/\s+/).map(Number);
    expect(formPos[0]).toBeCloseTo(-4, 3);
    expect(formPos[1]).toBeCloseTo(0, 3);

    // 用户 CPartSource 必须有非空 parentGuid；仅 __RootPart__ 允许 <null xs.n="parentGuid"/>
    const partNodes = findNodes(doc.root, (n) => n.tag === 'CPartSource' && !n.attrs['xs.ref']);
    expect(partNodes.length).toBeGreaterThan(0);
    for (const pn of partNodes) {
      const sup = pn.children.find((c) => c.attrs['xs.n'] === 'super');
      const pName = findNodes(sup ?? pn, (c) => c.attrs['xs.n'] === 'localName')[0]?.text;
      const pIdRef = deref(pn.children.find((c) => c.attrs['xs.n'] === 'id'));
      const parentGuid = findNodes(sup ?? pn, (c) => c.attrs['xs.n'] === 'parentGuid')[0];
      if (pIdRef?.attrs['idstr'] === '__RootPart__' || pName === '__RootPart__') {
        expect(parentGuid?.tag).toBe('null');
      } else {
        expect(parentGuid?.tag).not.toBe('null');
      }
    }

    // 稀疏 3x3（5 实点）须补齐为 9 个非退化角点 CWarpDeformerForm
    const warpForms = findNodes(doc.root, (n) => n.tag === 'CWarpDeformerForm' && !n.attrs['xs.ref']);
    expect(warpForms.length).toBeGreaterThanOrEqual(9);
    const cornerPts = warpForms
      .map((wf) => (wf.children.find((c) => c.attrs['xs.n'] === 'positions')?.text ?? '').trim().split(/\s+/).map(Number))
      .filter((arr) => arr.length === 8);
    expect(cornerPts.length).toBeGreaterThanOrEqual(9);
    expect(cornerPts.some((arr) => Math.abs(arr[0]! - -10) < 1e-3 && Math.abs(arr[1]! - -8) < 1e-3)).toBe(true);
    expect(cornerPts.some((arr) => Math.abs(arr[0]! - 10) < 1e-3 && Math.abs(arr[1]! - 8) < 1e-3)).toBe(true);
  });

  test.skipIf(!existsSync(join(QIQI_DIR, 'project.json')))('本地复杂模型 buildCmo3Archive -> parseCmo3Archive 无损往返且 0 errors', () => {
    const projectPath = join(QIQI_DIR, 'project.json');
    expect(existsSync(projectPath)).toBe(true);
    const wrapped = JSON.parse(readFileSync(projectPath, 'utf-8')) as { project: Live2dProject };
    const project = wrapped.project;
    const pages = project.textures.pages.map((page, idx) => ({
      width: page.width,
      height: page.height,
      png: readFileSync(join(QIQI_DIR, page.pngFile ?? `images/page-${idx}.png`)),
    }));

    const written = buildCmo3Archive(project, pages, { modelName: 'QiqiGirl' });
    expect(written.fileFormatVersion).toBe('503000005');
    expect(Object.keys(written.partGuids)).toHaveLength(project.parts.length);
    for (const part of project.parts) {
      expect(written.partGuids[part.id]).toBeTruthy();
    }
    const mainEntry = written.archive.entries.find((e) => e.tag === 'main_xml');
    expect(mainEntry).toBeDefined();
    expect(written.archive.entries.filter((e) => e.path.endsWith('.png')).length).toBeGreaterThanOrEqual(pages.length);

    const parsed = parseCmo3Archive(written.archive);
    expect(parsed.fileFormatVersion).toBe('503000005');
    expect(parsed.images.length).toBeGreaterThanOrEqual(pages.length);

    const p2 = parsed.project;
    expect(p2.parameters).toHaveLength(project.parameters.length);
    expect(p2.parts).toHaveLength(project.parts.length);
    expect(p2.deformers).toHaveLength(project.deformers.length);
    expect(p2.meshes).toHaveLength(project.meshes.length);
    expect(p2.glues).toHaveLength(project.glues.length);
    expect(p2.physics.groups).toHaveLength(project.physics.groups.length);
    expect(p2.textures.pages).toHaveLength(project.textures.pages.length);
    expect(p2.textures.tiles).toHaveLength(project.textures.tiles.length);

    const origMeshShapes = project.meshes.filter((m) => m.shapes.length > 0).length;
    const rtMeshShapes = p2.meshes.filter((m) => m.shapes.length > 0).length;
    const origDefShapes = project.deformers.filter((d) => d.shapes.length > 0).length;
    const rtDefShapes = p2.deformers.filter((d) => d.shapes.length > 0).length;
    expect(rtMeshShapes).toBe(origMeshShapes);
    expect(rtDefShapes).toBe(origDefShapes);

    const report = validateProject(p2);
    expect(report.issues.filter((i) => i.severity === 'error')).toEqual([]);

    const origScene = evaluateProject(project);
    const scene = evaluateProject(p2);
    expect(scene.orderedMeshes.length).toBeGreaterThan(0);
    // 本地复杂模型全部同 drawOrder=500，校验往返后 187 个可见网格绘制序零差异。
    expect(scene.orderedMeshes.map((m) => m.id)).toEqual(origScene.orderedMeshes.map((m) => m.id));
  }, 15_000);

  test.skipIf(!CAFF_UNPACK_PY || !existsSync(CAFF_UNPACK_PY) || !existsSync(EPSILON_CMO3))('官方真实样本 Epsilon_t02.cmo3 解码并可通过 evaluateProject 求值', () => {
    expect(existsSync(EPSILON_CMO3)).toBe(true);
    const workDir = mkdtempSync(join(tmpdir(), 'l2d-cmo3-test-'));
    try {
      const res = spawnSync('python3', [CAFF_UNPACK_PY, EPSILON_CMO3, '-o', workDir], {
        encoding: 'utf-8',
      });
      if (res.status !== 0) {
        throw new Error(`caff_unpack.py 执行失败: ${res.stderr}`);
      }
      const mainXmlBytes = readFileSync(join(workDir, 'main.xml'));
      const catalogText = readFileSync(join(workDir, 'catalog.tsv'), 'utf-8');
      const entries: CaffArchive['entries'] = [];
      for (const line of catalogText.trim().split('\n').slice(1)) {
        const cols = line.split('\t');
        const path = cols[1] ?? '';
        const tag = cols[2] ?? '';
        if (tag === 'main_xml' || path === 'main.xml') continue;
        if (path.toLowerCase().endsWith('.png')) {
          entries.push({ path, tag, content: TINY_PNG, compression: 'raw', obfuscated: false });
        }
      }
      entries.push({
        path: 'main.xml',
        tag: 'main_xml',
        content: mainXmlBytes,
        compression: 'fast',
        obfuscated: true,
      });

      const archive: CaffArchive = {
        archiveVersion: [0, 0, 0],
        formatIdentifier: '----',
        formatVersion: [0, 0, 0],
        obfuscateKey: 1,
        preview: {
          imageType: CAFF_IMAGE_TYPE_NONE,
          colorType: CAFF_COLOR_TYPE_NONE,
          width: 0,
          height: 0,
          png: null,
        },
        entries,
      };

      const parsed = parseCmo3Archive(archive);
      const p = parsed.project;
      expect(parsed.fileFormatVersion).toBeTruthy();
      expect(p.canvas.width).toBeGreaterThan(0);
      expect(p.canvas.height).toBeGreaterThan(0);
      expect(p.parameters.length).toBeGreaterThan(0);
      expect(p.parts.length).toBeGreaterThan(0);
      expect(p.deformers.length).toBeGreaterThan(0);
      expect(p.meshes.length).toBeGreaterThan(0);
      expect(p.textures.pages.length).toBeGreaterThan(0);
      expect(p.physics.groups.length).toBeGreaterThan(0);

      const scene = evaluateProject(p);
      expect(scene.orderedMeshes.length).toBeGreaterThan(0);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test('EditorEdition 来源保真：原生新建写 10(UNKNOWN)，导入商业样本保留 15 往返', () => {
    const fresh = makeSyntheticProject();
    delete fresh.authoring.editorEdition;
    const freshWritten = buildCmo3Archive(fresh, [{ width: 1024, height: 1024, png: TINY_PNG }]);
    const freshMain = new TextDecoder().decode(freshWritten.archive.entries.find((e) => e.tag === 'main_xml')!.content);
    expect(freshMain).toContain('<EditorEdition xs.n="editorEdition">');
    expect(freshMain).toMatch(/<EditorEdition xs\.n="editorEdition">\s*<i xs\.n="edition">10<\/i>\s*<\/EditorEdition>/);
    expect(freshMain).not.toMatch(/<EditorEdition xs\.n="editorEdition">\s*<i xs\.n="edition">11<\/i>\s*<\/EditorEdition>/);
    expect(parseCmo3Archive(freshWritten.archive).project.authoring.editorEdition).toBe(10);

    if (!existsSync(EPSILON_CMO3)) return;
    const epsArc = readCaff(new Uint8Array(readFileSync(EPSILON_CMO3)));
    const epsParsed = parseCmo3Archive(epsArc);
    expect(epsParsed.project.authoring.editorEdition).toBe(15);
    const epsPages = epsParsed.project.textures.pages.map((p, idx) => ({
      width: p.width > 0 ? p.width : 1,
      height: p.height > 0 ? p.height : 1,
      png: epsParsed.images[idx]?.bytes ?? TINY_PNG,
    }));
    const rebuilt = buildCmo3Archive(epsParsed.project, epsPages);
    const rebuiltMain = new TextDecoder().decode(rebuilt.archive.entries.find((e) => e.tag === 'main_xml')!.content);
    expect(rebuiltMain).toMatch(/<EditorEdition xs\.n="editorEdition">\s*<i xs\.n="edition">15<\/i>\s*<\/EditorEdition>/);
    expect(parseCmo3Archive(rebuilt.archive).project.authoring.editorEdition).toBe(15);
  });

  test('PASS_THROUGH 穿透提升、同序逆序 tie-break 与 GROUPED/ISOLATED 边界往返保持', () => {
    const mkMesh = (id: string, drawOrder: number): ArtMesh => ({
      id,
      name: id,
      parent: null,
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      invertMask: false,
      geometry: { positions: [0, 0, 10, 0, 10, 10], uvs: [0, 0, 1, 0, 1, 1], indices: [0, 1, 2] },
      offsets: null,
      channels: {},
      drawOrder,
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
    });

    // 1) 复现 0f86 Part6 蝴蝶结：PASS_THROUGH 部件内混有前/后层 drawOrder，必须穿透至父组按 drawOrder 交错排序。
    const pInterleaved = createEmptyProject(512, 512);
    pInterleaved.textures.pages = [{ width: 512, height: 512 }];
    pInterleaved.meshes = [mkMesh('MeshBack', 159), mkMesh('MeshMid', 168), mkMesh('MeshFront', 221)];
    pInterleaved.parts = [
      {
        id: 'PartA',
        name: '蝴蝶结',
        children: [{ kind: 'mesh', id: 'MeshFront' }, { kind: 'mesh', id: 'MeshBack' }],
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
        id: 'PartB',
        name: '中间层',
        children: [{ kind: 'mesh', id: 'MeshMid' }],
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: 'PASS_THROUGH',
        drawOrder: 168,
        channels: {},
        composite: createDefaultComposite(),
        shapes: [],
      },
    ];
    pInterleaved.rootChildren = [{ kind: 'part', id: 'PartA' }, { kind: 'part', id: 'PartB' }];
    const rtInterleaved = parseCmo3Archive(
      buildCmo3Archive(pInterleaved, [{ width: 512, height: 512, png: TINY_PNG }]).archive,
    ).project;
    expect(evaluateProject(rtInterleaved).orderedMeshes.map((m) => m.id)).toEqual([
      'MeshBack',
      'MeshMid',
      'MeshFront',
    ]);

    // 2) 同 drawOrder=500：面板序上层在前（MeshTop 在 index 0），渲染序必须下层先画、上层覆盖。
    const pTie = createEmptyProject(512, 512);
    pTie.textures.pages = [{ width: 512, height: 512 }];
    pTie.meshes = [mkMesh('MeshTop', 500), mkMesh('MeshBottom', 500)];
    pTie.parts = [
      {
        id: 'PartTie',
        name: '同序部件',
        children: [{ kind: 'mesh', id: 'MeshTop' }, { kind: 'mesh', id: 'MeshBottom' }],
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
    pTie.rootChildren = [{ kind: 'part', id: 'PartTie' }];
    const rtTie = parseCmo3Archive(
      buildCmo3Archive(pTie, [{ width: 512, height: 512, png: TINY_PNG }]).archive,
    ).project;
    expect(evaluateProject(rtTie).orderedMeshes.map((m) => m.id)).toEqual(['MeshBottom', 'MeshTop']);

    // 3) GROUPED 保留分组边界（高 drawOrder 子网格仍随父组 159 在 168 之前），ISOLATED 保留离屏组命令。
    const pBarrier = createEmptyProject(512, 512);
    pBarrier.textures.pages = [{ width: 512, height: 512 }];
    pBarrier.meshes = [mkMesh('MeshHighInGroup', 221), mkMesh('MeshMidOut', 168), mkMesh('MeshIso', 300)];
    pBarrier.parts = [
      {
        id: 'PartGrouped',
        name: '分组排序',
        children: [{ kind: 'mesh', id: 'MeshHighInGroup' }],
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: 'GROUPED',
        drawOrder: 159,
        channels: {},
        composite: createDefaultComposite(),
        shapes: [],
      },
      {
        id: 'PartIso',
        name: '离屏隔离',
        children: [{ kind: 'mesh', id: 'MeshIso' }],
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: 'ISOLATED',
        drawOrder: 300,
        channels: {},
        composite: createDefaultComposite(),
        shapes: [],
      },
    ];
    pBarrier.rootChildren = [
      { kind: 'part', id: 'PartIso' },
      { kind: 'mesh', id: 'MeshMidOut' },
      { kind: 'part', id: 'PartGrouped' },
    ];
    const rtBarrier = parseCmo3Archive(
      buildCmo3Archive(pBarrier, [{ width: 512, height: 512, png: TINY_PNG }]).archive,
    ).project;
    const barrierScene = evaluateProject(rtBarrier);
    expect(barrierScene.orderedMeshes.map((m) => m.id)).toEqual([
      'MeshHighInGroup',
      'MeshMidOut',
      'MeshIso',
    ]);
    expect(barrierScene.renderCommands).toEqual([
      { kind: 'mesh', meshId: 'MeshHighInGroup' },
      { kind: 'mesh', meshId: 'MeshMidOut' },
      { kind: 'openGroup', partId: 'PartIso' },
      { kind: 'mesh', meshId: 'MeshIso' },
      { kind: 'closeGroup', partId: 'PartIso' },
    ]);
  });
});

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createEmptyProject, createSingleGrid, RGB_BLACK, RGB_WHITE, type Live2dProject } from '../src/core/model';
import {
  CI,
  ConstantFlag,
  MocVersion,
  ParameterType,
  SECTION_REGISTRY,
  decodeMoc3,
  encodeMoc3,
  exportMoc3Bundle,
  headerRegionSize,
  normalizeCubismJson,
  packBlendMode,
  projectToMocDocument,
  resolveMotionFileName,
  sectionCount,
  unpackAlphaBlend,
  unpackColorBlend,
  type MocDocument,
} from '../src/cubism/moc3';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const FIXTURE_DATA_DIR = process.env.LIVE2D_FIXTURE_DATA_DIR ?? join(REPO_ROOT, 'data');
const QIQI_REF_MOC3 = resolve(
  FIXTURE_DATA_DIR,
  'output/20261220-215009-ba34/69cd0393-edcd-447e-9c5d-20d2e70385eb/qiqi_export_verify.moc3',
);

const REAL_MODELS = [
  { id: '20261220-215009-ba34', label: 'Sample A' },
  { id: '20261220-212822-7b80', label: 'Rain 4K' },
  { id: '20261220-212819-6b07', label: 'Hiyori Pro' },
  { id: '20261220-215027-5f1c', label: 'Epsilon Pro' },
  { id: '20261220-215028-468b', label: 'Tsumiki' },
] as const;

function realProjectPath(sessionId: string): string {
  return resolve(FIXTURE_DATA_DIR, `sessions/${sessionId}/live2d-editor/project.json`);
}

function loadRealProject(sessionId: string): Live2dProject {
  const path = realProjectPath(sessionId);
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { project: Live2dProject };
  return parsed.project;
}

function assertUint8Equal(actual: Uint8Array, expected: Uint8Array, label: string): void {
  expect(actual.byteLength, `${label} byteLength`).toBe(expected.byteLength);
  for (let i = 0; i < actual.byteLength; i++) {
    if (actual[i] !== expected[i]) {
      throw new Error(`${label} first mismatch at byte ${i} (0x${i.toString(16)}): actual=${actual[i]} expected=${expected[i]}`);
    }
  }
}

function assertDocStructureEqual(a: MocDocument, b: MocDocument, label: string): void {
  expect(b.version, `${label} version`).toBe(a.version);
  expect(b.canvas, `${label} canvas`).toEqual(a.canvas);
  expect(b.parts.map((p) => p.id), `${label} part ids`).toEqual(a.parts.map((p) => p.id));
  expect(b.deformers.map((d) => d.id), `${label} deformer ids`).toEqual(a.deformers.map((d) => d.id));
  expect(b.deformers.map((d) => d.kind), `${label} deformer kinds`).toEqual(a.deformers.map((d) => d.kind));
  expect(b.artMeshes.map((m) => m.id), `${label} mesh ids`).toEqual(a.artMeshes.map((m) => m.id));
  expect(b.parameters.map((p) => p.id), `${label} param ids`).toEqual(a.parameters.map((p) => p.id));
  expect(b.glues.map((g) => g.id), `${label} glue ids`).toEqual(a.glues.map((g) => g.id));
  expect(b.offscreens.length, `${label} offscreen count`).toBe(a.offscreens.length);
  expect(b.renderOrderGroups.length, `${label} renderOrderGroup count`).toBe(a.renderOrderGroups.length);
  expect(b.blendShapes.length, `${label} blendShape count`).toBe(a.blendShapes.length);
  expect(b.offscreens.map((o) => o.ownerPartIndex), `${label} offscreen owners`).toEqual(a.offscreens.map((o) => o.ownerPartIndex));
  expect(b.offscreens.map((o) => o.blendMode), `${label} offscreen blendModes`).toEqual(a.offscreens.map((o) => o.blendMode));
  expect(b.artMeshes.map((m) => m.extendedBlend), `${label} extendedBlend`).toEqual(a.artMeshes.map((m) => m.extendedBlend));
}

describe('MOC3 sections registry', () => {
  test('覆盖 v1..v6 全部槽位且无冲突、无缺失、索引引入后不漂移', () => {
    const versions = [
      MocVersion.V30,
      MocVersion.V33,
      MocVersion.V40,
      MocVersion.V42,
      MocVersion.V50,
      MocVersion.V53,
    ];
    const expectedCounts: Record<MocVersion, number> = {
      [MocVersion.V30]: 101,
      [MocVersion.V33]: 102,
      [MocVersion.V40]: 102,
      [MocVersion.V42]: 137,
      [MocVersion.V50]: 152,
      [MocVersion.V53]: 167,
    };

    for (const v of versions) {
      const total = sectionCount(v);
      expect(total).toBe(expectedCounts[v]);
      const claimed = new Map<number, string>();
      for (const entry of SECTION_REGISTRY) {
        const slot = entry.indexByVersion[v - 1]!;
        if (slot < 0) continue;
        expect(slot).toBeGreaterThanOrEqual(0);
        expect(slot).toBeLessThan(total);
        expect(claimed.has(slot), `v${v} slot ${slot} duplicate: ${claimed.get(slot)} vs ${entry.name}`).toBe(false);
        claimed.set(slot, entry.name);
      }
      expect(claimed.size, `v${v} coverage count`).toBe(total);
      for (let i = 0; i < total; i++) {
        expect(claimed.has(i), `v${v} missing slot ${i}`).toBe(true);
      }
    }

    for (const entry of SECTION_REGISTRY) {
      let introducedAt = -1;
      for (let v = 0; v < 6; v++) {
        const slot = entry.indexByVersion[v]!;
        if (slot >= 0) {
          if (introducedAt < 0) introducedAt = slot;
          else expect(slot, `${entry.name} moved at v${v + 1}`).toBe(introducedAt);
        } else {
          expect(introducedAt, `${entry.name} disappeared at v${v + 1}`).toBe(-1);
        }
      }
    }
  });

  test('v6 扩展混合模式编解码双射', () => {
    const packed = packBlendMode('SCREEN', 'OUT');
    expect(packed).toBe(10 | (2 << 8));
    expect(unpackColorBlend(packed)).toBe('SCREEN');
    expect(unpackAlphaBlend(packed)).toBe('OUT');
  });
});

describe('MOC3 synthetic features & validation', () => {
  test('离屏组、BlendShape Limit、Part/Rotation BlendShape、双后缀修复、科学计数法展开与 ID 截断', () => {
    const proj = createEmptyProject(1024, 1024);
    proj.canvas.originX = 512;
    proj.canvas.originY = -512;
    proj.authoring.runtime = 'Cubism53';

    const longId = `部件_${'长'.repeat(30)}`;
    const longId2 = `部件_${'长'.repeat(30)}_二号`;
    proj.parameters = [
      { id: 'ParamAngleX', name: 'Angle X', min: -30, max: 30, default: 0, blend: false, repeat: true, keys: null },
      { id: 'ParamMorph', name: 'Morph', min: 0, max: 1, default: 0, blend: true, repeat: false, keys: null },
      { id: 'ParamLimit', name: 'Limit', min: 0, max: 1, default: 1, blend: false, repeat: false, keys: null },
    ];
    proj.parameterRoles = [{ role: 'LipSync', parameters: ['ParamMorph'] }];
    proj.parameterTree = [
      {
        kind: 'group',
        id: 'GroupMain',
        name: '主组',
        open: true,
        label: { kind: 'none' },
        children: [{ kind: 'param', id: 'ParamAngleX' }, { kind: 'param', id: 'ParamMorph' }],
      },
    ];
    proj.parts = [
      {
        id: 'PartIso',
        name: '离屏组',
        children: [{ kind: 'mesh', id: 'MeshA' }, { kind: 'mesh', id: 'MeshB' }],
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: 'ISOLATED',
        drawOrder: 500,
        channels: {},
        composite: {
          blend: 'SCREEN',
          alphaBlend: 'OUT',
          maskedBy: ['MeshB'],
          maskedByParts: [],
          invertMask: true,
          opacity: 0.8,
          multiply: { ...RGB_WHITE },
          screen: { ...RGB_BLACK },
        },
        shapes: [{
          parameter: 'ParamMorph',
          keys: [0, 1],
          neutralIndex: 0,
          shapes: [null, { drawOrder: 620, opacity: 1, multiply: { ...RGB_WHITE }, screen: { ...RGB_BLACK } }],
          limits: [],
        }],
      },
      {
        id: longId,
        name: '超长一',
        children: [],
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: 'PASS_THROUGH',
        drawOrder: 400,
        channels: {},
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
        shapes: [],
      },
      {
        id: longId2,
        name: '超长二',
        children: [],
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: 'PASS_THROUGH',
        drawOrder: 401,
        channels: {},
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
        shapes: [],
      },
    ];
    proj.rootChildren = [{ kind: 'part', id: 'PartIso' }, { kind: 'part', id: longId }, { kind: 'part', id: longId2 }];
    proj.deformers = [
      {
        kind: 'rotation',
        id: 'RotRoot',
        name: 'Rot',
        parent: null,
        part: 'PartIso',
        baseAngle: 10,
        pivot: createSingleGrid({ x: 512, y: 512, angle: 0, scale: 1 }),
        flipX: false,
        flipY: false,
        channels: {},
        opacity: 1,
        multiply: { ...RGB_WHITE },
        screen: { ...RGB_BLACK },
        selectable: true,
        visible: true,
        enabled: true,
        shapes: [{
          parameter: 'ParamMorph',
          keys: [0, 1],
          neutralIndex: 0,
          shapes: [null, { x: 520, y: 512, angle: 15, scale: 1.1, flipX: false, flipY: false, opacity: 1, multiply: { ...RGB_WHITE }, screen: { ...RGB_BLACK } }],
          limits: [{ parameter: 'ParamLimit', points: [{ value: 0, weight: 0 }, { value: 1, weight: 1 }] }],
        }],
      },
      {
        kind: 'warp',
        id: 'WarpChild',
        name: 'Warp',
        parent: 'RotRoot',
        part: 'PartIso',
        rows: 1,
        columns: 1,
        bilinear: true,
        lattice: {
          axes: [{ parameter: 'ParamAngleX', keys: [-30, 30] }],
          cells: [
            { coordinate: [0], form: { points: [-10, -10, 10, -10, -10, 10, 10, 10] } },
            { coordinate: [1], form: { points: [-12, -10, 12, -10, -12, 10, 12, 10] } },
          ],
        },
        channels: {},
        opacity: 1,
        multiply: { ...RGB_WHITE },
        screen: { ...RGB_BLACK },
        selectable: true,
        visible: true,
        enabled: true,
        shapes: [],
      },
    ];
    proj.meshes = [
      {
        id: 'MeshA',
        name: '主网格',
        parent: null,
        blend: 'OVERLAY',
        alphaBlend: 'ATOP',
        maskedBy: ['MeshB'],
        invertMask: true,
        geometry: { positions: [0, 0, 100, 0, 0, 100], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] },
        offsets: {
          axes: [{ parameter: 'ParamAngleX', keys: [-30, 30] }],
          cells: [
            { coordinate: [0], form: { deltas: [0, 0, 0, 0, 0, 0] } },
            { coordinate: [1], form: { deltas: [5, 0, 5, 0, 5, 0] } },
          ],
        },
        channels: {},
        drawOrder: 500,
        opacity: 1,
        multiply: { red: 0.9, green: 1, blue: 1 },
        screen: { red: 0.1, green: 0, blue: 0 },
        culling: true,
        visible: true,
        selectable: true,
        textureSource: null,
        page: 0,
        tile: null,
        shapes: [{
          parameter: 'ParamMorph',
          keys: [0, 1],
          neutralIndex: 0,
          shapes: [null, { deltas: [1, 2, 3, 4, 5, 6], drawOrder: 510, opacity: 0.5, multiply: { ...RGB_WHITE }, screen: { ...RGB_BLACK } }],
          limits: [{ parameter: 'ParamLimit', points: [{ value: 0, weight: 0 }, { value: 1, weight: 1 }] }],
        }],
        userData: '你好Cubism',
      },
      {
        id: 'MeshB',
        name: '遮罩',
        parent: null,
        blend: 'NORMAL',
        alphaBlend: 'OVER',
        maskedBy: [],
        invertMask: false,
        geometry: { positions: [0, 0, 50, 0, 0, 50], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] },
        offsets: null,
        channels: {},
        drawOrder: 400,
        opacity: 1,
        multiply: { ...RGB_WHITE },
        screen: { ...RGB_BLACK },
        culling: false,
        visible: false,
        selectable: true,
        textureSource: null,
        page: 0,
        tile: null,
        shapes: [],
        userData: '',
      },
    ];
    proj.glues = [{
      id: 'GlueAB',
      meshA: 'MeshA',
      meshB: 'MeshB',
      pairs: [{ a: 0, b: 0, weightA: 0.5, weightB: 0.5 }],
      channels: {},
      intensity: 1,
    }];
    proj.renderRoot = {
      kind: 'group',
      part: null,
      drawOrder: 500,
      channels: {},
      composite: null,
      children: [{
        kind: 'group',
        part: 'PartIso',
        drawOrder: 500,
        channels: {},
        composite: proj.parts[0]!.composite,
        children: [{ kind: 'mesh', id: 'MeshA' }, { kind: 'mesh', id: 'MeshB' }],
      }],
    };
    proj.physics = {
      fps: 60,
      groups: [{
        id: 'Phys1',
        name: 'Hair',
        inputs: [{ parameter: 'ParamAngleX', weight: 100, source: 'X', reflect: false }],
        outputs: [{ parameter: 'ParamMorph', vertex: 1, scale: 1, weight: 100, source: 'ANGLE', reflect: false }],
        segments: [{ length: 10, mobility: 0.9, delay: 0.9, acceleration: 1.5 }],
        normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -10, angleDefault: 0, angleMax: 10 },
      }],
    };
    proj.clips = [{
      id: 'Idle',
      name: 'Idle',
      group: 'Idle',
      file: 'Clip.motion3.json',
      duration: 1,
      fps: 30,
      loop: true,
      fadeIn: 0.1,
      fadeOut: 0.2,
      curves: [{ parameter: 'ParamAngleX', startTime: 0, startValue: 0, segments: [{ kind: 'linear', time: 1, value: 1e-7 }], fadeIn: null, fadeOut: null }],
      events: [{ time: 0.5, value: '眨眼' }],
      targetCurves: [{ target: { kind: 'partOpacity', part: 'PartIso' }, startTime: 0, startValue: 1, segments: [{ kind: 'stepped', time: 1, value: 0 }], fadeIn: null, fadeOut: null }],
    }];
    proj.advanced.expressions = [{ id: 'Smile', name: '微笑', fadeIn: 0.2, fadeOut: 0.2, parameters: [{ parameter: 'ParamMorph', blend: 'ADD', value: 1 }] }];
    proj.advanced.pose = { fadeIn: 0.3, groups: [[{ part: 'PartIso', links: [] }]] };
    proj.hitAreas = [{ id: 'HitBody', name: 'Body', meshes: ['MeshA'] }];

    // v6 导出
    const v6 = exportMoc3Bundle(proj, [{ fileName: 'demo.1024/texture_00.png', bytes: new Uint8Array([1, 2, 3]) }], {
      baseName: 'demo',
      version: MocVersion.V53,
      exportHiddenDrawables: false,
    });
    const mocFile = v6.files.find((f) => f.name === 'demo.moc3')!;
    expect(mocFile.bytes.byteLength % 64).toBe(0);
    const dec = decodeMoc3(mocFile.bytes);
    expect(dec.version).toBe(MocVersion.V53);
    expect(dec.offsets[0]).toBe(0x16c0);
    expect(dec.document.offscreens.length).toBe(1);
    expect(dec.document.offscreens[0]!.blendMode).toBe(packBlendMode('SCREEN', 'OUT'));
    expect(dec.document.offscreens[0]!.constantFlags).toBe(ConstantFlag.IS_DOUBLE_SIDED | ConstantFlag.IS_INVERTED_MASK);
    expect(dec.document.artMeshes.length).toBe(2); // 隐藏遮罩 MeshB 被保留
    expect(dec.document.artMeshes[0]!.extendedBlend).toBe(packBlendMode('OVERLAY', 'ATOP'));
    expect(dec.document.blendShapes.length).toBe(3); // mesh + rotation + part
    expect(dec.countInfo[CI.BLENDSHAPE_SUB_BINDINGS]).toBe(1); // 两条 limit 曲线去重为 1 条池项
    expect(dec.countInfo[CI.BLENDSHAPE_SUB_CORNERS]).toBe(2);
    expect(dec.countInfo[CI.BLENDSHAPE_PARTS]).toBe(1);
    expect(dec.countInfo[CI.BLENDSHAPE_ROTATIONS]).toBe(1);
    expect(dec.countInfo[CI.PARAM_BINDINGS]).toBeGreaterThan(0);

    // 截断消歧验证
    const partIds = dec.document.parts.map((p) => p.id);
    expect(new Set(partIds).size).toBe(3);
    expect(v6.losses.some((l) => l.category === 'idTruncated')).toBe(true);

    // 无损二进制往返
    const reencoded = encodeMoc3(dec.document);
    assertUint8Equal(reencoded, mocFile.bytes, 'synthetic v6 round-trip');

    // Sidecar 校验（含双重后缀修复与科学计数法展开）
    expect(v6.files.some((f) => f.name.includes('.motion3.json.motion3.json'))).toBe(false);
    expect(v6.files.some((f) => f.name === 'demo.Clip.motion3.json')).toBe(true);
    expect(resolveMotionFileName('demo', 'demo.Clip.motion3.json.motion3.json')).toBe('demo.Clip.motion3.json');
    expect(v6.files.some((f) => f.name === 'demo.physics3.json')).toBe(true);
    expect(v6.files.some((f) => f.name === 'demo.userdata3.json')).toBe(true);
    expect(v6.files.some((f) => f.name === 'demo.pose3.json')).toBe(true);
    expect(v6.files.some((f) => f.name === 'demo.Smile.exp3.json')).toBe(true);
    const motionText = new TextDecoder().decode(v6.files.find((f) => f.name === 'demo.Clip.motion3.json')!.bytes);
    expect(motionText).not.toMatch(/[eE][+-]?\d/);
    expect(normalizeCubismJson({ msg: '1e-5', val: 1e-5 })).toContain('"msg": "1e-5"');
    expect(normalizeCubismJson({ msg: '1e-5', val: 1e-5 })).toContain('"val": 0.00001');
    const ud = JSON.parse(new TextDecoder().decode(v6.files.find((f) => f.name === 'demo.userdata3.json')!.bytes)) as { Meta: { TotalUserDataSize: number } };
    expect(ud.Meta.TotalUserDataSize).toBe(new TextEncoder().encode('你好Cubism').byteLength);

    // v5 降级应记录显式 losses（blendMode / offscreen / parameterRepeat）
    const v5 = exportMoc3Bundle(proj, [{ fileName: 'demo.1024/texture_00.png', bytes: new Uint8Array([1]) }], {
      baseName: 'demo',
      version: MocVersion.V50,
    });
    expect(v5.losses.some((l) => l.category === 'blendMode')).toBe(true);
    expect(v5.losses.some((l) => l.category === 'offscreen')).toBe(true);
    expect(v5.losses.some((l) => l.category === 'parameterRepeat')).toBe(true);
    const v5Moc = decodeMoc3(v5.files.find((f) => f.name === 'demo.moc3')!.bytes);
    expect(v5Moc.offsets[0]).toBe(0x7c0);
    expect(v5Moc.document.offscreens.length).toBe(0);
    expect(v5Moc.document.parameters[0]!.repeats).toBe(false);
    expect(v5Moc.document.parameters[1]!.type).toBe(ParameterType.BLEND_SHAPE);

    // v1 降级剔除颜色与 BlendShape
    const v1 = projectToMocDocument(proj, { version: MocVersion.V30 });
    expect(v1.losses.some((l) => l.category === 'warpMode')).toBe(true);
    expect(v1.losses.some((l) => l.category === 'color')).toBe(true);
    expect(v1.losses.some((l) => l.category === 'blendShape')).toBe(true);
    const v1Bytes = encodeMoc3(v1.document);
    expect(decodeMoc3(v1Bytes).version).toBe(MocVersion.V30);
    expect(v1Bytes.byteLength % 64).toBe(0);
  });

  test('decodeMoc3 拒绝非法魔数、未对齐长度与非法版本', () => {
    expect(() => decodeMoc3(new Uint8Array(64))).toThrow();
    const badAlign = new Uint8Array(65);
    badAlign.set([0x4d, 0x4f, 0x43, 0x33, 6, 0]);
    expect(() => decodeMoc3(badAlign)).toThrow();
    const badVer = new Uint8Array(64);
    badVer.set([0x4d, 0x4f, 0x43, 0x33, 9, 0]);
    expect(() => decodeMoc3(badVer)).toThrow();
    const badEndian = new Uint8Array(64);
    badEndian.set([0x4d, 0x4f, 0x43, 0x33, 6, 1]);
    expect(() => decodeMoc3(badEndian)).toThrow();
  });
});

describe('MOC3 real models round-trip (v6 & v5)', () => {
  for (const model of REAL_MODELS) {
    test.skipIf(!existsSync(realProjectPath(model.id)))(`${model.label} (${model.id}) Cubism53(v6) 与 Cubism50(v5) 导出与往返`, () => {
      const project = loadRealProject(model.id);
      const dummyPages = project.textures.pages.map((page, i) => ({
        fileName: `${model.id}.${page.width}/texture_${String(i).padStart(2, '0')}.png`,
        bytes: new Uint8Array([0]),
      }));

      for (const ver of [MocVersion.V53, MocVersion.V50] as const) {
        const bundle = exportMoc3Bundle(project, dummyPages, {
          baseName: model.id,
          version: ver,
        });
        const mocFile = bundle.files.find((f) => f.name === `${model.id}.moc3`)!;
        expect(mocFile).toBeDefined();
        const bytes = mocFile.bytes;

        // 头信息与对齐校验
        expect(String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!)).toBe('MOC3');
        expect(bytes[4]).toBe(ver);
        expect(bytes[5]).toBe(0);
        expect(bytes.byteLength % 64).toBe(0);

        const decoded = decodeMoc3(bytes);
        expect(decoded.offsets[0]).toBe(headerRegionSize(ver));
        expect(decoded.offsets.length).toBe(sectionCount(ver));
        assertDocStructureEqual(bundle.document, decoded.document, `${model.label} v${ver}`);

        // 二次编码字节恒等
        const reencoded = encodeMoc3(decoded.document);
        assertUint8Equal(reencoded, bytes, `${model.label} v${ver} re-encode`);

        // 双后缀检查
        const doubleSuffixed = bundle.files.filter((f) => /\.motion3\.json\.motion3\.json/i.test(f.name));
        expect(doubleSuffixed.length, `${model.label} v${ver} double suffix files`).toBe(0);
        const model3File = bundle.files.find((f) => f.name === `${model.id}.model3.json`)!;
        const model3Text = new TextDecoder().decode(model3File.bytes);
        expect(model3Text).not.toContain('.motion3.json.motion3.json');

        // 若原模型有扩展混合模式，v5 必须显式上报 losses
        const hasExtBlend = project.meshes.some(
          (m) => m.blend !== 'NORMAL' && m.blend !== 'ADD_PREMULTIPLIED' && m.blend !== 'MULTIPLY_PREMULTIPLIED' || m.alphaBlend !== 'OVER',
        );
        if (ver === MocVersion.V50 && hasExtBlend) {
          expect(bundle.losses.some((l) => l.category === 'blendMode')).toBe(true);
        }
        if (ver === MocVersion.V53) {
          expect(bundle.losses.some((l) => l.category === 'blendMode')).toBe(false);
        }
      }
    });
  }
});

describe('MOC3 differential vs qiqi_export_verify.moc3', () => {
  test.skipIf(!existsSync(QIQI_REF_MOC3) || !existsSync(realProjectPath('20261220-215009-ba34')))('解码参考样本并与纯 TS v6 输出比对 CountInfo、canvas、ID 集合与坐标精度', () => {
    expect(existsSync(QIQI_REF_MOC3)).toBe(true);
    const refBytes = new Uint8Array(readFileSync(QIQI_REF_MOC3));
    const ref = decodeMoc3(refBytes);

    const project = loadRealProject('20261220-215009-ba34');
    const lowered = projectToMocDocument(project, { version: MocVersion.V53 });
    const oursBytes = encodeMoc3(lowered.document);
    const ours = decodeMoc3(oursBytes);

    expect(ours.version).toBe(ref.version);
    expect(ours.offsets[0]).toBe(ref.offsets[0]);
    expect(ours.offsets.length).toBe(ref.offsets.length);
    expect(ours.document.canvas).toEqual(ref.document.canvas);

    // 核心 CountInfo 字段逐项比对（输出差异用于诊断）
    const diffs: string[] = [];
    for (let i = 0; i <= 36; i++) {
      if (ours.countInfo[i] !== ref.countInfo[i]) {
        diffs.push(`CI[${i}]: ours=${ours.countInfo[i]} vs ref=${ref.countInfo[i]}`);
      }
    }
    if (diffs.length > 0) {
      console.log('qiqi CountInfo diffs:', diffs);
    }

    // 所有语义对象 ID 集合必须完全一致
    expect(new Set(ours.document.parts.map((p) => p.id))).toEqual(new Set(ref.document.parts.map((p) => p.id)));
    expect(new Set(ours.document.deformers.map((d) => d.id))).toEqual(new Set(ref.document.deformers.map((d) => d.id)));
    expect(new Set(ours.document.artMeshes.map((m) => m.id))).toEqual(new Set(ref.document.artMeshes.map((m) => m.id)));
    expect(new Set(ours.document.parameters.map((p) => p.id))).toEqual(new Set(ref.document.parameters.map((p) => p.id)));
    expect(new Set(ours.document.glues.map((g) => g.id))).toEqual(new Set(ref.document.glues.map((g) => g.id)));
    expect(ours.countInfo[CI.PARTS]).toBe(ref.countInfo[CI.PARTS]);
    expect(ours.countInfo[CI.DEFORMERS]).toBe(ref.countInfo[CI.DEFORMERS]);
    expect(ours.countInfo[CI.WARPS]).toBe(ref.countInfo[CI.WARPS]);
    expect(ours.countInfo[CI.ROTATIONS]).toBe(ref.countInfo[CI.ROTATIONS]);
    expect(ours.countInfo[CI.DRAWABLES]).toBe(ref.countInfo[CI.DRAWABLES]);
    expect(ours.countInfo[CI.PARAMETERS]).toBe(ref.countInfo[CI.PARAMETERS]);
    expect(ours.countInfo[CI.GLUES]).toBe(ref.countInfo[CI.GLUES]);
    expect(ours.countInfo[CI.GLUE_INFOS]).toBe(ref.countInfo[CI.GLUE_INFOS]);
    expect(ours.countInfo[CI.UVS]).toBe(ref.countInfo[CI.UVS]);
    expect(ours.countInfo[CI.POSITION_INDICES]).toBe(ref.countInfo[CI.POSITION_INDICES]);
    expect(ours.countInfo[CI.DRAWABLE_MASKS]).toBe(ref.countInfo[CI.DRAWABLE_MASKS]);
    expect(ours.countInfo[CI.BLENDSHAPE_RECORDS]).toBe(ref.countInfo[CI.BLENDSHAPE_RECORDS]);
    expect(ours.countInfo[CI.BLENDSHAPE_WARPS]).toBe(ref.countInfo[CI.BLENDSHAPE_WARPS]);
    expect(ours.countInfo[CI.BLENDSHAPE_MESHES]).toBe(ref.countInfo[CI.BLENDSHAPE_MESHES]);
    expect(ours.countInfo[CI.BLENDSHAPE_ROTATIONS]).toBe(ref.countInfo[CI.BLENDSHAPE_ROTATIONS]);
    expect(ours.countInfo[CI.BLENDSHAPE_PARTS]).toBe(ref.countInfo[CI.BLENDSHAPE_PARTS]);
    expect(ours.countInfo[CI.OFFSCREENS]).toBe(ref.countInfo[CI.OFFSCREENS]);
    expect(ours.countInfo[CI.KEYFORM_POSITIONS]).toBe(ref.countInfo[CI.KEYFORM_POSITIONS]);
    expect(ours.countInfo[CI.MULTIPLY_COLOR_ROWS]).toBe(ref.countInfo[CI.MULTIPLY_COLOR_ROWS]);
    expect(ours.countInfo[CI.SCREEN_COLOR_ROWS]).toBe(ref.countInfo[CI.SCREEN_COLOR_ROWS]);

    // 关键几何节点逐值比对（根空间 ArtMesh188 / 根旋转 Rotation / 局部 Warp）
    const refM188 = ref.document.artMeshes.find((m) => m.id === 'ArtMesh188')!;
    const ourM188 = ours.document.artMeshes.find((m) => m.id === 'ArtMesh188')!;
    expect(ourM188.constantFlags).toBe(refM188.constantFlags);
    expect(ourM188.extendedBlend).toBe(refM188.extendedBlend);
    expect(Array.from(ourM188.vertexUvs)).toEqual(Array.from(refM188.vertexUvs));
    expect(Array.from(ourM188.triangleIndices)).toEqual(Array.from(refM188.triangleIndices));
    expect(Array.from(ourM188.keyforms[0]!.vertexPositions)).toEqual(Array.from(refM188.keyforms[0]!.vertexPositions));

    const refRot = ref.document.deformers.find((d) => d.id === 'Rotation')!;
    const ourRot = ours.document.deformers.find((d) => d.id === 'Rotation')!;
    if (refRot.kind === 'rotation' && ourRot.kind === 'rotation') {
      expect(ourRot.baseAngle).toBeCloseTo(refRot.baseAngle, 6);
      expect(ourRot.keyforms[0]!.originX).toBeCloseTo(refRot.keyforms[0]!.originX, 6);
      expect(ourRot.keyforms[0]!.originY).toBeCloseTo(refRot.keyforms[0]!.originY, 6);
      expect(ourRot.keyforms[0]!.angle).toBeCloseTo(refRot.keyforms[0]!.angle, 5);
      expect(ourRot.keyforms[0]!.scale).toBeCloseTo(refRot.keyforms[0]!.scale, 7);
    }

    const refWarp = ref.document.deformers.find((d) => d.id === 'Warp')!;
    const ourWarp = ours.document.deformers.find((d) => d.id === 'Warp')!;
    if (refWarp.kind === 'warp' && ourWarp.kind === 'warp') {
      expect(ourWarp.rows).toBe(refWarp.rows);
      expect(ourWarp.columns).toBe(refWarp.columns);
      expect(ourWarp.mode).toBe(refWarp.mode);
      expect(Array.from(ourWarp.keyforms[0]!.controlPoints)).toEqual(Array.from(refWarp.keyforms[0]!.controlPoints));
    }

    // 参考样本二次编码也必须满足 64B 对齐且全部 CountInfo 零漂移
    const refReenc = encodeMoc3(ref.document);
    expect(refReenc.byteLength % 64).toBe(0);
    const refReencDec = decodeMoc3(refReenc);
    expect(Array.from(refReencDec.countInfo)).toEqual(Array.from(ref.countInfo));
  });

  test('回归：双约定 originY 统一输出正值，稀疏 3x3 Warp 网格补齐 4 个非零角点', () => {
    const buildWithOrigin = (originY: number) => {
      const p = createEmptyProject(2500, 2500);
      p.canvas.originX = 1250;
      p.canvas.originY = originY;
      p.parameters.push(
        { id: 'ParamBodyAngleX', name: 'BX', min: -10, max: 10, default: 0, blend: false, repeat: false, keys: null },
        { id: 'ParamBodyAngleY', name: 'BY', min: -10, max: 10, default: 0, blend: false, repeat: false, keys: null },
      );
      const basePts = [0, 0, 100, 0, 0, 100, 100, 100];
      p.deformers.push({
        kind: 'warp',
        id: 'WarpBody',
        name: 'Body',
        parent: null,
        part: null,
        rows: 1,
        columns: 1,
        bilinear: false,
        lattice: {
          axes: [
            { parameter: 'ParamBodyAngleX', keys: [-10, 0, 10] },
            { parameter: 'ParamBodyAngleY', keys: [-10, 0, 10] },
          ],
          cells: [
            { coordinate: [1, 1], form: { points: [...basePts] } },
            { coordinate: [0, 1], form: { points: basePts.map((v, i) => (i % 2 === 0 ? v - 12 : v)) } },
            { coordinate: [2, 1], form: { points: basePts.map((v, i) => (i % 2 === 0 ? v + 12 : v)) } },
            { coordinate: [1, 0], form: { points: basePts.map((v, i) => (i % 2 === 1 ? v - 9 : v)) } },
            { coordinate: [1, 2], form: { points: basePts.map((v, i) => (i % 2 === 1 ? v + 9 : v)) } },
          ],
        },
        channels: {},
        opacity: 1,
        multiply: { ...RGB_WHITE },
        screen: { ...RGB_BLACK },
        selectable: true,
        visible: true,
        enabled: true,
        shapes: [],
      });
      return projectToMocDocument(p).document;
    };

    const posDoc = buildWithOrigin(1250);
    expect(posDoc.canvas.originY).toBe(1250);
    const negDoc = buildWithOrigin(-1024);
    expect(negDoc.canvas.originY).toBe(1024);

    const warp = posDoc.deformers.find((d) => d.id === 'WarpBody');
    expect(warp?.kind).toBe('warp');
    if (warp?.kind === 'warp') {
      expect(warp.keyforms).toHaveLength(9);
      const ptsList = warp.keyforms.map((kf) => Array.from(kf.controlPoints));
      const allNonZero = ptsList.every((pts) => pts.some((v) => Math.abs(v) > 1e-6));
      expect(allNonZero).toBe(true);
      // 验证 (-10,-10) 与 (+10,+10) 对角合成点（含画布归一缩放 1/2500）符号与中心偏移正确
      const center = ptsList[4]!;
      const cornerMin = ptsList[0]!;
      const cornerMax = ptsList[8]!;
      expect(cornerMin[0]!).toBeLessThan(center[0]!);
      expect(cornerMin[1]!).toBeLessThan(center[1]!);
      expect(cornerMax[0]!).toBeGreaterThan(center[0]!);
      expect(cornerMax[1]!).toBeGreaterThan(center[1]!);
    }
  });
});

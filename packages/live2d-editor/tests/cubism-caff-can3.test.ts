import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseCan3, sceneToMotion3Json } from '../../../src/library/can3';
import { createEmptyProject, type Clip, type Live2dProject } from '../src/core/model';
import { isCaff, readCaff, writeCaff } from '../src/cubism/caff/caff';
import {
  CAFF_COLOR_TYPE_ARGB,
  CAFF_COLOR_TYPE_NONE,
  CAFF_IMAGE_TYPE_NONE,
  CAFF_IMAGE_TYPE_PNG,
  type CaffArchive,
} from '../src/cubism/caff/types';
import { collectCan3Losses, writeCan3 } from '../src/cubism/can3';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const FIXTURE_DATA_DIR = process.env.LIVE2D_FIXTURE_DATA_DIR ?? join(REPO_ROOT, 'data');
const CAFF_UNPACK_SCRIPT = process.env.CAFF_UNPACK_SCRIPT ?? '';

const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8');

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'live2d-caff-can3-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCaffUnpack(caffPath: string, outDir: string, extractPngs = false): void {
  const args = [CAFF_UNPACK_SCRIPT, caffPath, '-o', outDir];
  if (extractPngs) args.push('--pngs');
  execFileSync('python3', args, { stdio: 'pipe' });
}

function sessionProjectPath(sessionId: string): string {
  return join(FIXTURE_DATA_DIR, 'sessions', sessionId, 'live2d-editor/project.json');
}

function loadSessionProject(sessionId: string): Live2dProject {
  const filePath = sessionProjectPath(sessionId);
  const wrapped = JSON.parse(readFileSync(filePath, 'utf8')) as { project: Live2dProject };
  return wrapped.project;
}

describe('CAFF container read/write', () => {
  test('round-trips raw/fast/small entries, mixed obfuscation, no-preview and negative XOR key', () => {
    const longPath = `dir/${'a'.repeat(160)}.bin`;
    const xmlBytes = TEXT_ENCODER.encode('<?xml version="1.0"?><root><item name="测试">hello</item></root>');
    const rawBytes = new Uint8Array([0, 1, 2, 127, 128, 255, 42]);
    const smallBytes = TEXT_ENCODER.encode('repeat-pattern-'.repeat(200));
    const longBytes = TEXT_ENCODER.encode('msb-varint-check-'.repeat(20));

    for (const key of [0, 0x42, 0x12345678, -0x34567891]) {
      const archive: CaffArchive = {
        archiveVersion: [1, 2, 3],
        formatIdentifier: '----',
        formatVersion: [4, 5, 6],
        obfuscateKey: key,
        preview: {
          imageType: CAFF_IMAGE_TYPE_NONE,
          colorType: CAFF_COLOR_TYPE_NONE,
          width: 0,
          height: 0,
          png: null,
        },
        entries: [
          { path: 'main.xml', tag: 'main_xml', content: xmlBytes, compression: 'fast', obfuscated: true },
          { path: 'raw.bin', tag: '', content: rawBytes, compression: 'raw', obfuscated: true },
          { path: 'small.txt', tag: 'text', content: smallBytes, compression: 'small', obfuscated: false },
          { path: longPath, tag: 'long_tag', content: longBytes, compression: 'raw', obfuscated: false },
        ],
      };

      const encoded = writeCaff(archive);
      expect(isCaff(encoded)).toBe(true);
      expect(encoded[encoded.length - 2]).toBe(0x62);
      expect(encoded[encoded.length - 1]).toBe(0x63);

      const decoded = readCaff(encoded);
      expect(decoded.archiveVersion).toEqual([1, 2, 3]);
      expect(decoded.formatIdentifier).toBe('----');
      expect(decoded.formatVersion).toEqual([4, 5, 6]);
      expect(decoded.obfuscateKey).toBe(key | 0);
      expect(decoded.preview).toEqual({
        imageType: CAFF_IMAGE_TYPE_NONE,
        colorType: CAFF_COLOR_TYPE_NONE,
        width: 0,
        height: 0,
        png: null,
      });
      expect(decoded.entries.length).toBe(4);
      expect(decoded.entries[0]!.content).toEqual(xmlBytes);
      expect(decoded.entries[0]!.compression).toBe('fast');
      expect(decoded.entries[1]!.content).toEqual(rawBytes);
      expect(decoded.entries[1]!.compression).toBe('raw');
      expect(decoded.entries[2]!.content).toEqual(smallBytes);
      expect(decoded.entries[2]!.compression).toBe('small');
      expect(decoded.entries[2]!.obfuscated).toBe(false);
      expect(decoded.entries[3]!.path).toBe(longPath);
      expect(decoded.entries[3]!.content).toEqual(longBytes);
    }
  });

  test('round-trips PNG preview both as trailing blob and reused preview entry', () => {
    const trailingArchive: CaffArchive = {
      archiveVersion: [0, 0, 0],
      formatIdentifier: '----',
      formatVersion: [0, 0, 0],
      obfuscateKey: 0x55,
      preview: {
        imageType: CAFF_IMAGE_TYPE_PNG,
        colorType: CAFF_COLOR_TYPE_ARGB,
        width: 1,
        height: 1,
        png: SAMPLE_PNG,
      },
      entries: [
        {
          path: 'main.xml',
          tag: 'main_xml',
          content: TEXT_ENCODER.encode('<root/>'),
          compression: 'fast',
          obfuscated: true,
        },
      ],
    };
    const trailingDecoded = readCaff(writeCaff(trailingArchive));
    expect(trailingDecoded.preview.imageType).toBe(CAFF_IMAGE_TYPE_PNG);
    expect(trailingDecoded.preview.colorType).toBe(CAFF_COLOR_TYPE_ARGB);
    expect(trailingDecoded.preview.width).toBe(1);
    expect(trailingDecoded.preview.height).toBe(1);
    expect(trailingDecoded.preview.png).toEqual(SAMPLE_PNG);
    expect(trailingDecoded.entries.length).toBe(1);

    const reusedArchive: CaffArchive = {
      ...trailingArchive,
      entries: [
        { path: 'preview.png', tag: 'preview', content: SAMPLE_PNG, compression: 'raw', obfuscated: false },
        ...trailingArchive.entries,
      ],
    };
    const reusedBytes = writeCaff(reusedArchive);
    const trailingBytes = writeCaff(trailingArchive);
    expect(reusedBytes.length).toBeGreaterThan(0);
    // 复用条目时不再重复追加一份 trailing PNG
    const reusedDecoded = readCaff(reusedBytes);
    expect(reusedDecoded.preview.png).toEqual(SAMPLE_PNG);
    expect(reusedDecoded.entries.find((e) => e.tag === 'preview')?.content).toEqual(SAMPLE_PNG);
    expect(trailingBytes.length).toBeGreaterThan(0);
  });

  test.skipIf(!CAFF_UNPACK_SCRIPT || !existsSync(CAFF_UNPACK_SCRIPT))('caff_unpack.py unpacks our CAFF (raw/fast/small + PNG) byte-identically', () => {
    withTempDir((dir) => {
      const xmlText = '<?xml version="1.0" encoding="UTF-8"?><root fileFormatVersion="503000000"><msg>中文校验</msg></root>';
      const xmlBytes = TEXT_ENCODER.encode(xmlText);
      const pngBytes = SAMPLE_PNG;

      for (const compression of ['raw', 'fast', 'small'] as const) {
        const archive: CaffArchive = {
          archiveVersion: [0, 0, 0],
          formatIdentifier: '----',
          formatVersion: [0, 0, 0],
          obfuscateKey: 0x4231,
          preview: {
            imageType: CAFF_IMAGE_TYPE_PNG,
            colorType: CAFF_COLOR_TYPE_ARGB,
            width: 1,
            height: 1,
            png: pngBytes,
          },
          entries: [
            { path: 'main.xml', tag: 'main_xml', content: xmlBytes, compression, obfuscated: true },
            { path: 'files/thumb.png', tag: 'image', content: pngBytes, compression: 'raw', obfuscated: true },
          ],
        };

        const caffPath = join(dir, `sample-${compression}.cmo3`);
        const outDir = join(dir, `out-${compression}`);
        writeFileSync(caffPath, writeCaff(archive));
        runCaffUnpack(caffPath, outDir, true);

        const unpackedXml = readFileSync(join(outDir, 'main.xml'));
        const unpackedPng = readFileSync(join(outDir, 'pngs/thumb.png'));
        expect(new Uint8Array(unpackedXml)).toEqual(xmlBytes);
        expect(new Uint8Array(unpackedPng)).toEqual(pngBytes);
      }
    });
  });

  test('readCaff decodes local official can3/cmo3 samples when present', () => {
    const hiyoriPath = join(REPO_ROOT, 'data/example/hiyori_zh-Hans/hiyori_pro/hiyori_pro_t04.can3');
    const hiyoriBytes = new Uint8Array(readFileSync(hiyoriPath));
    expect(isCaff(hiyoriBytes)).toBe(true);
    const hiyoriArchive = readCaff(hiyoriBytes);
    const hiyoriXmlEntry = hiyoriArchive.entries.find((e) => e.tag === 'main_xml');
    expect(hiyoriXmlEntry).toBeDefined();
    const hiyoriXml = TEXT_DECODER.decode(hiyoriXmlEntry!.content);
    expect(hiyoriXml).toContain('<root fileFormatVersion="402030000">');
    expect(hiyoriXml).toContain('<CAnimation');
    expect(hiyoriXml).toContain('<CSceneSource');
    expect(hiyoriXml).toContain('<CMvTrack_Live2DModel_Source');

    const rainPath = process.env.LOCAL_RAIN_CMO3_PATH ?? '';
    if (!rainPath || !existsSync(rainPath)) return;
    const rainBytes = new Uint8Array(readFileSync(rainPath));
    expect(isCaff(rainBytes)).toBe(true);
    const rainArchive = readCaff(rainBytes);
    expect(rainArchive.entries.length).toBe(1139);
    const rainXmlEntry = rainArchive.entries.find((e) => e.tag === 'main_xml');
    expect(rainXmlEntry).toBeDefined();
    const rainXml = TEXT_DECODER.decode(rainXmlEntry!.content);
    expect(rainXml).toContain('<root fileFormatVersion=');
    expect(rainXml).toContain('<shared>');
    expect(rainXml).toContain('<main>');
    expect(rainXml).toContain('CModelSource');
  });
});

describe('CAN3 writer and reverse parse verification', () => {
  test('encodes all curve types, part opacity with custom GUID, model opacity, UserData, options and losses', () => {
    const project = createEmptyProject(1024, 1024);
    project.parameters.push({
      id: 'ParamAngleX',
      name: 'Angle X',
      min: -30,
      max: 30,
      default: 0,
      blend: false,
      repeat: false,
      keys: null,
    });
    project.parts.push({
      id: 'PartArmA',
      name: 'Arm A',
      children: [],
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
    });

    const clip: Clip = {
      id: 'test_clip',
      name: 'Test Clip',
      group: 'Idle',
      file: 'test_clip.motion3.json',
      duration: 2,
      fps: 30,
      loop: true,
      fadeIn: 0.2,
      fadeOut: 0.3,
      restrictedBeziers: false,
      curves: [
        {
          parameter: 'ParamAngleX',
          startTime: 0,
          startValue: 0,
          fadeIn: 0.1,
          fadeOut: 0.15,
          segments: [
            { kind: 'linear', time: 0.5, value: 10 },
            { kind: 'bezier', c1Time: 0.65, c1Value: 18, c2Time: 0.85, c2Value: -12, time: 1.0, value: -5 },
            { kind: 'stepped', time: 1.5, value: 20 },
            { kind: 'inverseStepped', time: 2.0, value: 0 },
          ],
        },
        {
          parameter: 'ParamUnknown',
          startTime: 0,
          startValue: 0,
          fadeIn: null,
          fadeOut: null,
          segments: [{ kind: 'linear', time: 1, value: 1 }],
        },
      ],
      targetCurves: [
        {
          target: { kind: 'partOpacity', part: 'PartArmA' },
          startTime: 0,
          startValue: 1,
          fadeIn: null,
          fadeOut: null,
          segments: [{ kind: 'stepped', time: 1.0, value: 0.25 }],
        },
        {
          target: { kind: 'modelOpacity' },
          startTime: 0,
          startValue: 1,
          fadeIn: null,
          fadeOut: null,
          segments: [{ kind: 'linear', time: 2.0, value: 0.5 }],
        },
        {
          target: { kind: 'partOpacity', part: 'PartMissing' },
          startTime: 0,
          startValue: 1,
          fadeIn: null,
          fadeOut: null,
          segments: [],
        },
        {
          target: { kind: 'eyeBlink' },
          startTime: 0,
          startValue: 1,
          fadeIn: null,
          fadeOut: null,
          segments: [],
        },
        {
          target: { kind: 'lipSync' },
          startTime: 0,
          startValue: 0,
          fadeIn: null,
          fadeOut: null,
          segments: [],
        },
      ],
      events: [{ time: 0.5, value: 'hit' }],
    };
    project.clips.push(clip);

    const losses = collectCan3Losses(project);
    expect(losses.length).toBe(4);
    expect(losses.every((l) => l.handling === 'DROPPED' && l.feature === 'TIMELINE')).toBe(true);

    const customGuid = '11111111-2222-3333-4444-555555555555';
    const can3V53 = writeCan3(project, 'demo.cmo3', { PartArmA: customGuid }, {
      obfuscateKey: 0x77,
      targetRuntime: 'Cubism53',
    });
    expect(can3V53).not.toBeNull();

    const archive = readCaff(can3V53!);
    expect(archive.obfuscateKey).toBe(0x77);
    const xml = TEXT_DECODER.decode(archive.entries[0]!.content);
    expect(xml).toContain('fileFormatVersion="503000005"');
    expect(xml).toContain(`uuid="${customGuid}"`);
    expect(xml).toContain('idstr="live2DPartsOpacity_PartArmA"');
    expect(xml).toMatch(/<CMvEffect_Live2DPartsVisible[\s\S]*?<CAttrId xs\.n="key" idstr="live2DPartsOpacity_PartArmA"/);

    // clip.name 为空时回退到剥离 .motion3.json 后的文件名作为 sceneName。
    const unnamedProj = createEmptyProject(512, 512);
    unnamedProj.parameters.push({ ...project.parameters[0]! });
    unnamedProj.clips.push({
      ...clip,
      id: 'walk_clip',
      name: '',
      file: 'walk_loop.motion3.json',
      targetCurves: [],
      curves: [clip.curves[0]!],
    });
    const unnamedXml = TEXT_DECODER.decode(readCaff(writeCan3(unnamedProj, 'demo.cmo3')!).entries[0]!.content);
    expect(unnamedXml).toContain('<s xs.n="sceneName">demo.walk_loop</s>');
    expect(unnamedXml).not.toContain('walk_loop.motion3.json</s>');

    const can3V50 = writeCan3(project, 'demo', {}, { targetRuntime: 'Cubism50' });
    const xmlV50 = TEXT_DECODER.decode(readCaff(can3V50!).entries[0]!.content);
    expect(xmlV50).toContain('fileFormatVersion="500000005"');

    const can3CustomVer = writeCan3(project, 'demo.cmo3', {}, { fileFormatVersion: '504000000' });
    const xmlCustomVer = TEXT_DECODER.decode(readCaff(can3CustomVer!).entries[0]!.content);
    expect(xmlCustomVer).toContain('fileFormatVersion="504000000"');

    const parsed = parseCan3(can3V53!);
    expect(parsed.linkedModel).toBe('demo.cmo3');
    expect(parsed.scenes.length).toBe(1);
    const scene = parsed.scenes[0]!;
    expect(scene.fps).toBe(30);
    expect(scene.frames).toBe(60);
    expect(scene.loop).toBe(true);
    expect(scene.bezierRestricted).toBe(false);
    expect(scene.fadeIn).toBe(0.2);
    expect(scene.fadeOut).toBe(0.3);
    expect(scene.userData).toEqual([{ time: 0.5, value: 'hit' }]);

    const paramCurve = scene.curves.find((c) => c.target === 'Parameter' && c.id === 'ParamAngleX')!;
    expect(paramCurve.curveTypes).toEqual(['LINEAR', 'BEZIER', 'STEP', 'INVERSE_STEP', 'LINEAR']);
    expect(paramCurve.fadeIn).toBe(0.1);
    expect(paramCurve.fadeOut).toBe(0.15);
    expect(paramCurve.points[1]!.nextPosF).toBeCloseTo(19.5, 4);
    expect(paramCurve.points[1]!.nextValue).toBeCloseTo(18, 4);
    expect(paramCurve.points[2]!.prevPosF).toBeCloseTo(25.5, 4);
    expect(paramCurve.points[2]!.prevValue).toBeCloseTo(-12, 4);

    const partCurve = scene.curves.find((c) => c.target === 'PartOpacity' && c.id === 'PartArmA')!;
    expect(partCurve.curveTypes).toEqual(['STEP', 'LINEAR']);
    expect(partCurve.points[1]!.value).toBeCloseTo(0.25, 5);

    const modelOpacity = scene.curves.find((c) => c.target === 'Model' && c.id === 'Opacity')!;
    expect(modelOpacity.points[1]!.value).toBeCloseTo(0.5, 5);

    const motionJsonText = sceneToMotion3Json(scene);
    expect(motionJsonText).not.toBeNull();
    const motion = JSON.parse(motionJsonText!) as { Version: number; Meta: { CurveCount: number }; UserData: Array<{ Time: number; Value: string }> };
    expect(motion.Version).toBe(3);
    expect(motion.Meta.CurveCount).toBe(3);
    expect(motion.UserData).toEqual([{ Time: 0.5, Value: 'hit' }]);

    // 空工程返回 null
    expect(writeCan3(createEmptyProject(), 'empty.cmo3')).toBeNull();
  });

  const REAL_MODELS: ReadonlyArray<{
    sessionId: string;
    label: string;
    expectedParts: string[];
  }> = [
    { sessionId: '20261220-215009-ba34', label: 'qiqi-girl', expectedParts: [] },
    { sessionId: '20261220-212822-7b80', label: 'rain-4k', expectedParts: [] },
    { sessionId: '20261220-212819-6b07', label: 'hiyori-pro', expectedParts: ['PartArmA', 'PartArmB'] },
    { sessionId: '20261220-215027-5f1c', label: 'epsilon-pro', expectedParts: ['PARTS_01_FACE_001_c'] },
  ];

  for (const model of REAL_MODELS) {
    test.skipIf(!existsSync(sessionProjectPath(model.sessionId)))(`round-trips real model ${model.label} (${model.sessionId}) through parseCan3, sceneToMotion3Json and caff_unpack.py`, () => {
      const project = loadSessionProject(model.sessionId);
      const paramIds = new Set(project.parameters.map((p) => p.id));
      const partIds = new Set(project.parts.map((p) => p.id));
      const validClips = project.clips.filter(
        (clip) =>
          clip.curves.some((c) => paramIds.has(c.parameter)) ||
          clip.targetCurves.some(
            (tc) =>
              tc.target.kind === 'modelOpacity' ||
              (tc.target.kind === 'partOpacity' && partIds.has(tc.target.part)),
          ),
      );
      expect(validClips.length).toBeGreaterThan(0);

      const can3Bytes = writeCan3(project, `${model.label}.cmo3`);
      expect(can3Bytes).not.toBeNull();

      // 验证 caff_unpack.py 可无报错解包且与 TS 解包逐字节一致
      withTempDir((dir) => {
        const can3Path = join(dir, `${model.label}.can3`);
        const outDir = join(dir, 'unpacked');
        writeFileSync(can3Path, can3Bytes!);
        runCaffUnpack(can3Path, outDir);
        const unpackedXml = new Uint8Array(readFileSync(join(outDir, 'main.xml')));
        const tsXml = readCaff(can3Bytes!).entries.find((e) => e.tag === 'main_xml')!.content;
        expect(Buffer.compare(unpackedXml, tsXml)).toBe(0);
      });

      const parsed = parseCan3(can3Bytes!);
      expect(parsed.linkedModel).toBe(`${model.label}.cmo3`);
      expect(parsed.scenes.length).toBe(validClips.length);

      let bezierChecked = 0;
      const foundPartIds = new Set<string>();

      for (let i = 0; i < validClips.length; i++) {
        const clip = validClips[i]!;
        const scene = parsed.scenes[i]!;
        const fps = clip.fps > 0 ? clip.fps : 30;
        const expectedFrames = clip.duration > 0 ? Math.max(1, Math.round(clip.duration * fps)) : 1;

        expect(scene.fps).toBeCloseTo(fps, 5);
        expect(scene.frames).toBe(expectedFrames);
        expect(scene.loop).toBe(clip.loop);

        const expectedParamCount = new Set(
          clip.curves.filter((c) => paramIds.has(c.parameter)).map((c) => c.parameter),
        ).size;
        const expectedPartCount = new Set(
          clip.targetCurves
            .filter((tc) => tc.target.kind === 'partOpacity' && partIds.has(tc.target.part))
            .map((tc) => (tc.target as { kind: 'partOpacity'; part: string }).part),
        ).size;
        const actualParams = scene.curves.filter((c) => c.target === 'Parameter');
        const actualParts = scene.curves.filter((c) => c.target === 'PartOpacity');
        expect(actualParams.length).toBe(expectedParamCount);
        expect(actualParts.length).toBe(expectedPartCount);
        for (const p of actualParts) foundPartIds.add(p.id);

        // 抽样校验贝塞尔曲线类型与控制柄（仅对未发生同帧去重且帧区间严格递增的段做精确断言）
        for (const srcCurve of clip.curves) {
          if (!paramIds.has(srcCurve.parameter)) continue;
          const outCurve = actualParams.find((c) => c.id === srcCurve.parameter)!;
          expect(outCurve).toBeDefined();
          const hasBezier = srcCurve.segments.some((s) => s.kind === 'bezier');
          if (hasBezier) {
            expect(outCurve.curveTypes.some((ct) => ct === 'BEZIER')).toBe(true);
            for (let si = 0; si < srcCurve.segments.length; si++) {
              const seg = srcCurve.segments[si]!;
              if (seg.kind !== 'bezier') continue;
              const startT = si === 0 ? srcCurve.startTime : srcCurve.segments[si - 1]!.time;
              const startF = Math.max(0, Math.round(startT * fps));
              const endF = Math.max(0, Math.round(seg.time * fps));
              if (endF <= startF || seg.c1Time * fps === 0 || seg.c2Time * fps === 0) continue;
              const pt = outCurve.points.find((p) => p.frame === startF);
              const nextPt = outCurve.points.find((p) => p.frame === endF);
              if (pt && nextPt && outCurve.points[outCurve.points.indexOf(pt) + 1] === nextPt) {
                const ptIdx = outCurve.points.indexOf(pt);
                if (outCurve.curveTypes[ptIdx] === 'BEZIER') {
                  expect(pt.nextPosF).toBeCloseTo(seg.c1Time * fps, 4);
                  expect(pt.nextValue).toBeCloseTo(seg.c1Value, 4);
                  expect(nextPt.prevPosF).toBeCloseTo(seg.c2Time * fps, 4);
                  expect(nextPt.prevValue).toBeCloseTo(seg.c2Value, 4);
                  bezierChecked++;
                }
              }
            }
          }
        }

        const motionText = sceneToMotion3Json(scene);
        expect(motionText).not.toBeNull();
        const motion = JSON.parse(motionText!) as {
          Version: number;
          Meta: { Duration: number; Fps: number; CurveCount: number };
        };
        expect(motion.Version).toBe(3);
        expect(motion.Meta.Fps).toBeCloseTo(fps, 5);
        expect(motion.Meta.Duration).toBeCloseTo(expectedFrames / fps, 3);
        expect(motion.Meta.CurveCount).toBe(scene.curves.length);
      }

      expect(bezierChecked).toBeGreaterThan(0);
      for (const expectedPart of model.expectedParts) {
        expect(foundPartIds.has(expectedPart)).toBe(true);
      }
    });
  }
});

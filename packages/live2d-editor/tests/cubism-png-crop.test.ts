/**
 * CMO3 审查回归测试：PNG 解码安全边界/CRC/tRNS/调色板校验、±90° 旋转与 scale 裁切对偶、
 * 缺失参数轴索引保真、显式 tilePngs 快速失败及 CLayerGroup 嵌套层级往返。
 */

import { describe, expect, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import { createDefaultComposite, createEmptyProject, type Live2dProject } from '../src/core/model';
import { buildCmo3Archive } from '../src/cubism/cmo3/cmo3-writer';
import { parseCmo3Archive } from '../src/cubism/cmo3/cmo3-reader';
import {
  buildTileToCanvasAffine,
  cropRgbaRect,
  decodePngRgba,
  normalizeQuarterTurn,
  type Affine2D,
} from '../src/cubism/cmo3/png-crop';
import { SharedPool } from '../src/cubism/cmo3/texture-chain';
import { makeGridSource } from '../src/cubism/cmo3/writer-helpers';
import { parseCmo3Xml } from '../src/cubism/cmo3/xml-codec';

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function buildPng(chunks: Uint8Array[]): Uint8Array {
  const total = PNG_SIG.length + chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  out.set(PNG_SIG, 0);
  let off = PNG_SIG.length;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function makeIhdr(w: number, h: number, bitDepth: number, colorType: number): Uint8Array {
  const b = new Uint8Array(13);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, w, false);
  dv.setUint32(4, h, false);
  b[8] = bitDepth;
  b[9] = colorType;
  return makeChunk('IHDR', b);
}

const TINY_PNG = buildPng([
  makeIhdr(1, 1, 8, 6),
  makeChunk('IDAT', deflateSync(new Uint8Array([0, 0, 0, 0, 0]))),
  makeChunk('IEND', new Uint8Array(0)),
]);

describe('PNG decoder 安全与透明色校验 (H2 / M6 / L8)', () => {
  test('超大尺寸、错误 CRC、首块非 IHDR 与调色板越界均安全返回 null', () => {
    const oversized = buildPng([
      makeIhdr(50_000, 50_000, 8, 6),
      makeChunk('IDAT', deflateSync(new Uint8Array([0]))),
      makeChunk('IEND', new Uint8Array(0)),
    ]);
    expect(decodePngRgba(oversized)).toBeNull();

    const badCrc = new Uint8Array(TINY_PNG);
    badCrc[badCrc.length - 1] ^= 0xff;
    expect(decodePngRgba(badCrc)).toBeNull();

    const wrongFirst = buildPng([
      makeChunk('tEXt', new Uint8Array([65, 0, 66])),
      makeIhdr(1, 1, 8, 6),
      makeChunk('IDAT', deflateSync(new Uint8Array([0, 0, 0, 0, 0]))),
      makeChunk('IEND', new Uint8Array(0)),
    ]);
    expect(decodePngRgba(wrongFirst)).toBeNull();

    const oobPalette = buildPng([
      makeIhdr(2, 1, 8, 3),
      makeChunk('PLTE', new Uint8Array([255, 0, 0])), // 仅 1 个调色板项 (index=0)
      makeChunk('IDAT', deflateSync(new Uint8Array([0, 0, 1]))), // index=1 越界
      makeChunk('IEND', new Uint8Array(0)),
    ]);
    expect(decodePngRgba(oobPalette)).toBeNull();
  });

  test('colorType 0（灰度）与 colorType 2（RGB）正确应用 tRNS 透明色键', () => {
    const grayPng = buildPng([
      makeIhdr(2, 1, 8, 0),
      makeChunk('tRNS', new Uint8Array([0x00, 0x2a])),
      makeChunk('IDAT', deflateSync(new Uint8Array([0, 42, 128]))),
      makeChunk('IEND', new Uint8Array(0)),
    ]);
    const gray = decodePngRgba(grayPng)!;
    expect(gray.data[3]).toBe(0);
    expect(gray.data[7]).toBe(255);

    const rgbPng = buildPng([
      makeIhdr(2, 1, 8, 2),
      makeChunk('tRNS', new Uint8Array([0x00, 10, 0x00, 20, 0x00, 30])),
      makeChunk('IDAT', deflateSync(new Uint8Array([0, 10, 20, 30, 10, 20, 31]))),
      makeChunk('IEND', new Uint8Array(0)),
    ]);
    const rgb = decodePngRgba(rgbPng)!;
    expect(rgb.data[3]).toBe(0);
    expect(rgb.data[7]).toBe(255);
  });
});

describe('±90° 旋转方向与 placement scale 裁切 (M4 / M5)', () => {
  test('严格区分 +90° 与 -90° 像素映射与仿射矩阵，且尊重 scaleX/scaleY 不越界采样', () => {
    expect(normalizeQuarterTurn(90)).toBe(90);
    expect(normalizeQuarterTurn(-90)).toBe(-90);
    expect(normalizeQuarterTurn(270)).toBe(-90);
    expect(normalizeQuarterTurn(0)).toBe(0);

    // 构造 3x2 非对称源图（左上红、中上绿、右上蓝、左下黄、中下青、右下品红）
    const w = 3;
    const h = 2;
    const colors = [
      [255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255],
      [255, 255, 0, 255], [0, 255, 255, 255], [255, 0, 255, 255],
    ];
    const px = (u: number, v: number) => colors[v * w + u]!;
    const setPx = (buf: Uint8Array, bw: number, x: number, y: number, rgba: number[]) => {
      const off = (y * bw + x) * 4;
      buf[off] = rgba[0]!; buf[off + 1] = rgba[1]!; buf[off + 2] = rgba[2]!; buf[off + 3] = rgba[3]!;
    };

    // +90° CW: src(u,v) -> atlas(h - 1 - v, u)
    const atlasCW = new Uint8Array(h * w * 4);
    for (let v = 0; v < h; v++) for (let u = 0; u < w; u++) setPx(atlasCW, h, h - 1 - v, u, px(u, v));
    const recCW = cropRgbaRect({ width: h, height: w, data: atlasCW }, 0, 0, w, h, 90);
    for (let v = 0; v < h; v++) {
      for (let u = 0; u < w; u++) {
        const off = (v * w + u) * 4;
        expect(Array.from(recCW.data.subarray(off, off + 4))).toEqual(px(u, v));
      }
    }

    // -90° CCW: src(u,v) -> atlas(v, w - 1 - u)
    const atlasCCW = new Uint8Array(h * w * 4);
    for (let v = 0; v < h; v++) for (let u = 0; u < w; u++) setPx(atlasCCW, h, v, w - 1 - u, px(u, v));
    const recCCW = cropRgbaRect({ width: h, height: w, data: atlasCCW }, 0, 0, w, h, -90);
    for (let v = 0; v < h; v++) {
      for (let u = 0; u < w; u++) {
        const off = (v * w + u) * 4;
        expect(Array.from(recCCW.data.subarray(off, off + 4))).toEqual(px(u, v));
      }
    }

    const idFit: Affine2D = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
    const affCW = buildTileToCanvasAffine(idFit, 10, 20, w, h, 90, 1, 1);
    const affCCW = buildTileToCanvasAffine(idFit, 10, 20, w, h, -90, 1, 1);
    expect(affCW.matToCanvas.m00).toBe(0);
    expect(affCW.matToCanvas.m01).toBe(-1);
    expect(affCCW.matToCanvas.m00).toBe(0);
    expect(affCCW.matToCanvas.m01).toBe(1);

    // scaleX=0.5, scaleY=0.5：逻辑 4x4 仅占用左上 2x2，禁止读到右侧/下方亮白邻块
    const atlasScaled = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        setPx(atlasScaled, 4, x, y, x < 2 && y < 2 ? [10, 20, 30, 255] : [255, 255, 255, 255]);
      }
    }
    const recScaled = cropRgbaRect({ width: 4, height: 4, data: atlasScaled }, 0, 0, 4, 4, 0, 0.5, 0.5);
    for (let i = 0; i < 4 * 4; i++) {
      expect(recScaled.data[i * 4]).toBe(10);
      expect(recScaled.data[i * 4 + 1]).toBe(20);
      expect(recScaled.data[i * 4 + 2]).toBe(30);
    }
    const affScaled = buildTileToCanvasAffine(idFit, 0, 0, 4, 4, 0, 0.5, 0.5);
    expect(affScaled.matToCanvas.m00).toBe(0.5);
    expect(affScaled.matToCanvas.m11).toBe(0.5);
  });
});

describe('CMO3 审查回归：缺失轴保真、显式 tilePngs 报错与嵌套 CLayerGroup (H1 / M3 / M7)', () => {
  test('缺失前序参数轴时仍读取原轴 coordinate[1] 并对投影冲突键去重', () => {
    const pool = new SharedPool();
    const paramGuidRefById = new Map([['ParamAngleX', pool.mintGuid('CParameterGuid', 'ParamAngleX').refId]]);
    const losses: Array<{ code: string; targetId?: string; message: string }> = [];
    const cells = [
      { coordinate: [0, 0], formGuidRefId: pool.mintGuid('CFormGuid', 'f00').refId },
      { coordinate: [1, 0], formGuidRefId: pool.mintGuid('CFormGuid', 'f10').refId }, // 与 [0,0] 投影冲突，应去重
      { coordinate: [0, 1], formGuidRefId: pool.mintGuid('CFormGuid', 'f01').refId },
      { coordinate: [1, 2], formGuidRefId: pool.mintGuid('CFormGuid', 'f12').refId },
    ];
    const grid = makeGridSource(
      pool,
      [
        { parameter: 'MissingParam', keys: [-1, 1] },
        { parameter: 'ParamAngleX', keys: [-30, 0, 30] },
      ],
      cells,
      paramGuidRefById,
      losses,
      'WarpTest',
    );
    expect(losses.some((l) => l.code === 'MISSING_AXIS_PARAM')).toBe(true);
    const gridDef = pool.defs.find((n) => n.attrs['xs.id'] === grid.attrs['xs.ref'])!;
    const gridCells = gridDef.children.find((c) => c.attrs['xs.n'] === 'keyformsOnGrid')!.children;
    const keyIndices = gridCells.map((cell) => {
      const access = cell.children.find((c) => c.attrs['xs.n'] === 'accessKey')!;
      const list = access.children.find((c) => c.attrs['xs.n'] === '_keyOnParameterList')!;
      return Number(list.children[0]!.children.find((c) => c.attrs['xs.n'] === 'keyIndex')!.text);
    });
    expect(keyIndices).toEqual([0, 1, 2]);
  });

  test('显式传入损坏 tilePngs 抛错；SourceLayer.groupPath 生成嵌套 CLayerGroup 并无损往返', () => {
    const project: Live2dProject = createEmptyProject(512, 512);
    project.authoring.rendersFromSourceLayers = true;
    project.authoring.sources = [
      {
        id: 'SrcNested',
        name: 'nested.psd',
        path: '/tmp/nested.psd',
        format: 'psd',
        lastModified: 1700000000000,
        layers: [
          { key: 'lyid:1', name: 'Eye', groupPath: 'Head/Eye', left: 10, top: 20, width: 30, height: 30, visible: true, present: true },
          { key: 'lyid:2', name: 'Mouth', groupPath: 'Head/Mouth', left: 15, top: 55, width: 20, height: 10, visible: true, present: true },
          { key: 'lyid:3', name: 'Body', groupPath: '', left: 0, top: 80, width: 80, height: 100, visible: true, present: true },
        ],
      },
    ];
    project.textures.pages = [{ width: 512, height: 512, pngFile: 'page-0.png' }];
    project.textures.tiles = [
      { id: 't_eye', name: 'Eye', width: 30, height: 30, source: { source: 'SrcNested', layer: 'lyid:1', stableKey: true }, placement: null },
    ];
    project.parts = [
      {
        id: 'PartA',
        name: 'A',
        children: [],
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

    expect(() =>
      buildCmo3Archive(project, [{ width: 512, height: 512, png: TINY_PNG }], {
        tilePngs: { t_eye: new Uint8Array([1, 2, 3, 4]) },
      }),
    ).toThrow(/t_eye.*解码失败/);

    const ok = buildCmo3Archive(project, [{ width: 512, height: 512, png: TINY_PNG }], {
      tilePngs: { t_eye: TINY_PNG },
    });
    const xml = parseCmo3Xml(ok.archive.entries.find((e) => e.tag === 'main_xml')!.content);
    const groups: string[] = [];
    const walkGroups = (n: typeof xml.root) => {
      if (n.tag === 'CLayerGroup' && !n.attrs['xs.ref']) {
        const nameNode = n.children[0]?.children[0]?.children.find((c) => c.attrs['xs.n'] === 'name');
        if (nameNode) groups.push(nameNode.text);
      }
      for (const c of n.children) walkGroups(c);
    };
    walkGroups(xml.root);
    expect(groups).toContain('Root');
    expect(groups).toContain('Head');
    expect(groups).toContain('Eye');
    expect(groups).toContain('Mouth');

    const rt = parseCmo3Archive(ok.archive);
    const layers = rt.project.authoring.sources[0]!.layers;
    expect(layers.find((l) => l.name === 'Eye')?.groupPath).toBe('Head/Eye');
    expect(layers.find((l) => l.name === 'Mouth')?.groupPath).toBe('Head/Mouth');
    expect(layers.find((l) => l.name === 'Body')?.groupPath).toBe('');
  });
});

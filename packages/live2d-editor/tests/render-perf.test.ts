import { describe, expect, test } from 'bun:test';
import { evaluateProject } from '../src/core/eval';
import { createEmptyProject } from '../src/core/model';
import { rotationTransformPoint, rotationTransformPointsInPlace } from '../src/core/rotation';
import { warpTransformPoint, warpTransformPointsInPlace } from '../src/core/warp';
import { AssetCache } from '../src/store/assets';

describe('render fidelity and performance helpers', () => {
  test('AssetCache.loadBlob 以 premultiplyAlpha=premultiply 解码 ImageBitmap', async () => {
    const original = globalThis.createImageBitmap;
    let capturedOpts: ImageBitmapOptions | undefined;
    globalThis.createImageBitmap = (async (_source: ImageBitmapSource, opts?: ImageBitmapOptions) => {
      capturedOpts = opts;
      return { width: 16, height: 16, close() {} } as unknown as ImageBitmap;
    }) as typeof createImageBitmap;

    try {
      const cache = new AssetCache();
      await cache.loadBlob('tex_a', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
      expect(capturedOpts?.premultiplyAlpha).toBe('premultiply');
      expect(capturedOpts?.colorSpaceConversion).toBe('none');
      cache.clear();
    } finally {
      globalThis.createImageBitmap = original;
    }
  });

  test('warpTransformPointsInPlace 与 warpTransformPoint 在内外及虚拟格误差 < 1e-6', () => {
    const lattice = [
      0, 0, 50, -5, 105, 2,
      -4, 48, 52, 55, 108, 49,
      2, 100, 48, 106, 102, 98,
    ];
    const samples = [
      0.1, 0.2,
      0.75, 0.85,
      1.0, 1.0,
      -0.3, 0.4,
      1.8, -1.2,
      4.5, -3.5,
    ];
    for (const bilinear of [false, true]) {
      const batch = [...samples];
      warpTransformPointsInPlace(batch, lattice, 2, 2, bilinear);
      for (let i = 0; i < samples.length; i += 2) {
        const [ex, ey] = warpTransformPoint(samples[i]!, samples[i + 1]!, lattice, 2, 2, bilinear);
        expect(Math.abs(batch[i]! - ex)).toBeLessThan(1e-6);
        expect(Math.abs(batch[i + 1]! - ey)).toBeLessThan(1e-6);
      }
    }
  });

  test('rotationTransformPointsInPlace 与 rotationTransformPoint 数值完全一致', () => {
    const frame = {
      origin: [120, -45] as [number, number],
      angle: 37.5,
      scale: 1.35,
      flipX: true,
      flipY: false,
    };
    const samples = [0, 0, 10, 20, -15.5, 8.25, 100, -50];
    const batch = [...samples];
    rotationTransformPointsInPlace(batch, frame);
    for (let i = 0; i < samples.length; i += 2) {
      const [ex, ey] = rotationTransformPoint(samples[i]!, samples[i + 1]!, frame);
      expect(Math.abs(batch[i]! - ex)).toBeLessThan(1e-6);
      expect(Math.abs(batch[i + 1]! - ey)).toBeLessThan(1e-6);
    }
  });

  test('evaluateProject 复用 UV/索引只读引用且不破坏原始几何', () => {
    const project = createEmptyProject(512, 512);
    const uvs = [0, 0, 1, 0, 0, 1];
    const indices = [0, 1, 2];
    project.meshes.push({
      id: 'm1',
      name: 'm1',
      parent: null,
      geometry: { positions: [0, 0, 100, 0, 0, 100], uvs, indices },
      offsets: null,
      channels: {},
      drawOrder: 500,
      opacity: 1,
      multiply: { red: 1, green: 1, blue: 1 },
      screen: { red: 0, green: 0, blue: 0 },
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      invertMask: false,
      culling: false,
      selectable: true,
      visible: true,
      page: 0,
      tile: null,
      textureSource: null,
      shapes: [],
    });
    const s1 = evaluateProject(project, {});
    const s2 = evaluateProject(project, {});
    expect(s1.meshes.m1!.uvs).toBe(uvs);
    expect(s1.meshes.m1!.indices).toBe(indices);
    expect(s2.meshes.m1!.positions).toEqual([0, 0, 100, 0, 0, 100]);
  });
});

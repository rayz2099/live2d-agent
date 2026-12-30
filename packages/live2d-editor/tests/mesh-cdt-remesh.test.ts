import { describe, expect, test } from 'bun:test';
import { evaluateProject } from '../src/core/eval';
import {
  analyzeMeshQuality,
  generateMeshFromAlpha,
  inferMeshPresetByName,
  mapUvToRect,
} from '../src/core/meshGen';
import { remeshArtMeshInPlace, type MeshCropReader } from '../src/core/meshRemesh';
import { createEmptyProject, RGB_BLACK, RGB_WHITE, type ArtMesh, type MeshGeometry } from '../src/core/model';
import { createWarpGrid, deformWarpKeyform, generateDenseMeshForLayer } from '../src/core/rigKit';

function makeRgba(w: number, h: number, paint: (x: number, y: number) => number): Uint8Array {
  const buf = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = Math.max(0, Math.min(255, Math.round(paint(x, y))));
      const i = (y * w + x) * 4;
      buf[i] = 240;
      buf[i + 1] = 180;
      buf[i + 2] = 200;
      buf[i + 3] = a;
    }
  }
  return buf;
}

function pointInTri(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const cross = (x1: number, y1: number, x2: number, y2: number, x: number, y: number) =>
    (x2 - x1) * (y - y1) - (y2 - y1) * (x - x1);
  const d1 = cross(ax, ay, bx, by, px, py);
  const d2 = cross(bx, by, cx, cy, px, py);
  const d3 = cross(cx, cy, ax, ay, px, py);
  return !(
    (d1 < -1e-4 || d2 < -1e-4 || d3 < -1e-4) &&
    (d1 > 1e-4 || d2 > 1e-4 || d3 > 1e-4)
  );
}

function countUncovered(rgba: Uint8Array, w: number, h: number, geo: MeshGeometry, threshold = 64): number {
  let uncovered = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (rgba[(y * w + x) * 4 + 3]! < threshold) continue;
      const px = x + 0.5;
      const py = y + 0.5;
      let hit = false;
      for (let i = 0; i + 2 < geo.indices.length; i += 3) {
        const a = geo.indices[i]!;
        const b = geo.indices[i + 1]!;
        const c = geo.indices[i + 2]!;
        if (
          pointInTri(
            px,
            py,
            geo.positions[a * 2]!,
            geo.positions[a * 2 + 1]!,
            geo.positions[b * 2]!,
            geo.positions[b * 2 + 1]!,
            geo.positions[c * 2]!,
            geo.positions[c * 2 + 1]!,
          )
        ) {
          hit = true;
          break;
        }
      }
      if (!hit) uncovered++;
    }
  }
  return uncovered;
}

describe('SDF + Marching Squares + CDT 自动布点与原地重布点', () => {
  test('inferMeshPresetByName 准确映射 Live2D 部位语义', () => {
    expect(inferMeshPresetByName('左指关节')).toBe('light');
    expect(inferMeshPresetByName('左眼瞳孔')).toBe('facial');
    expect(inferMeshPresetByName('右飘带')).toBe('ribbon');
    expect(inferMeshPresetByName('婚纱裙摆')).toBe('heavy');
    expect(inferMeshPresetByName('躯干')).toBe('auto');
  });

  test('圆盘、凹形 C 字、带洞圆环、斜向飘带、双岛与微型点均生成高质量零退化贴合三角网', () => {
    const disc = makeRgba(64, 64, (x, y) => ((x - 32) ** 2 + (y - 32) ** 2 <= 22 ** 2 ? 255 : 0));
    const discGeo = generateMeshFromAlpha(disc, 64, 64);
    const discQ = analyzeMeshQuality(discGeo);
    expect(discQ.degenerateCount).toBe(0);
    expect(discQ.avgMinAngleDeg).toBeGreaterThanOrEqual(38);
    expect(discQ.axisAlignedEdgePct).toBeLessThanOrEqual(30);
    expect(countUncovered(disc, 64, 64, discGeo)).toBe(0);

    const cShape = makeRgba(96, 96, (x, y) => {
      const r = Math.hypot(x - 48, y - 48);
      if (r < 18 || r > 36) return 0;
      if (x > 50 && Math.abs(y - 48) < 16) return 0;
      return 255;
    });
    const cGeo = generateMeshFromAlpha(cShape, 96, 96);
    const cQ = analyzeMeshQuality(cGeo);
    expect(cQ.degenerateCount).toBe(0);
    expect(cQ.avgMinAngleDeg).toBeGreaterThanOrEqual(35);
    expect(countUncovered(cShape, 96, 96, cGeo)).toBe(0);

    const ring = makeRgba(96, 96, (x, y) => {
      const r = Math.hypot(x - 48, y - 48);
      return r >= 18 && r <= 36 ? 255 : 0;
    });
    const ringGeo = generateMeshFromAlpha(ring, 96, 96);
    const ringQ = analyzeMeshQuality(ringGeo);
    expect(ringQ.degenerateCount).toBe(0);
    expect(ringQ.avgMinAngleDeg).toBeGreaterThanOrEqual(36);
    // 中心洞内不应出现跨越镂空区的三角形。
    const centerCovered = pointInAnyTri(48, 48, ringGeo);
    expect(centerCovered).toBe(false);
    expect(countUncovered(ring, 96, 96, ringGeo)).toBe(0);

    const rad = (35 * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const ribbon = makeRgba(180, 140, (x, y) => {
      const dx = x - 90;
      const dy = y - 70;
      const u = dx * cos + dy * sin;
      const v = -dx * sin + dy * cos;
      return Math.abs(u) <= 72 && Math.abs(v) <= 8 ? 255 : 0;
    });
    const ribGeo = generateMeshFromAlpha(ribbon, 180, 140, { preset: 'ribbon' });
    const ribQ = analyzeMeshQuality(ribGeo);
    expect(ribQ.degenerateCount).toBe(0);
    expect(ribQ.axisAlignedEdgePct).toBeLessThanOrEqual(30);
    expect(countUncovered(ribbon, 180, 140, ribGeo)).toBe(0);

    const islands = makeRgba(128, 64, (x, y) => {
      const d1 = Math.hypot(x - 32, y - 32);
      const d2 = Math.hypot(x - 96, y - 32);
      return d1 <= 18 || d2 <= 18 ? 255 : 0;
    });
    const islGeo = generateMeshFromAlpha(islands, 128, 64);
    expect(analyzeMeshQuality(islGeo).degenerateCount).toBe(0);
    expect(countUncovered(islands, 128, 64, islGeo)).toBe(0);

    const dot = makeRgba(24, 24, (x, y) => (Math.hypot(x - 12, y - 12) <= 5.5 ? 255 : 0));
    const dotGeo = generateMeshFromAlpha(dot, 24, 24);
    expect(analyzeMeshQuality(dotGeo).degenerateCount).toBe(0);
    expect(countUncovered(dot, 24, 24, dotGeo)).toBe(0);

    // rigKit.generateDenseMeshForLayer 的 grid/ribbon 模式也应不再退化为方格网。
    const denseDisc = generateDenseMeshForLayer(disc, 64, 64, { mode: 'grid', cols: 6, rows: 6 });
    expect(analyzeMeshQuality(denseDisc).axisAlignedEdgePct).toBeLessThanOrEqual(35);
  });

  test('remeshArtMeshInPlace 在 90° 旋转图集槽位下隔离邻图并准确迁移 Warp 父子与 offsets 关键形', () => {
    const texW = 256;
    const texH = 256;
    const atlas = new Uint8Array(texW * texH * 4);
    const paint = (x: number, y: number, r: number, g: number, b: number, a: number) => {
      if (x < 0 || y < 0 || x >= texW || y >= texH) return;
      const i = (y * texW + x) * 4;
      atlas[i] = r;
      atlas[i + 1] = g;
      atlas[i + 2] = b;
      atlas[i + 3] = a;
    };

    // 主素材（圆盘）放在 (20..84, 20..84)，紧邻 4px 外放一个干扰方块（88..120, 20..84）。
    for (let y = 20; y < 84; y++) {
      for (let x = 20; x < 84; x++) {
        if (Math.hypot(x - 52, y - 52) <= 26) paint(x, y, 250, 120, 160, 255);
      }
    }
    for (let y = 20; y < 84; y++) {
      for (let x = 88; x < 120; x++) paint(x, y, 20, 220, 80, 255);
    }

    const project = createEmptyProject(512, 512);
    project.parameters.push({
      id: 'ParamAngleX',
      name: '转头',
      min: -30,
      max: 30,
      default: 0,
      blend: false,
      repeat: false,
      keys: [-30, 0, 30],
    });
    const warp = createWarpGrid('WarpHead', '头弯曲', { x: 100, y: 100, width: 200, height: 200 }, 2, 2);
    deformWarpKeyform(
      warp,
      { x: 100, y: 100, width: 200, height: 200 },
      [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
      (u, _v, _x, _y, p) => [((p.ParamAngleX ?? 0) / 30) * 10 * u, 0],
    );
    project.deformers.push(warp);

    // 构造一个 90° 旋转槽位的旧网格（位于 Warp 局部 [0.2, 0.8]^2），带显式线性平移 offsets。
    const uvRect = { u0: 20 / texW, v0: 20 / texH, u1: 84 / texW, v1: 84 / texH, rotated: true };
    const oldPos = [0.2, 0.2, 0.8, 0.2, 0.8, 0.8, 0.2, 0.8];
    const oldUvs = [
      ...mapUvToRect(0, 0, uvRect),
      ...mapUvToRect(1, 0, uvRect),
      ...mapUvToRect(1, 1, uvRect),
      ...mapUvToRect(0, 1, uvRect),
    ];
    const mesh: ArtMesh = {
      id: 'ArtMeshKnuckle',
      name: '左指关节',
      parent: 'WarpHead',
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      invertMask: false,
      geometry: { positions: oldPos, uvs: oldUvs, indices: [0, 1, 2, 0, 2, 3] },
      offsets: {
        axes: [{ parameter: 'ParamAngleX', keys: [-30, 0, 30] }],
        cells: [
          { coordinate: [0], form: { deltas: [-0.05, 0, -0.05, 0, -0.05, 0, -0.05, 0] } },
          { coordinate: [1], form: { deltas: [0, 0, 0, 0, 0, 0, 0, 0] } },
          { coordinate: [2], form: { deltas: [0.05, 0.02, 0.05, 0.02, 0.05, 0.02, 0.05, 0.02] } },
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
    };
    project.meshes.push(mesh);
    project.textures.pages.push({ width: texW, height: texH, pngFile: 'page-0.png' });
    project.renderRoot.children.push({ kind: 'mesh', id: mesh.id });

    const reader: MeshCropReader = {
      getTextureSize: () => [texW, texH],
      readCrop: (_m, cropX, cropY, cropW, cropH) => {
        const rgba = new Uint8Array(cropW * cropH * 4);
        for (let y = 0; y < cropH; y++) {
          const src = ((cropY + y) * texW + cropX) * 4;
          rgba.set(atlas.subarray(src, src + cropW * 4), y * cropW * 4);
        }
        return { rgba, cropX, cropY, cropW, cropH, texW, texH };
      },
    };

    const res = remeshArtMeshInPlace(project, mesh.id, reader, { preset: 'auto', preserveKeyforms: true });
    expect(res.after.degenerateCount).toBe(0);
    expect(res.after.axisAlignedEdgePct).toBeLessThan(res.before.axisAlignedEdgePct);
    expect(res.keyformsTransferred).toBe(3);

    // 验证绝无 UV 渗入相邻干扰方块（x >= 88）。
    for (let i = 0; i + 1 < mesh.geometry!.uvs.length; i += 2) {
      expect(mesh.geometry!.uvs[i]! * texW).toBeLessThan(87.5);
    }

    // 验证 Rest 姿态世界位置中心对齐，且 ParamAngleX=30 时关键形偏移成功保留迁移。
    const rest = evaluateProject(project, { ParamAngleX: 0 }, { skipGlues: true, bypassCache: true });
    const pose = evaluateProject(project, { ParamAngleX: 30 }, { skipGlues: true, bypassCache: true });
    const rPos = rest.meshes[mesh.id]!.positions;
    const pPos = pose.meshes[mesh.id]!.positions;
    let avgDx = 0;
    let avgDy = 0;
    const vCount = rPos.length / 2;
    for (let i = 0; i < vCount; i++) {
      avgDx += pPos[i * 2]! - rPos[i * 2]!;
      avgDy += pPos[i * 2 + 1]! - rPos[i * 2 + 1]!;
    }
    avgDx /= vCount;
    avgDy /= vCount;
    // Warp 贡献约 +5px，offsets (+0.05, +0.02)*200 贡献 (+10, +4)px -> 总计约 (+15, +4)px。
    expect(avgDx).toBeGreaterThan(12);
    expect(avgDx).toBeLessThan(18);
    expect(avgDy).toBeCloseTo(4, 1);
  });
});

function pointInAnyTri(px: number, py: number, geo: MeshGeometry): boolean {
  for (let i = 0; i + 2 < geo.indices.length; i += 3) {
    const a = geo.indices[i]!;
    const b = geo.indices[i + 1]!;
    const c = geo.indices[i + 2]!;
    if (
      pointInTri(
        px,
        py,
        geo.positions[a * 2]!,
        geo.positions[a * 2 + 1]!,
        geo.positions[b * 2]!,
        geo.positions[b * 2 + 1]!,
        geo.positions[c * 2]!,
        geo.positions[c * 2 + 1]!,
      )
    ) {
      return true;
    }
  }
  return false;
}

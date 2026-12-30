import { describe, expect, test } from 'bun:test';
import { evaluateProject, parentLocalToWorld, worldToParentLocal } from '../src/core/eval';
import { applyGlues } from '../src/core/glue';
import { createDefaultComposite, createEmptyProject, createSingleGrid, RGB_BLACK, RGB_WHITE } from '../src/core/model';
import {
  composeRotationWithParent,
  rotationInversePoint,
  rotationTransformPoint,
} from '../src/core/rotation';
import { bakeBezierToLattice, warpInversePoint, warpTransformPoint } from '../src/core/warp';

function makeAffineLattice(
  fn: (u: number, v: number) => [number, number],
  rows: number,
  cols: number,
): number[] {
  const pts: number[] = [];
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const p = fn(c / cols, r / rows);
      pts.push(p[0], p[1]);
    }
  }
  return pts;
}

describe('warp, rotation, glue and full evaluateProject', () => {
  test('affine warp matches inside, virtual cells [-2,3]^2, and outside for quad & triangle', () => {
    const fn = (u: number, v: number): [number, number] => [
      10 + 100 * u + 10 * v,
      20 + 50 * v,
    ];
    const lat = makeAffineLattice(fn, 1, 2);
    for (const bilinear of [true, false]) {
      for (const [u, v] of [
        [0.3, 0.7],
        [-1.0, 0.5],
        [2.5, -1.5],
        [5.0, 4.0],
      ] as const) {
        const got = warpTransformPoint(u, v, lat, 1, 2, bilinear);
        const want = fn(u, v);
        expect(got[0]).toBeCloseTo(want[0], 3);
        expect(got[1]).toBeCloseTo(want[1], 3);
      }
    }
  });

  test('warpInversePoint inverts non-linear curved warp accurately', () => {
    const lat = [
      0, 0, 50, -12, 100, 5,
      -5, 50, 52, 48, 108, 55,
      0, 100, 48, 112, 100, 102,
    ];
    for (const bilinear of [true, false]) {
      const target = warpTransformPoint(0.37, 0.68, lat, 2, 2, bilinear);
      const inv = warpInversePoint(target[0], target[1], lat, 2, 2, bilinear);
      expect(inv[0]).toBeCloseTo(0.37, 3);
      expect(inv[1]).toBeCloseTo(0.68, 3);
    }
  });

  test('bakeBezierToLattice supports piecewise cubic and tensor-product layouts and rejects bad lengths', () => {
    // 1x1 分段三次 Bezier = 4x4 控制点
    const bPts: number[] = [];
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        bPts.push((c / 3) * 100, (r / 3) * 80);
      }
    }
    const baked = bakeBezierToLattice(bPts, 1, 1, 2, 2);
    expect(baked.length).toBe(18);
    expect(baked[0]).toBeCloseTo(0, 5);
    expect(baked[1]).toBeCloseTo(0, 5);
    expect(baked[8]).toBeCloseTo(50, 5);
    expect(baked[9]).toBeCloseTo(40, 5);
    expect(baked[16]).toBeCloseTo(100, 5);
    expect(baked[17]).toBeCloseTo(80, 5);

    // 1x1 张量积 Bernstein = 2x2 控制点
    const tPts = [0, 0, 60, 0, 0, 40, 60, 40];
    const bakedT = bakeBezierToLattice(tPts, 1, 1, 2, 2);
    expect(bakedT[8]).toBeCloseTo(30, 5);
    expect(bakedT[9]).toBeCloseTo(20, 5);

    expect(() => bakeBezierToLattice([0, 0, 1, 1], 1, 1, 2, 2)).toThrow();
  });

  test('rotation nesting applies flipY/negative-scale +180deg rule and warp v-probe', () => {
    const baseFrame = { origin: [10, 20] as [number, number], angle: 30, scale: 2, flipX: false, flipY: false };
    const world = rotationTransformPoint(5, -3, baseFrame);
    const local = rotationInversePoint(world[0], world[1], baseFrame);
    expect(local[0]).toBeCloseTo(5, 5);
    expect(local[1]).toBeCloseTo(-3, 5);

    const parentRot = {
      kind: 'rotation' as const,
      origin: [0, 0] as [number, number],
      angle: 15,
      scale: -2,
      flipX: true,
      flipY: true,
    };
    const child = composeRotationWithParent(parentRot, { x: 0, y: 0, angle: 10, scale: 0.5 }, 5, false, false);
    // parent.angle(15) + pivot.angle(10) + baseAngle(5) + flipY(180) + negScale(180) = 390
    expect(child.angle).toBeCloseTo(390, 5);
    expect(child.scale).toBeCloseTo(-1, 5);

    // 父为旋转 90° 后的 Warp
    const rot90Lattice = makeAffineLattice((u, v) => [-(v - 0.5) * 100, (u - 0.5) * 100], 1, 1);
    const warpParent = {
      kind: 'warp' as const,
      points: rot90Lattice,
      rows: 1,
      columns: 1,
      bilinear: true,
      scale: 1.5,
    };
    const childInWarp = composeRotationWithParent(warpParent, { x: 0.5, y: 0.5, angle: 0, scale: 2 }, 0, false, false);
    expect(childInWarp.angle).toBeCloseTo(90, 3);
    expect(childInWarp.scale).toBeCloseTo(3, 5);
  });

  test('applyGlues matches exact _csmiAffectArtMeshes pairwise lerp', () => {
    const pos = new Map<string, number[]>([
      ['A', [0, 0, 10, 10]],
      ['B', [100, 0, 20, 10]],
    ]);
    applyGlues(
      [
        {
          id: 'g1',
          meshA: 'A',
          meshB: 'B',
          pairs: [
            { a: 0, b: 0, weightA: 0, weightB: 1 },
            { a: 1, b: 1, weightA: 0.5, weightB: 0.5 },
          ],
          channels: {},
          intensity: 1,
        },
      ],
      pos,
    );
    expect(pos.get('A')).toEqual([0, 0, 15, 10]);
    expect(pos.get('B')).toEqual([0, 0, 15, 10]);
  });

  test('evaluateProject handles warp -> mesh, blend shape, glue, isolated group and inverse pick', () => {
    const proj = createEmptyProject(512, 512);
    proj.parameters.push(
      { id: 'PX', name: 'PX', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
      { id: 'BS', name: 'BS', min: 0, max: 1, default: 0, blend: true, repeat: false, keys: null },
    );
    proj.deformers.push({
      kind: 'warp',
      id: 'W0',
      name: 'W0',
      parent: null,
      part: 'P0',
      rows: 1,
      columns: 1,
      bilinear: true,
      lattice: {
        axes: [{ parameter: 'PX', keys: [-1, 0, 1] }],
        cells: [
          { coordinate: [0], form: { points: [-20, 0, 80, 0, -20, 100, 80, 100] } },
          { coordinate: [1], form: { points: [0, 0, 100, 0, 0, 100, 100, 100] } },
          { coordinate: [2], form: { points: [20, 0, 120, 0, 20, 100, 120, 100] } },
        ],
      },
      channels: {},
      opacity: 0.8,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
      selectable: true,
      visible: true,
      enabled: true,
      shapes: [],
    });
    proj.meshes.push({
      id: 'M0',
      name: 'M0',
      parent: 'W0',
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      invertMask: false,
      geometry: { positions: [0, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] },
      offsets: createSingleGrid({ deltas: [0, 0, 0, 0, 0, 0] }),
      channels: {},
      drawOrder: 500,
      opacity: 0.5,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
      culling: false,
      visible: true,
      selectable: true,
      textureSource: null,
      page: 0,
      tile: null,
      shapes: [
        {
          parameter: 'BS',
          keys: [0, 1],
          neutralIndex: 0,
          shapes: [
            null,
            {
              deltas: [0.1, 0, 0.1, 0, 0.1, 0],
              drawOrder: 500,
              opacity: 1,
              multiply: { ...RGB_WHITE },
              screen: { ...RGB_BLACK },
            },
          ],
          limits: [],
        },
      ],
      userData: '',
    });
    proj.parts.push({
      id: 'P0',
      name: 'P0',
      children: [{ kind: 'mesh', id: 'M0' }],
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: 'ISOLATED',
      drawOrder: 500,
      channels: {},
      composite: createDefaultComposite(),
      shapes: [],
    });
    proj.renderRoot.children.push({
      kind: 'group',
      part: 'P0',
      drawOrder: 500,
      children: [{ kind: 'mesh', id: 'M0' }],
      channels: {},
      composite: createDefaultComposite(),
    });

    const scene = evaluateProject(proj, { PX: 1, BS: 0.5 });
    expect(scene.meshes.M0!.positions[0]).toBeCloseTo(25, 4);
    expect(scene.meshes.M0!.opacity).toBeCloseTo(0.8 * 0.75, 4);
    expect(scene.renderCommands).toEqual([
      { kind: 'openGroup', partId: 'P0' },
      { kind: 'mesh', meshId: 'M0' },
      { kind: 'closeGroup', partId: 'P0' },
    ]);
    const wp = parentLocalToWorld(proj, scene, 'W0', 0.25, 0.5);
    const lp = worldToParentLocal(proj, scene, 'W0', wp[0], wp[1]);
    expect(lp[0]).toBeCloseTo(0.25, 3);
    expect(lp[1]).toBeCloseTo(0.5, 3);
  });

  test('Part.visible=false cascades to descendant Parts and ArtMeshes and skips renderCommands', () => {
    const proj = createEmptyProject(512, 512);
    proj.meshes.push(
      {
        id: 'MVis', name: 'MVis', parent: null, blend: 'NORMAL', alphaBlend: 'OVER',
        maskedBy: [], invertMask: false,
        geometry: { positions: [0, 0, 10, 0, 0, 10], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] },
        offsets: null, channels: {}, drawOrder: 500, opacity: 1,
        multiply: { ...RGB_WHITE }, screen: { ...RGB_BLACK },
        culling: false, visible: true, selectable: true,
        textureSource: null, page: 0, tile: null, shapes: [], userData: '',
      },
      {
        id: 'MHide', name: 'MHide', parent: null, blend: 'NORMAL', alphaBlend: 'OVER',
        maskedBy: [], invertMask: false,
        geometry: { positions: [0, 0, 10, 0, 0, 10], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] },
        offsets: null, channels: {}, drawOrder: 500, opacity: 1,
        multiply: { ...RGB_WHITE }, screen: { ...RGB_BLACK },
        culling: false, visible: true, selectable: true,
        textureSource: null, page: 0, tile: null, shapes: [], userData: '',
      },
    );
    proj.parts.push(
      {
        id: 'ParentHidden', name: 'ParentHidden',
        children: [{ kind: 'part', id: 'ChildPart' }],
        visible: false, sketch: false, selectable: true, groupMode: 'PASS_THROUGH',
        drawOrder: 500, channels: {}, composite: createDefaultComposite(), shapes: [],
      },
      {
        id: 'ChildPart', name: 'ChildPart',
        children: [{ kind: 'mesh', id: 'MHide' }],
        visible: true, sketch: false, selectable: true, groupMode: 'ISOLATED',
        drawOrder: 500, channels: {}, composite: createDefaultComposite(), shapes: [],
      },
      {
        id: 'RootVis', name: 'RootVis',
        children: [{ kind: 'mesh', id: 'MVis' }],
        visible: true, sketch: false, selectable: true, groupMode: 'PASS_THROUGH',
        drawOrder: 500, channels: {}, composite: createDefaultComposite(), shapes: [],
      },
    );
    proj.renderRoot.children.push(
      {
        kind: 'group', part: 'ParentHidden', drawOrder: 500, channels: {}, composite: null,
        children: [
          {
            kind: 'group', part: 'ChildPart', drawOrder: 500, channels: {},
            composite: createDefaultComposite(),
            children: [{ kind: 'mesh', id: 'MHide' }],
          },
        ],
      },
      { kind: 'mesh', id: 'MVis' },
    );

    const scene = evaluateProject(proj, {});
    expect(scene.parts.ParentHidden!.visible).toBe(false);
    expect(scene.parts.ChildPart!.visible).toBe(false);
    expect(scene.meshes.MHide!.visible).toBe(false);
    expect(scene.meshes.MVis!.visible).toBe(true);
    expect(scene.renderCommands).toEqual([{ kind: 'mesh', meshId: 'MVis' }]);
  });
});

import { describe, expect, test } from 'bun:test';
import { produce } from 'immer';
import { isValidCubismId, sanitizeCubismId, validateProjectIds } from '../src/core/cubismId';
import { evaluateProject } from '../src/core/eval';
import {
  copyKeyform,
  interpolateKeyform,
  pasteKeyform,
  reflectKeyform,
  resetKeyformToDefault,
  synthesizeCorners,
} from '../src/core/keyformSynth';
import { generateMeshFromAlpha } from '../src/core/meshGen';
import { createDefaultComposite, createEmptyProject, createSingleGrid, RGB_BLACK, RGB_WHITE } from '../src/core/model';
import type { KeyGrid, MeshOffsets } from '../src/core/model';
import { applyPsdSync } from '../src/core/psdSync';
import { projectToRigIr, rigIrToProject } from '../src/core/rigIr';
import { validateProject } from '../src/core/validate';
import { computeSceneMetrics } from '../src/render/capture';

describe('keyformSynth, validation, meshGen, RigIR and psdSync', () => {
  test('reflectKeyform and synthesizeCorners produce exact symmetric & diagonal keyforms', () => {
    const grid2d: KeyGrid<MeshOffsets> = {
      axes: [
        { parameter: 'X', keys: [-1, 0, 1] },
        { parameter: 'Y', keys: [-1, 0, 1] },
      ],
      cells: [
        { coordinate: [1, 1], form: { deltas: [0, 0] } },
        { coordinate: [2, 1], form: { deltas: [10, 0] } },
        { coordinate: [0, 1], form: { deltas: [-8, 0] } },
        { coordinate: [1, 2], form: { deltas: [0, 5] } },
        { coordinate: [1, 0], form: { deltas: [0, -5] } },
      ],
    };
    const mirrored = reflectKeyform(grid2d, { mode: 'symmetricKey', axisIndex: 0, centerX: 0 });
    const cellLeft = copyKeyform(mirrored, [0, 1]);
    expect(cellLeft?.deltas).toEqual([-10, 0]);

    const cornered = synthesizeCorners(grid2d, 1, 1);
    expect(copyKeyform(cornered, [2, 2])?.deltas).toEqual([10, 5]);
    expect(copyKeyform(cornered, [0, 0])?.deltas).toEqual([-8, -5]);

    const interp = interpolateKeyform(cornered, { X: 0.5, Y: 0.5 });
    expect(interp?.deltas[0]).toBeCloseTo(5, 5);
    expect(interp?.deltas[1]).toBeCloseTo(2.5, 5);

    const pasted = pasteKeyform(cornered, [2, 2], { deltas: [99, 99] });
    const reset = resetKeyformToDefault(pasted, [2, 2], [1, 1]);
    expect(copyKeyform(reset, [2, 2])?.deltas).toEqual([0, 0]);
  });

  test('reflectKeyform, synthesizeCorners, copy/paste/reset work inside Immer produce drafts', () => {
    const base = {
      offsets: {
        axes: [
          { parameter: 'X', keys: [-1, 0, 1] },
          { parameter: 'Y', keys: [-1, 0, 1] },
        ],
        cells: [
          { coordinate: [0, 1], form: { deltas: [-4, 0] } },
          { coordinate: [1, 1], form: { deltas: [0, 0] } },
          { coordinate: [2, 1], form: { deltas: [12, 0] } },
          { coordinate: [1, 2], form: { deltas: [0, 6] } },
        ],
      } as KeyGrid<MeshOffsets>,
    };
    const next = produce(base, (draft) => {
      const mirrored = reflectKeyform(draft.offsets, { mode: 'symmetricKey', axisIndex: 0, centerX: 0 });
      const cornered = synthesizeCorners(mirrored, 1, 1);
      const copied = copyKeyform(cornered, [2, 2]);
      expect(copied?.deltas).toEqual([4, 6]);
      draft.offsets = pasteKeyform(cornered, [0, 0], { deltas: [-3, -4] });
    });
    expect(copyKeyform(next.offsets, [0, 1])?.deltas).toEqual([-12, 0]);
    expect(copyKeyform(next.offsets, [0, 0])?.deltas).toEqual([-3, -4]);
    expect(copyKeyform(next.offsets, [2, 2])?.deltas).toEqual([4, 6]);
  });

  test('cubismId enforces ADR-0009 pattern and validateProject detects lint/cycles/compatibility', () => {
    expect(isValidCubismId('ParamAngleX')).toBe(true);
    expect(isValidCubismId('123bad')).toBe(false);
    expect(isValidCubismId('_bad')).toBe(false);
    expect(sanitizeCubismId('123 头发!')).toMatch(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);

    const proj = createEmptyProject();
    proj.authoring.runtime = 'Cubism50';
    proj.parameters.push(
      { id: 'P1', name: 'P1', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null },
      { id: 'P2', name: 'P2', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null },
      { id: 'P3', name: 'P3', min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null },
    );
    proj.deformers.push({
      kind: 'rotation',
      id: 'bad id!',
      name: 'bad',
      parent: 'bad id!',
      part: null,
      baseAngle: 0,
      pivot: {
        axes: [
          { parameter: 'P1', keys: [0, 1] },
          { parameter: 'P2', keys: [0, 1] },
          { parameter: 'P3', keys: [0, 1] },
        ],
        cells: [],
      },
      channels: {},
      opacity: 1,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
      flipX: false,
      flipY: false,
      selectable: true,
      visible: true,
      enabled: true,
      shapes: [],
    });
    proj.meshes.push({
      id: 'MeshA',
      name: 'MeshA',
      parent: null,
      blend: 'OVERLAY',
      alphaBlend: 'ATOP',
      maskedBy: [],
      invertMask: false,
      geometry: { positions: [0, 0, 10, 0, 5, 0], uvs: [0, 0, 1, 0, 0.5, 0], indices: [0, 1, 2] },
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
    });
    proj.annotations.push({ id: 'a1', kind: 'pin', x: 10, y: 10, text: 'fix edge' });

    expect(validateProjectIds(proj).length).toBe(1);
    const report = validateProject(proj);
    expect(report.valid).toBe(false);
    expect(report.issues.some((i) => i.code === 'DEFORMER_CYCLE')).toBe(true);
    expect(report.issues.some((i) => i.code === 'ORTHOGONAL_LINT_OVER_2_PARAMS')).toBe(true);
    expect(report.issues.some((i) => i.code === 'MISSING_PARAM_GROUPS')).toBe(true);
    expect(report.issues.some((i) => i.code === 'MESH_DEGENERATE_TRI')).toBe(true);
    expect(report.lossPreview.length).toBeGreaterThanOrEqual(2);
  });

  test('generateMeshFromAlpha creates valid triangles and UVs for an opaque disc', () => {
    const w = 64;
    const h = 64;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dx = x - 32;
        const dy = y - 32;
        if (dx * dx + dy * dy <= 22 * 22) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 255;
          rgba[idx + 1] = 180;
          rgba[idx + 2] = 120;
          rgba[idx + 3] = 255;
        }
      }
    }
    const geo = generateMeshFromAlpha(rgba, w, h, { offsetX: 100, offsetY: 200 });
    expect(geo.positions.length).toBeGreaterThanOrEqual(12);
    expect(geo.indices.length % 3).toBe(0);
    expect(geo.uvs.length).toBe(geo.positions.length);
    expect(() => generateMeshFromAlpha(new Uint8Array(16 * 16 * 4), 16, 16)).toThrow();
  });

  test('RigIR round-trip preserves flat arrays, pose links, enums and optional advanced blocks', () => {
    const proj = createEmptyProject(1024, 1024);
    proj.deformers.push({
      kind: 'warp',
      id: 'Warp0',
      name: 'Warp0',
      parent: null,
      part: null,
      rows: 1,
      columns: 1,
      bilinear: true,
      lattice: createSingleGrid({ points: [0, 0, 100, 0, 0, 100, 100, 100] }),
      channels: {},
      opacity: 1,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
      selectable: true,
      visible: true,
      enabled: true,
      shapes: [],
      bezierCols: 1,
      bezierRows: 1,
    });
    proj.meshes.push({
      id: 'Mesh0',
      name: 'Mesh0',
      parent: 'Warp0',
      blend: 'COLOR_DODGE',
      alphaBlend: 'CONJOINT',
      maskedBy: [],
      invertMask: false,
      geometry: { positions: [0, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] },
      offsets: createSingleGrid({ deltas: [0, 0, 0, 0, 0, 0] }),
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
      tile: 'tile_0',
      shapes: [],
      userData: 'tag',
    });
    proj.parts.push({
      id: 'PartA',
      name: 'PartA',
      children: [{ kind: 'mesh', id: 'Mesh0' }],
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
      part: 'PartA',
      drawOrder: 500,
      children: [{ kind: 'mesh', id: 'Mesh0' }],
      channels: {},
      composite: createDefaultComposite(),
    });
    proj.advanced.pose = {
      fadeIn: 0.5,
      groups: [[{ part: 'PartA', links: ['PartB'] }]],
    };
    proj.textures.pages.push({ width: 1024, height: 1024, pngFile: 'images/page-0.png' });

    const ir = projectToRigIr(proj);
    expect(ir.format).toBe('psd2live-rig-ir');
    expect(ir.version).toBe(1);
    // 验证 JSON 契约：lattice/offsets 为扁平 number[]
    const warpIr = ir.deformers[0]!;
    if (warpIr.kind === 'warp') {
      expect(Array.isArray(warpIr.lattice?.cells[0]?.form)).toBe(true);
    }
    expect(Array.isArray(ir.meshes[0]?.offsets?.cells[0]?.form)).toBe(true);
    expect(ir.advanced.virtualBones).toBeUndefined();
    expect(ir.advanced.pose?.groups[0]?.[0]).toEqual({ part: 'PartA', links: ['PartB'] });

    const restored = rigIrToProject(ir, { existing: proj });
    expect(restored.meshes[0]?.blend).toBe('COLOR_DODGE');
    expect(restored.meshes[0]?.alphaBlend).toBe('CONJOINT');
    expect(restored.meshes[0]?.offsets?.cells[0]?.form.deltas).toEqual([0, 0, 0, 0, 0, 0]);
    expect(restored.advanced.pose?.groups[0]?.[0]?.links).toEqual(['PartB']);

    const scene = evaluateProject(restored, {});
    const metrics = computeSceneMetrics(scene, scene);
    expect(metrics.triangleCount).toBe(1);
    expect(metrics.flippedTriangles).toBe(0);
  });

  test('applyPsdSync updates asset & tile metadata by lyid without clobbering rig bindings', () => {
    const proj = createEmptyProject(512, 512);
    proj.assets.push({ assetId: 'eye_l', filename: 'old.png', lyid: 42, width: 100, height: 80, left: 10, top: 20 });
    proj.textures.tiles.push({
      id: 'eye_l',
      name: 'old_eye',
      width: 100,
      height: 80,
      placement: null,
      source: null,
      pinned: false,
      replaces: null,
    });
    proj.meshes.push({
      id: 'MeshEye',
      name: 'Eye',
      parent: 'WarpHead',
      blend: 'NORMAL',
      alphaBlend: 'OVER',
      maskedBy: [],
      invertMask: false,
      geometry: { positions: [0, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] },
      offsets: createSingleGrid({ deltas: [1, 2, 3, 4, 5, 6] }),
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
      tile: 'eye_l',
      shapes: [],
      userData: '',
    });

    const synced = applyPsdSync(proj, {
      sourceId: 'char.psd',
      layers: [
        { lyid: 42, name: 'eye_l_v2', assetId: 'eye_l', filename: 'new.png', width: 120, height: 90, left: 12, top: 22 },
        { lyid: 99, name: 'ribbon', assetId: 'ribbon', filename: 'ribbon.png', width: 64, height: 64, left: 0, top: 0 },
      ],
    });
    expect(synced.updatedAssets).toEqual(['eye_l']);
    expect(synced.addedAssets).toEqual(['ribbon']);
    expect(synced.project.textures.tiles[0]?.width).toBe(120);
    expect(synced.project.meshes[0]?.parent).toBe('WarpHead');
    expect(synced.project.meshes[0]?.offsets?.cells[0]?.form.deltas).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

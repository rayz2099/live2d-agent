import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateProject } from "../packages/live2d-editor/src/core/eval";
import { createEmptyProject } from "../packages/live2d-editor/src/core/model";
import { applyPsdSync } from "../packages/live2d-editor/src/core/psdSync";
import { hotRefreshAtlasesInMemory, resolveMeshExplicitLyid } from "../src/live2d-editor/atlas-hot-refresh";
import { repackProjectAtlasesFromPsdDisk } from "../src/live2d-editor/atlas-psd-repack";
import { importFromCmo3OrPsd } from "../src/live2d-editor/native-cubism-compiler";
import { decodePngRgba, encodePngRgba, PsdDocStore, type RgbaBuffer } from "../src/psd-doc";

function solid(w: number, h: number, r: number, g: number, b: number, a = 255): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = a;
  }
  return { width: w, height: h, data };
}

describe("Live2D PSD 同步与 4K 图集无损扩边重排", () => {
  test("importFromCmo3OrPsd 在 mesh.userData 写入 psdLyid:<lyid>，改名后仍可精确匹配", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2d-lyid-"));
    try {
      const srcPng = join(root, "seed.png");
      await Bun.write(srcPng, encodePngRgba(solid(32, 32, 100, 180, 240, 255)));
      const store = new PsdDocStore(root);
      await store.initFromPng(srcPng, "WingL");
      const psdPath = join(root, "source.psd");
      await store.materializePsd(psdPath);

      const imported = await importFromCmo3OrPsd(psdPath, join(root, "out"), { preset: "default" });
      const meshes = (imported.rigIr as { meshes?: Array<{ id: string; name: string; userData?: string }> }).meshes ?? [];
      expect(meshes.length).toBe(1);
      expect(meshes[0]?.userData).toContain("psdLyid:1");

      const proj = createEmptyProject(32, 32);
      expect(
        resolveMeshExplicitLyid({ ...proj.meshes[0]!, id: "ArtMesh99", name: "RenamedWing", userData: "psdLyid:1" } as any, proj),
      ).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("非图集 applyPsdSync 在同一 lyid 换用新 assetId 时同步更新 mesh.textureSource/tile 与 tileArt", () => {
    const proj = createEmptyProject(64, 64);
    proj.assets.push({ assetId: "old_1", filename: "old_1.png", lyid: 1, width: 32, height: 32, left: 0, top: 0 });
    proj.textures.tiles.push({
      id: "old_1",
      name: "Wing",
      width: 32,
      height: 32,
      placement: null,
      source: { source: "rev-0001", layer: "1", stableKey: true },
      pinned: false,
      replaces: null,
    });
    proj.textures.tileArt.push({ tile: "old_1", width: 32, height: 32, pngFile: "old_1.png" });
    proj.meshes.push({
      id: "ArtMesh1",
      name: "Wing",
      parent: null,
      blend: "NORMAL",
      alphaBlend: "OVER",
      maskedBy: [],
      invertMask: false,
      geometry: { positions: [0, 0, 32, 0, 32, 32, 0, 32], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3] },
      offsets: null,
      channels: {},
      drawOrder: 500,
      opacity: 1,
      multiply: { red: 1, green: 1, blue: 1 },
      screen: { red: 0, green: 0, blue: 0 },
      culling: false,
      visible: true,
      selectable: true,
      textureSource: "old_1",
      page: 0,
      tile: "old_1",
      shapes: [],
      userData: "psdLyid:1",
    });

    const synced = applyPsdSync(proj, {
      sourceId: "rev-0002",
      layers: [{ lyid: 1, name: "Wing", assetId: "new_1", filename: "new_1.png", width: 48, height: 32, left: 0, top: 0 }],
    });
    expect(synced.project.assets[0]?.assetId).toBe("new_1");
    expect(synced.project.meshes[0]?.textureSource).toBe("new_1");
    expect(synced.project.meshes[0]?.tile).toBe("new_1");
    expect(synced.project.textures.tiles[0]?.id).toBe("new_1");
    expect(synced.project.textures.tileArt[0]?.tile).toBe("new_1");
  });

  test("hotRefresh 检出扩边裁切与新图层，repackProjectAtlasesFromPsdDisk 无损重排并保留变形器与关键帧", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2d-repack-"));
    try {
      const imagesDir = join(root, "live2d-editor", "images");
      await mkdir(imagesDir, { recursive: true });
      const seedPng = join(root, "seed.png");
      await Bun.write(seedPng, encodePngRgba(solid(32, 32, 100, 150, 250, 255)));

      const psdDoc = new PsdDocStore(root);
      await psdDoc.initFromPng(seedPng, "Wing");
      // 扩展 lyid=1 宽度至 64x32 并新增 lyid=2 图层
      await psdDoc.applyOps(
        [
          { op: "replace_layer_pixels", lyid: 1, pixels: solid(64, 32, 50, 200, 250, 255), left: 0, top: 0 },
          { op: "add_layer", name: "Star", pixels: solid(16, 16, 255, 230, 80, 255), left: 70, top: 8 },
        ],
        "expand-and-add",
      );

      // 构造带已有变形器、参数与动作关键帧的 4K 图集工程（仅含旧 32x32 槽位）
      const pagePath = join(imagesDir, "page-0.png");
      await Bun.write(pagePath, encodePngRgba(solid(128, 128, 0, 0, 0, 0)));
      const proj = createEmptyProject(128, 64);
      proj.textures.uvsAddressPages = true;
      proj.textures.pages = [{ width: 128, height: 128, pngFile: "images/page-0.png" }];
      proj.parameters.push({ id: "ParamWing", name: "翅膀", min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] });
      proj.deformers.push({
        id: "RotWing",
        name: "RotWing",
        kind: "rotation",
        parent: null,
        part: null,
        enabled: true,
        visible: true,
        selectable: true,
        opacity: 1,
        multiply: { red: 1, green: 1, blue: 1 },
        screen: { red: 0, green: 0, blue: 0 },
        baseAngle: 0,
        pivot: { axes: [], cells: [{ coordinate: [], form: { x: 16, y: 16, angle: 0, scale: 1 } }] },
        flipX: false,
        flipY: false,
        channels: {},
        shapes: [],
      });
      proj.clips.push({
        id: "clip1",
        name: "Idle",
        duration: 2,
        fps: 30,
        loop: true,
        curves: [],
        targetCurves: [],
        events: [],
      } as any);
      proj.meshes.push({
        id: "ArtMesh1",
        name: "Wing",
        parent: "RotWing",
        blend: "NORMAL",
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: {
          positions: [0, 0, 32, 0, 32, 32, 0, 32],
          uvs: [4 / 128, 4 / 128, 36 / 128, 4 / 128, 36 / 128, 36 / 128, 4 / 128, 36 / 128],
          indices: [0, 1, 2, 0, 2, 3],
        },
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
        userData: "psdLyid:1",
      });
      proj.textures.bindings = { ArtMesh1: 0 };

      // 1) 内存热刷应检出 clippedMeshes（扩展出去的 32x32 像素）和 unmatchedPsdLyids ([2])
      const oldPage = decodePngRgba(await Bun.file(pagePath).bytes());
      const mem = hotRefreshAtlasesInMemory(proj, [oldPage], [
        { lyid: 1, name: "Wing", left: 0, top: 0, rgba: solid(64, 32, 50, 200, 250, 255) },
        { lyid: 2, name: "Star", left: 70, top: 8, rgba: solid(16, 16, 255, 230, 80, 255) },
      ]);
      expect(mem.clippedMeshes.length).toBe(1);
      expect(mem.clippedMeshes[0]?.clippedPixels).toBeGreaterThan(900);
      expect(mem.unmatchedPsdLyids).toEqual([2]);

      // 2) 无损重排保留全部变形器/参数/动作，同时追加新 ArtMesh_2 且 UV 重映射无裁切
      const repacked = await repackProjectAtlasesFromPsdDisk(proj, {}, imagesDir, psdDoc, {
        createMeshesForNew: true,
      });
      expect(repacked.expandedMeshes.length).toBe(1);
      expect(repacked.expandedMeshes[0]?.geometryRegenerated).toBe(true); // 未绑 offsets/shapes 时允许重铺并转父局部空间
      expect(repacked.addedMeshes).toEqual(["ArtMesh_2"]);
      expect(repacked.project.deformers.length).toBe(1);
      expect(repacked.project.parameters.some((p) => p.id === "ParamWing")).toBe(true);
      expect(repacked.project.clips.length).toBe(1);
      const starMesh = repacked.project.meshes.find((m) => m.id === "ArtMesh_2");
      expect(starMesh?.userData).toContain("psdLyid:2");
      const newPage0 = decodePngRgba(await Bun.file(join(imagesDir, "page-0.png")).bytes());
      expect(newPage0.width).toBeGreaterThanOrEqual(256);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Warp 父级下的扩边网格重建后顶点位于 [0,1] 局部域，求值世界坐标精准匹配新 PSD 包围盒", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2d-warp-repack-"));
    try {
      const imagesDir = join(root, "live2d-editor", "images");
      await mkdir(imagesDir, { recursive: true });
      const seedPng = join(root, "seed.png");
      await Bun.write(seedPng, encodePngRgba(solid(32, 32, 100, 150, 250, 255)));

      const psdDoc = new PsdDocStore(root);
      await psdDoc.initFromPng(seedPng, "Wing");
      await psdDoc.applyOps(
        [{ op: "replace_layer_pixels", lyid: 1, pixels: solid(80, 40, 200, 220, 255, 255), left: 20, top: 30 }],
        "expand-wing",
      );

      const pagePath = join(imagesDir, "page-0.png");
      await Bun.write(pagePath, encodePngRgba(solid(128, 128, 0, 0, 0, 0)));
      const proj = createEmptyProject(200, 200);
      proj.textures.uvsAddressPages = true;
      proj.textures.pages = [{ width: 128, height: 128, pngFile: "images/page-0.png" }];
      proj.deformers.push({
        id: "WarpRoot",
        name: "WarpRoot",
        kind: "warp",
        parent: null,
        part: null,
        enabled: true,
        visible: true,
        selectable: true,
        opacity: 1,
        multiply: { red: 1, green: 1, blue: 1 },
        screen: { red: 0, green: 0, blue: 0 },
        rows: 1,
        columns: 1,
        bilinear: true,
        lattice: { axes: [], cells: [{ coordinate: [], form: { points: [0, 0, 200, 0, 0, 200, 200, 200] } }] },
        channels: {},
        shapes: [],
      });
      proj.meshes.push({
        id: "ArtMesh1",
        name: "Wing",
        parent: "WarpRoot",
        blend: "NORMAL",
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: {
          positions: [0.1, 0.1, 0.25, 0.1, 0.25, 0.25, 0.1, 0.25],
          uvs: [0, 0, 0.25, 0, 0.25, 0.25, 0, 0.25],
          indices: [0, 1, 2, 0, 2, 3],
        },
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
        shapes: [
          {
            parameter: "ParamWing",
            keys: [-1, 0, 1],
            neutralIndex: 1,
            shapes: [
              { deltas: [0, 0, 0, 0, 0, 0, 0, 0], drawOrder: 500, opacity: 1, multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 } },
              { deltas: [0, 0, 0, 0, 0, 0, 0, 0], drawOrder: 500, opacity: 1, multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 } },
              { deltas: [0, 0, 0, 0, 0, 0, 0, 0], drawOrder: 500, opacity: 1, multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 } },
            ],
            limits: [],
          },
        ] as any,
        userData: "psdLyid:1",
      });
      proj.textures.bindings = { ArtMesh1: 0 };

      const repacked = await repackProjectAtlasesFromPsdDisk(proj, {}, imagesDir, psdDoc, {
        remeshMeshIds: ["ArtMesh1"],
      });
      expect(repacked.expandedMeshes[0]?.geometryRegenerated).toBe(true);
      expect(repacked.expandedMeshes[0]?.needsShapeRebuild).toBe(true);
      const wing = repacked.project.meshes.find((m) => m.id === "ArtMesh1")!;
      expect(wing.shapes.length).toBe(0);
      for (const v of wing.geometry!.positions) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
      const scene = evaluateProject(repacked.project, {});
      const wPos = scene.meshes["ArtMesh1"]!.positions;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i + 1 < wPos.length; i += 2) {
        x0 = Math.min(x0, wPos[i]!);
        x1 = Math.max(x1, wPos[i]!);
        y0 = Math.min(y0, wPos[i + 1]!);
        y1 = Math.max(y1, wPos[i + 1]!);
      }
      expect(x0).toBeLessThanOrEqual(24);
      expect(x1).toBeGreaterThanOrEqual(96);
      expect(y0).toBeLessThanOrEqual(34);
      expect(y1).toBeGreaterThanOrEqual(66);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

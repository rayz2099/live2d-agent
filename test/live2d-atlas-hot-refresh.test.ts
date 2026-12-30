import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEmptyProject } from "../packages/live2d-editor/src/core/model";
import {
  hotRefreshAtlasesInMemory,
  hotRefreshProjectAtlasesOnDisk,
  type HotRefreshPsdLayer,
} from "../src/live2d-editor/atlas-hot-refresh";
import { decodePngRgba, encodePngRgba, PsdDocStore, type RgbaBuffer } from "../src/psd-doc";

function solidRgba(w: number, h: number, r: number, g: number, b: number, a = 255): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return { width: w, height: h, data };
}

function pixelAt(buf: RgbaBuffer, x: number, y: number): [number, number, number, number] {
  const o = (y * buf.width + x) * 4;
  return [buf.data[o]!, buf.data[o + 1]!, buf.data[o + 2]!, buf.data[o + 3]!];
}

describe("UV 保持型 4K 图集无损热刷", () => {
  test("标准 / 90° 旋转 / 缩放槽位精确回写，擦除越界归零，相邻槽位零污染，非线性 UV 显式跳过", () => {
    const proj = createEmptyProject(200, 200);
    proj.textures.uvsAddressPages = true;
    proj.textures.pages = [{ width: 128, height: 128, pngFile: "images/ml-page-0.png" }];
    proj.meshes = [
      // 1) 标准 1:1 槽位：world [10,10..30,30] -> atlas [4,4..24,24]
      {
        id: "ArtMesh1",
        name: "Body",
        parent: null,
        blend: "NORMAL",
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: {
          positions: [10, 10, 30, 10, 30, 30, 10, 30],
          uvs: [4 / 128, 4 / 128, 24 / 128, 4 / 128, 24 / 128, 24 / 128, 4 / 128, 24 / 128],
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
        userData: "",
      },
      // 2) 90° 顺时针旋转槽位：world [50,10..70,20] (20x10) -> atlas [40,4..50,24] (10x20)
      {
        id: "ArtMesh2",
        name: "Wing",
        parent: null,
        blend: "NORMAL",
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: {
          positions: [50, 10, 70, 10, 70, 20, 50, 20],
          uvs: [50 / 128, 4 / 128, 50 / 128, 24 / 128, 40 / 128, 24 / 128, 40 / 128, 4 / 128],
          indices: [0, 1, 2, 0, 2, 3],
        },
        offsets: null,
        channels: {},
        drawOrder: 400,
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
        userData: "",
      },
      // 3) 缩放槽位（0.5x）：world [10,60..50,100] (40x40) -> atlas [80,4..100,24] (20x20)
      {
        id: "ArtMesh3",
        name: "Ribbon",
        parent: null,
        blend: "NORMAL",
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: {
          positions: [10, 60, 50, 60, 50, 100, 10, 100],
          uvs: [80 / 128, 4 / 128, 100 / 128, 4 / 128, 100 / 128, 24 / 128, 80 / 128, 24 / 128],
          indices: [0, 1, 2, 0, 2, 3],
        },
        offsets: null,
        channels: {},
        drawOrder: 300,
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
        userData: "",
      },
      // 4) 非线性畸变网格：应显式跳过不破坏原像素
      {
        id: "ArtMesh4",
        name: "Warped",
        parent: null,
        blend: "NORMAL",
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: {
          positions: [0, 0, 20, 0, 20, 20, 0, 20],
          uvs: [10 / 128, 60 / 128, 30 / 128, 60 / 128, 42 / 128, 92 / 128, 10 / 128, 80 / 128],
          indices: [0, 1, 2, 0, 2, 3],
        },
        offsets: null,
        channels: {},
        drawOrder: 200,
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
        userData: "",
      },
    ];
    proj.textures.bindings = { ArtMesh1: 0, ArtMesh2: 0, ArtMesh3: 0, ArtMesh4: 0 };

    // 预填充旧污点像素到 Body 槽位与相邻保护区
    const oldPage = solidRgba(128, 128, 255, 0, 255, 255);
    const bodyLayer: HotRefreshPsdLayer = {
      lyid: 1,
      name: "Body",
      left: 12, // 擦除了左 2px 污点，bbox 收缩
      top: 10,
      rgba: solidRgba(18, 20, 20, 120, 200, 255),
    };
    const wingData = new Uint8ClampedArray(20 * 10 * 4);
    for (let y = 0; y < 10; y++) {
      for (let x = 0; x < 20; x++) {
        const o = (y * 20 + x) * 4;
        wingData[o] = x * 10;
        wingData[o + 1] = y * 20;
        wingData[o + 2] = 90;
        wingData[o + 3] = 255;
      }
    }
    const wingLayer: HotRefreshPsdLayer = {
      lyid: 2,
      name: "Wing",
      left: 50,
      top: 10,
      rgba: { width: 20, height: 10, data: wingData },
    };
    const ribbonLayer: HotRefreshPsdLayer = {
      lyid: 3,
      name: "Ribbon",
      left: 10,
      top: 60,
      rgba: solidRgba(40, 40, 90, 220, 140, 255),
    };
    const warpedLayer: HotRefreshPsdLayer = {
      lyid: 4,
      name: "Warped",
      left: 0,
      top: 0,
      rgba: solidRgba(20, 20, 0, 255, 0, 255),
    };

    const res = hotRefreshAtlasesInMemory(proj, [oldPage], [bodyLayer, wingLayer, ribbonLayer, warpedLayer]);
    expect(res.updatedPageIndices).toEqual([0]);
    expect(res.skippedMeshes.map((s) => s.meshId)).toEqual(["ArtMesh4"]);
    expect(res.matchedMeshes.find((m) => m.meshId === "ArtMesh1")?.exactCopy).toBe(true);
    expect(res.matchedMeshes.find((m) => m.meshId === "ArtMesh2")?.exactCopy).toBe(true);
    expect(res.matchedMeshes.find((m) => m.meshId === "ArtMesh3")?.exactCopy).toBe(false);

    // Body 内部已更新为新颜色，原 left=10..11（对应 atlas x=4..5）已清零透明
    expect(pixelAt(res.pages[0]!, 10, 10)).toEqual([20, 120, 200, 255]);
    expect(pixelAt(res.pages[0]!, 4, 10)).toEqual([0, 0, 0, 0]);
    // Wing 90° 旋转槽位四角边界精确对齐，0px 偏移
    expect(pixelAt(res.pages[0]!, 40, 4)).toEqual([0, 180, 90, 255]);
    expect(pixelAt(res.pages[0]!, 49, 23)).toEqual([190, 0, 90, 255]);
    // Ribbon 缩放槽位已更新
    expect(pixelAt(res.pages[0]!, 90, 14)).toEqual([90, 220, 140, 255]);
    // 未触碰区域与 Warped 槽位保持原像素
    expect(pixelAt(res.pages[0]!, 120, 120)).toEqual([255, 0, 255, 255]);
    expect(pixelAt(res.pages[0]!, 15, 70)).toEqual([255, 0, 255, 255]);
  });

  test("hotRefreshProjectAtlasesOnDisk 原位更新 ml-page-0.png 并补齐规范 assetMap，零改动 meshes/clips", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2d-hot-refresh-"));
    try {
      const imagesDir = join(root, "live2d-editor", "images");
      await mkdir(imagesDir, { recursive: true });
      const origPng = encodePngRgba(solidRgba(64, 64, 10, 200, 150, 255));
      const origPath = join(root, "orig.png");
      await Bun.write(origPath, origPng);
      const psdDoc = new PsdDocStore(root);
      await psdDoc.initFromPng(origPath, "TestBody");

      const pagePath = join(imagesDir, "ml-page-0.png");
      await Bun.write(pagePath, encodePngRgba(solidRgba(64, 64, 255, 0, 0, 255)));

      const proj = createEmptyProject(64, 64);
      proj.textures.uvsAddressPages = true;
      proj.textures.pages = [{ width: 64, height: 64, pngFile: "images/ml-page-0.png" }];
      proj.meshes = [
        {
          id: "ArtMesh1",
          name: "TestBody",
          parent: null,
          blend: "NORMAL",
          alphaBlend: "OVER",
          maskedBy: [],
          invertMask: false,
          geometry: {
            positions: [0, 0, 64, 0, 64, 64, 0, 64],
            uvs: [0, 0, 1, 0, 1, 1, 0, 1],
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
          userData: "",
        },
      ];
      proj.textures.bindings = { ArtMesh1: 0 };

      const res = await hotRefreshProjectAtlasesOnDisk(proj, {}, imagesDir, psdDoc);
      expect(res.updatedPageIndices).toEqual([0]);
      expect(res.assetMapEntries["page-0"]?.filename).toBe("ml-page-0.png");
      const reloaded = decodePngRgba(await Bun.file(pagePath).bytes());
      expect(pixelAt(reloaded, 32, 32)).toEqual([10, 200, 150, 255]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("边界顶点钳制 5px 时仍通过内点拟合恢复精确 1:1 exactCopy 并报告 clampedVertices", () => {
    const proj = createEmptyProject(512, 512);
    proj.textures.uvsAddressPages = true;
    proj.textures.pages = [{ width: 256, height: 256, pngFile: "images/ml-page-0.png" }];
    // 5x4 = 20 顶点网格：内点严格满足 u = x + 10, v = y + 20；底部 2 个外缘顶点人为钳制 5px
    const positions: number[] = [];
    const uvs: number[] = [];
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 5; c++) {
        const x = 10 + c * 25;
        const y = 10 + r * 30;
        const clampV = r === 3 && (c === 1 || c === 3) ? -5 : 0;
        positions.push(x, y);
        uvs.push((x + 10) / 256, (y + 20 + clampV) / 256);
      }
    }
    proj.meshes = [
      {
        id: "ArtMesh1",
        name: "ClampedBody",
        parent: null,
        blend: "NORMAL",
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: { positions, uvs, indices: [0, 1, 5] },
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
        userData: "",
      },
    ];
    proj.textures.bindings = { ArtMesh1: 0 };

    const oldPage = solidRgba(256, 256, 255, 0, 0, 255);
    const layer: HotRefreshPsdLayer = {
      lyid: 1,
      name: "ClampedBody",
      left: 10,
      top: 10,
      rgba: solidRgba(100, 90, 20, 180, 120, 255),
    };
    const res = hotRefreshAtlasesInMemory(proj, [oldPage], [layer]);
    expect(res.skippedMeshes).toEqual([]);
    expect(res.matchedMeshes.length).toBe(1);
    expect(res.matchedMeshes[0]?.exactCopy).toBe(true);
    expect(res.matchedMeshes[0]?.maxResidualPx).toBe(0);
    expect(res.matchedMeshes[0]?.clampedVertices).toBe(2);
    expect(pixelAt(res.pages[0]!, 30, 40)).toEqual([20, 180, 120, 255]);
  });
});

import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { initializeCanvas, readPsd, writePsdBuffer, type Layer, type Psd } from "ag-psd";
import {
  BlobStore,
  closePsdDocWorker,
  compositeDocument,
  decodePngRgba,
  encodePngRgba,
  PsdDocError,
  PsdDocStore,
  trimAlphaBounds,
  type PsdDocGroupNode,
  type PsdDocLayerNode,
  type PsdDocManifest,
  type RgbaBuffer,
} from "../src/psd-doc";

initializeCanvas((w, h) => createCanvas(w, h) as unknown as HTMLCanvasElement);

afterAll(closePsdDocWorker);

/** 构造纯色直通 Alpha RGBA 缓冲，供合成、拆分与往返测试复用。 */
function makeSolidRgba(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a: number,
): RgbaBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return { width, height, data };
}

/** 在透明画布的矩形区域内填充指定直通颜色，构造带留白或多连通块素材。 */
function paintRect(
  rgba: RgbaBuffer,
  x0: number,
  y0: number,
  w: number,
  h: number,
  color: [number, number, number, number],
): void {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const idx = (y * rgba.width + x) * 4;
      rgba.data[idx] = color[0];
      rgba.data[idx + 1] = color[1];
      rgba.data[idx + 2] = color[2];
      rgba.data[idx + 3] = color[3];
    }
  }
}

/** 读取指定像素四通道元组，简化像素断言。 */
function pixelAt(rgba: RgbaBuffer, x: number, y: number): [number, number, number, number] {
  const idx = (y * rgba.width + x) * 4;
  return [
    rgba.data[idx]!,
    rgba.data[idx + 1]!,
    rgba.data[idx + 2]!,
    rgba.data[idx + 3]!,
  ];
}

/** 在独立临时目录中执行用例并确保退出清理，避免测试残留污染磁盘。 */
async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "l2a-psd-doc-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 生成覆盖嵌套组、剪贴蒙版、混合模式、隐藏层与低 Alpha 像素的多层 PSD 夹具。 */
function buildRichFixturePsd(withIds: boolean): Buffer {
  const layerA = makeSolidRgba(6, 6, 201, 103, 51, 5);
  const layerB = makeSolidRgba(6, 6, 200, 100, 50, 255);
  const layerClip = makeSolidRgba(16, 16, 100, 200, 255, 255);
  const layerHidden = makeSolidRgba(4, 4, 250, 20, 20, 255);
  const layerDelete = makeSolidRgba(4, 4, 20, 20, 250, 255);

  const nodeA: Layer = {
    name: "low_alpha_base",
    left: 1,
    top: 1,
    right: 7,
    bottom: 7,
    blendMode: "normal",
    opacity: 1,
    imageData: layerA,
    ...(withIds ? { id: 101 } : {}),
  };

  const nodeB: Layer = {
    name: "hair_base",
    left: 8,
    top: 2,
    right: 14,
    bottom: 8,
    blendMode: "normal",
    opacity: 1,
    imageData: layerB,
    ...(withIds ? { id: 102 } : {}),
  };

  const nodeClip: Layer = {
    name: "hair_shadow",
    left: 0,
    top: 0,
    right: 16,
    bottom: 16,
    blendMode: "multiply",
    opacity: 128 / 255,
    clipping: true,
    imageData: layerClip,
    ...(withIds ? { id: 103 } : {}),
  };

  const nodeHidden: Layer = {
    name: "expr_wink",
    left: 2,
    top: 10,
    right: 6,
    bottom: 14,
    hidden: true,
    blendMode: "screen",
    opacity: 1,
    imageData: layerHidden,
    ...(withIds ? { id: 104 } : {}),
  };

  const nodeDelete: Layer = {
    name: "draft_scrap",
    left: 10,
    top: 10,
    right: 14,
    bottom: 14,
    blendMode: "linear dodge",
    opacity: 1,
    imageData: layerDelete,
    ...(withIds ? { id: 105 } : {}),
  };

  const hairGroup: Layer = {
    name: "HairGroup",
    blendMode: "pass through",
    opacity: 1,
    opened: true,
    children: [nodeB, nodeClip],
    ...(withIds ? { id: 201 } : {}),
  };

  const fxGroup: Layer = {
    name: "FxGroup",
    blendMode: "normal",
    opacity: 204 / 255,
    opened: true,
    children: [nodeHidden, nodeDelete],
  };

  const psd: Psd = {
    width: 16,
    height: 16,
    bitsPerChannel: 8,
    colorMode: 3,
    children: [nodeA, hairGroup, fxGroup],
    imageData: makeSolidRgba(16, 16, 12, 34, 56, 255),
  };
  return writePsdBuffer(psd, { noBackground: true });
}

test("png-codec 与 BlobStore 保持直通 Alpha 无损往返且无预乘漂移", async () => {
  await withTempDir(async (dir) => {
    const src: RgbaBuffer = {
      width: 4,
      height: 2,
      data: new Uint8ClampedArray([
        201, 103, 51, 5,
        255, 0, 128, 1,
        12, 34, 56, 255,
        0, 0, 0, 0,
        99, 177, 233, 2,
        10, 20, 30, 127,
        250, 240, 230, 254,
        0, 0, 0, 0,
      ]),
    };

    const pngBytes = encodePngRgba(src);
    const decoded = decodePngRgba(pngBytes);
    expect(decoded.width).toBe(4);
    expect(decoded.height).toBe(2);
    expect(Array.from(decoded.data)).toEqual(Array.from(src.data));

    // 破坏 CRC 后必须显式报错，禁止静默降级
    const corrupted = new Uint8Array(pngBytes);
    corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1]! + 1) & 0xff;
    expect(() => decodePngRgba(corrupted)).toThrow(PsdDocError);

    // 紧致裁切测试与全透明空标记
    const padded = makeSolidRgba(8, 8, 0, 0, 0, 0);
    paintRect(padded, 2, 3, 3, 2, [201, 103, 51, 5]);
    const trimmed = trimAlphaBounds(padded, 10, 20);
    expect(trimmed).not.toBeNull();
    expect(trimmed!.left).toBe(12);
    expect(trimmed!.top).toBe(23);
    expect(trimmed!.width).toBe(3);
    expect(trimmed!.height).toBe(2);
    expect(pixelAt(trimmed!.rgba, 0, 0)).toEqual([201, 103, 51, 5]);

    const empty = makeSolidRgba(4, 4, 0, 0, 0, 0);
    expect(trimAlphaBounds(empty, 0, 0)).toBeNull();

    // BlobStore 幂等写入与非法哈希拦截
    const store = new BlobStore(join(dir, "blobs"));
    const first = await store.putRgba(trimmed!.rgba);
    const second = await store.putRgba(trimmed!.rgba);
    expect(first.blobHash).toBe(second.blobHash);
    expect(await store.has(first.blobHash)).toBe(true);
    const loaded = await store.getRgba(first.blobHash);
    expect(Array.from(loaded.data)).toEqual(Array.from(trimmed!.rgba.data));
    await expect(store.getRgba("../escape")).rejects.toThrow(PsdDocError);
  });
});

test("initFromPng 与 initFromPsd 初始化、缺失 lyid 自动补全及非法 PSD 头严格拒绝", async () => {
  await withTempDir(async (dir) => {
    // 1. 从带留白 PNG 初始化
    const padded = makeSolidRgba(20, 16, 0, 0, 0, 0);
    paintRect(padded, 4, 3, 6, 5, [120, 80, 40, 255]);
    const pngPath = join(dir, "hero.png");
    const pngBytes = encodePngRgba(padded);
    await Bun.write(pngPath, pngBytes);

    const pngStore = new PsdDocStore(join(dir, "s-png"));
    expect(await pngStore.exists()).toBe(false);
    const rev1 = await pngStore.initFromPng(pngPath, "character_base");
    expect(await pngStore.exists()).toBe(true);
    expect(rev1.revId).toBe("rev-0001");
    expect(rev1.parentRevId).toBeNull();
    expect(rev1.manifest.canvas).toEqual({ width: 20, height: 16 });
    expect(rev1.manifest.nodes).toHaveLength(1);

    const baseLayer = rev1.manifest.nodes[0] as PsdDocLayerNode;
    expect(baseLayer.kind).toBe("layer");
    expect(baseLayer.lyid).toBe(1);
    expect(baseLayer.name).toBe("character_base");
    expect(baseLayer.left).toBe(4);
    expect(baseLayer.top).toBe(3);
    expect(baseLayer.width).toBe(6);
    expect(baseLayer.height).toBe(5);
    expect(baseLayer.variantRole).toBe("base");

    // 2. 从缺失 lyid 的多层 PSD 初始化：图层和分组均须获得唯一正整数 lyid
    const noIdPsdPath = join(dir, "no-id.psd");
    const noIdBuf = buildRichFixturePsd(false);
    await Bun.write(noIdPsdPath, noIdBuf);

    const psdStore = new PsdDocStore(join(dir, "s-psd"));
    const psdRev = await psdStore.initFromPsd(noIdPsdPath);
    const seenIds = new Set<number>();
    const collectIds = (nodes: PsdDocManifest["nodes"]): void => {
      for (const n of nodes) {
        expect(Number.isInteger(n.lyid)).toBe(true);
        expect(n.lyid).toBeGreaterThan(0);
        expect(seenIds.has(n.lyid)).toBe(false);
        seenIds.add(n.lyid);
        if (n.kind === "group") collectIds(n.children);
      }
    };
    collectIds(psdRev.manifest.nodes);
    // 5 叶子 + 2 分组 = 7 个唯一 lyid
    expect(seenIds.size).toBe(7);
    const maxId = Math.max(...seenIds);
    expect(psdRev.manifest.nextLyid).toBeGreaterThan(maxId);

    // 3. 显式拒绝 PSB / CMYK / Lab / 32-bit PSD，禁止静默降级
    const rejectCases: Array<{ label: string; mutate: (buf: Buffer) => void; expectMsg: string }> = [
      { label: "psb", mutate: (b) => b.writeUInt16BE(2, 4), expectMsg: "PSB" },
      { label: "cmyk", mutate: (b) => b.writeUInt16BE(4, 24), expectMsg: "CMYK" },
      { label: "lab", mutate: (b) => b.writeUInt16BE(9, 24), expectMsg: "Lab" },
      { label: "32bit", mutate: (b) => b.writeUInt16BE(32, 22), expectMsg: "32-bit" },
    ];
    for (const tc of rejectCases) {
      const badBuf = Buffer.from(noIdBuf);
      tc.mutate(badBuf);
      const badPath = join(dir, `bad-${tc.label}.psd`);
      await Bun.write(badPath, badBuf);
      const badStore = new PsdDocStore(join(dir, `s-${tc.label}`));
      await expect(badStore.initFromPsd(badPath)).rejects.toThrow(tc.expectMsg);
      expect(await badStore.exists()).toBe(false);
    }
  });
});

test("覆盖全部编辑算子：split_connected、split_polygon(含出血)、flatten_group、merge_layers、flip、move 环路拒绝", async () => {
  await withTempDir(async (dir) => {
    const canvasImg = makeSolidRgba(24, 20, 0, 0, 0, 0);
    // 3 个独立连通块 + 1 个 2px 噪点
    paintRect(canvasImg, 1, 1, 4, 4, [255, 0, 0, 255]);
    paintRect(canvasImg, 8, 2, 3, 3, [0, 255, 0, 255]);
    paintRect(canvasImg, 14, 1, 2, 2, [0, 0, 255, 255]);
    paintRect(canvasImg, 20, 15, 2, 1, [255, 255, 0, 255]);

    const initPng = join(dir, "parts.png");
    await Bun.write(initPng, encodePngRgba(canvasImg));

    const store = new PsdDocStore(join(dir, "s-ops"));
    const rev1 = await store.initFromPng(initPng, "raw_sheet");
    const rootLayerLyid = rev1.manifest.nodes[0]!.lyid;

    // 1. split_connected（minPixels=4 过滤 2px 噪点，按像素面积降序生成 3 个同级子层并包入新组）
    const rev2 = await store.applyOps(
      [{ op: "split_connected", lyid: rootLayerLyid, minPixels: 4, groupName: "PartsGroup" }],
      "split connected parts",
    );
    expect(rev2.manifest.nodes).toHaveLength(1);
    const partsGroup = rev2.manifest.nodes[0] as PsdDocGroupNode;
    expect(partsGroup.kind).toBe("group");
    expect(partsGroup.name).toBe("PartsGroup");
    expect(partsGroup.children).toHaveLength(3);
    const part1 = partsGroup.children[0] as PsdDocLayerNode;
    const part2 = partsGroup.children[1] as PsdDocLayerNode;
    const part3 = partsGroup.children[2] as PsdDocLayerNode;
    expect([part1.width, part1.height]).toEqual([4, 4]);
    expect([part2.width, part2.height]).toEqual([3, 3]);
    expect([part3.width, part3.height]).toEqual([2, 2]);

    // 2. add_layer (PNG 载荷) + split_polygon (带 overlapPx=2 接缝出血)
    const squareRgba = makeSolidRgba(12, 8, 180, 90, 45, 255);
    const squarePng = encodePngRgba(squareRgba);
    const rev3 = await store.applyOps(
      [
        {
          op: "add_layer",
          pixels: squarePng,
          left: 4,
          top: 10,
          name: "arm_whole",
          tags: ["limb"],
          variantRole: "base",
        },
      ],
      "add arm layer",
    );
    const armLayer = rev3.manifest.nodes[1] as PsdDocLayerNode;
    expect(armLayer.name).toBe("arm_whole");

    // 多边形切出右半部分 x in [10, 16]，overlapPx=2 应使 part 向左出血至 x=8、remainder 向右出血至 x=12
    const poly: Array<[number, number]> = [
      [10, 10],
      [16, 10],
      [16, 18],
      [10, 18],
    ];
    const rev4 = await store.applyOps(
      [
        {
          op: "split_polygon",
          lyid: armLayer.lyid,
          polygon: poly,
          partName: "forearm",
          remainderName: "upper_arm",
          overlapPx: 2,
        },
      ],
      "split arm with overlap",
    );
    expect(rev4.manifest.nodes).toHaveLength(3);
    const upperArm = rev4.manifest.nodes[1] as PsdDocLayerNode;
    const forearm = rev4.manifest.nodes[2] as PsdDocLayerNode;
    expect(upperArm.name).toBe("upper_arm");
    expect(forearm.name).toBe("forearm");
    expect(upperArm.left).toBe(4);
    expect(upperArm.left + upperArm.width).toBe(12);
    expect(forearm.left).toBe(8);
    expect(forearm.left + forearm.width).toBe(16);

    // 3. create_group + add_layer(clipping + multiply) + flatten_group
    const rev5 = await store.applyOps(
      [{ op: "create_group", name: "ClipBakeGroup", blendMode: "pass through" }],
      "create bake group",
    );
    const bakeGroup = rev5.manifest.nodes[3] as PsdDocGroupNode;
    const clipBaseRgba = makeSolidRgba(6, 6, 200, 100, 50, 255);
    const clipTopRgba = makeSolidRgba(24, 20, 100, 200, 255, 255);
    const rev6 = await store.applyOps(
      [
        {
          op: "add_layer",
          pixels: clipBaseRgba,
          left: 2,
          top: 2,
          name: "clip_base",
          parentGroupLyid: bakeGroup.lyid,
        },
        {
          op: "add_layer",
          pixels: clipTopRgba,
          left: 0,
          top: 0,
          name: "clip_mul",
          parentGroupLyid: bakeGroup.lyid,
          blendMode: "multiply",
          opacity: 0.5,
          clipping: true,
        },
      ],
      "populate clip group",
    );
    const compBeforeFlat = await store.renderComposite(rev6.revId);

    const rev7 = await store.applyOps(
      [{ op: "flatten_group", groupLyid: bakeGroup.lyid, name: "ClipBaked" }],
      "flatten clip group",
    );
    const bakedLayer = rev7.manifest.nodes[3] as PsdDocLayerNode;
    expect(bakedLayer.kind).toBe("layer");
    expect(bakedLayer.name).toBe("ClipBaked");
    expect(bakedLayer.blendMode).toBe("normal");
    expect(bakedLayer.opacity).toBe(1);
    expect(bakedLayer.clipping).toBe(false);
    // 剪贴层超出 clip_base 的像素必须被裁切干净
    expect([bakedLayer.left, bakedLayer.top, bakedLayer.width, bakedLayer.height]).toEqual([2, 2, 6, 6]);
    const bakedRgba = await store.loadLayerRgba(bakedLayer.lyid);
    // multiply(200,100)=78.43 -> 0.5*200 + 0.5*78.43 = 139; G: 0.5*100+0.5*78.43=89; B: 50
    expect(pixelAt(bakedRgba, 0, 0)).toEqual([139, 89, 50, 255]);

    const compAfterFlat = await store.renderComposite(rev7.revId);
    expect(Array.from(compAfterFlat.data)).toEqual(Array.from(compBeforeFlat.data));

    // 4. duplicate_layer + replace_layer_pixels + set_layer_props + rename_node
    const rev8 = await store.applyOps(
      [{ op: "duplicate_layer", lyid: bakedLayer.lyid, newName: "ClipBakedCopy" }],
      "duplicate baked layer",
    );
    const dupLayer = rev8.manifest.nodes[4] as PsdDocLayerNode;
    expect(dupLayer.blobHash).toBe(bakedLayer.blobHash);
    expect(dupLayer.lyid).not.toBe(bakedLayer.lyid);

    const greenPatch = makeSolidRgba(4, 4, 20, 220, 40, 255);
    const rev9 = await store.applyOps(
      [
        { op: "replace_layer_pixels", lyid: dupLayer.lyid, pixels: greenPatch, left: 10, top: 2 },
        {
          op: "set_layer_props",
          lyid: dupLayer.lyid,
          opacity: 0.5,
          blendMode: "screen",
          tags: ["fx"],
          variantRole: "prop",
        },
        { op: "rename_node", lyid: dupLayer.lyid, name: "GlowProp" },
      ],
      "edit duplicate layer",
    );
    const glowProp = rev9.manifest.nodes[4] as PsdDocLayerNode;
    expect(glowProp.lyid).toBe(dupLayer.lyid);
    expect(glowProp.name).toBe("GlowProp");
    expect(glowProp.opacity).toBe(0.5);
    expect(glowProp.blendMode).toBe("screen");
    expect(glowProp.tags).toEqual(["fx"]);
    expect(glowProp.variantRole).toBe("prop");
    expect([glowProp.left, glowProp.top, glowProp.width, glowProp.height]).toEqual([10, 2, 4, 4]);

    // 5. merge_layers 合并 upper_arm 与 forearm 为单一正常层
    const rev10 = await store.applyOps(
      [{ op: "merge_layers", lyids: [upperArm.lyid, forearm.lyid], name: "MergedArm" }],
      "merge arm parts",
    );
    const mergedArm = rev10.manifest.nodes[1] as PsdDocLayerNode;
    expect(mergedArm.name).toBe("MergedArm");
    expect([mergedArm.left, mergedArm.top, mergedArm.width, mergedArm.height]).toEqual([4, 10, 12, 8]);

    // 6. move_nodes 重排 + 环路拒绝 + delete_nodes(keepChildren)
    const rev11 = await store.applyOps(
      [{ op: "create_group", name: "ChildGroup", parentGroupLyid: partsGroup.lyid }],
      "create nested group",
    );
    const updatedPartsGrp = rev11.manifest.nodes[0] as PsdDocGroupNode;
    const childGrp = updatedPartsGrp.children[3] as PsdDocGroupNode;

    // 禁止移动到自身或后代分组
    await expect(
      store.applyOps(
        [{ op: "move_nodes", lyids: [partsGroup.lyid], targetGroupLyid: partsGroup.lyid }],
        "self cycle",
      ),
    ).rejects.toThrow(PsdDocError);
    await expect(
      store.applyOps(
        [{ op: "move_nodes", lyids: [partsGroup.lyid], targetGroupLyid: childGrp.lyid }],
        "descendant cycle",
      ),
    ).rejects.toThrow(PsdDocError);

    // 合法移动后拆组保留子层
    await store.applyOps(
      [{ op: "move_nodes", lyids: [mergedArm.lyid], targetGroupLyid: childGrp.lyid, index: 0 }],
      "move arm into child group",
    );
    const rev12 = await store.applyOps(
      [{ op: "delete_nodes", lyids: [childGrp.lyid], keepChildren: true }],
      "unwrap child group",
    );
    const unwrappedParent = rev12.manifest.nodes[0] as PsdDocGroupNode;
    const foundMovedArm = unwrappedParent.children.find((n) => n.lyid === mergedArm.lyid);
    expect(foundMovedArm).toBeDefined();

    // 7. flip_canvas_horizontal 校验像素与坐标镜像，且两次翻转严格还原
    const asymRgba = makeSolidRgba(4, 2, 0, 0, 0, 0);
    paintRect(asymRgba, 0, 0, 1, 2, [255, 0, 0, 255]);
    paintRect(asymRgba, 3, 0, 1, 2, [0, 0, 255, 255]);
    const rev13 = await store.applyOps(
      [{ op: "add_layer", pixels: asymRgba, left: 2, top: 0, name: "asym_flag" }],
      "add asymmetric layer",
    );
    const asymBefore = rev13.manifest.nodes[rev13.manifest.nodes.length - 1] as PsdDocLayerNode;

    const rev14 = await store.applyOps([{ op: "flip_canvas_horizontal" }], "flip right");
    const asymFlipped = rev14.manifest.nodes[rev14.manifest.nodes.length - 1] as PsdDocLayerNode;
    // 画布宽 24，原 left=2 width=4 -> 新 left = 24 - (2 + 4) = 18
    expect(asymFlipped.left).toBe(18);
    const flippedPixels = await store.loadLayerRgba(asymFlipped.lyid);
    expect(pixelAt(flippedPixels, 0, 0)).toEqual([0, 0, 255, 255]);
    expect(pixelAt(flippedPixels, 3, 0)).toEqual([255, 0, 0, 255]);

    const rev15 = await store.applyOps([{ op: "flip_canvas_horizontal" }], "flip back");
    const asymRestored = rev15.manifest.nodes[rev15.manifest.nodes.length - 1] as PsdDocLayerNode;
    expect(asymRestored.left).toBe(asymBefore.left);
    expect(asymRestored.blobHash).toBe(asymBefore.blobHash);
  });
});

test("不可变修订历史 checkout、分支推进与 diffRevisions 精确统计变更", async () => {
  await withTempDir(async (dir) => {
    const basePng = join(dir, "base.png");
    const baseImg = makeSolidRgba(12, 12, 50, 100, 150, 255);
    await Bun.write(basePng, encodePngRgba(baseImg));

    const store = new PsdDocStore(join(dir, "s-history"));
    const r1 = await store.initFromPng(basePng, "base");

    const overlayImg = makeSolidRgba(4, 4, 220, 40, 40, 255);
    const r2 = await store.applyOps(
      [
        { op: "add_layer", pixels: overlayImg, left: 2, top: 2, name: "scarf" },
        { op: "rename_node", lyid: 1, name: "body_base" },
      ],
      "add scarf and rename base",
    );
    const scarfLyid = r2.manifest.nodes[1]!.lyid;

    const r3 = await store.applyOps(
      [
        { op: "move_nodes", lyids: [scarfLyid], targetGroupLyid: null, index: 0 },
        { op: "replace_layer_pixels", lyid: 1, pixels: makeSolidRgba(8, 8, 10, 200, 10, 255), left: 1, top: 1 },
      ],
      "reorder scarf and edit body pixels",
    );

    const diff13 = await store.diffRevisions(r1.revId, r3.revId);
    expect(diff13.addedLyids).toEqual([scarfLyid]);
    expect(diff13.removedLyids).toEqual([]);
    expect(diff13.modifiedPixelLyids).toEqual([1]);
    expect(diff13.modifiedPropLyids).toEqual([1]);
    expect(diff13.movedLyids).toEqual([1]);

    // checkout 回退至 r1 不删除 r2 / r3，随后提交新修订产生 r4(parent=r1)
    const checked = await store.checkout(r1.revId);
    expect(checked.revId).toBe(r1.revId);
    const headAfterCheckout = await store.getHead();
    expect(headAfterCheckout.revId).toBe(r1.revId);
    expect((await store.listRevisions()).map((r) => r.revId)).toEqual(["rev-0001", "rev-0002", "rev-0003"]);

    const r4 = await store.applyOps(
      [{ op: "set_layer_props", lyid: 1, hidden: true }],
      "branch from rev-0001",
    );
    expect(r4.revId).toBe("rev-0004");
    expect(r4.parentRevId).toBe(r1.revId);
    const preservedR3 = await store.getRevision(r3.revId);
    expect(preservedR3.manifest.nodes).toHaveLength(2);
  });
});

test("materializePsd 零解码透传、Section 5 合图强制刷新与无损往返重读", async () => {
  await withTempDir(async (dir) => {
    const origPath = join(dir, "orig.psd");
    const origBuf = buildRichFixturePsd(true);
    await Bun.write(origPath, origBuf);

    const store = new PsdDocStore(join(dir, "s-roundtrip"));
    const rev1 = await store.initFromPsd(origPath);

    // 验证初始导入已记录 rawSourceLyid
    const initA = rev1.manifest.nodes[0] as PsdDocLayerNode;
    expect(initA.lyid).toBe(101);
    expect(initA.rawSourceLyid).toBe(101);

    // 编辑：仅重命名 101（保持像素与坐标不变 -> 触发零解码透传），修改 102 像素，显示 104，删除 105
    const greenHair = makeSolidRgba(6, 6, 40, 210, 90, 255);
    await store.applyOps(
      [
        { op: "rename_node", lyid: 101, name: "low_alpha_renamed" },
        { op: "replace_layer_pixels", lyid: 102, pixels: greenHair, left: 8, top: 2 },
        { op: "set_layer_props", lyid: 104, hidden: true },
        { op: "delete_nodes", lyids: [105] },
      ],
      "rename untouched, edit hair, keep hidden, delete draft",
    );

    const outPath = join(dir, "out", "materialized.psd");
    const matRes = await store.materializePsd(outPath);
    expect(matRes.bytes).toBeGreaterThan(0);
    // 101、103、104 均未修改像素与坐标，应走零解码 rawData 透传；102 改了像素应重新编码
    expect(matRes.passthroughLayers).toBe(3);
    expect(matRes.encodedLayers).toBe(1);

    // 1. 直接用 ag-psd 读取 Section 5 合图，验证删除层 105 与隐藏层 104 区域均为全透明，修改层 102 为新混合色
    const outBytes = await Bun.file(outPath).bytes();
    const rawReloaded = readPsd(outBytes, { useImageData: true });
    expect(rawReloaded.imageData).toBeDefined();
    const sec5: RgbaBuffer = {
      width: rawReloaded.imageData!.width,
      height: rawReloaded.imageData!.height,
      data: new Uint8ClampedArray(rawReloaded.imageData!.data),
    };
    // 已删除的 draft_scrap (10..14, 10..14) 在 Section 5 中必须彻底消失（非原稿旧合图 12,34,56）
    expect(pixelAt(sec5, 11, 11)).toEqual([0, 0, 0, 0]);
    // 隐藏的 expr_wink (2..6, 10..14) 在 Section 5 中必须透明
    expect(pixelAt(sec5, 3, 11)).toEqual([0, 0, 0, 0]);
    // 修改后的 hair_base(40,210,90) + 剪贴 multiply(100,200,255)@128/255 应在 (9,3) 生效
    const hairPixel = pixelAt(sec5, 9, 3);
    expect(hairPixel[3]).toBe(255);
    expect(hairPixel[1]).toBeGreaterThan(150);

    // 2. 用第二个 PsdDocStore 完整重读 materialized.psd，验证 lyid / 混合模式 / 剪贴 / 显隐 / 低 Alpha 像素逐字节一致
    const store2 = new PsdDocStore(join(dir, "s-roundtrip-2"));
    const reloadedRev = await store2.initFromPsd(outPath);
    const rootNodes = reloadedRev.manifest.nodes;
    expect(rootNodes).toHaveLength(3);

    const rNodeA = rootNodes[0] as PsdDocLayerNode;
    const rHairGrp = rootNodes[1] as PsdDocGroupNode;
    const rFxGrp = rootNodes[2] as PsdDocGroupNode;

    expect(rNodeA.lyid).toBe(101);
    expect(rNodeA.name).toBe("low_alpha_renamed");
    expect([rNodeA.left, rNodeA.top, rNodeA.width, rNodeA.height]).toEqual([1, 1, 6, 6]);
    const rNodeAPixels = await store2.loadLayerRgba(101);
    expect(pixelAt(rNodeAPixels, 0, 0)).toEqual([201, 103, 51, 5]);

    expect(rHairGrp.kind).toBe("group");
    expect(rHairGrp.lyid).toBe(201);
    expect(rHairGrp.blendMode).toBe("pass through");
    expect(rHairGrp.children).toHaveLength(2);

    const rHairBase = rHairGrp.children[0] as PsdDocLayerNode;
    const rHairShadow = rHairGrp.children[1] as PsdDocLayerNode;
    expect(rHairBase.lyid).toBe(102);
    expect(pixelAt(await store2.loadLayerRgba(102), 0, 0)).toEqual([40, 210, 90, 255]);
    expect(rHairShadow.lyid).toBe(103);
    expect(rHairShadow.clipping).toBe(true);
    expect(rHairShadow.blendMode).toBe("multiply");
    expect(rHairShadow.opacity).toBeCloseTo(128 / 255, 3);

    expect(rFxGrp.kind).toBe("group");
    expect(rFxGrp.blendMode).toBe("normal");
    expect(rFxGrp.opacity).toBeCloseTo(204 / 255, 3);
    expect(rFxGrp.children).toHaveLength(1);
    const rHidden = rFxGrp.children[0] as PsdDocLayerNode;
    expect(rHidden.lyid).toBe(104);
    expect(rHidden.hidden).toBe(true);
    expect(rHidden.blendMode).toBe("screen");
  });
});

test("合成引擎支持 screen / linear dodge / includeHiddenLyids，并对未实现可见混合模式显式报错", async () => {
  await withTempDir(async (dir) => {
    const blobs = new BlobStore(join(dir, "blobs"));
    const baseSt = await blobs.putRgba(makeSolidRgba(4, 4, 100, 100, 100, 255));
    const addSt = await blobs.putRgba(makeSolidRgba(4, 4, 200, 50, 20, 255));
    const hidSt = await blobs.putRgba(makeSolidRgba(4, 4, 10, 20, 30, 255));

    const manifest: PsdDocManifest = {
      canvas: { width: 4, height: 4 },
      nextLyid: 4,
      nodes: [
        {
          kind: "layer",
          lyid: 1,
          name: "base",
          hidden: false,
          opacity: 1,
          blendMode: "normal",
          clipping: false,
          left: 0,
          top: 0,
          width: 4,
          height: 4,
          blobHash: baseSt.blobHash,
        },
        {
          kind: "layer",
          lyid: 2,
          name: "glow",
          hidden: false,
          opacity: 1,
          blendMode: "linear dodge",
          clipping: false,
          left: 0,
          top: 0,
          width: 4,
          height: 4,
          blobHash: addSt.blobHash,
        },
        {
          kind: "layer",
          lyid: 3,
          name: "hidden_variant",
          hidden: true,
          opacity: 1,
          blendMode: "normal",
          clipping: false,
          left: 0,
          top: 0,
          width: 4,
          height: 4,
          blobHash: hidSt.blobHash,
        },
      ],
    };

    const loadBlob = (h: string): Promise<RgbaBuffer> => blobs.getRgba(h);
    const comp = await compositeDocument(manifest, loadBlob);
    // linear dodge: min(255, 100+200)=255, 100+50=150, 100+20=120
    expect(pixelAt(comp, 0, 0)).toEqual([255, 150, 120, 255]);

    const includeSet = new Set<number>([3]);
    const compWithHidden = await compositeDocument(manifest, loadBlob, {
      includeHiddenLyids: includeSet,
    });
    expect(pixelAt(compWithHidden, 0, 0)).toEqual([10, 20, 30, 255]);

    // 未实现的可见混合模式（linear height）必须显式报错，严禁静默按 normal 渲染
    const badManifest: PsdDocManifest = {
      ...manifest,
      nodes: [
        {
          ...(manifest.nodes[0] as PsdDocLayerNode),
          blendMode: "linear height" as PsdDocLayerNode["blendMode"],
        },
      ],
    };
    await expect(compositeDocument(badManifest, loadBlob)).rejects.toThrow(PsdDocError);
  });
});

test("边界语义：剪贴基层隐藏/半透明 Alpha 保真、负坐标往返、栅格蒙版烘焙与重复 lyid 去重", async () => {
  await withTempDir(async (dir) => {
    // 1. 剪贴基层半透明（alpha=128）与隐藏基层隐藏全部剪贴层
    const blobs = new BlobStore(join(dir, "blobs"));
    const halfBase = await blobs.putRgba(makeSolidRgba(4, 4, 0, 100, 200, 128));
    const clipRed = await blobs.putRgba(makeSolidRgba(4, 4, 255, 0, 0, 255));
    const loadBlob = (h: string): Promise<RgbaBuffer> => blobs.getRgba(h);

    const semiClipManifest: PsdDocManifest = {
      canvas: { width: 4, height: 4 },
      nextLyid: 3,
      nodes: [
        {
          kind: "layer",
          lyid: 1,
          name: "semi_base",
          hidden: false,
          opacity: 1,
          blendMode: "normal",
          clipping: false,
          left: 0,
          top: 0,
          width: 4,
          height: 4,
          blobHash: halfBase.blobHash,
        },
        {
          kind: "layer",
          lyid: 2,
          name: "clip_red",
          hidden: false,
          opacity: 1,
          blendMode: "normal",
          clipping: true,
          left: 0,
          top: 0,
          width: 4,
          height: 4,
          blobHash: clipRed.blobHash,
        },
      ],
    };
    const semiComp = await compositeDocument(semiClipManifest, loadBlob);
    // source-atop：颜色变为红，Alpha 严格保持基层 128 不扩张
    expect(pixelAt(semiComp, 1, 1)).toEqual([255, 0, 0, 128]);

    // 隐藏剪贴基层后，上方剪贴层必须一并隐藏
    const hiddenBaseManifest: PsdDocManifest = {
      ...semiClipManifest,
      nodes: [
        { ...(semiClipManifest.nodes[0] as PsdDocLayerNode), hidden: true },
        semiClipManifest.nodes[1]!,
      ],
    };
    const hiddenBaseComp = await compositeDocument(hiddenBaseManifest, loadBlob);
    expect(pixelAt(hiddenBaseComp, 1, 1)).toEqual([0, 0, 0, 0]);

    // 2. 负坐标图层 + 栅格蒙版 + 重复 lyid 容错去重
    const negImg = makeSolidRgba(6, 6, 40, 80, 120, 255);
    const maskImg = makeSolidRgba(2, 2, 128, 128, 128, 255);
    const maskedImg = makeSolidRgba(4, 4, 200, 50, 50, 255);
    const psdBuf = writePsdBuffer(
      {
        width: 10,
        height: 10,
        bitsPerChannel: 8,
        colorMode: 3,
        children: [
          {
            id: 77,
            name: "neg_layer",
            left: -3,
            top: -2,
            right: 3,
            bottom: 4,
            imageData: negImg,
          },
          {
            id: 77,
            name: "masked_dup_id",
            left: 2,
            top: 2,
            right: 6,
            bottom: 6,
            imageData: maskedImg,
            mask: {
              left: 3,
              top: 3,
              right: 5,
              bottom: 5,
              defaultColor: 0,
              imageData: maskImg,
            },
          },
        ],
      },
      { noBackground: true },
    );
    const edgePsdPath = join(dir, "edge.psd");
    await Bun.write(edgePsdPath, psdBuf);

    const store = new PsdDocStore(join(dir, "s-edge"));
    const rev = await store.initFromPsd(edgePsdPath);
    const n0 = rev.manifest.nodes[0] as PsdDocLayerNode;
    const n1 = rev.manifest.nodes[1] as PsdDocLayerNode;
    expect(n0.lyid).not.toBe(n1.lyid);
    expect([n0.left, n0.top, n0.width, n0.height]).toEqual([-3, -2, 6, 6]);
    // 栅格蒙版仅保留 (3..5, 3..5) 区域且 alpha 乘以 128/255 = 128，且禁用 rawData 透传
    expect([n1.left, n1.top, n1.width, n1.height]).toEqual([3, 3, 2, 2]);
    expect(n1.rawSourceLyid).toBeUndefined();
    const maskedRgba = await store.loadLayerRgba(n1.lyid);
    expect(pixelAt(maskedRgba, 0, 0)).toEqual([200, 50, 50, 128]);

    // 负坐标图层物化后重读坐标完整保真
    const roundPath = join(dir, "edge-out.psd");
    await store.materializePsd(roundPath);
    const store2 = new PsdDocStore(join(dir, "s-edge-2"));
    const rev2 = await store2.initFromPsd(roundPath);
    const rn0 = rev2.manifest.nodes[0] as PsdDocLayerNode;
    expect([rn0.left, rn0.top, rn0.width, rn0.height]).toEqual([-3, -2, 6, 6]);
  });
});

test("严格零降级错误校验：非法属性、非法多边形、空文档物化与非法 checkout 均显式抛错", async () => {
  await withTempDir(async (dir) => {
    const imgPath = join(dir, "one.png");
    const solid = makeSolidRgba(8, 8, 90, 90, 90, 255);
    await Bun.write(imgPath, encodePngRgba(solid));

    const store = new PsdDocStore(join(dir, "s-err"));
    await store.initFromPng(imgPath, "solo");
    const r2 = await store.applyOps([{ op: "create_group", name: "G" }], "create group");
    const grpLyid = r2.manifest.nodes[1]!.lyid;

    // 分组不能设 left/top；叶子层不能设 pass through；不透明度越界报错
    await expect(
      store.applyOps([{ op: "set_layer_props", lyid: grpLyid, left: 2 }], "bad group left"),
    ).rejects.toThrow(PsdDocError);
    await expect(
      store.applyOps([{ op: "set_layer_props", lyid: 1, blendMode: "pass through" }], "bad leaf blend"),
    ).rejects.toThrow(PsdDocError);
    await expect(
      store.applyOps([{ op: "set_layer_props", lyid: 1, opacity: 1.2 }], "bad opacity"),
    ).rejects.toThrow(PsdDocError);
    await expect(
      store.applyOps([{ op: "rename_node", lyid: 1, name: "   " }], "blank name"),
    ).rejects.toThrow(PsdDocError);
    await expect(
      store.applyOps([{ op: "rename_node", lyid: 1 } as never], "missing name"),
    ).rejects.toThrow(PsdDocError);
    await expect(
      store.applyOps([{ op: "create_group" } as never], "missing group name"),
    ).rejects.toThrow(PsdDocError);
    await expect(
      store.applyOps([{ op: "duplicate_layer", lyid: 1, newName: "   " }], "blank dup name"),
    ).rejects.toThrow(PsdDocError);

    // 多边形顶点数不足或未命中像素必须显式报错
    await expect(
      store.applyOps(
        [{ op: "split_polygon", lyid: 1, polygon: [[0, 0], [4, 4]], partName: "bad" }],
        "too few vertices",
      ),
    ).rejects.toThrow(PsdDocError);
    await expect(
      store.applyOps(
        [
          {
            op: "split_polygon",
            lyid: 1,
            polygon: [[20, 20], [30, 20], [30, 30]],
            partName: "miss",
          },
        ],
        "empty polygon hit",
      ),
    ).rejects.toThrow(PsdDocError);

    // 非法修订号与不存在的修订 checkout 拒绝
    await expect(store.checkout("rev-9999")).rejects.toThrow(PsdDocError);
    await expect(store.checkout("../rev-0001")).rejects.toThrow(PsdDocError);

    // 删空全部节点后物化 PSD 必须显式报错
    await store.applyOps([{ op: "delete_nodes", lyids: [1, grpLyid] }], "delete all");
    const emptyOut = join(dir, "empty.psd");
    await expect(store.materializePsd(emptyOut)).rejects.toThrow(PsdDocError);
  });
});

test("rename_node 与 duplicate_layer 兼容 name/newName 别名并对缺失名称抛出 PsdDocError", async () => {
  await withTempDir(async (dir) => {
    const imgPath = join(dir, "one.png");
    const solid = makeSolidRgba(8, 8, 90, 90, 90, 255);
    await Bun.write(imgPath, encodePngRgba(solid));

    const store = new PsdDocStore(join(dir, "s-alias"));
    await store.initFromPng(imgPath, "solo");

    const rev = await store.applyOps(
      [
        { op: "rename_node", lyid: 1, newName: "AliasRenamed" } as never,
        { op: "duplicate_layer", lyid: 1, name: "AliasCopied" } as never,
      ],
      "compat name/newName aliases",
    );
    expect((rev.manifest.nodes[0] as PsdDocLayerNode).name).toBe("AliasRenamed");
    expect((rev.manifest.nodes[1] as PsdDocLayerNode).name).toBe("AliasCopied");

    await expect(
      store.applyOps([{ op: "rename_node", lyid: 1 } as never], "missing both name and newName"),
    ).rejects.toThrow(PsdDocError);
  });
});

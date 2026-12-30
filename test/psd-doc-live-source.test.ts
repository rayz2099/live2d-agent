import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEmptyProject, type ArtMesh, type WarpDeformer } from "../packages/live2d-editor/src/core/model";
import { reconcileSourceLayers } from "../packages/live2d-editor/src/core/psdSync";
import { deriveRenderRoot } from "../packages/live2d-editor/src/core/renderRoot";
import { projectToRigIr } from "../packages/live2d-editor/src/core/rigIr";
import { DocStore } from "../packages/live2d-editor/src/store/doc";
import { compileToCubism53, importPsdDocToSourceLinkedRigIr } from "../src/live2d-editor/native-cubism-compiler";
import { migrateProjectToSourceLayers } from "../src/live2d-editor/source-layer-migrate";
import { encodePngRgba, PsdDocStore, type PsdDocHeadChangeEvent, type RgbaBuffer } from "../src/psd-doc";
import { psdDocRoutes } from "../src/psd-doc/routes";
import { SessionStore } from "../src/session/store";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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

function noopLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() { return noopLogger(); },
  } as never;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("psd-doc 单一数据源与实时热刷闭环", () => {
  test("PsdDocStore 在 initFromPng / applyOps / checkout 触发精确变更事件", async () => {
    const root = await makeTempDir("psd-live-ev-");
    const events: PsdDocHeadChangeEvent[] = [];
    const doc = new PsdDocStore(root, { onHeadChanged: (ev) => events.push(ev) });

    const pngPath = join(root, "char.png");
    await Bun.write(pngPath, encodePngRgba(solidRgba(64, 64, 200, 120, 80, 255)));

    await doc.initFromPng(pngPath, "主角");
    expect(events.length).toBe(1);
    expect(events[0]!.revId).toBe("rev-0001");
    expect(events[0]!.addedLyids).toEqual([1]);

    const rev2 = await doc.applyOps(
      [{ op: "add_layer", name: "翅膀", left: 10, top: 10, pixels: solidRgba(24, 24, 220, 220, 255, 255) }],
      "add wing",
    );
    expect(events.length).toBe(2);
    expect(events[1]!.revId).toBe(rev2.revId);
    expect(events[1]!.addedLyids).toEqual([2]);

    await doc.applyOps([{ op: "set_layer_props", lyid: 2, hidden: true }], "hide wing");
    expect(events[2]!.changedLyids).toEqual([2]);

    await doc.checkout("rev-0001");
    expect(events[3]!.revId).toBe("rev-0001");
    expect(events[3]!.removedLyids).toEqual([2]);
  });

  test("psdDocRoutes 直出 immutable Blob 强缓存、支持 304 并拦截非法 hash", async () => {
    const dataDir = await makeTempDir("psd-live-http-");
    const store = new SessionStore(dataDir);
    const meta = await store.create("Test", new Blob(["x"]), "a.psd", "psd", undefined, { engine: "live2d-editor" });
    const sessionRoot = store.paths(meta.id).root;
    const doc = new PsdDocStore(sessionRoot);
    const pngPath = join(dataDir, "seed.png");
    await Bun.write(pngPath, encodePngRgba(solidRgba(32, 32, 100, 150, 255, 255)));
    await doc.initFromPng(pngPath, "LayerA");
    const head = await doc.getHead();
    const first = head.manifest.nodes[0]!;
    if (first.kind !== "layer") throw new Error("expected layer");

    const routes = psdDocRoutes({ sessions: { store } as never, log: noopLogger() });
    const blobGet = routes["/api/sessions/:id/psd-doc/blobs/:hash"].GET;
    const manifestGet = routes["/api/sessions/:id/psd-doc/manifest"].GET;

    const okRes = await blobGet(
      Object.assign(new Request(`http://localhost/api/sessions/${meta.id}/psd-doc/blobs/${first.blobHash}.png`), {
        params: { id: meta.id, hash: `${first.blobHash}.png` },
      }) as never,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toContain("immutable");
    const etag = okRes.headers.get("etag")!;
    expect(etag).toBeTruthy();

    const res304 = await blobGet(
      Object.assign(
        new Request(`http://localhost/api/sessions/${meta.id}/psd-doc/blobs/${first.blobHash}.png`, {
          headers: { "if-none-match": etag },
        }),
        { params: { id: meta.id, hash: `${first.blobHash}.png` } },
      ) as never,
    );
    expect(res304.status).toBe(304);

    const badRes = await blobGet(
      Object.assign(new Request(`http://localhost/api/sessions/${meta.id}/psd-doc/blobs/../etc/passwd`), {
        params: { id: meta.id, hash: "../etc/passwd" },
      }) as never,
    );
    expect(badRes.status).toBe(400);

    const manRes = await manifestGet(
      Object.assign(new Request(`http://localhost/api/sessions/${meta.id}/psd-doc/manifest`), {
        params: { id: meta.id },
      }) as never,
    );
    expect(manRes.status).toBe(200);
    const manJson = (await manRes.json()) as { revId: string; layers: Array<{ lyid: number; imageUrl: string }> };
    expect(manJson.revId).toBe("rev-0001");
    expect(manJson.layers[0]!.imageUrl).toContain(`/psd-doc/blobs/${first.blobHash}.png`);
  });

  test("reconcileSourceLayers 覆盖连续缩框 UV 不变性、缓冲吸扩边、超界检测、增删保护与零 Undo 污染", () => {
    const project = createEmptyProject(500, 500);
    project.textures.uvsAddressPages = false;
    project.authoring.rendersFromSourceLayers = true;

    const rigged: ArtMesh = {
      id: "ArtMesh1",
      name: "左翼",
      parent: "Warp1",
      blend: "NORMAL",
      alphaBlend: "OVER",
      maskedBy: [],
      invertMask: false,
      // 含 16px outerMargin：覆盖画布 [84..216, 84..216]
      geometry: {
        positions: [84, 84, 216, 84, 216, 216, 84, 216],
        uvs: [-16 / 100, -16 / 100, 116 / 100, -16 / 100, 116 / 100, 116 / 100, -16 / 100, 116 / 100],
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
      page: -1,
      tile: "lyid_1_aaaaaaaa",
      shapes: [],
      userData: "psdLyid:1",
    };
    const freeMesh: ArtMesh = {
      ...structuredClone(rigged),
      id: "ArtMesh2",
      name: "污点碎层",
      parent: null,
      tile: "lyid_2_bbbbbbbb",
      userData: "psdLyid:2",
    };
    project.meshes.push(rigged, freeMesh);
    project.rootChildren = [
      { kind: "mesh", id: "ArtMesh2" },
      { kind: "mesh", id: "ArtMesh1" },
    ];
    project.assets = [
      { assetId: "lyid_1_aaaaaaaa", filename: "lyid_1_aaaaaaaa.png", lyid: 1, blobHash: "a".repeat(64), left: 100, top: 100, width: 100, height: 100 },
      { assetId: "lyid_2_bbbbbbbb", filename: "lyid_2_bbbbbbbb.png", lyid: 2, blobHash: "b".repeat(64), left: 10, top: 10, width: 20, height: 20 },
    ];
    project.renderRoot = deriveRenderRoot(project);

    // 1) 第一次擦边缩框 [100..200] -> [110..190] 并删除未绑骨 lyid=2，新增 lyid=3
    const step1 = reconcileSourceLayers(project, {
      revision: "rev-0002",
      canvas: { width: 500, height: 500 },
      layers: [
        { lyid: 1, name: "左翼", blobHash: "c".repeat(64), left: 110, top: 100, width: 80, height: 100, opacity: 1, visible: true, orderIndex: 0 },
        { lyid: 3, name: "新羽毛", blobHash: "d".repeat(64), left: 200, top: 200, width: 40, height: 40, opacity: 1, visible: true, orderIndex: 1 },
      ],
    });
    expect(step1.result.removedLyids).toEqual([2]);
    expect(step1.result.addedLyids).toEqual([3]);
    expect(step1.result.expandedBeyondMesh).toEqual([]);
    const u0After1 = step1.project.meshes.find((m) => m.id === "ArtMesh1")!.geometry!.uvs[0]!;
    expect(u0After1).toBeCloseTo((84 - 110) / 80, 6);

    // 2) 第二次小幅扩边 [110..190] -> [90..190]（仍落在 84..216 outerMargin 内，不报错）
    const step2 = reconcileSourceLayers(step1.project, {
      revision: "rev-0003",
      canvas: { width: 500, height: 500 },
      layers: [
        { lyid: 1, name: "左翼", blobHash: "e".repeat(64), left: 90, top: 100, width: 100, height: 100, opacity: 1, visible: true, orderIndex: 0 },
        { lyid: 3, name: "新羽毛", blobHash: "d".repeat(64), left: 200, top: 200, width: 40, height: 40, opacity: 1, visible: true, orderIndex: 1 },
      ],
    });
    expect(step2.result.expandedBeyondMesh).toEqual([]);
    expect(step2.project.meshes.find((m) => m.id === "ArtMesh1")!.geometry!.uvs[0]!).toBeCloseTo((84 - 90) / 100, 6);

    // 3) 大幅扩边至 [40..200] 超出网格左边界 44px + 删除已绑骨 lyid=1 触发保护
    const step3 = reconcileSourceLayers(step2.project, {
      revision: "rev-0004",
      canvas: { width: 500, height: 500 },
      layers: [
        { lyid: 1, name: "左翼", blobHash: "f".repeat(64), left: 40, top: 100, width: 160, height: 100, opacity: 1, visible: true, orderIndex: 0 },
      ],
    });
    expect(step3.result.expandedBeyondMesh).toEqual(["ArtMesh1"]);

    const step4 = reconcileSourceLayers(step3.project, {
      revision: "rev-0005",
      canvas: { width: 500, height: 500 },
      layers: [],
    });
    expect(step4.result.protectedRemovedMeshes).toEqual([{ meshId: "ArtMesh1", name: "左翼", lyid: 1 }]);
    expect(step4.project.meshes.some((m) => m.id === "ArtMesh1")).toBe(true);

    // 4) DocStore.syncExternal 不污染撤销栈
    const ds = new DocStore();
    ds.replaceProject(project);
    ds.update("手动修改", (d) => { d.meshes[0]!.opacity = 0.8; });
    const depthBefore = ds.undoDepth;
    ds.syncExternal((d) => { d.meshes[0]!.visible = false; });
    expect(ds.undoDepth).toBe(depthBefore);
    expect(ds.get().meshes[0]!.visible).toBe(false);
    expect(ds.undoLabel).toBe("手动修改");
  });

  test("单源工程导出 Cubism 时自动在克隆副本打 4K 图集（含越界 UV 补边）且零污染源工程", async () => {
    const root = await makeTempDir("psd-live-export-");
    const doc = new PsdDocStore(root);
    const pngPath = join(root, "layer.png");
    await Bun.write(pngPath, encodePngRgba(solidRgba(80, 60, 120, 180, 255, 255)));
    await doc.initFromPng(pngPath, "Wing");

    const linked = await importPsdDocToSourceLinkedRigIr(doc, { rootPartName: "Char", outerMargin: 16 });
    const tex = (linked.rigIr.textures as { uvsAddressPages: boolean; pages: unknown[] });
    expect(tex.uvsAddressPages).toBe(false);
    expect(tex.pages.length).toBe(0);

    const outDir = join(root, "out");
    const compiled = await compileToCubism53(linked.rigIr, join(root, "empty-images"), outDir, {
      stem: "TestChar",
      runtime: "Cubism53",
      targets: ["cmo3", "moc3"],
      psdDoc: doc,
    });
    expect(compiled.moc3Version).toBeTruthy();
    expect(compiled.cmo3FileFormatVersion).toBeTruthy();
    // 原单源 RigIR 绝未被导出流程改写
    expect((linked.rigIr.textures as { uvsAddressPages: boolean }).uvsAddressPages).toBe(false);
    expect((linked.rigIr.textures as { pages: unknown[] }).pages.length).toBe(0);
  });

  test("migrateProjectToSourceLayers 将 Warp 子网格迁回单源模式并保留变形器与动画", async () => {
    const root = await makeTempDir("psd-live-migrate-");
    const doc = new PsdDocStore(root);
    const pngPath = join(root, "wing.png");
    await Bun.write(pngPath, encodePngRgba(solidRgba(100, 100, 200, 210, 255, 255)));
    await doc.initFromPng(pngPath, "Wing");
    const head = await doc.getHead();
    const layer = head.manifest.nodes[0]!;
    if (layer.kind !== "layer") throw new Error("expected layer");

    const project = createEmptyProject(400, 400);
    const warp: WarpDeformer = {
      kind: "warp",
      id: "Warp1",
      name: "RootWarp",
      parent: null,
      part: null,
      rows: 2,
      columns: 2,
      bilinear: true,
      lattice: {
        axes: [],
        cells: [{ coordinate: [], form: { points: [0, 0, 400, 0, 0, 400, 400, 400] } }],
      },
      channels: {},
      opacity: 1,
      multiply: { red: 1, green: 1, blue: 1 },
      screen: { red: 0, green: 0, blue: 0 },
      selectable: true,
      visible: true,
      enabled: true,
      shapes: [],
    };
    project.deformers.push(warp);
    project.meshes.push({
      id: "ArtMesh1",
      name: "Wing",
      parent: "Warp1",
      blend: "NORMAL",
      alphaBlend: "OVER",
      maskedBy: [],
      invertMask: false,
      geometry: { positions: [0, 0, 0.25, 0, 0.25, 0.25, 0, 0.25], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3] },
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
      userData: `psdLyid:${layer.lyid}`,
    });
    project.textures.pages = [{ width: 256, height: 256, pngFile: "images/page-0.png" }];
    project.rootChildren = [{ kind: "mesh", id: "ArtMesh1" }];
    project.renderRoot = deriveRenderRoot(project);

    const res = await migrateProjectToSourceLayers(project, {}, doc, {
      sessionId: "sess-1",
      remeshMeshIds: ["ArtMesh1"],
      outerMargin: 16,
    });
    expect(res.project.textures.uvsAddressPages).toBe(false);
    expect(res.project.authoring.rendersFromSourceLayers).toBe(true);
    expect(res.project.deformers.length).toBe(1);
    const mesh = res.project.meshes[0]!;
    expect(mesh.page).toBe(-1);
    expect(mesh.tile).toContain(`lyid_${layer.lyid}_`);
    // remesh 后顶点应落在 Warp [0,1] 局部坐标域内
    const maxCoord = Math.max(...mesh.geometry!.positions);
    expect(maxCoord).toBeLessThan(1);
    // 导出期再次物化仍可无损产出
    const outIr = projectToRigIr(res.project) as unknown as Record<string, unknown>;
    expect((outIr.textures as { uvsAddressPages: boolean }).uvsAddressPages).toBe(false);
  });
});

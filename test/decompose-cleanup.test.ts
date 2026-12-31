import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionImageStore } from "../src/attachments/image-store";
import {
  analyzeLayerIslands,
  DecomposeService,
  defringeLayerEdge,
  decomposeRoutes,
  eraseLayerRegion,
  inspectLayerArtifacts,
  pngToRgbaBuffer,
  restoreLayerFromSource,
  rgbaBufferToPng,
  type RgbaBuffer,
} from "../src/decompose";
import type { Logger } from "../src/log";
import { SessionStore } from "../src/session/store";

const SILENT_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
} as unknown as Logger;

function makeRgba(
  w: number,
  h: number,
  fill: (x: number, y: number) => [number, number, number, number],
): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fill(x, y);
      const o = (y * w + x) * 4;
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = a;
    }
  }
  return { width: w, height: h, data };
}

function alphaAt(buf: RgbaBuffer, x: number, y: number): number {
  return buf.data[(y * buf.width + x) * 4 + 3]!;
}

describe("拆图 PS 级污点巡检与像素清理纯算子", () => {
  test("analyzeLayerIslands 与 inspectLayerArtifacts 确定性排序、分类微尘/可疑岛/次部件并生成棋盘格审视图", async () => {
    const img = makeRgba(120, 120, (x, y) => {
      // 主体 40x40 = 1600px
      if (x >= 10 && x < 50 && y >= 10 && y < 50) return [220, 80, 100, 255];
      // 微尘 2x2 = 4px
      if (x >= 70 && x < 72 && y >= 10 && y < 12) return [120, 120, 120, 180];
      // 可疑污点 8x8 = 64px
      if (x >= 80 && x < 88 && y >= 30 && y < 38) return [90, 90, 90, 200];
      // 低透明微尘 5x5 = 25px, maxA=30
      if (x >= 95 && x < 100 && y >= 10 && y < 15) return [80, 80, 80, 30];
      return [0, 0, 0, 0];
    });

    const a1 = analyzeLayerIslands(img, 5, 8, { canvasWidth: 200, canvasHeight: 200 });
    const a2 = analyzeLayerIslands(img, 5, 8, { canvasWidth: 200, canvasHeight: 200 });
    expect(a1.mainComponent?.area).toBe(1600);
    expect(a1.dustCount).toBe(2);
    expect(a1.suspiciousCount).toBe(1);
    expect(a1.islands.map((i) => i.id)).toEqual(a2.islands.map((i) => i.id));
    expect(a1.islands[0]?.kind).toBe("suspicious");
    expect(a1.islands[0]?.bbox).toEqual([85, 38, 8, 8]);
    expect(a1.islands[0]?.distanceToMainPx).toBeGreaterThan(0);

    const inspected = inspectLayerArtifacts(img, 5, 8, { canvasWidth: 200, canvasHeight: 200 });
    expect(inspected.sheetPng[0]).toBe(0x89);
    expect(inspected.sheetPng[1]).toBe(0x50);
    const decoded = await pngToRgbaBuffer(inspected.sheetPng);
    expect(decoded.width).toBeGreaterThan(500);
    expect(decoded.height).toBeGreaterThan(600);
  });

  test("eraseLayerRegion 覆盖 autoDust / islandIds（非法 ID 报错）/ polygon / magicWand / featherPx", () => {
    const img = makeRgba(80, 80, (x, y) => {
      if (x >= 10 && x < 40 && y >= 10 && y < 40) return [200, 60, 80, 255];
      if (x >= 55 && x < 57 && y >= 10 && y < 12) return [100, 100, 100, 200]; // dust 4px
      if (x >= 55 && x < 63 && y >= 30 && y < 38) return [50, 180, 220, 255]; // suspicious 64px
      if (x >= 10 && x < 18 && y >= 55 && y < 63) return [50, 180, 220, 255]; // same color disconnected 64px
      return [0, 0, 0, 0];
    });

    const autoRes = eraseLayerRegion(img, 0, 0, { autoDust: true });
    expect(autoRes.removedIslandIds.length).toBe(1);
    expect(alphaAt(autoRes.rgba, 55, 10)).toBe(0);
    expect(alphaAt(autoRes.rgba, 55, 30)).toBe(255);

    expect(() => eraseLayerRegion(img, 0, 0, { islandIds: [999] })).toThrow(/不存在/);

    const byId = eraseLayerRegion(img, 0, 0, { islandIds: [1] });
    expect(alphaAt(byId.rgba, 55, 30)).toBe(0);
    expect(alphaAt(byId.rgba, 10, 55)).toBe(255);

    const byPoly = eraseLayerRegion(img, 0, 0, {
      polygon: [[8, 8], [22, 8], [22, 22], [8, 22]],
      featherPx: 4,
    });
    expect(alphaAt(byPoly.rgba, 15, 15)).toBe(0);
    expect(alphaAt(byPoly.rgba, 35, 35)).toBe(255);

    const wandContig = eraseLayerRegion(img, 0, 0, {
      magicWand: { seed: [58, 34], tolerance: 20, contiguous: true },
    });
    expect(alphaAt(wandContig.rgba, 58, 34)).toBe(0);
    expect(alphaAt(wandContig.rgba, 12, 58)).toBe(255);

    const wandGlobal = eraseLayerRegion(img, 0, 0, {
      magicWand: { seed: [58, 34], tolerance: 20, contiguous: false },
    });
    expect(alphaAt(wandGlobal.rgba, 58, 34)).toBe(0);
    expect(alphaAt(wandGlobal.rgba, 12, 58)).toBe(0);
  });

  test("restoreLayerFromSource 支持跨原图层 bbox 扩张无损刷回原画", () => {
    const source = makeRgba(64, 64, (x, y) => (x >= 10 && x < 44 && y >= 10 && y < 44 ? [240, 100, 140, 255] : [0, 0, 0, 0]));
    const cropped = makeRgba(20, 20, () => [240, 100, 140, 255]);
    const restored = restoreLayerFromSource(cropped, 20, 20, source, {
      regionRect: { x: 10, y: 10, width: 12, height: 12 },
      featherPx: 0,
    });
    expect(restored.left).toBeLessThanOrEqual(10);
    expect(restored.top).toBeLessThanOrEqual(10);
    expect(restored.restoredPixels).toBeGreaterThan(0);
    const localX = 12 - restored.left;
    const localY = 12 - restored.top;
    expect(alphaAt(restored.rgba, localX, localY)).toBe(255);
  });

  test("defringeLayerEdge 消除外缘白边色晕并保留内部主体 RGB", () => {
    const img = makeRgba(40, 40, (x, y) => {
      if (x >= 10 && x < 30 && y >= 10 && y < 30) {
        const isEdge = x === 10 || x === 29 || y === 10 || y === 29;
        // 外环模拟抠图白边（半透明纯白），内部为深粉主体
        return isEdge ? [255, 255, 255, 160] : [200, 50, 80, 255];
      }
      return [0, 0, 0, 0];
    });
    const res = defringeLayerEdge(img, 0, 0, { chokePx: 0, decontaminatePx: 3, alphaCutoff: 10 });
    expect(res.defringedPixels).toBeGreaterThan(0);
    const edgeOff = (10 * 40 + 20) * 4;
    expect(res.rgba.data[edgeOff]!).toBeLessThan(220);
    expect(res.rgba.data[edgeOff + 1]!).toBeLessThan(100);
    expect(res.rgba.data[edgeOff + 3]!).toBe(160);
    const innerOff = (20 * 40 + 20) * 4;
    expect(res.rgba.data[innerOff]!).toBe(200);
    expect(res.rgba.data[innerOff + 1]!).toBe(50);
  });
});

describe("拆图清理 HTTP 路由端到端", () => {
  test("覆盖 inspect -> preview PNG -> erase(islandIds) -> 整层清空 400 -> 越界 400/404", async () => {
    const root = await mkdtemp(join(tmpdir(), "decompose-cleanup-route-"));
    const store = new SessionStore(join(root, "sessions"));
    const orig = rgbaBufferToPng(
      makeRgba(64, 64, (x, y) => {
        if (x >= 8 && x < 40 && y >= 8 && y < 40) return [210, 90, 120, 255];
        if (x >= 48 && x < 54 && y >= 12 && y < 18) return [90, 90, 90, 220];
        return [0, 0, 0, 0];
      }),
    );
    const meta = await store.create("清理路由测试", new Blob([new Uint8Array(orig)]), "char.png", "live2d-editor", undefined, {
      engine: "live2d-editor",
    });

    const svc = new DecomposeService({
      sessionId: meta.id,
      sessionDir: store.paths(meta.id).root,
      engine: "live2d",
      log: SILENT_LOG,
    });
    const imgStore = new SessionImageStore(store.paths(meta.id).root);
    const routes = decomposeRoutes({
      getService: async () => svc,
      getImageStore: async () => imgStore,
      onPublishToEngine: async () => {},
      log: SILENT_LOG,
    });
    await svc.initFromUpload(new Uint8Array(orig), "char.png");

    const makeReq = (url: string, params: Record<string, string>, init?: RequestInit) =>
      Object.assign(new Request(url, init), { params }) as unknown as Bun.BunRequest;

    try {
      const inspectRes = await routes["/api/sessions/:id/decompose/cleanup/inspect"].POST(
        makeReq("http://localhost/api/sessions/x/decompose/cleanup/inspect", { id: meta.id }, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetLyid: 1 }),
        }),
      );
      expect(inspectRes.status).toBe(200);
      const inspectJson = (await inspectRes.json()) as {
        totalIslands: number;
        artifactFile: string;
        islands: Array<{ id: number }>;
      };
      expect(inspectJson.totalIslands).toBe(1);

      const previewRes = await routes["/api/sessions/:id/decompose/cleanup/preview/:file"].GET(
        makeReq(`http://localhost/p/${inspectJson.artifactFile}`, { id: meta.id, file: inspectJson.artifactFile }),
      );
      expect(previewRes.status).toBe(200);
      expect(previewRes.headers.get("content-type")).toBe("image/png");

      const traversalRes = await routes["/api/sessions/:id/decompose/cleanup/preview/:file"].GET(
        makeReq("http://localhost/p/bad", { id: meta.id, file: "../original.png" }),
      );
      expect(traversalRes.status).toBe(400);

      const eraseRes = await routes["/api/sessions/:id/decompose/cleanup/erase"].POST(
        makeReq("http://localhost/e", { id: meta.id }, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetLyid: 1, islandIds: [inspectJson.islands[0]!.id] }),
        }),
      );
      expect(eraseRes.status).toBe(200);
      const eraseJson = (await eraseRes.json()) as { changed: boolean; affectedPixels: number };
      expect(eraseJson.changed).toBe(true);
      expect(eraseJson.affectedPixels).toBe(36);

      const wipeAllRes = await routes["/api/sessions/:id/decompose/cleanup/erase"].POST(
        makeReq("http://localhost/e", { id: meta.id }, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetLyid: 1, regionRect: { x: 0, y: 0, width: 64, height: 64 } }),
        }),
      );
      expect(wipeAllRes.status).toBe(400);

      const restoreRes = await routes["/api/sessions/:id/decompose/cleanup/restore"].POST(
        makeReq("http://localhost/r", { id: meta.id }, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetLyid: 1, regionRect: { x: 46, y: 10, width: 10, height: 10 } }),
        }),
      );
      expect(restoreRes.status).toBe(200);
      expect(((await restoreRes.json()) as { changed: boolean }).changed).toBe(true);

      const defringeRes = await routes["/api/sessions/:id/decompose/cleanup/defringe"].POST(
        makeReq("http://localhost/d", { id: meta.id }, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetLyid: 1, chokePx: 0, decontaminatePx: 2, alphaCutoff: 10 }),
        }),
      );
      expect(defringeRes.status).toBe(200);

      const healRes = await routes["/api/sessions/:id/decompose/cleanup/heal"].POST(
        makeReq("http://localhost/h", { id: meta.id }, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetLyid: 1, fillRect: { x: 18, y: 18, width: 6, height: 6 } }),
        }),
      );
      expect(healRes.status).toBe(200);

      // 验证完整「画笔擦除 -> Undo(checkout parent) -> Redo(checkout child)」修订闭环
      const beforeErase = await svc.inspect();
      const prevRevId = beforeErase.revId!;
      const brushEraseRes = await routes["/api/sessions/:id/decompose/cleanup/erase"].POST(
        makeReq("http://localhost/e-brush", { id: meta.id }, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            targetLyid: 1,
            maskStrokes: [{ mode: "add", shape: "brush", points: [20, 20, 24, 24], radius: 3 }],
            featherPx: 1,
          }),
        }),
      );
      expect(brushEraseRes.status).toBe(200);
      const brushJson = (await brushEraseRes.json()) as { changed: boolean; revId: string; state: { revId: string; revisions: Array<{ revId: string; parentRevId: string | null }> } };
      expect(brushJson.changed).toBe(true);
      const erasedRevId = brushJson.revId;
      expect(brushJson.state.revisions.find((r) => r.revId === erasedRevId)?.parentRevId).toBe(prevRevId);

      // Undo: checkout parentRevId
      const undoRes = await routes["/api/sessions/:id/decompose/checkout"].POST(
        makeReq("http://localhost/undo", { id: meta.id }, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ revId: prevRevId }),
        }),
      );
      expect(undoRes.status).toBe(200);
      const undoJson = (await undoRes.json()) as { revId: string; state: { revId: string; headRevId: string; revisions: Array<{ revId: string; parentRevId: string | null }> } };
      expect(undoJson.revId).toBe(prevRevId);
      expect(undoJson.state.headRevId).toBe(prevRevId);
      // 不可变历史中 erasedRevId 仍保留且 parentRevId === prevRevId，支撑无损重做
      expect(undoJson.state.revisions.some((r) => r.revId === erasedRevId && r.parentRevId === prevRevId)).toBe(true);

      // Redo: checkout erasedRevId
      const redoRes = await routes["/api/sessions/:id/decompose/checkout"].POST(
        makeReq("http://localhost/redo", { id: meta.id }, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ revId: erasedRevId }),
        }),
      );
      expect(redoRes.status).toBe(200);
      const redoJson = (await redoRes.json()) as { revId: string; state: { headRevId: string } };
      expect(redoJson.revId).toBe(erasedRevId);
      expect(redoJson.state.headRevId).toBe(erasedRevId);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

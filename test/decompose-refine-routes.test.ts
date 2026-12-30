import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionImageStore } from "../src/attachments/image-store";
import { DecomposeService, decomposeRoutes, rgbaBufferToPng } from "../src/decompose";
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

function makeRgbaPng(
  w: number,
  h: number,
  fill: (x: number, y: number) => [number, number, number, number],
): Buffer {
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
  return rgbaBufferToPng({ width: w, height: h, data });
}

describe("拆图 P0/P1 增强路由（ROI / 像素回填 / 仅遮罩 / 归属修正 / 单层重拆）", () => {
  test("全链路覆盖 ROI 局部推理（不误删整画布）、剥离本地后处理键、reassign-mask 与 regenerate-layer", async () => {
    const root = await mkdtemp(join(tmpdir(), "decompose-refine-"));
    const store = new SessionStore(join(root, "sessions"));
    const origPng = makeRgbaPng(64, 64, (x) => (x < 32 ? [20, 180, 240, 255] : [240, 120, 40, 255]));
    const meta = await store.create(
      "精修路由测试",
      new Blob([new Uint8Array(origPng)]),
      "char.png",
      "live2d-editor",
      undefined,
      { engine: "live2d-editor" },
    );

    const seenOpts: Array<Record<string, unknown> | undefined> = [];
    const wingPng = makeRgbaPng(64, 64, (x) => (x >= 8 && x < 28 ? [255, 0, 0, 255] : [0, 0, 0, 0]));
    const personPng = makeRgbaPng(64, 64, (x) => (x >= 20 && x < 48 ? [255, 220, 180, 255] : [0, 0, 0, 0]));
    const roiPartPng = makeRgbaPng(32, 32, () => [100, 100, 100, 255]);
    const regenWingPng = makeRgbaPng(64, 64, (x) => (x >= 10 && x < 30 ? [12, 34, 56, 255] : [0, 0, 0, 0]));
    let mode: "initial" | "roi" | "regen" = "initial";

    const svc = new DecomposeService({
      sessionId: meta.id,
      sessionDir: store.paths(meta.id).root,
      engine: "live2d",
      accelerators: {
        mock: { name: "mock", transport: "mcp-http", url: "http://127.0.0.1:18420/mcp", engine: "ming-image" },
      },
      acceleratorFactory: () => ({
        name: "mock",
        async decompose(input) {
          seenOpts.push(input.options);
          if (mode === "roi") {
            expect(input.width).toBe(32);
            expect(input.height).toBe(32);
            return {
              kind: "layers",
              canvas: { width: 32, height: 32 },
              layers: [{ name: "局部发丝", left: 0, top: 0, png: roiPartPng }],
            };
          }
          if (mode === "regen") {
            return {
              kind: "layers",
              canvas: { width: input.width, height: input.height },
              layers: [
                { name: "杂层", left: 0, top: 0, png: makeRgbaPng(input.width, input.height, () => [0, 255, 0, 255]) },
                { name: "蝶翼重拆", left: 0, top: 0, png: makeRgbaPng(input.width, input.height, (x) => (x < Math.floor(input.width * 0.5) ? [12, 34, 56, 255] : [0, 0, 0, 0])) },
              ],
            };
          }
          // 故意把蝶翼放在人物之后（顶层），验证 autoOrderLayers 自动把蝶翼挪到人物后方
          return {
            kind: "layers",
            canvas: { width: 64, height: 64 },
            layers: [
              { name: "人物主体", left: 0, top: 0, png: personPng },
              { name: "蝶翼", left: 0, top: 0, png: wingPng },
            ],
          };
        },
      }),
    });
    await svc.initFromUpload(new Uint8Array(origPng), "char.png");

    const routes = decomposeRoutes({
      getService: async () => svc,
      getImageStore: async () => new SessionImageStore(store.paths(meta.id).root),
      onPublishToEngine: async () => join(store.paths(meta.id).root, "input.psd"),
      log: SILENT_LOG,
    });
    const server = Bun.serve({ port: 0, routes, fetch: () => new Response("nf", { status: 404 }) });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // 1) 互斥校验：preserveSourcePixels 与 maskOnly 同时为 true 必须报错
      const badPost = await fetch(`${base}/api/sessions/${meta.id}/decompose/accelerate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          acceleratorName: "mock",
          preserveSourcePixels: true,
          maskOnly: true,
        }),
      });
      expect(badPost.status).toBeGreaterThanOrEqual(400);

      // 2) 全图加速：开启 preserveSourcePixels + preserveSourceAlpha + autoOrderLayers
      const acc1 = await fetch(`${base}/api/sessions/${meta.id}/decompose/accelerate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          acceleratorName: "mock",
          preserveSourcePixels: true,
          preserveSourceAlpha: true,
          autoOrderLayers: true,
          options: { resolution: 512, preserveSourcePixels: true },
        }),
      });
      expect(acc1.status).toBe(200);
      const j1 = (await acc1.json()) as {
        state: { layers: Array<{ lyid: number; name: string }> };
        orderMoves: Array<{ name: string }>;
        postProcessMetrics: { restoredPixels: number };
      };
      // 确保发往远端的 options 中已剥离本地后处理键，防止低分辨率端重复后处理
      expect(seenOpts[0]).toEqual({ resolution: 512 });
      expect(j1.state.layers.map((l) => l.name)).toEqual(["蝶翼", "人物主体"]);
      expect(j1.orderMoves.length).toBeGreaterThan(0);
      expect(j1.postProcessMetrics.restoredPixels).toBeGreaterThan(0);

      const wingLyid = j1.state.layers[0]!.lyid;
      const personLyid = j1.state.layers[1]!.lyid;

      // 3) ROI 局部推理：不删除原有蝶翼与人物层
      mode = "roi";
      const accRoi = await fetch(`${base}/api/sessions/${meta.id}/decompose/accelerate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          acceleratorName: "mock",
          roiRect: { x: 16, y: 16, width: 32, height: 32 },
          roiPadPx: 0,
          maskOnly: true,
        }),
      });
      expect(accRoi.status).toBe(200);
      const jRoi = (await accRoi.json()) as { state: { layers: Array<{ lyid: number; name: string }> } };
      expect(jRoi.state.layers.some((l) => l.lyid === wingLyid)).toBe(true);
      expect(jRoi.state.layers.some((l) => l.lyid === personLyid)).toBe(true);
      expect(jRoi.state.layers.some((l) => l.name.startsWith("局部拆层_"))).toBe(true);

      // 4) 多层遮罩归属修正：subtract 扣除蝶翼与人物重叠区
      const reassignRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/reassign-mask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "subtract", targetLyid: wingLyid, maskLyids: [personLyid] }),
      });
      expect(reassignRes.status).toBe(200);
      const jRe = (await reassignRes.json()) as { affectedPixels: number };
      expect(jRe.affectedPixels).toBeGreaterThan(0);

      // 5) 单层局部重拆：保留原 wingLyid 与其余图层不动
      mode = "regen";
      const regenRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/regenerate-layer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetLyid: wingLyid,
          acceleratorName: "mock",
          padPx: 8,
          layerIndex: 2,
          preserveSourcePixels: true,
        }),
      });
      expect(regenRes.status).toBe(200);
      const jRegen = (await regenRes.json()) as { matchedLayerName: string; state: { layers: Array<{ lyid: number }> } };
      expect(jRegen.matchedLayerName).toBe("蝶翼重拆");
      expect(jRegen.state.layers.some((l) => l.lyid === wingLyid)).toBe(true);
      expect(jRegen.state.layers.some((l) => l.lyid === personLyid)).toBe(true);
      void regenWingPng;
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});

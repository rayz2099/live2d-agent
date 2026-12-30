import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { initializeCanvas, readPsd } from "ag-psd";
initializeCanvas((w, h) => createCanvas(w, h) as unknown as HTMLCanvasElement);
import {
  listAcceleratorsFromYaml,
  removeAcceleratorInYaml,
  runManageAcceleratorCli,
  upsertAcceleratorInYaml,
} from "../scripts/manage-accelerator";
import { SessionImageStore } from "../src/attachments/image-store";
import { ConfigError, parseConfig, type AppConfig } from "../src/config";
import {
  DecomposeInpaintAdapter,
  DecomposeService,
  decomposeRoutes,
  rgbaBufferToPng,
  type RgbaBuffer,
} from "../src/decompose";
import { RgbaImage } from "../src/inpaint/image";
import type { ImageEditProvider, ImageEditReq, ImageEditRes } from "../src/inpaint/provider";
import type { Logger } from "../src/log";
import { closePsdDocWorker, encodePngRgba } from "../src/psd-doc";
import { startServer } from "../src/server";
import type { SessionService } from "../src/session/service";
import { Live2dEditorStore } from "../src/live2d-editor/store";
import { SpineEditorStore } from "../src/spine-editor/store";
import { SessionStore } from "../src/session/store";

const BASE_YAML = `
server: { host: 0.0.0.0, port: 10800 }
provider:
  api: openai-responses
  baseUrl: https://example.com/v1
  apiKey: $KEY
  model: test-model
  reasoning: medium
  contextWindow: 1000000
  maxTokens: 128000
image: { model: test-image }
psd2live: { home: ./vendor/psd2live, portRange: [23881, 23890], readyTimeoutMs: 60000 }
logging: { dir: ./logs, level: info }
dataDir: ./data
`;

const SILENT_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
} as unknown as Logger;

function makeTestPng(w: number, h: number, rgba: [number, number, number, number]): Uint8Array {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    data[o] = rgba[0];
    data[o + 1] = rgba[1];
    data[o + 2] = rgba[2];
    data[o + 3] = rgba[3];
  }
  return encodePngRgba({ width: w, height: h, data });
}

function makeBadgePng(): Uint8Array {
  const w = 48;
  const h = 48;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const inBadge = x >= 14 && x < 34 && y >= 14 && y < 34;
      data[o] = inBadge ? 230 : 60;
      data[o + 1] = inBadge ? 50 : 185;
      data[o + 2] = inBadge ? 60 : 95;
      data[o + 3] = 255;
    }
  }
  return encodePngRgba({ width: w, height: h, data });
}

class RouteMockProvider implements ImageEditProvider {
  readonly id = "route-mock";
  readonly defaultModel = "mock-img";

  async edit(req: ImageEditReq): Promise<ImageEditRes> {
    const w = req.target.width;
    const h = req.target.height;
    if (req.prompt.includes("Cleanly remove ONLY the foreground part")) {
      const img = new RgbaImage(w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          img.setPixel(x, y, 60, 185, 95, 255);
        }
      }
      return { provider: this.id, model: this.defaultModel, candidates: [img] };
    }
    if (req.prompt.includes("Reconstruct the occluded underlying area")) {
      const img = req.target.clone();
      for (let i = 0; i < w * h; i++) {
        if (req.editMask.data[i * 4 + 3]! > 0) {
          img.data[i * 4] = 90;
          img.data[i * 4 + 1] = 170;
          img.data[i * 4 + 2] = 210;
          img.data[i * 4 + 3] = 255;
        }
      }
      return { provider: this.id, model: this.defaultModel, candidates: [img] };
    }
    const prop = new RgbaImage(w, h);
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        prop.setPixel(x, y, 245, 210, 45, 255);
      }
    }
    return { provider: this.id, model: this.defaultModel, candidates: [prop] };
  }
}

afterAll(async () => {
  await closePsdDocWorker();
});

describe("Decompose 质量门禁 HTTP 路由（preflight / chroma-key / seam-polish / stress-rsi）", () => {
  test("绿幕 PNG 端到端 HTTP 链路：init -> preflight -> chroma-key -> verify(RMSE=0) -> seam-polish -> stress-rsi -> GET pose-stress.png", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2a-dec-qroutes-"));
    const store = new SessionStore(join(root, "sessions"));
    const meta = await store.create("quality-routes", new Blob(["placeholder"]), "gs.psd", "psd");
    const sessionDir = store.paths(meta.id).root;
    await rm(store.inputPath(meta), { force: true });

    // 96x96 #00FF00 绿幕源图 + 带颗粒纹理居中角色（四周留白 >= 16%）
    const w = 96;
    const h = 96;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const inChar = x >= 20 && x < 76 && y >= 16 && y < 80;
        if (!inChar) {
          data[o] = 0;
          data[o + 1] = 255;
          data[o + 2] = 0;
          data[o + 3] = 255;
        } else {
          const grain = ((x * 29 + y * 13) % 15) - 7;
          data[o] = 215 + grain;
          data[o + 1] = 165 + grain;
          data[o + 2] = 120 + grain;
          data[o + 3] = 255;
        }
      }
    }
    await Bun.write(join(sessionDir, "decompose", "original.png"), encodePngRgba({ width: w, height: h, data }));

    const svc = new DecomposeService({
      sessionId: meta.id,
      sessionDir,
      engine: "live2d",
      inpaintAdapter: new DecomposeInpaintAdapter(new RouteMockProvider()),
    });
    const routes = decomposeRoutes({
      async getService(sid) {
        await store.get(sid);
        return svc;
      },
      async getImageStore(sid) {
        await store.get(sid);
        return new SessionImageStore(store.paths(sid).root);
      },
      async onPublishToEngine(_sid, p) {
        return p;
      },
      log: SILENT_LOG,
    });
    const server = Bun.serve({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // 1) init
      const initRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/init`, { method: "POST" });
      expect(initRes.status).toBe(200);
      const initBody = (await initRes.json()) as { revId: string; layers: Array<{ lyid: number }> };
      const baseLyid = initBody.layers[0]!.lyid;

      // 2) preflight 检测 chroma_green
      const preRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/preflight`, { method: "POST" });
      expect(preRes.status).toBe(200);
      const preJson = (await preRes.json()) as {
        preflight: { backdrop: { kind: string }; score: number };
        state: { latestPreflight: { backdrop: { kind: string } } | null };
      };
      expect(preJson.preflight.backdrop.kind).toBe("chroma_green");
      expect(preJson.state.latestPreflight?.backdrop.kind).toBe("chroma_green");

      // 3) chroma-key 非法 mode 返回 400；正常抠图更新清洁基准并清空旧 RSI
      const badCk = await fetch(`${base}/api/sessions/${meta.id}/decompose/chroma-key`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "magenta" }),
      });
      expect(badCk.status).toBe(400);

      const ckRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/chroma-key`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ padPx: 0 }),
      });
      expect(ckRes.status).toBe(200);
      const ckJson = (await ckRes.json()) as {
        revId: string;
        result: { baselineUpdated: boolean; keyedPixels: number };
        state: { latestRsi: unknown };
      };
      expect(ckJson.revId).toBe("rev-0002");
      expect(ckJson.result.baselineUpdated).toBe(true);
      expect(ckJson.result.keyedPixels).toBeGreaterThan(3000);
      expect(ckJson.state.latestRsi).toBeNull();

      // 4) verify 以清洁后的 rev-0002 为基线，RMSE === 0
      const verRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/verify`, { method: "POST" });
      expect(verRes.status).toBe(200);
      const verJson = (await verRes.json()) as { rsi: { passed: boolean; metrics: { compositeRmse: number } } };
      expect(verJson.rsi.passed).toBe(true);
      expect(verJson.rsi.metrics.compositeRmse).toBe(0);

      // 5) seam-polish 缺少动作参数返回 400；正常精修返回 200 并保留原 lyid
      const badSp = await fetch(`${base}/api/sessions/${meta.id}/decompose/seam-polish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetLyid: baseLyid }),
      });
      expect(badSp.status).toBe(400);

      const spRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/seam-polish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetLyid: baseLyid, edge: "top", featherPx: 6, matchGrain: true }),
      });
      expect(spRes.status).toBe(200);
      const spJson = (await spRes.json()) as { revId: string; state: { layers: Array<{ lyid: number }> } };
      expect(spJson.state.layers.some((l) => l.lyid === baseLyid)).toBe(true);

      // 6) stress-rsi 生成 pose-stress.png 且 GET /rsi/:revId/pose-stress.png 返回 200 image/png
      const stRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/stress-rsi`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxSeamSlitPixels: 12 }),
      });
      expect(stRes.status).toBe(200);
      const stJson = (await stRes.json()) as {
        stressRsi: { revId: string; artifactUrl: string; passed: boolean };
        state: { latestPoseStress: { artifactUrl: string } | null };
      };
      expect(stJson.stressRsi.artifactUrl).toBe(`/api/sessions/${meta.id}/decompose/rsi/${spJson.revId}/pose-stress.png`);
      expect(stJson.state.latestPoseStress?.artifactUrl).toBe(stJson.stressRsi.artifactUrl);

      const pngRes = await fetch(`${base}${stJson.stressRsi.artifactUrl}`);
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get("content-type")).toContain("image/png");
      const pngBytes = new Uint8Array(await pngRes.arrayBuffer());
      // 验证标准 PNG 魔数签名（89 50 4E 47）
      expect(Array.from(pngBytes.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("空白会话支持通过 multipart 上传 PNG 直接初始化拆图并拒绝非法格式", async () => {
    const root = await mkdtemp(join(tmpdir(), "decompose-upload-init-"));
    const store = new SessionStore(join(root, "sessions"));
    const meta = await store.create(
      "空白拆图",
      new Blob([JSON.stringify({ empty: true })]),
      "empty.live2d-editor",
      "live2d-editor",
      undefined,
      { engine: "live2d-editor" },
    );
    const svc = new DecomposeService({
      sessionId: meta.id,
      sessionDir: store.paths(meta.id).root,
      engine: "live2d",
    });
    const routes = decomposeRoutes({
      getService: async () => svc,
      getImageStore: async () => new SessionImageStore(store.paths(meta.id).root),
      onPublishToEngine: async () => join(store.paths(meta.id).root, "input.psd"),
      log: SILENT_LOG,
    });
    const server = Bun.serve({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const st0 = (await (await fetch(`${base}/api/sessions/${meta.id}/decompose`)).json()) as {
        initialized: boolean;
        hasSourceAsset?: boolean;
      };
      expect(st0.initialized).toBe(false);
      expect(st0.hasSourceAsset).toBe(false);

      const badForm = new FormData();
      badForm.append("file", new File(["nope"], "notes.txt", { type: "text/plain" }));
      expect((await fetch(`${base}/api/sessions/${meta.id}/decompose/init`, { method: "POST", body: badForm })).status).toBe(400);

      const okForm = new FormData();
      okForm.append("file", new File([new Uint8Array(makeTestPng(48, 48, [90, 140, 230, 255]))], "girl.png", { type: "image/png" }));
      const okRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/init`, { method: "POST", body: okForm });
      expect(okRes.status).toBe(200);
      const st1 = (await okRes.json()) as { initialized: boolean; hasSourceAsset?: boolean; isFlatSingleLayer: boolean; latestRsi: unknown };
      expect(st1.initialized).toBe(true);
      expect(st1.hasSourceAsset).toBe(true);
      expect(st1.isFlatSingleLayer).toBe(true);
      expect(st1.latestRsi).not.toBeNull();
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});

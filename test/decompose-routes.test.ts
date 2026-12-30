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
  setAcceleratorEnabledInYaml,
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

describe("YAML decompose.accelerators 严格校验", () => {
  test("解析合法 mcp-http 加速器并展开 headers 环境变量", () => {
    const yaml = `${BASE_YAML}
decompose:
  accelerators:
    ming_gpu:
      transport: mcp-http
      url: https://gpu.internal:10900/mcp
      toolName: decompose_layers
      headers:
        Authorization: Bearer $ACC_TOKEN
      timeoutMs: 90000
`;
    const cfg = parseConfig(yaml, "/app/config.yaml", { KEY: "k", ACC_TOKEN: "tok-123" });
    expect(cfg.decompose?.accelerators?.ming_gpu).toEqual({
      name: "ming_gpu",
      transport: "mcp-http",
      url: "https://gpu.internal:10900/mcp",
      toolName: "decompose_layers",
      headers: { Authorization: "Bearer tok-123" },
      timeoutMs: 90000,
    });
  });

  test("非法 transport、协议、未定义环境变量或非正 timeoutMs 抛出 ConfigError", () => {
    const env = { KEY: "k", ACC_TOKEN: "tok" };
    const badTransport = `${BASE_YAML}\ndecompose:\n  accelerators:\n    s: { transport: stdio, url: http://127.0.0.1:9000/mcp }`;
    const badProto = `${BASE_YAML}\ndecompose:\n  accelerators:\n    s: { transport: mcp-http, url: file:///tmp/mcp }`;
    const badTimeout = `${BASE_YAML}\ndecompose:\n  accelerators:\n    s: { transport: mcp-http, url: http://127.0.0.1:9000/mcp, timeoutMs: 0 }`;
    const missingVar = `${BASE_YAML}\ndecompose:\n  accelerators:\n    s: { transport: mcp-http, url: http://127.0.0.1:9000/mcp, headers: { Authorization: $NO_SUCH } }`;

    expect(() => parseConfig(badTransport, "/app/c.yaml", env)).toThrow(ConfigError);
    expect(() => parseConfig(badProto, "/app/c.yaml", env)).toThrow(ConfigError);
    expect(() => parseConfig(badTimeout, "/app/c.yaml", env)).toThrow(ConfigError);
    expect(() => parseConfig(missingVar, "/app/c.yaml", env)).toThrow(ConfigError);
  });
});

describe("Decompose & Images HTTP 路由契约与安全门禁", () => {
  test("全量 /decompose/* 与 /images 端点、真实 MCP 加速、路径穿越拦截与 404/400", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2a-dec-routes-"));
    const store = new SessionStore(join(root, "sessions"));
    const meta = await store.create("route-test", new Blob(["placeholder"]), "char.psd", "psd");
    const sessionDir = store.paths(meta.id).root;
    // 移除占位假文件，使会话从 decompose/original.png 懒初始化
    await rm(store.inputPath(meta), { force: true });
    await Bun.write(join(sessionDir, "decompose", "original.png"), makeBadgePng());

    // 启动本地模拟 Streamable HTTP MCP 加速器服务
    const accLayerPng = rgbaBufferToPng({
      width: 16,
      height: 16,
      data: new Uint8ClampedArray(16 * 16 * 4).fill(200),
    });
    const mcpSrv = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method: string };
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              format: "layers",
              canvas: { width: 48, height: 48 },
              layers: [{ name: "MCP拆出层", left: 4, top: 4, pngBase64: accLayerPng.toString("base64") }],
            },
          },
        });
      },
    });

    const svc = new DecomposeService({
      sessionId: meta.id,
      sessionDir,
      engine: "live2d",
      inpaintAdapter: new DecomposeInpaintAdapter(new RouteMockProvider()),
      accelerators: {
        ming_gpu: {
          name: "ming_gpu",
          transport: "mcp-http",
          url: `http://127.0.0.1:${mcpSrv.port}/mcp`,
        },
      },
    });
    const publishedCalls: Array<{ sid: string; psdPath: string }> = [];

    const routes = decomposeRoutes({
      async getService(sid) {
        await store.get(sid);
        return svc;
      },
      async getImageStore(sid) {
        await store.get(sid);
        return new SessionImageStore(store.paths(sid).root);
      },
      async onPublishToEngine(sid, psdPath) {
        publishedCalls.push({ sid, psdPath });
        return join(store.paths(sid).root, "input.psd");
      },
      getDownloadFilename: async () => "角色原画.psd",
      log: SILENT_LOG,
    });

    const server = Bun.serve({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // 不存在会话返回 404
      const missingRes = await fetch(`${base}/api/sessions/20261119-000000-0000/decompose`);
      expect(missingRes.status).toBe(404);

      // GET /decompose（未初始化）
      const st0 = (await (await fetch(`${base}/api/sessions/${meta.id}/decompose`)).json()) as {
        initialized: boolean;
        isFlatSingleLayer: boolean;
      };
      expect(st0.initialized).toBe(false);
      expect(st0.isFlatSingleLayer).toBe(true);

      // POST /decompose/init
      const initRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/init`, { method: "POST" });
      expect(initRes.status).toBe(200);
      const st1 = (await initRes.json()) as { revId: string; layers: Array<{ lyid: number }> };
      expect(st1.revId).toBe("rev-0001");
      const baseLyid = st1.layers[0]!.lyid;

      // PUT /decompose/plan
      const planRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/plan`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          version: 1,
          characterDesc: "测试角色",
          facing: "front",
          parts: [],
        }),
      });
      expect(planRes.status).toBe(200);

      // POST /images (FormData) & GET /images & GET /images/:imgId
      const imgForm = new FormData();
      const pngBytes = new Uint8Array(makeTestPng(24, 24, [180, 90, 220, 255]));
      imgForm.append("image", new File([pngBytes], "ref-sheet.png", { type: "image/png" }));
      const upRes = await fetch(`${base}/api/sessions/${meta.id}/images`, { method: "POST", body: imgForm });
      expect(upRes.status).toBe(201);
      const uploaded = (await upRes.json()) as { id: string; url: string; width: number; height: number };
      expect(uploaded.width).toBe(24);
      expect(uploaded.url).toBe(`/api/sessions/${meta.id}/images/${uploaded.id}`);

      const listRes = await fetch(`${base}/api/sessions/${meta.id}/images`);
      const listJson = (await listRes.json()) as { images: Array<{ id: string; url: string }> };
      expect(listJson.images.length).toBe(1);

      const getImgRes = await fetch(`${base}${uploaded.url}`);
      expect(getImgRes.status).toBe(200);
      expect(getImgRes.headers.get("content-type")).toContain("image/png");

      // POST /decompose/peel -> GET batch PNG -> 路径穿越拒绝 -> POST /decompose/apply
      const peelRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/peel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetLyid: baseLyid,
          partName: "徽章",
          prompt: "red badge",
          regionRect: { x: 10, y: 10, width: 28, height: 28 },
          referenceImageId: uploaded.id,
          candidateCount: 1,
        }),
      });
      expect(peelRes.status).toBe(200);
      const peelBody = (await peelRes.json()) as {
        batch: { batchId: string; candidates: Array<{ previewUrl: string }> };
      };
      const prevRes = await fetch(`${base}${peelBody.batch.candidates[0]!.previewUrl}`);
      expect(prevRes.status).toBe(200);
      expect(prevRes.headers.get("content-type")).toContain("image/png");

      // 严格拦截路径穿越与非法批次文件名
      const trav1 = await fetch(
        `${base}/api/sessions/${meta.id}/decompose/batches/${peelBody.batch.batchId}/..%2F..%2Fstate.json`,
      );
      expect(trav1.status).toBe(400);
      const trav2 = await fetch(
        `${base}/api/sessions/${meta.id}/decompose/batches/${peelBody.batch.batchId}/cand-0-evil.png`,
      );
      expect(trav2.status).toBe(400);

      const applyPeelRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId: peelBody.batch.batchId, candidateIndex: 0 }),
      });
      expect(applyPeelRes.status).toBe(200);

      // POST /decompose/inpaint & /variant
      const inpRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/inpaint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetLyid: baseLyid,
          maskStrokes: [{ mode: "add", shape: "rect", points: [16, 16, 12, 12] }],
          prompt: "smooth green fill",
          candidateCount: 1,
        }),
      });
      expect(inpRes.status).toBe(200);

      const varRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/variant`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "思考灯泡",
          variantRole: "prop",
          roiRect: { x: 4, y: 4, width: 16, height: 16 },
          prompt: "lightbulb",
          candidateCount: 1,
        }),
      });
      expect(varRes.status).toBe(200);

      // POST /decompose/ops + GET /layers/:lyid.png?full=1
      const opsRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/ops`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ops: [{ op: "rename_node", lyid: baseLyid, name: "主体底图" }], summary: "重命名底图" }),
      });
      expect(opsRes.status).toBe(200);

      const layerPngRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/layers/${baseLyid}.png?full=1`);
      expect(layerPngRes.status).toBe(200);
      expect(layerPngRes.headers.get("content-type")).toContain("image/png");
      const badLayerRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/layers/evil.jpg`);
      expect(badLayerRes.status).toBe(400);

      // POST /decompose/verify + GET /rsi/:revId/:artifact
      const verRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/verify`, { method: "POST" });
      expect(verRes.status).toBe(200);
      const verJson = (await verRes.json()) as {
        rsi: { revId: string; artifacts: { diffUrl: string; contactUrl: string } };
      };
      const diffRes = await fetch(`${base}${verJson.rsi.artifacts.diffUrl}`);
      expect(diffRes.status).toBe(200);
      const badRsiRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/rsi/${verJson.rsi.revId}/secret.txt`);
      expect(badRsiRes.status).toBe(400);

      // POST /decompose/accelerate（未配置报错 vs 已配置成功）
      const badAcc = await fetch(`${base}/api/sessions/${meta.id}/decompose/accelerate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acceleratorName: "unknown-acc" }),
      });
      expect(badAcc.status).toBe(400);

      const okAcc = await fetch(`${base}/api/sessions/${meta.id}/decompose/accelerate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acceleratorName: "ming_gpu" }),
      });
      expect(okAcc.status).toBe(200);

      // POST /decompose/checkout
      const chkRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/checkout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revId: "rev-0001" }),
      });
      expect(chkRes.status).toBe(200);
      const badChk = await fetch(`${base}/api/sessions/${meta.id}/decompose/checkout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revId: "rev-9999" }),
      });
      expect(badChk.status).toBe(404);

      // GET /decompose/psd + POST /decompose/publish
      const dlRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/psd`);
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get("content-type")).toContain("image/vnd.adobe.photoshop");
      const dlPsd = readPsd(new Uint8Array(await dlRes.arrayBuffer()));
      expect(dlPsd.width).toBe(48);

      const pubRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/publish`, { method: "POST" });
      expect(pubRes.status).toBe(200);
      const pubJson = (await pubRes.json()) as { ok: boolean; revId: string; psdPath: string };
      expect(pubJson.ok).toBe(true);
      expect(publishedCalls.length).toBe(1);
    } finally {
      await server.stop(true);
      await mcpSrv.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("POST /api/sessions 支持 live2d-editor 与 spine-editor 单图建项；WS 聊天附图自动落盘并前置 image_id 标注", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2a-flat-ws-"));
    const store = new SessionStore(join(root, "sessions"));
    const receivedPrompts: Array<{ text: string; imgCount: number }> = [];
    const listeners = new Set<(ev: unknown) => void>();
    const fakeHost = {
      busy: false,
      history: () => [],
      subscribe(fn: (ev: unknown) => void) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      send(text: string, images: unknown[]) {
        receivedPrompts.push({ text, imgCount: images.length });
        for (const fn of listeners) {
          fn({ type: "status", busy: true });
          fn({ type: "status", busy: false });
        }
      },
    };
    const sessions = {
      store,
      live2dEditorStore: new Live2dEditorStore(store),
      spineEditorStore: new SpineEditorStore(store),
      create: store.create.bind(store),
      isActive: () => false,
      activateHost: async () => fakeHost,
    } as unknown as SessionService;

    const cfg = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir: root,
      provider: { model: "m" },
    } as AppConfig;
    const server = startServer({ cfg, sessions, log: SILENT_LOG, webDir: root });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // 1) live2d-editor 平面 PNG 建项 -> 初始化 psd-doc/ 单源（零冗余 source.psd / input.psd），按需可导出 1 层 PSD
      const l2dForm = new FormData();
      const l2dPng = new Uint8Array(makeTestPng(32, 32, [120, 200, 160, 255]));
      l2dForm.append("name", "平面角色L2D");
      l2dForm.append("psd", new File([l2dPng], "hero.png", { type: "image/png" }));
      const l2dRes = await fetch(`${base}/api/sessions`, { method: "POST", body: l2dForm });
      expect(l2dRes.status).toBe(201);
      const l2dMeta = (await l2dRes.json()) as { id: string; engine: string; psdName: string; psdBytes: number };
      expect(l2dMeta.engine).toBe("live2d-editor");
      expect(l2dMeta.psdName).toBe("hero.psd");
      expect(l2dMeta.psdBytes).toBeGreaterThan(0);

      const l2dRoot = store.paths(l2dMeta.id).root;
      expect(await Bun.file(join(l2dRoot, "psd-doc", "head.json")).exists()).toBe(true);
      expect(await Bun.file(join(l2dRoot, "live2d-editor", "source.psd")).exists()).toBe(false);
      const l2dPsdDl = await fetch(`${base}/api/sessions/${l2dMeta.id}/decompose/psd`);
      expect(l2dPsdDl.status).toBe(200);
      const parsedL2d = readPsd(new Uint8Array(await l2dPsdDl.arrayBuffer()));
      expect(parsedL2d.width).toBe(32);
      expect(parsedL2d.children?.length).toBe(1);

      const l2dDec = (await (await fetch(`${base}/api/sessions/${l2dMeta.id}/decompose`)).json()) as {
        initialized: boolean;
        isFlatSingleLayer: boolean;
      };
      expect(l2dDec.initialized).toBe(true);
      expect(l2dDec.isFlatSingleLayer).toBe(true);

      // 2) spine-editor 平面 PNG 建项 -> 初始化 spine-editor/project.json + psd-doc/（零冗余 source.psd）
      const spForm = new FormData();
      const spPng = new Uint8Array(makeTestPng(40, 40, [210, 140, 80, 255]));
      spForm.append("name", "平面角色Spine");
      spForm.append("engine", "spine-editor");
      spForm.append("psd", new File([spPng], "spine-hero.png", { type: "image/png" }));
      const spRes = await fetch(`${base}/api/sessions`, { method: "POST", body: spForm });
      expect(spRes.status).toBe(201);
      const spMeta = (await spRes.json()) as { id: string; engine: string };
      expect(spMeta.engine).toBe("spine-editor");
      const spRoot = store.paths(spMeta.id).root;
      expect(await Bun.file(join(spRoot, "psd-doc", "head.json")).exists()).toBe(true);
      expect(await Bun.file(join(spRoot, "spine-editor", "source.psd")).exists()).toBe(false);
      expect(await Bun.file(join(spRoot, "spine-editor", "project.json")).exists()).toBe(true);

      const spDec = (await (await fetch(`${base}/api/sessions/${spMeta.id}/decompose`)).json()) as {
        initialized: boolean;
        isFlatSingleLayer: boolean;
      };
      expect(spDec.initialized).toBe(true);
      expect(spDec.isFlatSingleLayer).toBe(true);

      // 3) WS 对话附图自动落盘并注入 [参考图已落盘 image_id="..." size=WxH]
      const chatPngB64 = Buffer.from(makeTestPng(20, 16, [255, 100, 120, 255])).toString("base64");
      await new Promise<void>((done, fail) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/sessions/${l2dMeta.id}?history=none`);
        const timer = setTimeout(() => {
          ws.close();
          fail(new Error("WS 超时"));
        }, 4000);
        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as { type: string; busy?: boolean };
          if (msg.type === "hello") {
            ws.send(
              JSON.stringify({
                type: "prompt",
                text: "请参考这张角色设定图拆层",
                images: [{ data: chatPngB64, mimeType: "image/png" }],
              }),
            );
          }
          if (msg.type === "status" && msg.busy === false) {
            clearTimeout(timer);
            ws.close();
            done();
          }
        };
        ws.onerror = () => {
          clearTimeout(timer);
          fail(new Error("WS 连接失败"));
        };
      });

      expect(receivedPrompts.length).toBe(1);
      expect(receivedPrompts[0]!.imgCount).toBe(1);
      expect(receivedPrompts[0]!.text).toMatch(/^\[参考图已落盘 image_id="img-[a-z0-9]+-[a-f0-9]+" size=20x16\]\n请参考这张角色设定图拆层$/);

      const savedImgsRes = await fetch(`${base}/api/sessions/${l2dMeta.id}/images`);
      const savedImgs = (await savedImgsRes.json()) as { images: Array<{ id: string; width: number; height: number }> };
      expect(savedImgs.images.length).toBe(1);
      expect(savedImgs.images[0]!.width).toBe(20);
      expect(savedImgs.images[0]!.height).toBe(16);
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("GET /decompose/accelerators/health 返回可达与不可达脱敏状态，POST /accelerate 端到端透传 options", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2a-acc-health-route-"));
    const store = new SessionStore(join(root, "sessions"));
    const meta = await store.create("health-route", new Blob(["placeholder"]), "char.psd", "psd");
    const sessionDir = store.paths(meta.id).root;
    await rm(store.inputPath(meta), { force: true });
    await Bun.write(join(sessionDir, "decompose", "original.png"), makeBadgePng());

    const accLayerPng = rgbaBufferToPng({
      width: 24,
      height: 24,
      data: new Uint8ClampedArray(24 * 24 * 4).fill(210),
    });
    const captured: { sid: string | null; options: unknown } = { sid: null, options: undefined };

    const liveMcp = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (req.method === "GET" && path === "/health") {
          return Response.json({ ok: true, status: "ready", gpu: "RTX 4090", vramFreeMb: 19200 });
        }
        const body = (await req.json()) as {
          id?: number;
          method: string;
          params?: { arguments?: Record<string, unknown> };
        };
        if (body.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } },
            { headers: { "mcp-session-id": "sid-route-77" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        captured.sid = req.headers.get("mcp-session-id");
        captured.options = body.params?.arguments?.options;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              format: "layers",
              canvas: { width: 48, height: 48 },
              layers: [{ name: "角色前景", left: 8, top: 8, pngBase64: accLayerPng.toString("base64") }],
            },
          },
        });
      },
    });

    // 启动后立即关闭以获取确定不可达的本地端口
    const tempDead = Bun.serve({ port: 0, fetch: () => new Response("bye") });
    const deadPort = tempDead.port;
    tempDead.stop(true);

    const svc = new DecomposeService({
      sessionId: meta.id,
      sessionDir,
      engine: "live2d",
      accelerators: {
        ming_gpu: {
          name: "ming_gpu",
          transport: "mcp-http",
          url: `http://127.0.0.1:${liveMcp.port}/mcp`,
          headers: { Authorization: "Bearer super-secret-route-tok" },
        },
        offline_gpu: {
          name: "offline_gpu",
          transport: "mcp-http",
          url: `http://127.0.0.1:${deadPort}/mcp`,
        },
      },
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
      const healthRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/accelerators/health`);
      expect(healthRes.status).toBe(200);
      const rawHealthText = await healthRes.text();
      expect(rawHealthText).not.toContain("super-secret-route-tok");
      expect(rawHealthText).not.toContain("Authorization");

      const healthJson = JSON.parse(rawHealthText) as {
        accelerators: Array<{ name: string; reachable: boolean; status: string; latencyMs: number; error?: string }>;
      };
      expect(healthJson.accelerators.map((a) => a.name)).toEqual(["ming_gpu", "offline_gpu"]);

      const deadEntry = healthJson.accelerators.find((a) => a.name === "offline_gpu")!;
      expect(deadEntry.reachable).toBe(false);
      expect(deadEntry.status).toBe("unreachable");
      expect((deadEntry.error ?? "").length).toBeGreaterThan(0);

      const liveEntry = healthJson.accelerators.find((a) => a.name === "ming_gpu")!;
      expect(liveEntry.reachable).toBe(true);
      expect(liveEntry.status).toBe("ready");
      expect(liveEntry.latencyMs).toBeGreaterThanOrEqual(0);

      const gpuOpts = {
        resolution: 1280,
        resolution_depth: 768,
        inference_steps: 30,
        tblr_split: true,
        seed: 99,
      };
      const accRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/accelerate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acceleratorName: "ming_gpu", options: gpuOpts }),
      });
      expect(accRes.status).toBe(200);
      expect(captured.sid).toBe("sid-route-77");
      expect(captured.options).toEqual(gpuOpts);
    } finally {
      await server.stop(true);
      liveMcp.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("manage-accelerator 脱敏 YAML 配置工具", () => {
  test("list / set / remove 保留既有 provider 密钥与注释，且输出绝不泄露任何密钥", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-manage-acc-"));
    try {
      const env = { KEY: "sk-env-secret", ACC_SECRET: "acc-bearer-secret" };
      const initialYaml = [
        "# 顶部注释必须保留",
        "server: { host: 0.0.0.0, port: 10800 }",
        "provider:",
        "  api: openai-responses",
        "  baseUrl: https://example.com/v1",
        "  apiKey: sk-literal-provider-secret-999",
        "  model: test-model",
        "  reasoning: medium",
        "  contextWindow: 1000000",
        "  maxTokens: 128000",
        "  headers:",
        "    api-key: sk-literal-header-secret-888",
        "image: { model: test-image }",
        "# psd2live 注释",
        "psd2live: { home: ./vendor/psd2live, portRange: [23881, 23890], readyTimeoutMs: 60000 }",
        "logging: { dir: ./logs, level: info }",
        "dataDir: ./data",
        "",
      ].join("\n");

      const cfgPath = join(dir, "config.yaml");
      await Bun.write(cfgPath, initialYaml);

      // 1. 初始 list 为空且不含密钥
      const list0Out = await runManageAcceleratorCli(["--config", cfgPath], env);
      expect(JSON.parse(list0Out)).toEqual([]);
      expect(list0Out).not.toContain("sk-literal-provider-secret-999");
      expect(list0Out).not.toContain("sk-literal-header-secret-888");

      // 2. set 新增 ming_gpu
      const set1Out = await runManageAcceleratorCli(
        ["--config", cfgPath, "set", "ming_gpu", "http://192.168.1.50:18420/mcp", "decompose_layers", "300000"],
        env,
      );
      expect(set1Out).not.toContain("sk-literal-provider-secret-999");
      expect(set1Out).not.toContain("sk-literal-header-secret-888");
      expect(JSON.parse(set1Out)).toEqual([
        {
          name: "ming_gpu",
          transport: "mcp-http",
          url: "http://192.168.1.50:18420/mcp",
          toolName: "decompose_layers",
          timeoutMs: 300000,
        },
      ]);

      const afterSet1 = await Bun.file(cfgPath).text();
      expect(afterSet1).toContain("# 顶部注释必须保留");
      expect(afterSet1).toContain("# psd2live 注释");
      expect(afterSet1).toContain("apiKey: sk-literal-provider-secret-999");
      expect(afterSet1).toContain("api-key: sk-literal-header-secret-888");

      // 3. 已有 headers 鉴权段在更新 URL 时原样保留且绝不打印
      const withAuthHeader = afterSet1.replace(
        "      timeoutMs: 300000",
        "      headers:\n        Authorization: Bearer $ACC_SECRET\n      timeoutMs: 300000",
      );
      const updated = upsertAcceleratorInYaml(
        withAuthHeader,
        cfgPath,
        { name: "ming_gpu", url: "http://192.168.1.51:18420/mcp" },
        env,
      );
      expect(updated.yaml).toContain("Authorization: Bearer $ACC_SECRET");
      expect(updated.yaml).toContain("url: http://192.168.1.51:18420/mcp");
      expect(JSON.stringify(updated.list)).not.toContain("ACC_SECRET");
      expect(JSON.stringify(updated.list)).not.toContain("acc-bearer-secret");
      expect(JSON.stringify(updated.list)).not.toContain("Authorization");

      // 4. 添加第二个加速器后删除第一个，再删除最后一个自动清理空 decompose 块并保持 parseConfig 通过
      const withSecond = upsertAcceleratorInYaml(
        updated.yaml,
        cfgPath,
        { name: "qwen", url: "http://192.168.1.52:18421/mcp", timeoutMs: 240000 },
        env,
      );
      expect(withSecond.list.map((x) => x.name)).toEqual(["ming_gpu", "qwen"]);

      const afterRm1 = removeAcceleratorInYaml(withSecond.yaml, cfgPath, "ming_gpu", env);
      expect(afterRm1.list.map((x) => x.name)).toEqual(["qwen"]);
      expect(afterRm1.yaml).toContain("url: http://192.168.1.52:18421/mcp");

      const afterRm2 = removeAcceleratorInYaml(afterRm1.yaml, cfgPath, "qwen", env);
      expect(afterRm2.list).toEqual([]);
      expect(afterRm2.yaml).not.toContain("decompose:");
      expect(afterRm2.yaml).toContain("# 顶部注释必须保留");
      expect(afterRm2.yaml).toContain("apiKey: sk-literal-provider-secret-999");
      expect(listAcceleratorsFromYaml(afterRm2.yaml, cfgPath, env)).toEqual([]);

      // 5. 移除不存在的加速器与非法 URL 必须显式报错
      expect(() => removeAcceleratorInYaml(afterRm2.yaml, cfgPath, "missing", env)).toThrow("未找到拆图加速器");
      expect(() =>
        upsertAcceleratorInYaml(afterRm2.yaml, cfgPath, { name: "bad", url: "http://user:pass@host/mcp" }, env),
      ).toThrow("禁止内嵌用户名或密码");

      // 6. enabled: false 禁用加速器从运行期排除但保留配置，enable 恢复并保留 url/timeoutMs/注释
      const disabled = setAcceleratorEnabledInYaml(withSecond.yaml, cfgPath, "ming_gpu", false, env);
      expect(disabled.list.map((x) => x.name)).toEqual(["qwen"]);
      expect(disabled.yaml).toContain("enabled: false");
      expect(disabled.yaml).toContain("url: http://192.168.1.51:18420/mcp");
      expect(disabled.yaml).toContain("Authorization: Bearer $ACC_SECRET");
      expect(disabled.yaml).toContain("# 顶部注释必须保留");
      const reEnabled = setAcceleratorEnabledInYaml(disabled.yaml, cfgPath, "ming_gpu", true, env);
      expect(reEnabled.list.map((x) => x.name)).toEqual(["ming_gpu", "qwen"]);
      expect(reEnabled.yaml).toContain("enabled: true");

      // 非布尔 enabled 与禁用条目内的非法字段仍须严格报错
      expect(() =>
        parseConfig(
          `${initialYaml}\ndecompose:\n  accelerators:\n    bad_en: { transport: mcp-http, url: http://127.0.0.1:9000/mcp, enabled: "no" }\n`,
          cfgPath,
          env,
        ),
      ).toThrow(ConfigError);
      expect(() =>
        parseConfig(
          `${initialYaml}\ndecompose:\n  accelerators:\n    bad_url: { transport: mcp-http, url: file:///tmp/mcp, enabled: false }\n`,
          cfgPath,
          env,
        ),
      ).toThrow(ConfigError);

      // CLI disable/enable 原子写回且不泄露密钥
      await Bun.write(cfgPath, withSecond.yaml);
      const cliDisOut = await runManageAcceleratorCli(["--config", cfgPath, "disable", "ming_gpu"], env);
      expect(JSON.parse(cliDisOut).map((x: { name: string }) => x.name)).toEqual(["qwen"]);
      expect(cliDisOut).not.toContain("ACC_SECRET");
      const cliEnOut = await runManageAcceleratorCli(["--config", cfgPath, "enable", "ming_gpu"], env);
      expect(JSON.parse(cliEnOut).map((x: { name: string }) => x.name)).toEqual(["ming_gpu", "qwen"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});


/**
 * 分级 DAG 拆层流水线、SHA-256 原子磁盘缓存、Gemini Interactions 适配器与路由集成单测。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecomposeDiskCache } from "../src/decompose/dag-cache";
import { runTieredDagPipeline, splitLeftRight } from "../src/decompose/dag-pipeline";
import { fastPngEncode, fitFullFrameToInput, hasTransparentCanvasBorder } from "../src/decompose/fast-image";
import { classifyLayerZTier } from "../src/decompose/layer-order";
import { decomposePipelineRoutes } from "../src/decompose/pipeline-routes";
import { DecomposeService } from "../src/decompose/service";
import type { DecomposeAcceleratorPort, RgbaBuffer } from "../src/decompose/types";
import { GeminiInteractionsProvider } from "../src/inpaint/gemini-interactions";
import { probeImageProviderHealth } from "../src/inpaint/openai-images";
import type { Logger } from "../src/log";

const SILENT_LOG = {
  debug() {}, info() {}, warn() {}, error() {},
  child() { return SILENT_LOG; },
} as unknown as Logger;

const tempDirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

function makeSolidRectPng(w: number, h: number, rect: [number, number, number, number], rgba: [number, number, number, number]): Promise<Buffer> {
  const data = new Uint8ClampedArray(w * h * 4);
  const [x0, y0, x1, y1] = rect;
  for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) {
      const o = (y * w + x) * 4;
      data[o] = rgba[0]; data[o + 1] = rgba[1]; data[o + 2] = rgba[2]; data[o + 3] = rgba[3];
    }
  }
  return fastPngEncode({ width: w, height: h, data });
}

describe("DecomposeDiskCache", () => {
  test("SHA-256 hit/miss, prompt change invalidation, corrupt self-heal and LRU eviction", async () => {
    const dir = await makeTemp("l2d-dag-cache-");
    const cache = new DecomposeDiskCache(dir, 2);
    const png1 = await makeSolidRectPng(16, 16, [2, 2, 14, 14], [100, 150, 200, 255]);
    const k1 = await cache.buildKey({ engine: "ming-image", prompt: "p1", inputPng: png1 });
    const k2 = await cache.buildKey({ engine: "ming-image", prompt: "p2", inputPng: png1 });
    const k3 = await cache.buildKey({ engine: "ming-image", prompt: "p3", inputPng: png1 });
    expect(k1).not.toBe(k2);

    await cache.set(k1, { canvas: { width: 16, height: 16 }, layers: [{ name: "a", left: 0, top: 0, png: png1 }] });
    const hit = await cache.get(k1);
    expect(hit?.layers.length).toBe(1);

    // 损坏其中一个 PNG 后应自动自愈清除并返回 null
    await rm(join(dir, `${k1}-layer-0.png`), { force: true });
    expect(await cache.get(k1)).toBeNull();

    // LRU 容量 2 淘汰最老键
    await cache.set(k1, { canvas: { width: 16, height: 16 }, layers: [{ name: "a", left: 0, top: 0, png: png1 }] });
    await cache.set(k2, { canvas: { width: 16, height: 16 }, layers: [{ name: "b", left: 0, top: 0, png: png1 }] });
    await cache.set(k3, { canvas: { width: 16, height: 16 }, layers: [{ name: "c", left: 0, top: 0, png: png1 }] });
    expect(await cache.get(k1)).toBeNull();
    expect(await cache.get(k3)).not.toBeNull();

    // 损坏 meta json 自愈
    await writeFile(join(dir, `${k2}.meta.json`), "{bad json");
    expect(await cache.get(k2)).toBeNull();
  });
});

describe("GeminiInteractionsProvider", () => {
  test("sends Api-Revision and x-goog-api-key without Bearer, validates HTTP 200 without retrying billed responses", async () => {
    const fgPng = await makeSolidRectPng(48, 48, [10, 10, 38, 38], [220, 80, 100, 255]);
    const bgPng = await makeSolidRectPng(48, 48, [0, 0, 48, 48], [250, 250, 250, 255]);
    const thoughtPng = await makeSolidRectPng(48, 48, [0, 0, 48, 48], [10, 20, 30, 255]);
    const seen: { rev: string; auth: string | null; apiKey: string | null; background: unknown } = {
      rev: "",
      auth: "unset",
      apiKey: null,
      background: "unset",
    };
    let calls = 0;
    let mode: "ok" | "jpeg" | "opaque" | "steps" = "ok";

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        calls++;
        seen.rev = req.headers.get("api-revision") ?? "";
        seen.auth = req.headers.get("authorization");
        seen.apiKey = req.headers.get("x-goog-api-key");
        const parsedBody = (await req.json().catch(() => ({}))) as { background?: unknown };
        seen.background = parsedBody.background;
        if (mode === "jpeg") {
          return Response.json({
            outputs: [
              { type: "image", mime_type: "image/png", data: bgPng.toString("base64") },
              { type: "image", mime_type: "image/png", data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64") },
            ],
          });
        }
        if (mode === "opaque") {
          return Response.json({
            outputs: [
              { type: "image", mime_type: "image/png", data: bgPng.toString("base64") },
              { type: "image", mime_type: "image/png", data: bgPng.toString("base64") },
            ],
          });
        }
        if (mode === "steps") {
          return Response.json({
            steps: [
              {
                type: "thought",
                content: [{ type: "image", mime_type: "image/png", data: thoughtPng.toString("base64") }],
              },
              {
                type: "model_output",
                content: [
                  { type: "image", mime_type: "image/png", data: bgPng.toString("base64") },
                  { type: "image", mime_type: "image/png", data: fgPng.toString("base64") },
                ],
              },
            ],
          });
        }
        return Response.json({
          outputs: [
            { type: "image", mime_type: "image/png", data: bgPng.toString("base64") },
            { type: "image", mime_type: "image/png", data: fgPng.toString("base64") },
          ],
        });
      },
    });

    try {
      const prov = new GeminiInteractionsProvider(
        {
          api: "gemini-interactions",
          model: "gemini-nano-banana-3",
          baseUrl: `http://127.0.0.1:${srv.port}/v1beta`,
          apiKey: "k",
          apiRevision: "2026-05-20",
          headers: {},
        },
        SILENT_LOG,
        4,
        1,
      );
      const ok = await prov.decomposeLayers({ imagePng: bgPng, prompt: "split 2", expectedLayers: 2 });
      expect(seen.rev).toBe("2026-05-20");
      expect(seen.auth).toBeNull();
      expect(seen.apiKey).toBe("k");
      expect(seen.background).toBeUndefined();
      expect(ok.layersPng.length).toBe(2);

      // steps 同时含 thought 与 model_output 时，仅提取 model_output 中的图层。
      mode = "steps";
      calls = 0;
      const stepRes = await prov.decomposeLayers({ imagePng: bgPng, prompt: "split 2", expectedLayers: 2 });
      expect(calls).toBe(1);
      expect(stepRes.layersPng.length).toBe(2);
      expect(stepRes.layersPng[0]!.equals(bgPng)).toBe(true);
      expect(stepRes.layersPng[0]!.equals(thoughtPng)).toBe(false);

      // HTTP 200 校验失败必须 noRetry，确保已计费请求只发一次。
      mode = "jpeg";
      calls = 0;
      await expect(prov.decomposeLayers({ imagePng: bgPng, prompt: "split 2", expectedLayers: 2 })).rejects.toThrow("JPEG");
      expect(calls).toBe(1);

      mode = "opaque";
      calls = 0;
      await expect(prov.decomposeLayers({ imagePng: bgPng, prompt: "split 2", expectedLayers: 2 })).rejects.toThrow("透明通道");
      expect(calls).toBe(1);
    } finally {
      srv.stop(true);
    }
  });

  test("probeImageProviderHealth omits Authorization Bearer for gemini-interactions", async () => {
    const seen: { auth: string | null; apiKey: string | null } = { auth: "unset", apiKey: null };
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        seen.auth = req.headers.get("authorization");
        seen.apiKey = req.headers.get("x-goog-api-key");
        return Response.json({ models: [] });
      },
    });
    try {
      const res = await probeImageProviderHealth({
        api: "gemini-interactions",
        model: "gemini-nano-banana-3",
        baseUrl: `http://127.0.0.1:${srv.port}/v1beta`,
        apiKey: "gemini-test-key",
        headers: {},
      });
      expect(res.reachable).toBe(true);
      expect(res.status).toBe("ok");
      expect(seen.auth).toBeNull();
      expect(seen.apiKey).toBe("gemini-test-key");
    } finally {
      srv.stop(true);
    }
  });

  test("background:true async polling retries transient GET 503 and fails cleanly without re-POSTing", async () => {
    const bgPng = await makeSolidRectPng(48, 48, [0, 0, 48, 48], [250, 250, 250, 255]);
    const fgPng = await makeSolidRectPng(48, 48, [10, 10, 38, 38], [220, 80, 100, 255]);
    const thoughtPng = await makeSolidRectPng(48, 48, [0, 0, 48, 48], [10, 20, 30, 255]);
    let postCalls = 0;
    let getCalls = 0;
    let sawBackgroundTrue = false;
    let mode: "ok" | "fail" = "ok";

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname.endsWith("/interactions")) {
          postCalls++;
          const body = (await req.json()) as { background?: boolean };
          sawBackgroundTrue = body.background === true;
          return Response.json({ id: "v1_async", status: "in_progress" });
        }
        if (req.method === "GET" && url.pathname.endsWith("/interactions/v1_async")) {
          getCalls++;
          if (mode === "fail") {
            return Response.json({ id: "v1_async", status: "failed", error: { message: "boom" } });
          }
          if (getCalls === 1) return Response.json({ id: "v1_async", status: "in_progress" });
          if (getCalls === 2) return new Response("upstream unavailable", { status: 503 });
          return Response.json({
            id: "v1_async",
            status: "completed",
            steps: [
              { type: "user_input", content: [{ type: "text", text: "hi" }] },
              { type: "thought", content: [{ type: "image", mime_type: "image/png", data: thoughtPng.toString("base64") }] },
              {
                type: "model_output",
                content: [
                  { type: "image", mime_type: "image/png", data: bgPng.toString("base64") },
                  { type: "image", mime_type: "image/png", data: fgPng.toString("base64") },
                ],
              },
            ],
          });
        }
        return new Response("nf", { status: 404 });
      },
    });

    try {
      const prov = new GeminiInteractionsProvider(
        {
          api: "gemini-interactions",
          model: "gemini-nano-banana-3",
          baseUrl: `http://127.0.0.1:${srv.port}/v1beta`,
          apiKey: "k",
          headers: {},
        },
        SILENT_LOG,
        4,
        5,
        10,
      );
      const res = await prov.decomposeLayers({ imagePng: bgPng, prompt: "split 2", expectedLayers: 2, background: true });
      expect(sawBackgroundTrue).toBe(true);
      expect(postCalls).toBe(1);
      expect(getCalls).toBe(3);
      expect(res.layersPng.length).toBe(2);
      expect(res.layersPng[0]!.equals(bgPng)).toBe(true);
      expect(res.layersPng[1]!.equals(fgPng)).toBe(true);

      mode = "fail";
      postCalls = 0;
      getCalls = 0;
      await expect(prov.decomposeLayers({ imagePng: bgPng, prompt: "split 2", expectedLayers: 2, background: true })).rejects.toThrow("failed");
      expect(postCalls).toBe(1);
      expect(getCalls).toBe(1);
    } finally {
      srv.stop(true);
    }
  });

  test("default stream:true SSE extracts model_output deltas across split chunks and fails cleanly on SSE error", async () => {
    const bgPng = await makeSolidRectPng(48, 48, [0, 0, 48, 48], [250, 250, 250, 255]);
    const fgPng = await makeSolidRectPng(48, 48, [10, 10, 38, 38], [220, 80, 100, 255]);
    const thoughtPng = await makeSolidRectPng(48, 48, [0, 0, 48, 48], [10, 20, 30, 255]);
    let calls = 0;
    let seenUrl = "";
    let seenBody: Record<string, unknown> = {};
    let mode: "ok" | "fail" = "ok";

    const ev = (name: string, payload: unknown) => `event: ${name}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`;

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        calls++;
        seenUrl = req.url;
        seenBody = (await req.json()) as Record<string, unknown>;
        const fullStream =
          mode === "fail"
            ? ev("interaction.created", { event_type: "interaction.created", interaction: { id: "s1" } }) +
              ev("interaction.failed", { event_type: "interaction.failed", error: { message: "quota boom" } })
            : ev("interaction.created", { event_type: "interaction.created", interaction: { id: "s1" } }) +
              ev("step.start", { event_type: "step.start", index: 0, step: { type: "thought" } }) +
              ev("step.delta", { event_type: "step.delta", index: 0, delta: { type: "image", mime_type: "image/png", data: thoughtPng.toString("base64") } }) +
              ev("step.stop", { event_type: "step.stop", index: 0 }) +
              ev("step.start", { event_type: "step.start", index: 1, step: { type: "model_output" } }) +
              ev("step.delta", { event_type: "step.delta", index: 1, delta: { type: "image", mime_type: "image/png", data: bgPng.toString("base64") } }) +
              ev("step.delta", { event_type: "step.delta", index: 1, delta: { type: "image", mime_type: "image/png", data: fgPng.toString("base64") } }) +
              ev("step.stop", { event_type: "step.stop", index: 1 }) +
              ev("interaction.completed", { event_type: "interaction.completed", interaction: { id: "s1", status: "completed" } }) +
              "data: [DONE]\r\n\r\n";

        const bytes = new TextEncoder().encode(fullStream);
        const body = new ReadableStream<Uint8Array>({
          start(ctrl) {
            // 故意按奇数字节分片，验证 \r\n\r\n 跨 chunk 边界解析正确。
            for (let i = 0; i < bytes.length; i += 37) {
              ctrl.enqueue(bytes.subarray(i, Math.min(bytes.length, i + 37)));
            }
            ctrl.close();
          },
        });
        return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
      },
    });

    try {
      const prov = new GeminiInteractionsProvider(
        {
          api: "gemini-interactions",
          model: "gemini-nano-banana-3",
          baseUrl: `http://127.0.0.1:${srv.port}/v1beta`,
          apiKey: "k",
          headers: {},
        },
        SILENT_LOG,
        4,
        5,
        10,
      );
      const res = await prov.decomposeLayers({ imagePng: bgPng, prompt: "split 2", expectedLayers: 2 });
      expect(seenUrl.endsWith("/v1beta/interactions?alt=sse")).toBe(true);
      expect(seenBody.stream).toBe(true);
      expect(seenBody.background).toBeUndefined();
      expect(calls).toBe(1);
      expect(res.layersPng.length).toBe(2);
      expect(res.layersPng[0]!.equals(bgPng)).toBe(true);
      expect(res.layersPng[1]!.equals(fgPng)).toBe(true);

      mode = "fail";
      calls = 0;
      await expect(prov.decomposeLayers({ imagePng: bgPng, prompt: "split 2", expectedLayers: 2 })).rejects.toThrow("quota boom");
      expect(calls).toBe(1);
    } finally {
      srv.stop(true);
    }
  });

  test("sets fetch timeout:false and logs SSE diagnostic counters on error without secrets", async () => {
    const bgPng = await makeSolidRectPng(32, 32, [0, 0, 32, 32], [250, 250, 250, 255]);
    const origFetch = globalThis.fetch;
    const seenTimeouts: unknown[] = [];
    const warns: Array<{ msg: string; meta: Record<string, unknown> }> = [];
    const recLog = {
      debug() {},
      info() {},
      error() {},
      warn(msg: string, meta?: Record<string, unknown>) { warns.push({ msg, meta: meta ?? {} }); },
      child() { return recLog; },
    } as unknown as Logger;

    const enc = new TextEncoder();
    const ev = (name: string, payload: unknown) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
    globalThis.fetch = (async (_url: string | URL | Request, init?: BunFetchRequestInit) => {
      seenTimeouts.push(init?.timeout);
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(enc.encode(ev("step.start", { event_type: "step.start", index: 0, step: { type: "thought" } })));
          ctrl.enqueue(enc.encode(ev("step.delta", { event_type: "step.delta", index: 0, delta: { type: "text", text: "thinking" } })));
          ctrl.enqueue(enc.encode(ev("interaction.failed", { event_type: "interaction.failed", error: { message: "mid-stream fail" } })));
          ctrl.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    try {
      const prov = new GeminiInteractionsProvider(
        {
          api: "gemini-interactions",
          model: "gemini-nano-banana-3",
          baseUrl: "http://127.0.0.1:9/v1beta",
          apiKey: "super-secret-api-key",
          headers: { "x-custom-secret": "should-not-log" },
        },
        recLog,
      );
      await expect(prov.decomposeLayers({ imagePng: bgPng, prompt: "mouth ref", expectedLayers: 1 })).rejects.toThrow("mid-stream fail");
      expect(seenTimeouts).toEqual([false]);
      const hit = warns.find((w) => w.msg === "Gemini Interactions 请求异常");
      expect(hit).toBeDefined();
      expect(hit?.meta.sseFrames).toBe(3);
      expect(hit?.meta.thoughtDeltas).toBe(1);
      expect(typeof hit?.meta.lastEventMs).toBe("number");
      expect(JSON.stringify(hit?.meta)).not.toContain("super-secret-api-key");
      expect(JSON.stringify(hit?.meta)).not.toContain("should-not-log");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("DAG geometry & Z-tier helpers", () => {
  test("fitFullFrameToInput unpads square letterbox via uniform cover-scale + center-crop", async () => {
    // 中心 40x40 亮红块位于 100x100 方图内，还原为 200x150（横）与 150x200（竖）应保持等比居中。
    const sqData = new Uint8ClampedArray(100 * 100 * 4);
    for (let y = 30; y < 70; y++) {
      for (let x = 30; x < 70; x++) {
        const o = (y * 100 + x) * 4;
        sqData[o] = 255; sqData[o + 3] = 255;
      }
    }
    const sq: RgbaBuffer = { width: 100, height: 100, data: sqData };
    const land = await fitFullFrameToInput(sq, 200, 150);
    expect([land.width, land.height]).toEqual([200, 150]);
    expect(land.data[(75 * 200 + 100) * 4 + 3]).toBe(255);
    expect(land.data[(75 * 200 + 50) * 4 + 3]).toBe(0);
    expect(land.data[(75 * 200 + 62) * 4 + 3]).toBe(255);
    // 垂直方向按相同 scale=2.0 放大（40*2=80px 高，居中在 y=35..115），证明未做非等比拉伸。
    expect(land.data[(30 * 200 + 100) * 4 + 3]).toBe(0);
    expect(land.data[(40 * 200 + 100) * 4 + 3]).toBe(255);

    const port = await fitFullFrameToInput(sq, 150, 200);
    expect([port.width, port.height]).toEqual([150, 200]);
    expect(port.data[(100 * 150 + 75) * 4 + 3]).toBe(255);
    expect(port.data[(100 * 150 + 30) * 4 + 3]).toBe(0);
    expect(port.data[(100 * 150 + 40) * 4 + 3]).toBe(255);
  });

  test("hasTransparentCanvasBorder distinguishes transparent cutouts from opaque backdrops", () => {
    const trans: RgbaBuffer = { width: 40, height: 40, data: new Uint8ClampedArray(40 * 40 * 4) };
    expect(hasTransparentCanvasBorder(trans)).toBe(true);
    const opData = new Uint8ClampedArray(40 * 40 * 4);
    for (let i = 3; i < opData.length; i += 4) opData[i] = 255;
    expect(hasTransparentCanvasBorder({ width: 40, height: 40, data: opData })).toBe(false);
  });

  test("classifyLayerZTier orders DAG semantic names bottom-to-top", () => {
    expect(classifyLayerZTier("back_wings_R").tier).toBe(20);
    expect(classifyLayerZTier("back_wings_L").tier).toBe(20);
    expect(classifyLayerZTier("back_hair").tier).toBe(30);
    expect(classifyLayerZTier("body_torso").tier).toBe(45);
    expect(classifyLayerZTier("hair_side_R").tier).toBe(86);
    expect(classifyLayerZTier("hair_bangs").tier).toBe(86);
    expect(classifyLayerZTier("headwear").tier).toBe(93);
  });
});

describe("Tiered DAG pipeline & HTTP routes", () => {
  test("splitLeftRight splits symmetric eye pair at minimum-alpha gap", () => {
    const data = new Uint8ClampedArray(100 * 40 * 4);
    for (let y = 10; y < 30; y++) {
      for (let x = 15; x < 35; x++) data[(y * 100 + x) * 4 + 3] = 255;
      for (let x = 65; x < 85; x++) data[(y * 100 + x) * 4 + 3] = 255;
    }
    const halves = splitLeftRight({ width: 100, height: 40, data }, "eye_sclera");
    expect(halves.map((h) => h.name)).toEqual(["eye_sclera_R", "eye_sclera_L"]);
  });

  test("gemini-interactions runs P2 || P3 in parallel, continues long tails, hits cache on 2nd run", async () => {
    const dir = await makeTemp("l2d-dag-e2e-");
    const cacheDir = await makeTemp("l2d-dag-cache-e2e-");
    const cw = 200, ch = 260;
    const origPng = await makeSolidRectPng(cw, ch, [20, 20, 180, 240], [210, 170, 150, 255]);
    await Bun.write(join(dir, "decompose", "original.png"), origPng);

    let inFlightHead = 0;
    let maxInFlightHead = 0;
    let remoteCalls = 0;

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        remoteCalls++;
        const body = (await req.json()) as { input: Array<{ type: string; text?: string }> };
        const prompt = body.input.find((p) => p.type === "text")?.text ?? "";
        const mk = (r: [number, number, number, number], col: [number, number, number, number], w = cw, h = ch) =>
          makeSolidRectPng(w, h, r, col).then((b) => ({ type: "image", mime_type: "image/png", data: b.toString("base64") }));

        if (prompt.includes("7 pixel-aligned PNG layers for 2D skeletal")) {
          // Pass 1: 7 layers (含左右双翼 back_wings，供自动拆分 back_wings_R/L)
          const outs = await Promise.all([
            mk([0, 0, cw, ch], [250, 250, 255, 255]), // background（原画边缘透明时应被跳过）
            mk([10, 40, 190, 190], [230, 235, 250, 255]), // back_wings
            mk([45, 20, 155, 220], [160, 60, 80, 255]), // back_hair
            mk([60, 110, 140, 235], [80, 100, 180, 255]), // body_torso
            mk([25, 115, 65, 200], [220, 180, 160, 255]), // arms_hands
            mk([55, 18, 145, 190], [240, 200, 180, 255]), // head_whole (extends down for side hair!)
            mk([75, 10, 125, 32], [250, 210, 80, 255]), // headwear
          ]);
          return Response.json({ outputs: outs });
        }
        if (prompt.includes("preserving the exact original expression") || prompt.includes("layered swaying physics")) {
          inFlightHead++;
          maxInFlightHead = Math.max(maxInFlightHead, inFlightHead);
          await new Promise((r) => setTimeout(r, 80));
          inFlightHead--;
          const w = 104, h = 104;
          const outs = prompt.includes("preserving the exact original expression")
            ? await Promise.all([
                mk([0, 0, w, h], [100, 100, 100, 255], w, h),
                mk([20, 20, 84, 84], [245, 215, 195, 255], w, h), // face_base
                mk([24, 30, 80, 38], [120, 60, 40, 255], w, h), // brows_pair
                mk([24, 42, 80, 62], [60, 40, 80, 255], w, h), // eyes_whole
                mk([44, 68, 60, 78], [200, 120, 120, 255], w, h), // nose_mouth
              ])
            : await Promise.all([
                mk([0, 0, w, h], [200, 200, 200, 255], w, h),
                mk([22, 12, 82, 40], [180, 60, 80, 255], w, h), // hair_bangs
                mk([12, 20, 32, 95], [170, 50, 70, 255], w, h), // hair_side_R
                mk([72, 20, 92, 95], [170, 50, 70, 255], w, h), // hair_side_L
                mk([20, 20, 84, 90], [120, 35, 50, 255], w, h), // rear_hair_underlay
              ]);
          return Response.json({ outputs: outs });
        }
        // Pass 4: eyes 6 layers
        const ew = 78, eh = 78;
        const eyeOuts = await Promise.all([
          mk([0, 0, ew, eh], [245, 215, 195, 255], ew, eh),
          mk([10, 25, 32, 50], [252, 252, 252, 255], ew, eh), // sclera
          mk([14, 28, 28, 46], [100, 140, 220, 255], ew, eh), // iris
          mk([18, 30, 24, 36], [255, 255, 255, 255], ew, eh), // highlights
          mk([10, 23, 32, 29], [40, 20, 30, 255], ew, eh), // upper lash
          mk([10, 47, 32, 51], [80, 50, 60, 255], ew, eh), // lower lash
        ]);
        return Response.json({ outputs: eyeOuts });
      },
    });

    try {
      const svc = new DecomposeService({
        sessionId: "dag-test",
        sessionDir: dir,
        engine: "live2d",
        cacheDir,
        imageConfig: {
          api: "gemini-interactions",
          model: "gemini-nano-banana-3",
          baseUrl: `http://127.0.0.1:${srv.port}/v1beta`,
          apiKey: "k",
          headers: {},
        },
        log: SILENT_LOG,
      });
      await svc.init();

      const res1 = await svc.runPipelineSync({ tier: "standard", backend: "auto" });
      expect(res1.backendUsed).toBe("gemini-interactions");
      expect(res1.layerCount).toBeGreaterThanOrEqual(12);
      expect(maxInFlightHead).toBe(2); // 证明 P2 ∥ P3 真正并行！
      expect(res1.notes.some((n) => n.includes("占位背景层"))).toBe(true);
      const stateAfter = await svc.inspect();
      const names = stateAfter.layers.map((n) => n.name);
      expect(names).not.toContain("background");
      expect(names).toContain("back_wings_R");
      expect(names).toContain("back_wings_L");
      const callsRun1 = remoteCalls;
      expect(callsRun1).toBe(4);

      // 二次重跑完全命中磁盘 SHA-256 缓存，0 次远端调用
      const res2 = await svc.runPipelineSync({ tier: "standard", backend: "gemini-interactions" });
      expect(remoteCalls).toBe(callsRun1);
      expect(res2.cacheHits).toEqual(expect.arrayContaining(["p1_body", "p2_face", "p3_hair", "p4_eyes"]));

      // HTTP 路由 smoke check
      const routes = decomposePipelineRoutes({ getService: async () => svc, log: SILENT_LOG });
      const server = Bun.serve({ port: 0, routes, fetch: () => new Response("nf", { status: 404 }) });
      try {
        const auditRes = await fetch(`http://127.0.0.1:${server.port}/api/sessions/dag-test/decompose/audit-l2d`, { method: "POST" });
        expect(auditRes.status).toBe(200);
        const healRes = await fetch(`http://127.0.0.1:${server.port}/api/sessions/dag-test/decompose/heal-pinholes`, { method: "POST" });
        expect(healRes.status).toBe(200);
      } finally {
        await server.stop(true);
      }
    } finally {
      srv.stop(true);
    }
  });

  test("hybrid mode infers head box when P1 ming-image returns 4 generic layer_01..04 layers", async () => {
    const dir = await makeTemp("l2d-dag-hybrid-");
    const cacheDir = await makeTemp("l2d-dag-hybrid-cache-");
    const cw = 200, ch = 260;
    const origPng = await makeSolidRectPng(cw, ch, [20, 20, 180, 240], [210, 170, 150, 255]);
    await Bun.write(join(dir, "decompose", "original.png"), origPng);

    let headCalls = 0;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { input: Array<{ type: string; text?: string }> };
        const prompt = body.input.find((p) => p.type === "text")?.text ?? "";
        const mk = (r: [number, number, number, number], col: [number, number, number, number], w: number, h: number) =>
          makeSolidRectPng(w, h, r, col).then((b) => ({ type: "image", mime_type: "image/png", data: b.toString("base64") }));

        if (prompt.includes("7 pixel-aligned PNG layers for 2D skeletal")) {
          const outs = await Promise.all([
            mk([0, 0, cw, ch], [250, 250, 255, 255], cw, ch),
            mk([10, 40, 190, 190], [230, 235, 250, 255], cw, ch),
            mk([45, 20, 155, 220], [160, 60, 80, 255], cw, ch),
            mk([60, 110, 140, 235], [80, 100, 180, 255], cw, ch),
            mk([25, 115, 65, 200], [220, 180, 160, 255], cw, ch),
            mk([55, 18, 145, 190], [240, 200, 180, 255], cw, ch),
            mk([75, 10, 125, 32], [250, 210, 80, 255], cw, ch),
          ]);
          return Response.json({ outputs: outs });
        }

        if (prompt.includes("preserving the exact original expression") || prompt.includes("layered swaying physics")) {
          headCalls++;
          const w = 104, h = 104;
          const outs = prompt.includes("preserving the exact original expression")
            ? await Promise.all([
                mk([0, 0, w, h], [100, 100, 100, 255], w, h),
                mk([20, 20, 84, 84], [245, 215, 195, 255], w, h),
                mk([24, 30, 80, 38], [120, 60, 40, 255], w, h),
                mk([24, 42, 80, 62], [60, 40, 80, 255], w, h),
                mk([44, 68, 60, 78], [200, 120, 120, 255], w, h),
              ])
            : await Promise.all([
                mk([0, 0, w, h], [200, 200, 200, 255], w, h),
                mk([22, 12, 82, 40], [180, 60, 80, 255], w, h),
                mk([12, 20, 32, 95], [170, 50, 70, 255], w, h),
                mk([72, 20, 92, 95], [170, 50, 70, 255], w, h),
                mk([20, 20, 84, 90], [120, 35, 50, 255], w, h),
              ]);
          return Response.json({ outputs: outs });
        }
        const ew = 78, eh = 78;
        const eyeOuts = await Promise.all([
          mk([0, 0, ew, eh], [245, 215, 195, 255], ew, eh),
          mk([10, 25, 32, 50], [252, 252, 252, 255], ew, eh),
          mk([14, 28, 28, 46], [100, 140, 220, 255], ew, eh),
          mk([18, 30, 24, 36], [255, 255, 255, 255], ew, eh),
          mk([10, 23, 32, 29], [40, 20, 30, 255], ew, eh),
          mk([10, 47, 32, 51], [80, 50, 60, 255], ew, eh),
        ]);
        return Response.json({ outputs: eyeOuts });
      },
    });

    try {
      const genericPng = await makeSolidRectPng(cw, ch, [20, 20, 180, 240], [140, 120, 160, 255]);
      const svc = new DecomposeService({
        sessionId: "dag-hybrid",
        sessionDir: dir,
        engine: "live2d",
        cacheDir,
        accelerators: {
          "ming-image": { name: "ming-image", transport: "mcp-http", url: "http://127.0.0.1:18420/mcp", engine: "ming-image" },
        },
        acceleratorFactory: () => ({
          name: "ming-image",
          async decompose() {
            return {
              kind: "layers",
              canvas: { width: cw, height: ch },
              layers: [
                { name: "layer_01", left: 0, top: 0, png: genericPng },
                { name: "layer_02", left: 0, top: 0, png: genericPng },
                { name: "layer_03", left: 0, top: 0, png: genericPng },
                { name: "layer_04", left: 0, top: 0, png: genericPng },
              ],
            };
          },
        }),
        imageConfig: {
          api: "gemini-interactions",
          model: "gemini-nano-banana-3",
          baseUrl: `http://127.0.0.1:${srv.port}/v1beta`,
          apiKey: "k",
          headers: {},
        },
        log: SILENT_LOG,
      });
      await svc.init();
      // auto 在同时配置 ming-image 与 gemini-interactions 时优先直走 gemini-interactions，显式 hybrid 仍可用。
      const autoRes = await svc.runPipelineSync({ tier: "standard", backend: "auto", acceleratorName: "ming-image" });
      expect(autoRes.backendUsed).toBe("gemini-interactions");
      headCalls = 0;
      const res = await svc.runPipelineSync({ tier: "standard", backend: "hybrid", acceleratorName: "ming-image" });
      expect(res.backendUsed).toBe("hybrid");
      expect(headCalls).toBe(2);
      expect(res.notes.some((n) => n.includes("上身推导头部框"))).toBe(true);
    } finally {
      srv.stop(true);
    }
  });

  test("commercial tier runs mouth chain and closed eyes concurrently and keeps deterministic variant order", async () => {
    const dir = await makeTemp("l2d-dag-comm-");
    const cacheDir = await makeTemp("l2d-dag-comm-cache-");
    const cw = 200, ch = 260;
    const origPng = await makeSolidRectPng(cw, ch, [20, 20, 180, 240], [210, 170, 150, 255]);
    await Bun.write(join(dir, "decompose", "original.png"), origPng);

    let inFlightCommercial = 0;
    let maxInFlightCommercial = 0;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { input: Array<{ type: string; text?: string }> };
        const prompt = body.input.find((p) => p.type === "text")?.text ?? "";
        const mk = (r: [number, number, number, number], col: [number, number, number, number], w: number, h: number) =>
          makeSolidRectPng(w, h, r, col).then((b) => ({ type: "image", mime_type: "image/png", data: b.toString("base64") }));

        if (prompt.includes("7 pixel-aligned PNG layers for 2D skeletal")) {
          return Response.json({
            outputs: await Promise.all([
              mk([0, 0, cw, ch], [250, 250, 255, 255], cw, ch),
              mk([10, 40, 190, 190], [230, 235, 250, 255], cw, ch),
              mk([45, 20, 155, 220], [160, 60, 80, 255], cw, ch),
              mk([60, 110, 140, 235], [80, 100, 180, 255], cw, ch),
              mk([25, 115, 65, 200], [220, 180, 160, 255], cw, ch),
              mk([55, 18, 145, 190], [240, 200, 180, 255], cw, ch),
              mk([75, 10, 125, 32], [250, 210, 80, 255], cw, ch),
            ]),
          });
        }
        if (prompt.includes("preserving the exact original expression")) {
          const w = 104, h = 104;
          return Response.json({
            outputs: await Promise.all([
              mk([0, 0, w, h], [100, 100, 100, 255], w, h),
              mk([20, 20, 84, 84], [245, 215, 195, 255], w, h),
              mk([24, 30, 80, 38], [120, 60, 40, 255], w, h),
              mk([24, 42, 80, 62], [60, 40, 80, 255], w, h),
              mk([44, 68, 60, 78], [200, 120, 120, 255], w, h),
            ]),
          });
        }
        if (prompt.includes("layered swaying physics")) {
          const w = 104, h = 104;
          return Response.json({
            outputs: await Promise.all([
              mk([0, 0, w, h], [200, 200, 200, 255], w, h),
              mk([22, 12, 82, 40], [180, 60, 80, 255], w, h),
              mk([12, 20, 32, 95], [170, 50, 70, 255], w, h),
              mk([72, 20, 92, 95], [170, 50, 70, 255], w, h),
              mk([20, 20, 84, 90], [120, 35, 50, 255], w, h),
            ]),
          });
        }
        if (prompt.includes("clean neutral open oval speaking pose")) {
          inFlightCommercial++;
          maxInFlightCommercial = Math.max(maxInFlightCommercial, inFlightCommercial);
          try {
            await Bun.sleep(60);
            return Response.json({ outputs: [await mk([20, 20, 84, 84], [240, 205, 190, 255], 104, 104)] });
          } finally {
            inFlightCommercial--;
          }
        }
        if (prompt.includes("Using the second reference image showing the open mouth")) {
          const w = 104, h = 104;
          return Response.json({
            outputs: await Promise.all([
              mk([0, 0, w, h], [240, 205, 190, 255], w, h),
              mk([42, 66, 62, 82], [90, 25, 35, 255], w, h),
              mk([44, 67, 60, 72], [250, 250, 245, 255], w, h),
              mk([45, 75, 59, 81], [220, 110, 120, 255], w, h),
              mk([41, 65, 63, 83], [140, 50, 55, 255], w, h),
            ]),
          });
        }
        if (prompt.includes("showing both eyes gently closed")) {
          inFlightCommercial++;
          maxInFlightCommercial = Math.max(maxInFlightCommercial, inFlightCommercial);
          try {
            await Bun.sleep(60);
            const ew = 78, eh = 78;
            return Response.json({
              outputs: await Promise.all([
                mk([0, 0, ew, eh], [245, 215, 195, 255], ew, eh),
                mk([10, 32, 68, 42], [40, 20, 30, 255], ew, eh),
              ]),
            });
          } finally {
            inFlightCommercial--;
          }
        }
        const ew = 78, eh = 78;
        return Response.json({
          outputs: await Promise.all([
            mk([0, 0, ew, eh], [245, 215, 195, 255], ew, eh),
            mk([10, 25, 32, 50], [252, 252, 252, 255], ew, eh),
            mk([14, 28, 28, 46], [100, 140, 220, 255], ew, eh),
            mk([18, 30, 24, 36], [255, 255, 255, 255], ew, eh),
            mk([10, 23, 32, 29], [40, 20, 30, 255], ew, eh),
            mk([10, 47, 32, 51], [80, 50, 60, 255], ew, eh),
          ]),
        });
      },
    });

    try {
      const svc = new DecomposeService({
        sessionId: "dag-comm",
        sessionDir: dir,
        engine: "live2d",
        cacheDir,
        imageConfig: {
          api: "gemini-interactions",
          model: "gemini-nano-banana-3",
          baseUrl: `http://127.0.0.1:${srv.port}/v1beta`,
          apiKey: "k",
          headers: {},
        },
        log: SILENT_LOG,
      });
      await svc.init();
      const res = await svc.runPipelineSync({ tier: "commercial", backend: "gemini-interactions" });
      expect(res.tier).toBe("commercial");
      expect(maxInFlightCommercial).toBe(2);
      const st = await svc.inspect();
      const variantNames = st.layers.filter((l) => l.variantRole === "variant").map((l) => l.name);
      expect(variantNames).toEqual([
        "mouth_cavity",
        "mouth_teeth",
        "mouth_tongue",
        "mouth_lip_open",
        "eye_closed_R",
        "eye_closed_L",
      ]);
      expect(st.layers.filter((l) => l.variantRole === "variant").every((l) => l.hidden)).toBe(true);
    } finally {
      srv.stop(true);
    }
  });

  test("ming-image high-res canvas layers with large offsets rescale to input canvas without dropping", async () => {
    const dir = await makeTemp("l2d-dag-hires-");
    const cacheDir = await makeTemp("l2d-dag-hires-cache-");
    // 原画 160x160，但加速器在 1024x1024 画布上推理并返回偏移 (left=320, top=320) 的局部图层
    const origPng = await makeSolidRectPng(160, 160, [50, 50, 110, 110], [210, 160, 140, 255]);
    await Bun.write(join(dir, "decompose", "original.png"), origPng);

    const cropTile = await makeSolidRectPng(384, 384, [0, 0, 384, 384], [210, 160, 140, 255]);
    const svc = new DecomposeService({
      sessionId: "dag-hires",
      sessionDir: dir,
      engine: "live2d",
      cacheDir,
      accelerators: {
        "ming-image": {
          name: "ming-image",
          transport: "mcp-http",
          url: "http://127.0.0.1:1/mcp",
          toolName: "decompose_layers",
          engine: "ming-image",
          timeoutMs: 10000,
        },
      },
      acceleratorFactory: () => ({
        name: "ming-image",
        health: async () => ({ name: "ming-image", url: "http://127.0.0.1:1/mcp", toolName: "decompose_layers", reachable: true, status: "ok", latencyMs: 1 }),
        decompose: async () => ({
          kind: "layers",
          canvas: { width: 1024, height: 1024 },
          layers: [
            { name: "layer_01", left: 320, top: 320, png: cropTile },
            { name: "layer_02", left: 320, top: 320, png: cropTile },
          ],
        }),
      }),
      log: SILENT_LOG,
    });
    await svc.init();
    const res = await svc.runPipelineSync({
      tier: "standard",
      backend: "ming-image",
      customParts: ["main_body"],
    });
    expect(res.layerCount).toBeGreaterThanOrEqual(1);
    const st = await svc.inspect();
    const body = st.layers.find((l) => l.name === "main_body");
    expect(body).toBeTruthy();
    expect(body!.width).toBeGreaterThan(20);
    expect(body!.height).toBeGreaterThan(20);
  });
});

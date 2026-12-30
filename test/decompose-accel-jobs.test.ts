import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionImageStore } from "../src/attachments/image-store";
import { parseConfig } from "../src/config";
import {
  convertBbox1000ToCanvasRect,
  DecomposeService,
  decomposeRoutes,
  McpHttpDecomposeAccelerator,
  rgbaBufferToPng,
} from "../src/decompose";
import type { AcceleratorProgress } from "../src/decompose/types";
import type { Logger } from "../src/log";
import { SessionStore } from "../src/session/store";
import { SettingsStore } from "../src/settings/store";

const SILENT_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
} as unknown as Logger;

function makePng(w: number, h: number, rgba: [number, number, number, number]): Buffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgba[0];
    data[i * 4 + 1] = rgba[1];
    data[i * 4 + 2] = rgba[2];
    data[i * 4 + 3] = rgba[3];
  }
  return rgbaBufferToPng({ width: w, height: h, data });
}

describe("统一异步拆图 MCP 客户端与服务端链路", () => {
  test("convertBbox1000ToCanvasRect 严格换算并拒绝越界/倒置框", () => {
    expect(convertBbox1000ToCanvasRect([100, 200, 600, 800], 1000, 500)).toEqual({
      x: 100,
      y: 100,
      width: 500,
      height: 300,
    });
    expect(() => convertBbox1000ToCanvasRect([500, 0, 500, 100], 100, 100)).toThrow("越界或倒置");
    expect(() => convertBbox1000ToCanvasRect([-1, 0, 100, 100], 100, 100)).toThrow("越界或倒置");
    expect(() => convertBbox1000ToCanvasRect([0, 0, 1001, 100], 100, 100)).toThrow("越界或倒置");
  });

  test("McpHttpDecomposeAccelerator 支持异步 submit/status/result、cancel 与 /health 分类解析", async () => {
    const samplePng = makePng(24, 24, [120, 180, 240, 255]);
    const calls: string[] = [];
    let pollCount = 0;
    let cancelReceived = false;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/health") {
          return Response.json({
            status: "ok",
            supportsAsync: true,
            defaultEngine: "ming-image",
            gpu: { available: true, name: "RTX 4090", memoryFreeMb: 22000, memoryTotalMb: 24564 },
            engines: [
              { id: "ming-image", name: "Ming 0.2", category: "macro_layered", description: "宏观分层", available: true },
              { id: "ming-image-hd", name: "Ming 0.2 HD", category: "macro_layered", description: "高清分层", available: true },
            ],
          });
        }
        const body = (await req.json()) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } },
            { headers: { "Mcp-Session-Id": "sid-async-1" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "decompose_submit" },
                { name: "decompose_status" },
                { name: "decompose_result" },
                { name: "decompose_cancel" },
                { name: "decompose_layers" },
              ],
            },
          });
        }
        const tName = body.params?.name ?? "";
        calls.push(tName);
        if (tName === "decompose_submit") {
          expect(body.params?.arguments?.engine).toBe("ming-image");
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { structuredContent: { job_id: "job-1", status: "queued", phase: "queued", queue_position: 1 } },
          });
        }
        if (tName === "decompose_status") {
          pollCount++;
          const done = pollCount >= 2;
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                job_id: "job-1",
                status: done ? "done" : "running",
                phase: done ? "done" : "stage2",
                elapsed_sec: done ? 1.5 : 0.8,
              },
            },
          });
        }
        if (tName === "decompose_result") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                format: "layers",
                canvas: { width: 24, height: 24 },
                layers: [{ name: "Background", left: 0, top: 0, pngBase64: samplePng.toString("base64") }],
              },
            },
          });
        }
        if (tName === "decompose_cancel") {
          cancelReceived = true;
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { structuredContent: { job_id: "job-1", status: "cancelled" } },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } });
      },
    });

    try {
      const client = new McpHttpDecomposeAccelerator({
        name: "local_decompose",
        transport: "mcp-http",
        url: `http://127.0.0.1:${server.port}/mcp`,
        engine: "ming-image",
        timeoutMs: 30_000,
      });

      const health = await client.probeHealth();
      expect(health.reachable).toBe(true);
      expect(health.supportsAsync).toBe(true);
      expect(health.engines?.length).toBe(2);
      expect(health.engines?.[0]?.category).toBe("macro_layered");
      expect(health.gpu?.name).toBe("RTX 4090");

      const progress: AcceleratorProgress[] = [];
      const out = await client.decompose({
        imagePng: samplePng,
        width: 24,
        height: 24,
        onProgress: (p) => progress.push(p),
      });
      expect(out.kind).toBe("layers");
      expect(calls).toEqual(["decompose_submit", "decompose_status", "decompose_status", "decompose_result"]);
      expect(progress.some((p) => p.phase === "stage2")).toBe(true);

      // 测试取消信号触发 decompose_cancel
      pollCount = -100;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 120);
      await expect(
        client.decompose({ imagePng: samplePng, width: 24, height: 24, signal: ac.signal }),
      ).rejects.toThrow("已取消");
      expect(cancelReceived).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("路由支持 /accelerate/jobs 提交、查询与取消，且 /peel 拦截 regionRect 与 bbox1000 互斥", async () => {
    const root = await mkdtemp(join(tmpdir(), "decompose-accel-routes-"));
    const store = new SessionStore(join(root, "sessions"));
    const meta = await store.create(
      "异步路由测试",
      new Blob([new Uint8Array(makePng(32, 32, [100, 120, 200, 255]))]),
      "char.png",
      "live2d-editor",
      undefined,
      { engine: "live2d-editor" },
    );
    const sampleLayerPng = makePng(32, 32, [255, 80, 120, 255]);
    const svc = new DecomposeService({
      sessionId: meta.id,
      sessionDir: store.paths(meta.id).root,
      engine: "live2d",
      accelerators: {
        fake_acc: { name: "fake_acc", transport: "mcp-http", url: "http://127.0.0.1:19999/mcp", engine: "ming-image" },
      },
      acceleratorFactory: () => ({
        name: "fake_acc",
        async decompose(input) {
          input.onProgress?.({ status: "running", phase: "stage1", remoteJobId: "r-1" });
          await new Promise((r) => setTimeout(r, 40));
          return {
            kind: "layers",
            canvas: { width: 32, height: 32 },
            layers: [{ name: "主体", left: 0, top: 0, png: sampleLayerPng }],
          };
        },
      }),
    });
    await svc.initFromUpload(new Uint8Array(makePng(32, 32, [100, 120, 200, 255])), "char.png");
    const routes = decomposeRoutes({
      getService: async () => svc,
      getImageStore: async () => new SessionImageStore(store.paths(meta.id).root),
      onPublishToEngine: async () => join(store.paths(meta.id).root, "input.psd"),
      log: SILENT_LOG,
    });
    const server = Bun.serve({ port: 0, routes, fetch: () => new Response("nf", { status: 404 }) });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // regionRect 与 bbox1000 互斥应返回 400
      const conflictRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/peel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetLyid: 1,
          partName: "头发",
          prompt: "剥离头发",
          regionRect: { x: 0, y: 0, width: 10, height: 10 },
          bbox1000: [0, 0, 500, 500],
        }),
      });
      expect(conflictRes.status).toBe(400);

      // 异步加速任务提交 -> 轮询完成 -> state 返回最新修订
      const subRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/accelerate/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acceleratorName: "fake_acc", engine: "ming-image", options: { resolution: 512 } }),
      });
      expect(subRes.status).toBe(202);
      const { job } = (await subRes.json()) as { job: { jobId: string } };
      let finalJob: { status: string; revId?: string } | null = null;
      for (let i = 0; i < 40; i++) {
        const pollRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/accelerate/jobs/${job.jobId}`);
        expect(pollRes.status).toBe(200);
        const body = (await pollRes.json()) as { job: { status: string; revId?: string }; state?: unknown };
        if (body.job.status === "done") {
          finalJob = body.job;
          expect(body.state).toBeTruthy();
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(finalJob?.status).toBe("done");
      expect(finalJob?.revId).toBeTruthy();

      // 已完成任务调用 cancel 返回原终态
      const cRes = await fetch(`${base}/api/sessions/${meta.id}/decompose/accelerate/jobs/${job.jobId}/cancel`, {
        method: "POST",
      });
      expect(cRes.status).toBe(200);
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("decompose.image 与用户 decomposeImage 优先级生效且 effective 视图脱敏不泄漏 apiKey", async () => {
    const yaml = `
server:
  host: 127.0.0.1
  port: 10800
provider:
  api: openai-responses
  baseUrl: https://llm.example/v1
  apiKey: $LLM_KEY
  model: gpt-main
  reasoning: medium
  contextWindow: 128000
  maxTokens: 16000
image:
  api: openai-images
  model: gpt-image-default
decompose:
  image:
    api: gemini-native
    model: gemini-2.5-flash-image-preview
    baseUrl: https://gemini.example/v1beta
    apiKey: $GEM_KEY
  accelerators:
    local_gpu:
      transport: mcp-http
      url: http://127.0.0.1:18420/mcp
      engine: ming-image
psd2live:
  home: ./vendor/psd2live
  portRange: [23881, 23884]
  readyTimeoutMs: 5000
logging:
  dir: ./logs
  level: info
dataDir: ./data
`;
    const cfg = parseConfig(yaml, "/tmp/test-config.yaml", { LLM_KEY: "secret-llm", GEM_KEY: "secret-gemini" });
    expect(cfg.decompose?.image?.api).toBe("gemini-native");
    expect(cfg.decompose?.image?.model).toBe("gemini-2.5-flash-image-preview");
    expect(cfg.decompose?.accelerators?.local_gpu?.engine).toBe("ming-image");

    const dataRoot = await mkdtemp(join(tmpdir(), "decompose-settings-"));
    try {
      const store = new SettingsStore(dataRoot, cfg);
      const v0 = await store.getEffective("ray");
      expect(v0.effective.decomposeImage?.api).toBe("gemini-native");
      expect(v0.effective.decomposeImage?.hasApiKey).toBe(true);
      expect(JSON.stringify(v0.effective.decomposeImage)).not.toContain("secret-gemini");

      const r0 = await store.resolveDecomposeImageForUser("ray", cfg.image);
      expect(r0.image?.model).toBe("gemini-2.5-flash-image-preview");
      expect(r0.source).toBe("system-decompose");

      const saved = await store.saveUserSettings("ray", {
        decomposeImage: {
          api: "gemini-native",
          model: "nano-banana-custom",
          baseUrl: "https://custom.example/v1beta",
          apiKey: "user-secret-key",
        },
        providers: {},
        mcp: { agentServers: [] },
      });
      expect(saved.effective.decomposeImage?.model).toBe("nano-banana-custom");
      expect(saved.effective.decomposeImage?.hasApiKey).toBe(true);
      expect(JSON.stringify(saved.effective.decomposeImage)).not.toContain("user-secret-key");

      const r1 = await store.resolveDecomposeImageForUser("ray", cfg.image);
      expect(r1.image?.model).toBe("nano-banana-custom");
      expect(r1.image?.apiKey).toBe("user-secret-key");
      expect(r1.source).toBe("user-decompose");
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });
});

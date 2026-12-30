import { createCanvas } from "@napi-rs/canvas";
import { writePsdBuffer } from "ag-psd";
import { describe, expect, test } from "bun:test";

function makeTinyPsd(): Uint8Array {
  const cvs = createCanvas(4, 4);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = "#38bdf8";
  ctx.fillRect(0, 0, 4, 4);
  return new Uint8Array(writePsdBuffer({ width: 4, height: 4, children: [{ name: "body", canvas: cvs as unknown as HTMLCanvasElement }] }));
}
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDesktopDefaultConfig, type AppConfig } from "../src/config";
import type { Logger } from "../src/log";
import { startServer } from "../src/server";
import type { SessionService } from "../src/session/service";
import { Live2dEditorStore } from "../src/live2d-editor/store";
import { SpineEditorStore } from "../src/spine-editor/store";
import { SessionStore } from "../src/session/store";
import { SettingsStore } from "../src/settings/store";

describe("用户 Settings、/models 代理拉取、项目模型切换与自定义 MCP 配置", () => {
  test("SettingsStore 支持系统预设叠加、用户隔离与自定义 MCP 解析", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-settings-store-"));
    try {
      const cfg: AppConfig = {
        server: { host: "127.0.0.1", port: 0 },
        providerName: "work",
        provider: {
          api: "openai-responses",
          baseUrl: "https://work.example.com/v1",
          apiKey: "work-key",
          model: "gpt-work",
          reasoning: "medium",
          contextWindow: 1000000,
          maxTokens: 128000,
          headers: { "x-org": "base" },
        },
        providers: {
          work: {
            provider: {
              api: "openai-responses",
              baseUrl: "https://work.example.com/v1",
              apiKey: "work-key",
              model: "gpt-work",
              reasoning: "medium",
              contextWindow: 1000000,
              maxTokens: 128000,
              headers: { "x-org": "base" },
            },
            image: {
              api: "openai-images",
              model: "gpt-image-base",
              baseUrl: "https://work.example.com/v1",
              apiKey: "work-key",
              headers: {},
            },
          },
        },
        decompose: {
          accelerators: {
            ming_accel: {
              name: "ming_accel",
              transport: "mcp-http",
              url: "http://127.0.0.1:10900/mcp",
              toolName: "decompose_layers",
            },
          },
        },
        logging: { dir: join(dataDir, "logs"), level: "info" },
        dataDir,
      };
      const store = new SettingsStore(dataDir, cfg);

      const initialRay = await store.getEffective("ray");
      expect(initialRay.effective.defaultModel).toEqual({ providerId: "work", modelId: "gpt-work" });
      expect(initialRay.effective.providers.work?.source).toBe("system");

      await store.saveUserSettings("ray", {
        defaultModel: { providerId: "custom-openai", modelId: "gpt-5.2" },
        providers: {
          "custom-openai": {
            id: "custom-openai",
            label: "OpenAI 直连",
            api: "openai-completions",
            baseUrl: "https://api.openai.com/v1",
            apiKey: "ray-personal-key",
            reasoning: "high",
            contextWindow: 400000,
            maxTokens: 32000,
            models: [{ id: "gpt-5.2", name: "GPT 5.2" }],
          },
        },
        mcp: {
          agentServers: [
            { id: "ext-rig", name: "ext-rig", enabled: true, url: "http://127.0.0.1:19999/mcp", timeoutSec: 90 },
            { id: "ext-off", name: "ext-off", enabled: false, url: "http://127.0.0.1:19998/mcp" },
          ],
          spine: { enabled: true, endpoint: "http://127.0.0.1:10801/mcp", targetVersion: "4.2", timeoutMs: 12000 },
        },
      });

      const resolvedRay = await store.resolveProviderForSession("ray");
      expect(resolvedRay.provider?.model).toBe("gpt-5.2");
      expect(resolvedRay.provider?.api).toBe("openai-completions");
      expect(resolvedRay.provider?.reasoning).toBe("high");

      const mcpRay = await store.resolveMcpForUser("ray");
      expect(mcpRay.agentServers.map((s) => s.name)).toEqual(["ext-rig"]);
      expect(mcpRay.spine?.endpoint).toBe("http://127.0.0.1:10801/mcp");

      // alice 的配置完全隔离，仍只看到系统预设
      const resolvedAlice = await store.resolveProviderForSession("alice");
      expect(resolvedAlice.provider?.model).toBe("gpt-work");
      const mcpAlice = await store.resolveMcpForUser("alice");
      expect(mcpAlice.agentServers).toEqual([]);

      // bob 仅覆盖系统 provider 的 models 与 defaultModel（不含密钥字段），合并后继承系统连接与生图配置且磁盘无明文密钥。
      const savedBob = await store.saveUserSettings("bob", {
        defaultModel: { providerId: "work", modelId: "work/gpt-6.3-astra" },
        providers: {
          work: {
            id: "work",
            models: [{ id: "work/gpt-6.3-astra", name: "work/gpt-6.3-astra" }],
          },
        },
        mcp: { agentServers: [] },
      });
      expect(savedBob.effective.defaultModel).toEqual({ providerId: "work", modelId: "work/gpt-6.3-astra" });
      expect(savedBob.effective.providers.work?.source).toBe("override");
      expect(savedBob.effective.providers.work?.apiKey).toBe("work-key");
      expect(savedBob.effective.providers.work?.image?.model).toBe("gpt-image-base");
      const resolvedBob = await store.resolveProviderForSession("bob");
      expect(resolvedBob.provider?.model).toBe("work/gpt-6.3-astra");
      expect(resolvedBob.provider?.baseUrl).toBe("https://work.example.com/v1");
      expect(resolvedBob.provider?.headers).toEqual({ "x-org": "base" });
      const bobYaml = await Bun.file(join(dataDir, "users", "bob", "settings.yaml")).text();
      expect(bobYaml).not.toContain("work-key");
      // 新建自定义 provider 缺密钥仍必须拒绝。
      await expect(
        store.saveUserSettings("bob", {
          providers: { "bad-custom": { id: "bad-custom", models: [{ id: "x" }] } },
          mcp: { agentServers: [] },
        }),
      ).rejects.toThrow();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("代理拉取 /models、保存选中模型、建项指定 modelRef 与工作台空闲切换模型（忙碌 409）", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2a-settings-http-"));
    const web = join(root, "web");
    const dataDir = join(root, "data");
    await mkdir(web, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    let lastAuthHeader = "";
    let lastCustomHeader = "";
    const mockUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        "/v1/models": {
          GET: (req) => {
            lastAuthHeader = req.headers.get("authorization") ?? "";
            lastCustomHeader = req.headers.get("x-gateway") ?? "";
            return Response.json({
              object: "list",
              data: [
                { id: "gpt-z", owned_by: "openai" },
                { id: "gpt-a", owned_by: "openai" },
                { id: "gpt-b", owned_by: "openai" },
              ],
            });
          },
        },
      },
    });

    const cfg: AppConfig = {
      server: { host: "127.0.0.1", port: 0 },
      users: [{ username: "ray", password: "ray" }],
      logging: { dir: join(root, "logs"), level: "info" },
      dataDir,
    };

    const store = new SessionStore(join(dataDir, "sessions"));
    const settingsStore = new SettingsStore(dataDir, cfg);
    let busySessionId: string | null = null;
    const events: unknown[] = [];
    const sessions = {
      store,
      live2dEditorStore: new Live2dEditorStore(store),
      spineEditorStore: new SpineEditorStore(store),
      settingsStore,
      hasBuiltInModel: false,
      isActive: () => false,
      isBusy: (id: string) => id === busySessionId,
      getRunState: () => ({ busy: false, phase: "空闲", startedAt: null }),
      create: store.create.bind(store),
      async setProjectModel(id: string, modelRef: { providerId: string; modelId: string } | null) {
        if (id === busySessionId) {
          const { ProjectBusyError } = await import("../src/session/service");
          throw new ProjectBusyError("AI 正在运行，禁止切换模型");
        }
        if (modelRef) await settingsStore.assertModelAvailable("ray", modelRef);
        const summary = await store.setModelRef(id, modelRef);
        events.push({ id, modelRef });
        return summary;
      },
      invalidateIdleUserResources: async () => undefined,
    } as unknown as SessionService;

    const log = { info() {}, warn() {}, error() {}, child() { return this; } } as unknown as Logger;
    const server = startServer({ cfg, sessions, log, webDir: web, settingsStore });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "ray", password: "ray" }),
      });
      const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;

      // 1) 通过后端代理拉取上游 /models 列表
      const fetchRes = await fetch(`${base}/api/settings/providers/models`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: `http://127.0.0.1:${mockUpstream.port}/v1`,
          apiKey: "upstream-secret",
          headers: { "x-gateway": "magpie" },
        }),
      });
      expect(fetchRes.status).toBe(200);
      expect(lastAuthHeader).toBe("Bearer upstream-secret");
      expect(lastCustomHeader).toBe("magpie");
      const fetchedJson = (await fetchRes.json()) as { models: Array<{ id: string }> };
      expect(fetchedJson.models.map((m) => m.id)).toEqual(["gpt-a", "gpt-b", "gpt-z"]);

      // 2) 只保存选中的 2 个模型（gpt-a、gpt-z），不保存 gpt-b
      const putRes = await fetch(`${base}/api/settings`, {
        method: "PUT",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          defaultModel: { providerId: "my-openai", modelId: "gpt-a" },
          providers: {
            "my-openai": {
              id: "my-openai",
              api: "openai-responses",
              baseUrl: `http://127.0.0.1:${mockUpstream.port}/v1`,
              apiKey: "upstream-secret",
              reasoning: "medium",
              contextWindow: 1000000,
              maxTokens: 128000,
              models: [
                { id: "gpt-a", name: "gpt-a" },
                { id: "gpt-z", name: "gpt-z", reasoning: "high" },
              ],
            },
          },
          mcp: { agentServers: [] },
        }),
      });
      expect(putRes.status).toBe(200);
      const savedView = (await putRes.json()) as { effective: { availableModels: Array<{ modelId: string }> } };
      expect(savedView.effective.availableModels.map((m) => m.modelId)).toEqual(["gpt-a", "gpt-z"]);

      // 3) 建项时选择 gpt-z
      const form = new FormData();
      form.append("name", "模型绑定测试");
      form.append("psd", new File([new Uint8Array(makeTinyPsd())], "model.psd"));
      form.append("modelProviderId", "my-openai");
      form.append("modelId", "gpt-z");
      const createRes = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { Cookie: cookie },
        body: form,
      });
      expect(createRes.status).toBe(201);
      const createdMeta = (await createRes.json()) as { id: string; modelRef?: { providerId: string; modelId: string } };
      expect(createdMeta.modelRef).toEqual({ providerId: "my-openai", modelId: "gpt-z" });

      // 4) 空闲时切换到 gpt-a 成功持久化
      const switchRes = await fetch(`${base}/api/sessions/${createdMeta.id}/model`, {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ modelRef: { providerId: "my-openai", modelId: "gpt-a" } }),
      });
      expect(switchRes.status).toBe(200);
      const switchedMeta = (await switchRes.json()) as { modelRef?: { providerId: string; modelId: string } };
      expect(switchedMeta.modelRef).toEqual({ providerId: "my-openai", modelId: "gpt-a" });
      expect((await store.get(createdMeta.id)).modelRef).toEqual({ providerId: "my-openai", modelId: "gpt-a" });

      // 5) 未保存的 gpt-b 拒绝切换（400）
      const badSwitch = await fetch(`${base}/api/sessions/${createdMeta.id}/model`, {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ modelRef: { providerId: "my-openai", modelId: "gpt-b" } }),
      });
      expect(badSwitch.status).toBe(400);

      // 6) 运行中（busy）拒绝切换并返回 409
      busySessionId = createdMeta.id;
      const busySwitch = await fetch(`${base}/api/sessions/${createdMeta.id}/model`, {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ modelRef: { providerId: "my-openai", modelId: "gpt-z" } }),
      });
      expect(busySwitch.status).toBe(409);
    } finally {
      await server.stop(true);
      await mockUpstream.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("覆盖系统 provider.baseUrl 时同步更新继承自该 provider 的 image.baseUrl，保留显式独立网关", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-img-inherit-"));
    try {
      const cfg: AppConfig = {
        server: { host: "127.0.0.1", port: 0 },
        providerName: "inherited",
        provider: {
          api: "openai-responses",
          baseUrl: "http://stale-lan.example:10100/v1",
          apiKey: "k-sys",
          model: "gpt-main",
          reasoning: "medium",
          contextWindow: 1000000,
          maxTokens: 128000,
          headers: { "x-org": "sys" },
        },
        providers: {
          inherited: {
            provider: {
              api: "openai-responses",
              baseUrl: "http://stale-lan.example:10100/v1",
              apiKey: "k-sys",
              model: "gpt-main",
              reasoning: "medium",
              contextWindow: 1000000,
              maxTokens: 128000,
              headers: { "x-org": "sys" },
            },
            image: {
              api: "openai-images",
              model: "img-follow",
              baseUrl: "http://stale-lan.example:10100/v1",
              apiKey: "k-sys",
              headers: { "x-org": "sys" },
            },
          },
          separate: {
            provider: {
              api: "openai-responses",
              baseUrl: "http://stale-lan.example:10100/v1",
              apiKey: "k-sys",
              model: "gpt-sep",
              reasoning: "medium",
              contextWindow: 1000000,
              maxTokens: 128000,
              headers: {},
            },
            image: {
              api: "openai-images",
              model: "img-sep",
              baseUrl: "http://custom-img.example:9000/v1",
              apiKey: "k-img",
              headers: { "x-img": "1" },
            },
          },
        },
        logging: { dir: join(dataDir, "logs"), level: "info" },
        dataDir,
      };
      const store = new SettingsStore(dataDir, cfg);
      await store.saveUserSettings("ray", {
        defaultModel: { providerId: "inherited", modelId: "gpt-main" },
        providers: {
          inherited: {
            id: "inherited",
            baseUrl: "http://127.0.0.1:10100/v1",
            apiKey: "k-new",
            headers: { "x-org": "local" },
            models: [{ id: "gpt-main", name: "gpt-main" }],
          },
          separate: {
            id: "separate",
            baseUrl: "http://127.0.0.1:10100/v1",
            models: [{ id: "gpt-sep", name: "gpt-sep" }],
          },
        },
        mcp: { agentServers: [] },
      });

      const inh = await store.resolveProviderForSession("ray", { providerId: "inherited", modelId: "gpt-main" });
      expect(inh.image?.baseUrl).toBe("http://127.0.0.1:10100/v1");
      expect(inh.image?.apiKey).toBe("k-new");
      expect(inh.image?.headers).toEqual({ "x-org": "local" });

      const sep = await store.resolveProviderForSession("ray", { providerId: "separate", modelId: "gpt-sep" });
      expect(sep.image?.baseUrl).toBe("http://custom-img.example:9000/v1");
      expect(sep.image?.apiKey).toBe("k-img");
      expect(sep.image?.headers).toEqual({ "x-img": "1" });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("桌面无 config.yaml 场景下，decomposeImage 留空 apiKey/baseUrl 按协议继承用户 Provider", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-decompose-inherit-"));
    try {
      const cfg = createDesktopDefaultConfig({ dataDir });
      const store = new SettingsStore(dataDir, cfg);

      // 1) gemini-interactions 留空 apiKey 与 baseUrl：继承 providers.gemini 的 apiKey，端点用官方原生地址而非 /openai
      await store.saveUserSettings("ray", {
        providers: {
          gemini: {
            id: "gemini",
            api: "openai-completions",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            apiKey: "gem-secret-key",
            contextWindow: 1_000_000,
            maxTokens: 16_384,
            models: [{ id: "models/gemini-2.5-pro", name: "gemini-2.5-pro" }],
          },
          openai: {
            id: "openai",
            api: "openai-responses",
            baseUrl: "https://api.openai.example/v1",
            apiKey: "oai-secret-key",
            contextWindow: 200_000,
            maxTokens: 16_384,
            headers: { "x-oai": "1" },
            models: [{ id: "gpt-6.3-astra", name: "gpt-6.3-astra" }],
          },
        },
        decomposeImage: {
          api: "gemini-interactions",
          model: "gemini-nano-banana-3",
        },
        mcp: { agentServers: [] },
      });

      const resolvedProv = await store.resolveProviderForSession("ray", {
        providerId: "openai",
        modelId: "gpt-6.3-astra",
      });
      const gemDec = await store.resolveDecomposeImageForUser("ray", resolvedProv.image, resolvedProv.provider);
      expect(gemDec.source).toBe("user-decompose");
      expect(gemDec.image?.api).toBe("gemini-interactions");
      expect(gemDec.image?.apiKey).toBe("gem-secret-key");
      expect(gemDec.image?.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");

      // 2) openai-images 留空 apiKey 与 baseUrl：从 activeProvider 继承密钥、网关与 headers
      await store.saveUserSettings("ray", {
        providers: {
          openai: {
            id: "openai",
            api: "openai-responses",
            baseUrl: "https://api.openai.example/v1",
            apiKey: "oai-secret-key",
            contextWindow: 200_000,
            maxTokens: 16_384,
            headers: { "x-oai": "1" },
            models: [{ id: "gpt-6.3-astra", name: "gpt-6.3-astra" }],
          },
        },
        decomposeImage: {
          api: "openai-images",
          model: "gpt-image-2.5-sunburst",
        },
        mcp: { agentServers: [] },
      });
      const oaiDec = await store.resolveDecomposeImageForUser("ray", resolvedProv.image, resolvedProv.provider);
      expect(oaiDec.source).toBe("user-decompose");
      expect(oaiDec.image?.api).toBe("openai-images");
      expect(oaiDec.image?.apiKey).toBe("oai-secret-key");
      expect(oaiDec.image?.baseUrl).toBe("https://api.openai.example/v1");
      expect(oaiDec.image?.headers).toEqual({ "x-oai": "1" });

      // 3) 选 gemini-interactions 但用户仅配了 openai（无 gemini provider）且留空 apiKey：显式抛 400，不误借 openai 密钥
      await store.saveUserSettings("ray", {
        providers: {
          openai: {
            id: "openai",
            api: "openai-responses",
            baseUrl: "https://api.openai.example/v1",
            apiKey: "oai-secret-key",
            contextWindow: 200_000,
            maxTokens: 16_384,
            models: [{ id: "gpt-6.3-astra", name: "gpt-6.3-astra" }],
          },
        },
        decomposeImage: {
          api: "gemini-interactions",
          model: "gemini-nano-banana-3",
        },
        mcp: { agentServers: [] },
      });
      await expect(
        store.resolveDecomposeImageForUser("ray", resolvedProv.image, resolvedProv.provider),
      ).rejects.toThrow("拆图专用生图模型缺少 baseUrl 或 apiKey");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

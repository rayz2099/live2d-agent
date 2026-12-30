import { createCanvas } from "@napi-rs/canvas";
import { writePsdBuffer } from "ag-psd";
import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDeps, AgentHost } from "../src/agent/host";
import type { AppConfig } from "../src/config";
import type { Logger } from "../src/log";
import { startServer } from "../src/server";
import { SessionService } from "../src/session/service";
import { SessionStore } from "../src/session/store";
import { SettingsStore } from "../src/settings/store";

function makeTinyPsd(): Uint8Array<ArrayBuffer> {
  const cvs = createCanvas(4, 4);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = "#38bdf8";
  ctx.fillRect(0, 0, 4, 4);
  const buf = writePsdBuffer({
    width: 4,
    height: 4,
    children: [{ name: "body", canvas: cvs as unknown as HTMLCanvasElement }],
  });
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
}

function makeNoopLogger(): Logger {
  const log = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return log;
    },
  } as unknown as Logger;
  return log;
}

describe("旧项目绑定已删除模型提供方时的容错迁移与无模型降级", () => {
  test("SettingsStore 在旧 provider 或 model 失效时自动回退到当前默认模型并返回迁移提示", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-stale-prov-"));
    try {
      const cfg: AppConfig = {
        server: { host: "127.0.0.1", port: 0 },
        providerName: "work-new",
        provider: {
          api: "openai-responses",
          baseUrl: "https://new.example.com/v1",
          apiKey: "new-key",
          model: "gpt-new",
          reasoning: "medium",
          contextWindow: 1000000,
          maxTokens: 128000,
          headers: {},
        },
        logging: { dir: join(dataDir, "logs"), level: "info" },
        dataDir,
      };
      const store = new SettingsStore(dataDir, cfg);

      // 1) provider 已删除 -> 自动切换到当前默认 provider/model
      const resMissingProv = await store.resolveProviderForSession("ray", {
        providerId: "work-astra-medium",
        modelId: "gpt-old",
      });
      expect(resMissingProv.provider?.model).toBe("gpt-new");
      expect(resMissingProv.provider?.baseUrl).toBe("https://new.example.com/v1");
      expect(resMissingProv.modelRef).toEqual({ providerId: "work-new", modelId: "gpt-new" });
      expect(resMissingProv.migration?.reason).toBe("provider_missing");
      expect(resMissingProv.migration?.nextRef).toEqual({ providerId: "work-new", modelId: "gpt-new" });
      expect(resMissingProv.migration?.notice).toContain('原模型提供方 "work-astra-medium" 已不存在');
      expect(resMissingProv.migration?.notice).toContain('"work-new/gpt-new"');

      // 2) provider 仍在但 model 已取消勾选 -> 自动切换到当前默认模型
      const resMissingModel = await store.resolveProviderForSession("ray", {
        providerId: "work-new",
        modelId: "gpt-removed",
      });
      expect(resMissingModel.provider?.model).toBe("gpt-new");
      expect(resMissingModel.migration?.reason).toBe("model_missing");
      expect(resMissingModel.migration?.notice).toContain('"work-new/gpt-removed"');
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("SettingsStore 在无任何已配置 provider 时进入无模型态而不抛错", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-stale-none-"));
    try {
      const cfg: AppConfig = {
        server: { host: "127.0.0.1", port: 0 },
        logging: { dir: join(dataDir, "logs"), level: "info" },
        dataDir,
      };
      const store = new SettingsStore(dataDir, cfg);

      const res = await store.resolveProviderForSession("ray", {
        providerId: "work-astra-medium",
        modelId: "gpt-old",
      });
      expect(res.provider).toBeUndefined();
      expect(res.migration?.reason).toBe("provider_missing");
      expect(res.migration?.nextRef).toBeNull();
      expect(res.migration?.notice).toContain('原模型提供方 "work-astra-medium" 已不存在');
      expect(res.migration?.notice).toContain("请先在设置中配置模型");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("SessionService.reconcileSessionModel 自动持久化新默认模型并允许运行时与拆图正常启动", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-svc-reconcile-"));
    try {
      const cfg: AppConfig = {
        server: { host: "127.0.0.1", port: 0 },
        providerName: "work-new",
        provider: {
          api: "openai-responses",
          baseUrl: "https://new.example.com/v1",
          apiKey: "new-key",
          model: "gpt-new",
          reasoning: "medium",
          contextWindow: 1000000,
          maxTokens: 128000,
          headers: {},
        },
        logging: { dir: join(dataDir, "logs"), level: "info" },
        dataDir,
      };
      const sessionStore = new SessionStore(join(dataDir, "sessions"));
      const settingsStore = new SettingsStore(dataDir, cfg);
      const log = makeNoopLogger();
      const deps: AgentDeps = {
        cfg,
        agentDir: join(dataDir, "agent"),
        log,
      };
      const service = new SessionService(sessionStore, deps, log, dataDir, settingsStore);

      const meta = await sessionStore.create("旧项目", new Blob([makeTinyPsd()]), "old.psd", "psd", undefined, {
        owner: "ray",
        modelRef: { providerId: "work-astra-medium", modelId: "gpt-old" },
      });

      const migration = await service.reconcileSessionModel(meta.id);
      expect(migration).not.toBeNull();
      expect(migration?.nextRef).toEqual({ providerId: "work-new", modelId: "gpt-new" });

      // session.yaml 已持久化更新，且再次校验幂等返回 null
      const updated = await sessionStore.get(meta.id);
      expect(updated.modelRef).toEqual({ providerId: "work-new", modelId: "gpt-new" });
      expect(await service.reconcileSessionModel(meta.id)).toBeNull();

      expect(await service.hasBuiltInModelForSession(meta.id)).toBe(true);
      const rt = await service.activateRuntime(meta.id);
      expect(rt.engine).toBe("live2d-editor");
      await service.deactivate(meta.id);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("WS 打开绑定已删除 provider 的旧项目：有默认模型时自动切换并推送 note，无模型时进入无模型态且发消息提示先配置模型", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2a-ws-stale-"));
    const webDir = join(root, "web");
    const dataDir = join(root, "data");
    await mkdir(webDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const cfgWithDefault: AppConfig = {
      server: { host: "127.0.0.1", port: 0 },
      providerName: "work-new",
      provider: {
        api: "openai-responses",
        baseUrl: "https://new.example.com/v1",
        apiKey: "new-key",
        model: "gpt-new",
        reasoning: "medium",
        contextWindow: 1000000,
        maxTokens: 128000,
        headers: {},
      },
      logging: { dir: join(root, "logs"), level: "info" },
      dataDir,
    };

    const log = makeNoopLogger();
    const sessionStore1 = new SessionStore(join(dataDir, "sessions-with-default"));
    const settingsStore1 = new SettingsStore(join(dataDir, "settings-1"), cfgWithDefault);
    const svc1 = new SessionService(sessionStore1, { cfg: cfgWithDefault, agentDir: join(root, "agent1"), log }, log, dataDir, settingsStore1);
    const oldMeta1 = await sessionStore1.create("旧项目1", new Blob([makeTinyPsd()]), "old1.psd", "psd", undefined, {
      owner: "default",
      modelRef: { providerId: "work-astra-medium", modelId: "gpt-old" },
    });

    // 注入轻量 mock host 避免真实请求上游 LLM
    const listeners1 = new Set<(event: unknown) => void>();
    const fakeHost1 = {
      busy: false,
      history: () => [],
      subscribe: (fn: (event: unknown) => void) => {
        listeners1.add(fn);
        return () => listeners1.delete(fn);
      },
      getRunState: () => ({ busy: false, phase: "空闲", startedAt: null }),
      send: () => {
        for (const fn of listeners1) {
          fn({ type: "status", busy: true });
          fn({ type: "status", busy: false });
        }
      },
      dispose: () => {},
    } as unknown as AgentHost;
    svc1.activateHost = async (id: string) => {
      await svc1.activateRuntime(id);
      return fakeHost1;
    };

    const server1 = startServer({ cfg: cfgWithDefault, sessions: svc1, log, webDir, settingsStore: settingsStore1 });

    // 场景 B：无任何已配置 provider 的服务
    const cfgNoProvider: AppConfig = {
      server: { host: "127.0.0.1", port: 0 },
      logging: { dir: join(root, "logs2"), level: "info" },
      dataDir,
    };
    const sessionStore2 = new SessionStore(join(dataDir, "sessions-no-provider"));
    const settingsStore2 = new SettingsStore(join(dataDir, "settings-2"), cfgNoProvider);
    const svc2 = new SessionService(sessionStore2, { cfg: cfgNoProvider, agentDir: join(root, "agent2"), log }, log, dataDir, settingsStore2);
    const oldMeta2 = await sessionStore2.create("旧项目2", new Blob([makeTinyPsd()]), "old2.psd", "psd", undefined, {
      owner: "default",
      modelRef: { providerId: "work-astra-medium", modelId: "gpt-old" },
    });
    const listeners2 = new Set<(event: unknown) => void>();
    const fakeHost2 = {
      busy: false,
      history: () => [],
      subscribe: (fn: (event: unknown) => void) => {
        listeners2.add(fn);
        return () => listeners2.delete(fn);
      },
      getRunState: () => ({ busy: false, phase: "空闲", startedAt: null }),
      send: () => {
        for (const fn of listeners2) {
          fn({ type: "status", busy: true });
          fn({ type: "status", busy: false });
        }
      },
      dispose: () => {},
    } as unknown as AgentHost;
    svc2.activateHost = async (id: string) => {
      await svc2.activateRuntime(id);
      return fakeHost2;
    };
    const server2 = startServer({ cfg: cfgNoProvider, sessions: svc2, log, webDir, settingsStore: settingsStore2 });

    type WsEvent = { type: string; text?: string; error?: string; stopReason?: string; reason?: string };

    try {
      // 验证场景 A：有默认模型 -> 不断连、无 fatal、收到 note 与 model_switched、持久化已更新
      const eventsA = await new Promise<WsEvent[]>((resolve, reject) => {
        const list: WsEvent[] = [];
        const ws = new WebSocket(`ws://127.0.0.1:${server1.port}/ws/sessions/${oldMeta1.id}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("场景 A WS 超时"));
        }, 4000);
        ws.onmessage = (e) => {
          const ev = JSON.parse(String(e.data)) as WsEvent;
          list.push(ev);
          if (ev.type === "project_updated") {
            ws.send(JSON.stringify({ type: "prompt", text: "你好", images: [] }));
          }
          if (ev.type === "status" && !("busy" in ev && (ev as { busy?: boolean }).busy)) {
            ws.close();
          }
        };
        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("场景 A WS 连接失败"));
        };
        ws.onclose = () => {
          clearTimeout(timer);
          resolve(list);
        };
      });

      expect(eventsA.some((e) => e.type === "fatal")).toBe(false);
      expect(eventsA.map((e) => e.type).slice(0, 4)).toEqual(["activating", "hello", "note", "project_updated"]);
      expect(eventsA.find((e) => e.type === "note")?.text).toContain('原模型提供方 "work-astra-medium" 已不存在');
      expect(eventsA.find((e) => e.type === "note")?.text).toContain('"work-new/gpt-new"');
      expect((await sessionStore1.get(oldMeta1.id)).modelRef).toEqual({
        providerId: "work-new",
        modelId: "gpt-new",
      });

      // 验证场景 B：无任何已配置 provider -> 不断连进入无模型态 -> 发消息提示请先配置模型 -> 配好模型后即可对话
      const eventsB = await new Promise<WsEvent[]>((resolve, reject) => {
        const list: WsEvent[] = [];
        let configuredAfterErr = false;
        const ws = new WebSocket(`ws://127.0.0.1:${server2.port}/ws/sessions/${oldMeta2.id}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("场景 B WS 超时"));
        }, 4000);
        ws.onmessage = async (e) => {
          const ev = JSON.parse(String(e.data)) as WsEvent;
          list.push(ev);
          if (ev.type === "project_updated") {
            ws.send(JSON.stringify({ type: "prompt", text: "无模型时发消息", images: [] }));
          } else if (ev.type === "assistant_end" && !configuredAfterErr) {
            configuredAfterErr = true;
            await settingsStore2.saveUserSettings("default", {
              defaultModel: { providerId: "user-prov", modelId: "gpt-user" },
              providers: {
                "user-prov": {
                  id: "user-prov",
                  api: "openai-responses",
                  baseUrl: "https://user.example.com/v1",
                  apiKey: "user-key",
                  reasoning: "medium",
                  contextWindow: 1000000,
                  maxTokens: 128000,
                  models: [{ id: "gpt-user", name: "gpt-user" }],
                },
              },
              mcp: { agentServers: [] },
            });
            ws.send(JSON.stringify({ type: "prompt", text: "配好模型后发消息", images: [] }));
          } else if (ev.type === "status" && !("busy" in ev && (ev as { busy?: boolean }).busy)) {
            ws.close();
          }
        };
        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("场景 B WS 连接失败"));
        };
        ws.onclose = () => {
          clearTimeout(timer);
          resolve(list);
        };
      });

      expect(eventsB.some((e) => e.type === "fatal")).toBe(false);
      expect(eventsB.map((e) => e.type).slice(0, 4)).toEqual(["activating", "hello", "note", "project_updated"]);
      expect(eventsB.find((e) => e.type === "note")?.text).toContain('原模型提供方 "work-astra-medium" 已不存在');
      const noModelErr = eventsB.find((e) => e.type === "assistant_end");
      expect(noModelErr?.stopReason).toBe("error");
      expect(noModelErr?.error).toContain("请先配置模型");
      // 配好模型后成功进入对话
      expect(eventsB.some((e) => e.type === "status")).toBe(true);
      // 原悬空 modelRef 已被清除
      expect((await sessionStore2.get(oldMeta2.id)).modelRef).toBeUndefined();
    } finally {
      await svc1.shutdown();
      await svc2.shutdown();
      await server1.stop(true);
      await server2.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { shouldCompact } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildModelingCompactionInstructions,
  DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
  DEFAULT_COMPACTION_TRIGGER_TOKENS,
  parseCompactSlashCommand,
  resolveCompactionSettings,
} from "../src/agent/compaction";
import { toClientEvent, type ClientEvent } from "../src/agent/events";
import { AgentHost, type AgentDeps } from "../src/agent/host";
import { createModelHandle } from "../src/agent/model";
import { ConfigError, parseConfig, type AppConfig } from "../src/config";
import type { Logger } from "../src/log";
import { SessionStore } from "../src/session/store";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const baseYaml = `
server:
  host: 127.0.0.1
  port: 10800
provider:
  api: openai-responses
  baseUrl: http://127.0.0.1:9000/v1
  apiKey: test-key
  model: test-model
  reasoning: medium
  contextWindow: 1000000
  maxTokens: 128000
image:
  api: openai-images
  model: test-image
psd2live:
  home: ./vendor/psd2live
  portRange: [23881, 23885]
  readyTimeoutMs: 5000
logging:
  dir: ./data/logs
  level: info
dataDir: ./data
`;

describe("context compaction", () => {
  test("1M 上下文默认在 240k 触发压缩、保留 48k，并严格匹配 shouldCompact 边界", () => {
    const settings = resolveCompactionSettings(1_000_000);
    expect(settings.triggerTokens).toBe(DEFAULT_COMPACTION_TRIGGER_TOKENS);
    expect(settings.keepRecentTokens).toBe(DEFAULT_COMPACTION_KEEP_RECENT_TOKENS);
    expect(settings.reserveTokens).toBe(760_000);
    expect(shouldCompact(240_000, 1_000_000, settings)).toBe(false);
    expect(shouldCompact(240_001, 1_000_000, settings)).toBe(true);

    const custom = resolveCompactionSettings(1_000_000, { triggerTokens: 160_000, keepRecentTokens: 32_000 });
    expect(custom.reserveTokens).toBe(840_000);
    expect(shouldCompact(160_000, 1_000_000, custom)).toBe(false);
    expect(shouldCompact(160_001, 1_000_000, custom)).toBe(true);

    const small = resolveCompactionSettings(64_000);
    expect(small.triggerTokens).toBe(47_616);
    expect(small.keepRecentTokens).toBe(15_872);
    expect(small.reserveTokens).toBe(16_384);
  });

  test("parseConfig 校验 compaction 配置项并拒绝非法阈值", () => {
    const ok = parseConfig(
      `${baseYaml}\ncompaction:\n  triggerTokens: 150000\n  keepRecentTokens: 30000\n`,
      "/tmp/config.yaml",
    );
    expect(ok.compaction).toEqual({ triggerTokens: 150_000, keepRecentTokens: 30_000 });

    expect(() =>
      parseConfig(
        `${baseYaml}\ncompaction:\n  triggerTokens: 30000\n  keepRecentTokens: 30000\n`,
        "/tmp/config.yaml",
      ),
    ).toThrow(ConfigError);

    expect(() =>
      parseConfig(
        `${baseYaml}\ncompaction:\n  triggerTokens: 1000000\n  keepRecentTokens: 28000\n`,
        "/tmp/config.yaml",
      ),
    ).toThrow(ConfigError);
  });

  test("parseCompactSlashCommand 与 2D 建模摘要指令构造", () => {
    expect(parseCompactSlashCommand("/compact")).toEqual({});
    expect(parseCompactSlashCommand("  /compact   保留头部参数与眨眼  ")).toEqual({ focus: "保留头部参数与眨眼" });
    expect(parseCompactSlashCommand("/grill-me")).toBeNull();
    expect(parseCompactSlashCommand("帮我做呼吸")).toBeNull();

    const l2dInstr = buildModelingCompactionInstructions("live2d", "保留嘴型配置");
    expect(l2dInstr).toContain("Live2D Cubism 建模");
    expect(l2dInstr).toContain("image_id");
    expect(l2dInstr).toContain("保留嘴型配置");

    const spineInstr = buildModelingCompactionInstructions("spine");
    expect(spineInstr).toContain("Spine 4.2 骨骼动画");
    expect(spineInstr).toContain("revision");
  });

  test("toClientEvent 映射 compaction_start 与 compaction_end 事件", () => {
    expect(toClientEvent({ type: "compaction_start", reason: "threshold" } as never)).toEqual({
      type: "compaction_start",
      reason: "threshold",
    });
    expect(
      toClientEvent({
        type: "compaction_end",
        reason: "manual",
        aborted: false,
        willRetry: false,
        result: { summary: "ok", firstKeptEntryId: "e1", tokensBefore: 132_000, estimatedTokensAfter: 28_000 },
      } as never),
    ).toEqual({
      type: "compaction_end",
      reason: "manual",
      tokensBefore: 132_000,
      tokensAfter: 28_000,
      aborted: false,
    });
  });

  test("AgentHost.compact 通过 session_before_compact 注入 2D 建模摘要指令并推送状态事件", async () => {
    const root = await makeTempDir("compaction-host-");
    const capturedBodies: string[] = [];
    const providerServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const bodyText = await req.text();
        capturedBodies.push(bodyText);
        const sse = [
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "已完成当前步骤记录。" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      },
    });

    const store = new SessionStore(join(root, "sessions"));
    const agentDir = join(root, "pi-agent");
    const baseUrl = `${providerServer.url}v1`;
    const cfg = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir: root,
      provider: {
        api: "openai-completions",
        baseUrl,
        apiKey: "test-key",
        model: "test-model",
        reasoning: "minimal",
        contextWindow: 1_000_000,
        maxTokens: 4096,
        headers: {},
      },
      // 用极小 keepRecentTokens 确保 2 轮短对话即可触发真实 cut point 走完摘要请求
      compaction: { triggerTokens: 128_000, keepRecentTokens: 1 },
      image: { api: "openai-images", model: "test-img", baseUrl, apiKey: "test-key", headers: {} },
      psd2live: { home: root, portRange: [23887, 23888], readyTimeoutMs: 1000 },
      logging: { dir: join(root, "logs"), level: "error" },
    } as AppConfig;
    const log = { child() { return this; }, info() {}, warn() {}, error() {} } as unknown as Logger;
    const model = await createModelHandle(cfg.provider!, agentDir);
    const deps: AgentDeps = { cfg, model, agentDir, systemTpl: "", log, skillsDir: join(root, "empty-skills") };

    try {
      const meta = await store.create("compact-demo", new Blob(["psd"]), "a.psd");
      const host = await AgentHost.openEngine(deps, meta, store.paths(meta.id), [], "基础提示");
      const events: ClientEvent[] = [];
      host.subscribe((e) => events.push(e));

      const waitIdle = () =>
        new Promise<void>((resolve) => {
          const unsub = host.subscribe((e) => {
            if (e.type === "status" && !e.busy) {
              unsub();
              resolve();
            }
          });
        });

      const p1 = waitIdle();
      host.send("第一轮：请检查头部图层并准备眨眼", []);
      await p1;

      const p2 = waitIdle();
      host.send("第二轮：继续调整头发物理", []);
      await p2;

      await host.compact("保留眨眼参数");
      host.dispose();

      const compactReq = capturedBodies.at(-1) ?? "";
      expect(compactReq).toContain("Live2D Cubism 建模");
      expect(compactReq).toContain("保留眨眼参数");
      expect(events.some((e) => e.type === "compaction_start" && e.reason === "manual")).toBe(true);
      expect(events.some((e) => e.type === "compaction_end" && e.reason === "manual" && !e.aborted)).toBe(true);
    } finally {
      providerServer.stop(true);
    }
  });
});

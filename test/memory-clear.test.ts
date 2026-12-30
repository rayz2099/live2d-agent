import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientEvent } from "../src/agent/events";
import { AgentHost, type AgentDeps } from "../src/agent/host";
import {
  buildMemoryPromptBlock,
  MAX_PROJECT_MEMORY_CHARS,
  parseClearSlashCommand,
  parseMemorySlashCommand,
  parseResetSlashCommand,
  ProjectMemoryStore,
} from "../src/agent/memory";
import { createModelHandle } from "../src/agent/model";
import type { AppConfig } from "../src/config";
import type { Logger } from "../src/log";
import { startServer } from "../src/server";
import type { SessionService } from "../src/session/service";
import { SessionStore } from "../src/session/store";
import { ChatController } from "../web/features/workbench/chat-model";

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

describe("project memory & /clear /reset /memory", () => {
  test("斜杠命令精确解析 /clear、/reset、/memory", () => {
    expect(parseClearSlashCommand("/clear")).toBe(true);
    expect(parseClearSlashCommand("  /CLEAR  ")).toBe(true);
    expect(parseClearSlashCommand("/clear extra")).toBe(false);

    expect(parseResetSlashCommand("/reset")).toBe(true);
    expect(parseResetSlashCommand(" /Reset ")).toBe(true);
    expect(parseResetSlashCommand("/reset all")).toBe(false);

    expect(parseMemorySlashCommand("/memory")).toBe(true);
    expect(parseMemorySlashCommand(" /MEMORY ")).toBe(true);
    expect(parseMemorySlashCommand("/compact")).toBe(false);
  });

  test("ProjectMemoryStore 读写、长度截断与清理", async () => {
    const dir = await makeTempDir("memory-store-");
    const store = new ProjectMemoryStore(join(dir, "memory.md"));
    expect(await store.read()).toBe("");

    const saved = await store.write("  ## 核心目标\n日系清透风格  ");
    expect(saved).toBe("## 核心目标\n日系清透风格");
    expect(await store.read()).toBe("## 核心目标\n日系清透风格");

    const huge = "x".repeat(MAX_PROJECT_MEMORY_CHARS + 500);
    const clipped = await store.write(huge);
    expect(clipped.length).toBe(MAX_PROJECT_MEMORY_CHARS);

    await store.clear();
    expect(await store.read()).toBe("");
  });

  test("buildMemoryPromptBlock 区分空记忆与已有目标锚点", () => {
    const emptyBlock = buildMemoryPromptBlock("live2d", "");
    expect(emptyBlock).toContain("project_memory_save");
    expect(emptyBlock).not.toContain("<project_memory>");

    const filled = buildMemoryPromptBlock("spine", "## 核心目标与风格锚点\n保持轻盈浮空呼吸");
    expect(filled).toContain("<project_memory>");
    expect(filled).toContain("保持轻盈浮空呼吸");
  });

  test("AgentHost /clear 自动提炼保留目标并归档旧会话，/reset 彻底清空记忆", async () => {
    const root = await makeTempDir("memory-host-");
    const capturedBodies: string[] = [];
    let callIdx = 0;

    const providerServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const bodyText = await req.text();
        capturedBodies.push(bodyText);
        callIdx += 1;
        // 第 2 次请求为 /clear 前的记忆提炼（非流式或流式统一走 SSE 兼容 openai-completions）
        const replyText = bodyText.includes("长期记忆提炼器")
          ? "## 核心目标与风格锚点\n- 角色走日系清透风格，不要大幅果冻抖动。"
          : `第 ${callIdx} 轮回复完成。`;
        const sse = [
          `data: ${JSON.stringify({ id: `c-${callIdx}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: `c-${callIdx}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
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
      image: { api: "openai-images", model: "test-img", baseUrl, apiKey: "test-key", headers: {} },
      logging: { dir: join(root, "logs"), level: "error" },
    } as AppConfig;
    const log = { child() { return this; }, info() {}, warn() {}, error() {} } as unknown as Logger;
    const model = await createModelHandle(cfg.provider!, agentDir);
    const deps: AgentDeps = { cfg, model, agentDir, systemTpl: "", log, skillsDir: join(root, "empty-skills") };

    try {
      const meta = await store.create("mem-demo", new Blob(["psd"]), "a.psd");
      const paths = store.paths(meta.id);
      const host = await AgentHost.openEngine(deps, meta, paths, [], "基础提示");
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
      host.send("角色走日系清透风格，千万不要大幅果冻抖动。", []);
      await p1;
      expect(host.history().length).toBeGreaterThan(0);

      const clearRes = await host.clearContext({ resetMemory: false });
      expect(clearRes.resetMemory).toBe(false);
      expect(clearRes.memoryUpdated).toBe(true);
      expect(host.history()).toEqual([]);
      expect(await host.readMemory()).toContain("日系清透风格");
      expect(events.some((e) => e.type === "session_cleared" && !e.resetMemory && e.memoryUpdated)).toBe(true);

      // 新对话第一轮必须自动带上沉淀的项目记忆，防止目标漂移
      const p2 = waitIdle();
      host.send("现在开始绑头发物理", []);
      await p2;
      const afterClearReq = capturedBodies.at(-1) ?? "";
      expect(afterClearReq).toContain("<project_memory>");
      expect(afterClearReq).toContain("日系清透风格");

      // 旧会话 jsonl 仍保留在 pi/ 目录下归档
      const piFiles = (await readdir(paths.pi)).filter((f) => f.endsWith(".jsonl"));
      expect(piFiles.length).toBeGreaterThanOrEqual(2);

      // /reset 同时清空上下文与项目记忆
      const resetRes = await host.clearContext({ resetMemory: true });
      expect(resetRes.resetMemory).toBe(true);
      expect(await host.readMemory()).toBe("");
      expect(host.history()).toEqual([]);

      const p3 = waitIdle();
      host.send("全新开始", []);
      await p3;
      const afterResetReq = capturedBodies.at(-1) ?? "";
      expect(afterResetReq).not.toContain("日系清透风格");

      host.dispose();
    } finally {
      providerServer.stop(true);
    }
  });

  test("ChatController 刷新握手准确还原服务端已耗时与阶段，并响应 session_cleared", () => {
    const ctrl = new ChatController(() => {}, () => {}, "live2d-editor");
    const serverNow = 1_700_000_025_000;
    const startedAt = serverNow - 18_500;
    ctrl.receive({
      type: "hello",
      history: [{ role: "user", text: "测试", images: [] }],
      busy: true,
      phase: "执行 rig_run_one",
      startedAt,
      serverNow,
    });
    const snap = ctrl.getSnapshot();
    expect(snap.busy).toBe(true);
    expect(snap.phase).toBe("执行 rig_run_one");
    const elapsed = performance.now() - snap.t0;
    expect(elapsed).toBeGreaterThanOrEqual(18_000);
    expect(elapsed).toBeLessThan(20_000);

    ctrl.receive({
      type: "session_cleared",
      resetMemory: false,
      memoryUpdated: true,
      note: "已清空当前对话上下文",
    });
    const cleared = ctrl.getSnapshot();
    expect(cleared.messages).toHaveLength(1);
    expect(cleared.messages[0]?.kind).toBe("note");
    expect(cleared.messages[0]?.text).toBe("已清空当前对话上下文");
  });

  test("/api/projects 返回多个并行 running 项目的实时状态", async () => {
    const root = await makeTempDir("dashboard-run-");
    const store = new SessionStore(join(root, "sessions"));
    const m1 = await store.create("proj-a", new Blob(["a"]), "a.psd");
    const m2 = await store.create("proj-b", new Blob(["b"]), "b.psd");
    const m3 = await store.create("proj-c", new Blob(["c"]), "c.psd");

    const now = Date.now();
    const runStates: Record<string, { busy: boolean; phase: string; startedAt: number | null }> = {
      [m1.id]: { busy: true, phase: "执行 rig_run_one", startedAt: now - 12_000 },
      [m2.id]: { busy: true, phase: "思考中", startedAt: now - 5_000 },
      [m3.id]: { busy: false, phase: "空闲", startedAt: null },
    };
    const sessions = {
      store,
      isActive: (id: string) => Boolean(runStates[id]?.busy),
      getRunState: (id: string) => runStates[id] ?? { busy: false, phase: "空闲", startedAt: null },
    } as unknown as SessionService;
    const cfg = { server: { host: "127.0.0.1", port: 0 }, dataDir: root, provider: { model: "no-model" } } as AppConfig;
    const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
    const server = startServer({ cfg, sessions, log, webDir: root });

    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/api/projects`);
      expect(res.status).toBe(200);
      const list = (await res.json()) as Array<{
        id: string;
        running?: boolean;
        runPhase?: string;
        runElapsedMs?: number;
      }>;
      const byId = new Map(list.map((item) => [item.id, item]));
      expect(byId.get(m1.id)?.running).toBe(true);
      expect(byId.get(m1.id)?.runPhase).toBe("执行 rig_run_one");
      expect(byId.get(m1.id)?.runElapsedMs).toBeGreaterThanOrEqual(11_000);
      expect(byId.get(m2.id)?.running).toBe(true);
      expect(byId.get(m2.id)?.runPhase).toBe("思考中");
      expect(byId.get(m3.id)?.running).toBe(false);
    } finally {
      await server.stop(true);
    }
  });
});

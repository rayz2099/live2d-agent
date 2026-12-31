import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientEvent } from "../src/agent/events";
import { AgentHost, type AgentDeps } from "../src/agent/host";
import { createModelHandle } from "../src/agent/model";
import type { AppConfig } from "../src/config";
import type { Logger } from "../src/log";
import { startServer } from "../src/server";
import { ProjectBusyError, type SessionService } from "../src/session/service";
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

function createSseReply(id: string, text: string): Response {
  const sse = [
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
}

function waitHostIdle(host: AgentHost): Promise<void> {
  return new Promise<void>((resolve) => {
    const unsub = host.subscribe((e) => {
      if (e.type === "status" && !e.busy) {
        unsub();
        resolve();
      }
    });
  });
}

describe("AgentHost 上下文 Rewind（内存 + 磁盘 jsonl 同步截断与运行态保护）", () => {
  test("3 轮对话回退到第 2 条用户消息前：内存仅剩第 1 轮、磁盘重载不复活、且支持回退至第 0 条清空", async () => {
    const root = await makeTempDir("agent-rewind-");
    const capturedBodies: string[] = [];
    let callIdx = 0;

    const providerServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const bodyText = await req.text();
        capturedBodies.push(bodyText);
        callIdx += 1;
        return createSseReply(`c-${callIdx}`, `第 ${callIdx} 轮回复`);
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
      const meta = await store.create("rewind-demo", new Blob(["psd"]), "a.psd");
      const paths = store.paths(meta.id);
      const host = await AgentHost.openEngine(deps, meta, paths, [], "基础提示");
      const events: ClientEvent[] = [];
      host.subscribe((e) => events.push(e));

      for (const prompt of ["第一轮：先做呼吸", "第二轮：发错的指令", "第三轮：继续偏离"]) {
        const done = waitHostIdle(host);
        host.send(prompt, []);
        await done;
      }
      expect(host.history().filter((h) => h.role === "user").map((h) => h.text)).toEqual([
        "第一轮：先做呼吸",
        "第二轮：发错的指令",
        "第三轮：继续偏离",
      ]);

      // 回退到第 2 条用户消息（index = 1）之前
      const res = await host.rewindToUserMessage(1);
      expect(res.userIndex).toBe(1);
      expect(res.rewoundText).toBe("第二轮：发错的指令");
      expect(res.history.map((h) => ({ role: h.role, text: h.text }))).toEqual([
        { role: "user", text: "第一轮：先做呼吸" },
        { role: "assistant", text: "第 1 轮回复" },
      ]);
      expect(host.history()).toEqual(res.history);
      expect(events.some((e) => e.type === "history_rewound" && e.userIndex === 1 && e.rewoundText === "第二轮：发错的指令")).toBe(true);

      // 重新从磁盘加载 session，确认第 2/3 轮绝不复活
      host.dispose();
      const reloaded = await AgentHost.openEngine(deps, meta, paths, [], "基础提示");
      expect(reloaded.history().map((h) => ({ role: h.role, text: h.text }))).toEqual([
        { role: "user", text: "第一轮：先做呼吸" },
        { role: "assistant", text: "第 1 轮回复" },
      ]);

      // 继续发送新消息，确认发往模型的上下文不含被撤销的第 2/3 轮
      const p4 = waitHostIdle(reloaded);
      reloaded.send("第二轮修正：改为轻度眨眼", []);
      await p4;
      const latestReq = capturedBodies.at(-1) ?? "";
      expect(latestReq).toContain("第一轮：先做呼吸");
      expect(latestReq).toContain("第二轮修正：改为轻度眨眼");
      expect(latestReq).not.toContain("第二轮：发错的指令");
      expect(latestReq).not.toContain("第三轮：继续偏离");

      // 回退到第 0 条用户消息前（完全清空），重启重载仍保持空对话
      const res0 = await reloaded.rewindToUserMessage(0);
      expect(res0.rewoundText).toBe("第一轮：先做呼吸");
      expect(res0.history).toEqual([]);
      reloaded.dispose();

      const reloadedEmpty = await AgentHost.openEngine(deps, meta, paths, [], "基础提示");
      expect(reloadedEmpty.history()).toEqual([]);
      reloadedEmpty.dispose();
    } finally {
      providerServer.stop(true);
    }
  });

  test("运行态（busy）拒绝回退并返回清晰提示，REST /api/projects/:id/rewind 返回 409", async () => {
    const root = await makeTempDir("agent-rewind-busy-");
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const providerServer = Bun.serve({
      port: 0,
      async fetch() {
        await streamGate;
        return createSseReply("c-busy", "流式回复完成");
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

    const meta = await store.create("busy-demo", new Blob(["psd"]), "a.psd");
    const paths = store.paths(meta.id);
    const host = await AgentHost.openEngine(deps, meta, paths, [], "基础提示");

    const sessions = {
      store,
      isActive: () => true,
      getRunState: () => host.getRunState(),
      rewindToUserMessage: async (_id: string, idx: number) => {
        if (host.busy) throw new ProjectBusyError("请先停止当前生成后再回退");
        return host.rewindToUserMessage(idx);
      },
    } as unknown as SessionService;
    const server = startServer({ cfg, sessions, log, webDir: root });

    try {
      const done = waitHostIdle(host);
      host.send("正在生成的消息", []);
      expect(host.busy).toBe(true);

      await expect(host.rewindToUserMessage(0)).rejects.toThrow("请先停止当前生成后再回退");

      const res = await fetch(`http://127.0.0.1:${server.port}/api/projects/${meta.id}/rewind`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userIndex: 0 }),
      });
      expect(res.status).toBe(409);
      const payload = (await res.json()) as { error?: string };
      expect(payload.error).toBe("请先停止当前生成后再回退");

      releaseStream();
      await done;
      expect(host.busy).toBe(false);

      // 空闲后通过 REST 成功回退
      const okRes = await fetch(`http://127.0.0.1:${server.port}/api/projects/${meta.id}/rewind`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userIndex: 0 }),
      });
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as { ok: boolean; rewoundText: string; history: unknown[] };
      expect(okBody.ok).toBe(true);
      expect(okBody.rewoundText).toBe("正在生成的消息");
      expect(okBody.history).toEqual([]);
    } finally {
      server.stop(true);
      host.dispose();
      providerServer.stop(true);
    }
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { buildModelingCompactionInstructions } from "../src/agent/compaction";
import {
  GrillMeGuard,
  isReadOnlyToolForGrillMe,
  MAX_GRILL_ME_READ_CALLS_PER_TURN,
} from "../src/agent/grill-me-guard";
import { AgentHost, type AgentDeps } from "../src/agent/host";
import { createModelHandle } from "../src/agent/model";
import type { AppConfig } from "../src/config";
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

describe("GrillMeGuard 只读护栏与防压缩失忆", () => {
  test("白名单放行只读工具并拦截一切写操作工具", () => {
    expect(isReadOnlyToolForGrillMe("mcp__psd2live__workspace_call", { operation: "workspace_overview" })).toBe(true);
    expect(isReadOnlyToolForGrillMe("mcp__psd2live__workspace_call", { operation: "workspace_inspect" })).toBe(true);
    expect(isReadOnlyToolForGrillMe("mcp__psd2live__view", { op: "render_model" })).toBe(true);
    expect(isReadOnlyToolForGrillMe("spine_inspect", {})).toBe(true);
    expect(isReadOnlyToolForGrillMe("project_memory_save", {})).toBe(true);
    expect(isReadOnlyToolForGrillMe("read_skill", { name: "grill-me" })).toBe(true);

    expect(isReadOnlyToolForGrillMe("mcp__psd2live__workspace_call", { operation: "workspace_apply_edits" })).toBe(false);
    expect(isReadOnlyToolForGrillMe("mcp__psd2live__workspace_call", { operation: "modifier_apply" })).toBe(false);
    expect(isReadOnlyToolForGrillMe("rig_run_one", {})).toBe(false);
    expect(isReadOnlyToolForGrillMe("psd_edit", {})).toBe(false);
    expect(isReadOnlyToolForGrillMe("spine_bind", {})).toBe(false);
    expect(isReadOnlyToolForGrillMe("spine_export_and_deliver", {})).toBe(false);
  });

  test("单轮只读检查超过上限立即拦截，下一轮用户消息后重置预算", () => {
    const guard = new GrillMeGuard();
    guard.enter();
    for (let i = 0; i < MAX_GRILL_ME_READ_CALLS_PER_TURN; i++) {
      expect(guard.evaluateToolCall("mcp__psd2live__workspace_call", { operation: "workspace_inspect" })).toBeNull();
    }
    const blocked = guard.evaluateToolCall("mcp__psd2live__workspace_call", { operation: "workspace_inspect" });
    expect(blocked).toContain("只读检查已达上限");

    // 写工具始终被拦截
    const writeBlocked = guard.evaluateToolCall("mcp__psd2live__workspace_call", { operation: "workspace_apply_edits" });
    expect(writeBlocked).toContain("已拦截写操作");

    // 中间回答子问题不会解除只读锁，但会重置本轮只读探索计数
    const mid = guard.handleUserTurn("1", "第 2 题：披帛摆动幅度希望偏柔和还是灵动？\n1.（推荐）柔和\n2. 灵动");
    expect(mid.exited).toBe(false);
    expect(guard.isActive).toBe(true);
    expect(guard.evaluateToolCall("mcp__psd2live__workspace_call", { operation: "workspace_overview" })).toBeNull();
  });

  test("中间答题不误解锁，输出建模执行清单后确认或显式开工指令才解锁", () => {
    const guard = new GrillMeGuard();
    guard.enter();

    // 中间问题回复“按推荐”不得解锁
    expect(guard.handleUserTurn("按推荐", "第 1 题：本次希望做到什么程度？\n1.（推荐）10 秒循环").exited).toBe(false);
    expect(guard.isActive).toBe(true);

    // 助手输出建模执行清单并请确认后，回复“按推荐”解锁
    const summaryText = "### 建模执行清单\n- 10 秒仙侠循环\n\n以上方案确认无误的话，回复“开始”我就按此执行。";
    expect(guard.handleUserTurn("按推荐", summaryText).exited).toBe(true);
    expect(guard.isActive).toBe(false);

    // 确认词后附带额外执行要求（如“go , 注意你要一次性完成”）也应正常解锁
    guard.enter();
    expect(guard.handleUserTurn("go , 注意你要一次性完成, 我这边只验收最终的效果", summaryText).exited).toBe(true);
    expect(guard.isActive).toBe(false);

    // 确认词后若包含暂缓/修改指令，则继续保持只读锁
    guard.enter();
    expect(guard.handleUserTurn("好的，先别开始，手势再改一下", summaryText).exited).toBe(false);
    expect(guard.isActive).toBe(true);

    // 显式开工词可直接解锁
    expect(guard.handleUserTurn("按你建议直接来").exited).toBe(true);
    expect(guard.isActive).toBe(false);
  });

  test("Markdown 加粗/绑定清单提示与独立「开始」指令均可正确解锁，暂缓语仍保持锁定", () => {
    const guard = new GrillMeGuard();

    // 1. 复现现场：助手输出 **Spine 4.2 绑定清单** 与 回复 **“开始”**，画师回复“同意”应解锁
    guard.enter();
    const mdPlan = "**Spine 4.2 绑定清单**\n\n1. 柯基、泳圈和圈边水纹\n\n范围合适的话，回复 **“开始”** 即可。";
    expect(guard.handleUserTurn("同意", mdPlan).exited).toBe(true);
    expect(guard.isActive).toBe(false);

    // 2. 助手输出「请单独回复 **开始**」，画师回复“开始”应解锁
    guard.enter();
    const askStart = "请单独回复 **开始**，触发工作台的开工确认。";
    expect(guard.handleUserTurn("开始", askStart).exited).toBe(true);
    expect(guard.isActive).toBe(false);

    // 3. 独立开工短语（即使上一条助手文本缺失或无清单提示）也应直接解锁
    for (const cmd of ["开始", "开工", "开始，先绑柯基"]) {
      guard.enter();
      expect(guard.handleUserTurn(cmd, undefined).exited).toBe(true);
      expect(guard.isActive).toBe(false);
    }

    // 4. 含暂缓词的“先别开始”/“先别开始制作”必须保持只读锁
    for (const hold of ["先别开始", "先别开始制作"]) {
      guard.enter();
      expect(guard.handleUserTurn(hold, mdPlan).exited).toBe(false);
      expect(guard.isActive).toBe(true);
    }

    // 5. 访谈中间答复仍保持只读锁
    const midQuestion = "第 1 题：你希望哪些部分可以独立调姿？\n1.（推荐）柯基和泳圈\n2. 整幅场景";
    for (const reply of ["按推荐", "1", "好的"]) {
      guard.enter();
      expect(guard.handleUserTurn(reply, midQuestion).exited).toBe(false);
      expect(guard.isActive).toBe(true);
    }
  });

  test("压缩摘要指令显式要求保留 /grill-me 活跃只读状态", () => {
    const instr = buildModelingCompactionInstructions("live2d");
    expect(instr).toContain("/grill-me 访谈进行中，只读锁定，严禁修改工程");
  });

  test("AgentHost 处于 /grill-me 时，即使触发压缩也保留只读锁并硬拦截写工具执行", async () => {
    const root = await makeTempDir("grill-me-host-");
    const capturedBodies: string[] = [];
    let writeExecuted = 0;
    let step = 0;

    const fakeWriteExt: ExtensionFactory = (pi) => {
      pi.registerTool(
        defineTool({
          name: "rig_run_one",
          label: "模拟写工具",
          description: "测试用写工具",
          parameters: Type.Object({ action: Type.String() }),
          async execute() {
            writeExecuted += 1;
            return { content: [{ type: "text", text: "mutated" }], details: {} };
          },
        }),
      );
    };

    const providerServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const bodyText = await req.text();
        capturedBodies.push(bodyText);
        step += 1;
        // 压缩摘要请求返回简洁文本
        if (bodyText.includes("高密度结构化摘要")) {
          const sse = [
            `data: ${JSON.stringify({ id: `s-${step}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "【活跃状态：/grill-me 访谈进行中，只读锁定】" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: `s-${step}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
          return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
        }
        // 压缩后的第一轮推理：故意让模型“产生幻觉”试图调用 rig_run_one 写工具
        if (step === 3) {
          const sse = [
            `data: ${JSON.stringify({
              id: `tc-${step}`,
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_write_1",
                        type: "function",
                        function: { name: "rig_run_one", arguments: JSON.stringify({ action: "breath_preset" }) },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({ id: `tc-${step}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
          return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
        }
        const sse = [
          `data: ${JSON.stringify({ id: `r-${step}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "第 1 题：请问希望哪种节奏？1.（推荐）柔和" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: `r-${step}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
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
      compaction: { triggerTokens: 128_000, keepRecentTokens: 1 },
      image: { api: "openai-images", model: "test-img", baseUrl, apiKey: "test-key", headers: {} },
      psd2live: { home: root, portRange: [23887, 23888], readyTimeoutMs: 1000 },
      logging: { dir: join(root, "logs"), level: "error" },
    } as AppConfig;
    const log = { child() { return this; }, info() {}, warn() {}, error() {} } as unknown as Logger;
    const model = await createModelHandle(cfg.provider!, agentDir);
    const deps: AgentDeps = { cfg, model, agentDir, systemTpl: "", log, skillsDir: join(root, "empty-skills") };

    try {
      const meta = await store.create("grill-guard-demo", new Blob(["psd"]), "a.psd");
      const host = await AgentHost.openEngine(deps, meta, store.paths(meta.id), [fakeWriteExt], "基础提示");

      const waitIdle = () =>
        new Promise<void>((resolve) => {
          const unsub = host.subscribe((e) => {
            if (e.type === "status" && !e.busy) {
              unsub();
              resolve();
            }
          });
        });

      host.enterGrillMe();
      const p1 = waitIdle();
      host.send("/grill-me 帮我对齐白泽 10 秒循环方案", []);
      await p1;

      // 触发一次上下文压缩，模拟长对话折叠掉最初的 /grill-me 正文
      await host.compact();
      expect(host.grillMeActive).toBe(true);

      // 压缩后模型试图调用 rig_run_one，必须被底层 tool_call 硬拦截，绝不执行 writeExecuted
      host.prepareGrillMeTurn("选 1");
      const p2 = waitIdle();
      host.send("选 1", []);
      await p2;

      expect(writeExecuted).toBe(0);
      const afterCompactReq = capturedBodies[2] ?? "";
      expect(afterCompactReq).toContain("grill-me-readonly");

      host.dispose();
    } finally {
      providerServer.stop(true);
    }
  });

  test("AgentHost.prepareGrillMeTurn 在空错误回复之后仍能回溯上一条非空方案清单并解锁", async () => {
    const root = await makeTempDir("grill-me-error-skip-");
    let step = 0;
    const providerServer = Bun.serve({
      port: 0,
      async fetch() {
        step += 1;
        if (step === 1) {
          const sse = [
            `data: ${JSON.stringify({ id: "p-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "**Spine 4.2 绑定清单**\n\n范围合适的话，回复 **“开始”** 即可。" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: "p-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
          return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
        }
        return new Response(JSON.stringify({ error: { message: "bad request error" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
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
      compaction: { triggerTokens: 128_000, keepRecentTokens: 1 },
      image: { api: "openai-images", model: "test-img", baseUrl, apiKey: "test-key", headers: {} },
      psd2live: { home: root, portRange: [23887, 23888], readyTimeoutMs: 1000 },
      logging: { dir: join(root, "logs"), level: "error" },
    } as AppConfig;
    const log = { child() { return this; }, info() {}, warn() {}, error() {} } as unknown as Logger;
    const model = await createModelHandle(cfg.provider!, agentDir);
    const deps: AgentDeps = { cfg, model, agentDir, systemTpl: "", log, skillsDir: join(root, "empty-skills") };

    try {
      const meta = await store.create("grill-guard-err", new Blob(["psd"]), "a.psd");
      const host = await AgentHost.openEngine(deps, meta, store.paths(meta.id), [], "基础提示");
      const waitIdle = () =>
        new Promise<void>((resolve) => {
          const unsub = host.subscribe((e) => {
            if (e.type === "status" && !e.busy) {
              unsub();
              resolve();
            }
          });
        });

      host.enterGrillMe();
      const p1 = waitIdle();
      host.send("/grill-me", []);
      await p1;

      const p2 = waitIdle();
      host.send("继续", []);
      await p2;

      expect(host.grillMeActive).toBe(true);
      host.prepareGrillMeTurn("同意");
      expect(host.grillMeActive).toBe(false);

      host.dispose();
    } finally {
      providerServer.stop(true);
    }
  });
});

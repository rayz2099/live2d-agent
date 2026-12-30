import { createCanvas } from "@napi-rs/canvas";
import { writePsdBuffer } from "ag-psd";
import { describe, expect, test } from "bun:test";

function makeTinyPsd(): Uint8Array<ArrayBuffer> {
  const cvs = createCanvas(4, 4);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = "#60a5fa";
  ctx.fillRect(0, 0, 4, 4);
  return Uint8Array.from(writePsdBuffer({ width: 4, height: 4, children: [{ name: "body", canvas: cvs as unknown as HTMLCanvasElement }] }));
}
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, type AppConfig } from "../src/config";
import type { Logger } from "../src/log";
import { compactJsonSchema } from "../src/mcp/context-builder";
import { authorizeMcpRequest } from "../src/mcp/http";
import { McpJobManager } from "../src/mcp/job-manager";
import { isMutatingProjectTool, ToolCollector } from "../src/mcp/tool-collector";
import { startServer } from "../src/server";
import { SessionService, type ProjectRuntime } from "../src/session/service";
import { SessionStore } from "../src/session/store";
import { APP_VERSION } from "../src/version";
import { readTokenFile, saveResultImages, StreamableMcpClient } from "../scripts/mcp-cli";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=";

const noopLog: Logger = {
  child() {
    return noopLog;
  },
  debug() {},
  info() {},
  warn() {},
  error() {},
  close: async () => undefined,
} as unknown as Logger;

const baseNoProviderYaml = `
server: { host: 0.0.0.0, port: 10800 }
mcp:
  token: $TEST_MCP_TOKEN
  defaultSyncTimeoutMs: 180000
logging: { dir: ./logs, level: info }
dataDir: ./data
`;

describe("MCP 网关配置与鉴权", () => {
  test("省略 provider 时合法解析，并支持 mcp.token 环境变量展开", () => {
    const cfg = parseConfig(baseNoProviderYaml, "/srv/app/config.yaml", { TEST_MCP_TOKEN: "secret-lan-token" });
    expect(cfg.provider).toBeUndefined();
    expect(cfg.image).toBeUndefined();
    expect(cfg.mcp?.token).toBe("secret-lan-token");
    expect(cfg.mcp?.defaultSyncTimeoutMs).toBe(180000);
  });

  test("未配置 mcp.token 时不走鉴权，回环与局域网地址均直接放行", () => {
    const req = new Request("http://lan-host.local:10800/mcp", { method: "POST" });
    expect(authorizeMcpRequest(req, undefined)).toBeNull();
    expect(authorizeMcpRequest(req, "")).toBeNull();
  });

  test("配置 mcp.token 时强制 Bearer 鉴权，缺失或错误返回 401", () => {
    const noAuth = new Request("http://lan-host.local:10800/mcp", { method: "POST" });
    expect(authorizeMcpRequest(noAuth, "tok-123")?.status).toBe(401);

    const wrongAuth = new Request("http://lan-host.local:10800/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-wrong" },
    });
    expect(authorizeMcpRequest(wrongAuth, "tok-123")?.status).toBe(401);

    const okAuth = new Request("http://lan-host.local:10800/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-123" },
    });
    expect(authorizeMcpRequest(okAuth, "tok-123")).toBeNull();
  });

  test("readTokenFile 读取首尾去空白令牌并在缺失或空文件时显式报错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-tok-"));
    try {
      const okFile = join(dir, "mcp.token");
      const emptyFile = join(dir, "empty.token");
      await Bun.write(okFile, "  hex-token-abc \n");
      await Bun.write(emptyFile, "   \n");
      expect(await readTokenFile(okFile)).toBe("hex-token-abc");
      await expect(readTokenFile(emptyFile)).rejects.toThrow("令牌文件为空");
      await expect(readTokenFile(join(dir, "missing.token"))).rejects.toThrow("令牌文件不存在");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("ToolCollector 零改写采集与读写判定", () => {
  test("无需 pi AgentSession 即可直接采集扩展工具并保留 Schema", () => {
    const collector = new ToolCollector().collect([
      (pi) => {
        pi.registerTool({
          name: "l2d_inspect_scene",
          label: "读取场景",
          description: "读取当前 Live2D 编辑器场景快照。",
          parameters: { type: "object", properties: { detail: { type: "boolean" } } } as never,
          async execute() {
            return { content: [{ type: "text", text: "{}" }], details: {} };
          },
        });
        pi.registerTool({
          name: "l2d_patch_mesh",
          label: "修改网格",
          description: "写入网格顶点。",
          parameters: { type: "object", properties: { meshId: { type: "string" } } } as never,
          async execute() {
            return { content: [{ type: "text", text: '{"ok":true}' }], details: {} };
          },
        });
      },
    ]);

    const names = collector.names();
    expect(names).toEqual(["l2d_inspect_scene", "l2d_patch_mesh"]);
    expect(collector.get("l2d_patch_mesh")?.inputSchema.type).toBe("object");
  });

  test("读写工具分类准确区分只读与修改操作", () => {
    expect(isMutatingProjectTool("l2d_inspect", {})).toBe(false);
    expect(isMutatingProjectTool("editor_inspect", {})).toBe(false);
    expect(isMutatingProjectTool("l2d_inspect_scene", {})).toBe(true);
    expect(isMutatingProjectTool("editor_read_state", {})).toBe(true);
  });
});

describe("McpJobManager 异步任务与超时续等", () => {
  test("超时不丢失结果，后续 job_wait 返回完整文本与 ImageContent，且支持取消", async () => {
    const mgr = new McpJobManager();
    const slow = mgr.start("slow-render", async () => {
      await Bun.sleep(60);
      return {
        content: [
          { type: "text", text: '{"ok":true}' },
          { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
        ],
      };
    });

    const first = await mgr.wait(slow.job_id, 10);
    expect(first.isError).toBeUndefined();
    const firstJson = JSON.parse(first.content[0]!.type === "text" ? first.content[0]!.text : "{}");
    expect(firstJson.status).toBe("running");

    const finalRes = await mgr.wait(slow.job_id, 500);
    expect(finalRes.content.some((c) => c.type === "image" && c.data === TINY_PNG_B64)).toBe(true);

    let aborted = false;
    const cancellable = mgr.start("cancellable", async (signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        });
      });
      return { content: [{ type: "text", text: "never" }] };
    });
    const cancelled = mgr.cancel(cancellable.job_id);
    expect(cancelled.status).toBe("cancelled");
    expect(aborted).toBe(true);
  });
});

describe("端到端 /mcp 网关、无 provider 启动、clone 与 WS 实时同步", () => {
  test("完整验证：initialize/tools/list/clone/context/call(含 ImageContent)/WS 广播/CLI 落盘", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2a-mcp-e2e-"));
    const skillsDir = join(root, "skills");
    await mkdir(join(skillsDir, "demo-skill"), { recursive: true });
    await Bun.write(
      join(skillsDir, "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: 演示技能\n---\n\n请按步骤核查。",
    );

    const store = new SessionStore(join(root, "sessions"));
    const origPsdBytes = makeTinyPsd();
    const srcMeta = await store.create(
      "源角色工程",
      new Blob([new Uint8Array(origPsdBytes)]),
      "hero.psd",
      "psd",
      undefined,
      { engine: "live2d-editor" },
    );
    const srcPaths = store.paths(srcMeta.id);
    await Bun.write(join(srcPaths.attachments, "ref.txt"), "reference-attachment");

    const cfg: AppConfig = {
      server: { host: "127.0.0.1", port: 0 },
      mcp: { token: "mcp-secret-token", defaultSyncTimeoutMs: 5000 },
      logging: { dir: join(root, "logs"), level: "error" },
      dataDir: root,
    };
    const sessions = new SessionService(
      store,
      { cfg, agentDir: join(root, "pi"), systemTpl: "角色：{{sessionName}}", log: noopLog, skillsDir },
      noopLog,
      root,
    );

    let gateRelease!: () => void;
    let enteredSlowMutate!: () => void;
    const slowMutateEntered = new Promise<void>((r) => {
      enteredSlowMutate = r;
    });
    const slowMutateGate = new Promise<void>((r) => {
      gateRelease = r;
    });

    const fakeCollector = new ToolCollector();
    fakeCollector.registerTool({
      name: "demo_workspace_tool",
      label: "测试工作区工具",
      description: "测试零改写采集工具执行与写锁并发防护。",
      parameters: { type: "object", properties: { hold: { type: "boolean" } } },
      async execute(_id, raw) {
        const params = raw as { hold?: boolean };
        if (params.hold) {
          enteredSlowMutate();
          await slowMutateGate;
        }
        return {
          content: [{ type: "text", text: "workspace-tool-ok" }],
        };
      },
    });
    fakeCollector.registerTool({
      name: "demo_render_tool",
      label: "测试渲染工具",
      description: "返回一张测试 PNG。",
      parameters: { type: "object", properties: {} },
      async execute() {
        return {
          content: [
            { type: "text", text: '{"ok":true}' },
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
          ],
        };
      },
    });

    sessions.activateRuntime = async (id: string): Promise<ProjectRuntime> => {
      const meta = await store.get(id);
      const paths = store.paths(id);
      return {
        engine: "live2d-editor",
        meta,
        paths,
        tools: fakeCollector,
      };
    };

    const server = startServer({ cfg, sessions, log: noopLog, webDir: root, skillsDir });
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const mcpUrl = `${baseUrl}/mcp`;

    try {
      // 1) 无 provider 时 /api/health 返回当前 package.json 版本与 model: null
      const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
        ok: boolean;
        version: string;
        model: unknown;
        mcp: { auth: string };
      };
      expect(health.ok).toBe(true);
      expect(health.version).toBe(APP_VERSION);
      expect(health.model).toBeNull();
      expect(health.mcp.auth).toBe("bearer");

      // 2) 未带 Token 访问 /mcp 返回 401
      const unauth = await fetch(mcpUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(unauth.status).toBe(401);

      // 3) 使用真实 StreamableMcpClient 握手并列出 11 个网关工具
      const client = new StreamableMcpClient(mcpUrl, "mcp-secret-token");
      const initRes = (await client.initialize()) as { protocolVersion: string };
      expect(initRes.protocolVersion).toBe("2025-03-26");

      const toolsRes = (await client.listTools()) as { tools: Array<{ name: string }> };
      expect(toolsRes.tools.map((t) => t.name)).toEqual([
        "library_list",
        "project_create",
        "project_list",
        "project_clone",
        "project_context",
        "tool_schema",
        "project_call",
        "job_wait",
        "job_cancel",
        "skill_list",
        "skill_read",
      ]);

      // 3.5) 注册临时 PSD 素材并通过 library_list + project_create 创建新工程
      const assetDir = join(root, "sample-psd-dir");
      await mkdir(assetDir, { recursive: true });
      const libPsdBytes = makeTinyPsd();
      await Bun.write(join(assetDir, "hero.psd"), libPsdBytes);
      const regRes = await fetch(`${baseUrl}/api/library/folders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: assetDir }),
      });
      expect(regRes.status).toBe(201);

      const libReply = await client.callTool("library_list", { kind: "psd", query: "hero" });
      const libBody = JSON.parse(libReply.content![0]!.text!) as { assets: Array<{ id: string; name: string; kind: string }> };
      expect(libBody.assets.length).toBe(1);
      expect(libBody.assets[0]!.kind).toBe("psd");

      const createReply = await client.callTool("project_create", {
        asset_id: libBody.assets[0]!.id,
        mode: "input",
        engine: "live2d-editor",
        name: "从素材库新建工程",
      });
      const createBody = JSON.parse(createReply.content![0]!.text!) as { ok: boolean; project: { id: string; name: string } };
      expect(createBody.ok).toBe(true);
      expect(createBody.project.name).toBe("从素材库新建工程");
      expect(new Uint8Array(await Bun.file(store.paths(createBody.project.id).psd).bytes())).toEqual(libPsdBytes);

      // 4) project_clone(source_only) 生成干净副本，且不修改源工程
      const cloneReply = await client.callTool("project_clone", {
        source_project_id: srcMeta.id,
        name: "干净建模副本",
        mode: "source_only",
      });
      const cloneBody = JSON.parse(cloneReply.content![0]!.text!) as { project: { id: string; copiedFrom: string } };
      const clonedId = cloneBody.project.id;
      expect(clonedId).not.toBe(srcMeta.id);
      expect(cloneBody.project.copiedFrom).toBe(srcMeta.id);
      const clonedPaths = store.paths(clonedId);
      expect(new Uint8Array(await Bun.file(clonedPaths.psd).bytes())).toEqual(origPsdBytes);
      expect(await Bun.file(join(clonedPaths.attachments, "ref.txt")).text()).toBe("reference-attachment");

      // 也验证 HTTP POST /api/sessions/:id/clone
      const httpCloneRes = await fetch(`${baseUrl}/api/sessions/${srcMeta.id}/clone`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "HTTP克隆副本" }),
      });
      expect(httpCloneRes.status).toBe(201);

      // 5) project_context 返回双编辑器工具列表与批量 tool_schema
      const ctxReply = await client.callTool("project_context", { project_id: clonedId });
      const ctxJson = JSON.parse(ctxReply.content![0]!.text!) as {
        workspaceTools: Array<{ name: string }>;
      };
      expect(ctxJson.workspaceTools.some((t) => t.name === "demo_workspace_tool")).toBe(true);

      const batchSchemaReply = await client.callTool("tool_schema", {
        project_id: clonedId,
        tools: ["demo_workspace_tool", "demo_render_tool"],
      });
      const batchSchemas = JSON.parse(batchSchemaReply.content![0]!.text!) as {
        schemas: Array<{ name: string; source: string }>;
      };
      expect(batchSchemas.schemas.map((s) => s.name)).toEqual(["demo_workspace_tool", "demo_render_tool"]);

      // 6) project_call 返回 ImageContent 与 include_images:false 省略图片 + CLI 落盘
      const renderNoImgReply = await client.callTool("project_call", {
        project_id: clonedId,
        tool: "demo_render_tool",
        args: {},
        include_images: false,
      });
      expect(renderNoImgReply.content!.some((c) => c.type === "image")).toBe(false);
      expect(renderNoImgReply.content!.some((c) => c.type === "text" && c.text?.includes("omittedImages"))).toBe(true);

      const renderReply = await client.callTool("project_call", {
        project_id: clonedId,
        tool: "demo_render_tool",
        args: {},
      });
      const saved = await saveResultImages(renderReply, join(root, "saved-imgs"), 12345);
      expect(saved.savedImages.length).toBe(1);
      expect(await Bun.file(saved.savedImages[0]!).exists()).toBe(true);

      const hugeUnion = { oneOf: Array.from({ length: 20 }, (_, i) => ({ type: "object", title: `v${i}` })) };
      const compactedUnion = compactJsonSchema(hugeUnion) as { oneOf: unknown[]; oneOfTotal: number };
      expect(compactedUnion.oneOf.length).toBe(5);
      expect(compactedUnion.oneOfTotal).toBe(20);

      // 7) skill_list 与 skill_read
      const skillList = JSON.parse((await client.callTool("skill_list", {})).content![0]!.text!) as {
        skills: Array<{ name: string }>;
      };
      expect(skillList.skills.map((s) => s.name)).toEqual(["demo-skill"]);
      const skillDoc = await client.callTool("skill_read", { name: "demo-skill" });
      expect(skillDoc.content![0]!.text).toContain("请按步骤核查");

      // 8) WebSocket 在无 provider 模式下仍可连接，hello 携带显式 externalBusy，并实时接收 external_busy / project_updated 与拒绝内置对话
      const wsEvents: Array<{ type: string; busy?: boolean; externalBusy?: boolean; reason?: string; tool?: string; error?: string }> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/sessions/${clonedId}`);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS 握手超时")), 3000);
        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as (typeof wsEvents)[number];
          wsEvents.push(msg);
          if (msg.type === "hello") {
            clearTimeout(timer);
            expect(msg.externalBusy).toBe(false);
            resolve();
          }
        };
        ws.onerror = () => reject(new Error("WS 连接失败"));
      });

      ws.send(JSON.stringify({ type: "prompt", text: "你好", images: [] }));
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("未收到内置禁用回复")), 3000);
        const prevHandler = ws.onmessage;
        ws.onmessage = (ev) => {
          prevHandler?.call(ws, ev);
          const msg = JSON.parse(String(ev.data)) as { type: string; error?: string };
          if (msg.type === "assistant_end") {
            clearTimeout(timer);
            expect(msg.error).toContain("未配置内置模型");
            resolve();
          }
        };
      });

      const mutatePromise = client.callTool("project_call", {
        project_id: clonedId,
        tool: "demo_workspace_tool",
        args: { hold: true },
      });
      await slowMutateEntered;
      expect(sessions.getRunState(clonedId).busy).toBe(true);
      expect(sessions.getRunState(clonedId).phase).toContain("demo_workspace_tool");

      gateRelease();
      const mutateReply = await mutatePromise;
      expect(mutateReply.content![0]!.text).toBe("workspace-tool-ok");
      await Bun.sleep(50);

      expect(wsEvents.some((e) => e.type === "external_busy" && e.busy === true)).toBe(true);
      expect(wsEvents.some((e) => e.type === "project_updated" && e.reason === "mcp_tool" && e.tool === "demo_workspace_tool")).toBe(true);
      expect(wsEvents.some((e) => e.type === "external_busy" && e.busy === false)).toBe(true);
      expect(sessions.getRunState(clonedId).busy).toBe(false);

      ws.close();
      await client.close();
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});

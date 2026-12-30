import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createCanvas } from "@napi-rs/canvas";
import { initializeCanvas, writePsdBuffer } from "ag-psd";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { emptyProject } from "../packages/bone2d/src/core/model";
import { StdioHttpMcpBridge } from "../scripts/spine-editor-mcp";
import { formatCanvasContextBlock } from "../src/agent/host";
import { createSpineEditorExtension } from "../src/agent/spine-editor-extension";
import type { AppConfig } from "../src/config";
import type { Logger } from "../src/log";
import { isMutatingProjectTool, ToolCollector } from "../src/mcp/tool-collector";
import { closePsdDocWorker, encodePngRgba, PsdDocStore } from "../src/psd-doc";
import { startServer } from "../src/server";
import { SessionService } from "../src/session/service";
import { SessionStore } from "../src/session/store";
import type { ExternalProjectSnapshot, PsdSyncManifest } from "../src/spine-editor/types";

initializeCanvas((w, h) => createCanvas(w, h) as unknown as HTMLCanvasElement);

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

function makeSolidPng(width: number, height: number, r = 200, g = 80, b = 120, a = 255): Uint8Array<ArrayBuffer> {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return new Uint8Array(encodePngRgba({ width, height, data }));
}

function makeLayeredPsdBytes(width = 64, height = 64): Uint8Array<ArrayBuffer> {
  const makeLayerData = (w: number, h: number, r: number, g: number, b: number) => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = r;
      data[i * 4 + 1] = g;
      data[i * 4 + 2] = b;
      data[i * 4 + 3] = 255;
    }
    return { width: w, height: h, data };
  };

  const buf = writePsdBuffer(
    {
      width,
      height,
      children: [
        {
          name: "body",
          left: 16,
          top: 20,
          right: 48,
          bottom: 60,
          imageData: makeLayerData(32, 40, 120, 180, 240),
        },
        {
          name: "head",
          left: 20,
          top: 4,
          right: 44,
          bottom: 28,
          imageData: makeLayerData(24, 24, 240, 200, 160),
        },
      ],
    },
    { noBackground: true },
  );
  return new Uint8Array(buf);
}

function parseZipFileNamesAndTexts(zipBytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const out = new Map<string, Uint8Array>();
  let pos = 0;
  const decoder = new TextDecoder();
  while (pos + 30 <= zipBytes.byteLength) {
    const sig = view.getUint32(pos, true);
    if (sig !== 0x04034b50) break;
    const method = view.getUint16(pos + 8, true);
    const compSize = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = decoder.decode(zipBytes.subarray(nameStart, nameStart + nameLen));
    const compressed = zipBytes.subarray(dataStart, dataStart + compSize);
    const payload = method === 8 ? new Uint8Array(inflateRawSync(compressed)) : new Uint8Array(compressed);
    out.set(name, payload);
    pos = dataStart + compSize;
  }
  return out;
}

async function callMcp(
  url: string,
  method: string,
  params: unknown,
  opts?: { token?: string; sessionId?: string | null; id?: number },
): Promise<{ status: number; sessionId: string | null; body: { result?: unknown; error?: { code: number; message: string } } }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts?.sessionId) headers["Mcp-Session-Id"] = opts.sessionId;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: opts?.id ?? 1, method, params }),
  });
  const body = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
  return { status: res.status, sessionId: res.headers.get("mcp-session-id"), body };
}

function createTestEnv(root: string, extraCfg?: Partial<AppConfig>) {
  const store = new SessionStore(join(root, "sessions"));
  const cfg: AppConfig = {
    server: { host: "127.0.0.1", port: 0 },
    dataDir: root,
    logging: { dir: join(root, "logs"), level: "info" },
    ...extraCfg,
    mcp: { defaultSyncTimeoutMs: 5000, ...extraCfg?.mcp },
  };
  const sessions = new SessionService(
    store,
    { cfg, agentDir: join(root, "agent"), systemTpl: "test", log: noopLog, skillsDir: join(root, "skills") },
    noopLog,
    root,
  );
  const server = startServer({ cfg, sessions, log: noopLog, webDir: root, skillsDir: join(root, "skills") });
  return { store, cfg, sessions, server, baseUrl: `http://127.0.0.1:${server.port}` };
}

describe("spine-editor 服务端桥接与 MCP 工具", () => {
  let root: string;
  let activeServers: Array<ReturnType<typeof startServer>> = [];
  let activeSessions: SessionService[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "l2a-se-bridge-"));
    await mkdir(join(root, "skills"), { recursive: true });
    activeServers = [];
    activeSessions = [];
  });

  afterEach(async () => {
    for (const s of activeServers) await s.stop(true);
    for (const sess of activeSessions) await sess.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  afterAll(() => {
    closePsdDocWorker();
  });

  test("Local stdio MCP 脚本桥接 initialize / tools/list / tools/call 并保留图文内容", async () => {
    const env = createTestEnv(root, { mcp: { token: "secret-stdio-token", defaultSyncTimeoutMs: 5000 } });
    activeServers.push(env.server);
    activeSessions.push(env.sessions);

    // 1) 创建工程并接入模拟浏览器渲染器
    const createRes = await fetch(`${env.baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine: "spine-editor", mode: "empty", name: "Stdio测试" }),
    });
    const meta = (await createRes.json()) as { id: string };
    const pngBytes = makeSolidPng(4, 4, 0, 200, 255);
    const fakeWs = {
      readyState: 1,
      send(raw: string) {
        const msg = JSON.parse(raw) as { type: string; callId?: string; op?: string };
        if (msg.type === "editor_rpc_req" && msg.callId) {
          env.sessions.spineEditorBridge.handleRpcResponse(
            fakeWs,
            {
              type: "editor_rpc_res",
              callId: msg.callId,
              ok: true,
              result: { frame: 1 },
              images: [{ mimeType: "image/png", data: Buffer.from(pngBytes).toString("base64") }],
            },
            meta.id,
          );
        }
      },
    };
    env.sessions.spineEditorBridge.handleAttach(meta.id, fakeWs, "stdio-browser");

    // 2) 直接用 StdioHttpMcpBridge 测试
    const bridge = new StdioHttpMcpBridge({ url: `${env.baseUrl}/mcp`, token: "secret-stdio-token" });
    const initReply = JSON.parse((await bridge.forwardLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "stdio-test", version: "1.0.0" } },
      }),
    ))!) as { result: { serverInfo: { name: string } } };
    expect(initReply.result.serverInfo.name).toBe("live2d-agent-mcp");
    expect(bridge.currentSessionId).toBeTruthy();

    const notifReply = await bridge.forwardLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(notifReply).toBeNull();

    const callReply = JSON.parse((await bridge.forwardLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "project_call",
          arguments: { project_id: meta.id, tool: "editor_render_frame", args: {} },
        },
      }),
    ))!) as { result: { content: Array<{ type: string; data?: string; mimeType?: string }> } };
    expect(callReply.result.content.some((c) => c.type === "text")).toBe(true);
    expect(callReply.result.content.find((c) => c.type === "image")?.data).toBe(
      Buffer.from(pngBytes).toString("base64"),
    );
    await bridge.close();

    // 3) 真实子进程 stdio 冒烟测试
    const inputPayload = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "cli", version: "1.0.0" } },
      }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list", params: {} }),
    ].join("\n") + "\n";

    const proc = Bun.spawn(["bun", "scripts/spine-editor-mcp.ts"], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        LIVE2D_MCP_URL: `${env.baseUrl}/mcp`,
        LIVE2D_MCP_TOKEN: "secret-stdio-token",
      },
      stdin: new Blob([inputPayload]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdoutText, stderrText] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(stderrText).toBe("");
    expect(exitCode).toBe(0);
    const lines = stdoutText
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: number; result?: { tools?: Array<{ name: string }> } });
    expect(lines.length).toBe(2);
    expect(lines[0]!.id).toBe(10);
    expect(lines[1]!.id).toBe(11);
    expect(lines[1]!.result?.tools?.some((t) => t.name === "project_call")).toBe(true);
  });

  test("多用户隔离校验、MCP project_create/project_context 与 editor_export_spine42 二次打包、离线发布同步", async () => {
    // 1) 多用户开启时，/api/spine-editor/projects/:id/* 受所有权隔离保护
    const authEnv = createTestEnv(root, {
      users: [
        { username: "ray", password: "ray" },
        { username: "alice", password: "alice-pw" },
      ],
    });
    activeServers.push(authEnv.server);
    activeSessions.push(authEnv.sessions);

    const loginAs = async (username: string, password: string): Promise<string> => {
      const r = await fetch(`${authEnv.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      expect(r.status).toBe(200);
      return (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    };
    const rayCookie = await loginAs("ray", "ray");
    const aliceCookie = await loginAs("alice", "alice-pw");

    const rayCreate = await fetch(`${authEnv.baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: rayCookie },
      body: JSON.stringify({ engine: "spine-editor", mode: "empty", name: "Ray 工程" }),
    });
    expect(rayCreate.status).toBe(201);
    const rayMeta = (await rayCreate.json()) as { id: string };

    const rayOwnState = await fetch(`${authEnv.baseUrl}/api/spine-editor/projects/${rayMeta.id}/state`, {
      headers: { Cookie: rayCookie },
    });
    expect(rayOwnState.status).toBe(200);
    const aliceStolenState = await fetch(`${authEnv.baseUrl}/api/spine-editor/projects/${rayMeta.id}/state`, {
      headers: { Cookie: aliceCookie },
    });
    expect(aliceStolenState.status).toBe(403);

    // 2) MCP project_create(empty=true) + project_context + editor_export_spine42 工具回传打包
    const mcpUrl = `${authEnv.baseUrl}/mcp`;
    const init = await callMcp(mcpUrl, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "ext", version: "1.0.0" },
    });
    const sid = init.sessionId;
    const mcpCreated = await callMcp(
      mcpUrl,
      "tools/call",
      { name: "project_create", arguments: { engine: "spine-editor", empty: true, name: "MCP 空骨骼工程" } },
      { sessionId: sid },
    );
    const createdObj = JSON.parse(
      ((mcpCreated.body.result as { content: Array<{ text: string }> }).content[0]!).text,
    ) as { ok: boolean; project: { id: string; engine: string } };
    expect(createdObj.ok).toBe(true);
    expect(createdObj.project.engine).toBe("spine-editor");

    const ctxRes = await callMcp(
      mcpUrl,
      "tools/call",
      { name: "project_context", arguments: { project_id: createdObj.project.id, include: ["prompt"] } },
      { sessionId: sid },
    );
    const ctxObj = JSON.parse(((ctxRes.body.result as { content: Array<{ text: string }> }).content[0]!).text) as {
      project: { engine: string };
      systemPrompt: string;
      workspaceTools: Array<{ name: string }>;
    };
    expect(ctxObj.project.engine).toBe("spine-editor");
    expect(ctxObj.systemPrompt).toContain("Spine 4.2");
    const toolNames = ctxObj.workspaceTools.map((t) => t.name);
    expect(toolNames).toContain("editor_get_context");
    expect(toolNames).toContain("editor_export_spine42");
    expect(toolNames).toContain("decompose_plan");
    expect(toolNames).toContain("psd_inspect");
    expect(toolNames.filter((n) => n.startsWith("editor_")).length).toBe(14);

    const pagePng = makeSolidPng(32, 32, 100, 150, 200, 255);
    const atlasText = "char.png\nsize: 32, 32\nfilter: Linear, Linear\npma: true\npart\n  bounds: 0, 0, 16, 16\n";
    const jsonText = JSON.stringify({
      skeleton: { spine: "4.2.0", x: -16, y: 0, width: 32, height: 32 },
      bones: [{ name: "root" }],
      slots: [{ name: "part", bone: "root", attachment: "part" }],
      skins: [{ name: "default", attachments: { part: { part: { x: 0, y: 8, width: 16, height: 16 } } } }],
      animations: {},
    });
    const fakeExportWs = {
      readyState: 1,
      send(raw: string) {
        const msg = JSON.parse(raw) as { type: string; callId?: string; op?: string };
        if (msg.type === "editor_rpc_req" && msg.callId && msg.op === "editor_export_spine42") {
          authEnv.sessions.spineEditorBridge.handleRpcResponse(
            fakeExportWs,
            {
              type: "editor_rpc_res",
              callId: msg.callId,
              ok: true,
              result: {
                stem: "char",
                jsonText,
                atlasText,
                pages: [{ filename: "char.png", pngBase64: Buffer.from(pagePng).toString("base64") }],
              },
            },
            createdObj.project.id,
          );
        }
      },
    };
    authEnv.sessions.spineEditorBridge.handleAttach(createdObj.project.id, fakeExportWs, "exp-tab");

    const expCall = await callMcp(
      mcpUrl,
      "tools/call",
      { name: "project_call", arguments: { project_id: createdObj.project.id, tool: "editor_export_spine42", args: {} } },
      { sessionId: sid },
    );
    const expPayload = JSON.parse(((expCall.body.result as { content: Array<{ text: string }> }).content[0]!).text) as {
      ok: boolean;
      downloadUrl: string;
      filename: string;
    };
    expect(expPayload.ok).toBe(true);
    expect(expPayload.filename).toBe("char-spine42.zip");

    // 3) POST /sync-psd 兼容仅存在 source.psd 而尚无 psd-doc 的工程 + 离线 publishDecomposedPsdDetailed
    const manualMeta = await authEnv.store.create("无PsdDoc", new Blob([]), "manual.psd", "psd", undefined, {
      owner: "ray",
      engine: "spine-editor",
    });
    await Bun.write(authEnv.store.inputPath(manualMeta), makeLayeredPsdBytes(64, 64));
    const syncManual = await fetch(`${authEnv.baseUrl}/api/spine-editor/projects/${manualMeta.id}/sync-psd`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: rayCookie },
      body: JSON.stringify({ apply: true }),
    });
    expect(syncManual.status).toBe(200);
    const syncData = (await syncManual.json()) as { layers: unknown[]; snapshot: ExternalProjectSnapshot };
    expect(syncData.layers.length).toBe(2);
    expect(syncData.snapshot.project.images.length).toBe(2);

    const extraPsdPath = join(root, "republished.psd");
    await Bun.write(extraPsdPath, makeLayeredPsdBytes(64, 64));
    const pub = await authEnv.sessions.publishDecomposedPsdDetailed(manualMeta.id, extraPsdPath);
    expect(pub.psdPath).toContain("spine-editor/source.psd");
  });

  test("WS prompt 携带 canvasContext 时注入并透传给 AgentHost.send", async () => {
    const store = new SessionStore(join(root, "sessions-ctx"));
    const meta = await store.create("ctx-prompt", new Blob(["{}"]), "empty.spine-editor", "spine-editor", undefined, {
      engine: "spine-editor",
    });
    const cfg: AppConfig = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir: root,
      logging: { dir: join(root, "logs"), level: "info" },
      provider: {
        api: "openai-responses",
        baseUrl: "https://example.invalid/v1",
        apiKey: "k",
        headers: {},
        model: "m",
        reasoning: "low",
        contextWindow: 128000,
        maxTokens: 4096,
      },
    };
    const sessions = new SessionService(
      store,
      { cfg, model: {} as never, agentDir: root, systemTpl: "", log: noopLog },
      noopLog,
      root,
    );
    activeSessions.push(sessions);

    const capturedSends: Array<{ text: string; options?: { canvasContext?: unknown } }> = [];
    const listeners = new Set<(e: unknown) => void>();
    const fakeHost = {
      busy: false,
      history: () => [],
      subscribe(fn: (e: unknown) => void) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      send(text: string, _imgs: unknown[], options?: { canvasContext?: unknown }) {
        capturedSends.push({ text, options });
        for (const fn of listeners) fn({ type: "status", busy: false, phase: "空闲", startedAt: null });
      },
    };
    sessions.activateHost = async () => fakeHost as never;
    const server = startServer({ cfg, sessions, log: noopLog, webDir: root, skillsDir: join(root, "skills") });
    activeServers.push(server);

    await new Promise<void>((resolveDone, rejectDone) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/sessions/${meta.id}?history=none`);
      const timer = setTimeout(() => {
        ws.close();
        rejectDone(new Error("WS prompt canvasContext test timeout"));
      }, 3000);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type: string; busy?: boolean };
        if (msg.type === "hello") {
          ws.send(
            JSON.stringify({
              type: "prompt",
              text: "把选中的骨骼旋转 15 度",
              images: [],
              canvasContext: { mode: "animate", animationName: "idle", time: 1.2, selectedBoneNames: ["head"] },
            }),
          );
        } else if (msg.type === "status" && msg.busy === false) {
          clearTimeout(timer);
          ws.close();
          resolveDone();
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        rejectDone(new Error("WS error"));
      };
    });

    expect(capturedSends.length).toBe(1);
    expect(capturedSends[0]!.text).toBe("把选中的骨骼旋转 15 度");
    expect(capturedSends[0]!.options?.canvasContext).toMatchObject({
      mode: "animate",
      animationName: "idle",
      time: 1.2,
      selectedBoneNames: ["head"],
    });
    expect(sessions.spineEditorBridge.getCanvasContext(meta.id)?.selectedBoneNames).toEqual(["head"]);
  });
});

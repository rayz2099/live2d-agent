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

  test("ToolCollector 采集全部 14 个 editor_* 工具并正确区分 5 只读与 9 写入", async () => {
    const store = new SessionStore(join(root, "sessions"));
    const meta = await store.create("tc-test", new Blob(["{}"], { type: "application/json" }), "empty.spine-editor", "spine-editor", undefined, {
      engine: "spine-editor",
    });
    const cfg: AppConfig = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir: root,
      logging: { dir: join(root, "logs"), level: "info" },
    };
    const sessions = new SessionService(
      store,
      { cfg, model: {} as never, agentDir: root, systemTpl: "", log: noopLog },
      noopLog,
      root,
    );
    activeSessions.push(sessions);

    const ext = createSpineEditorExtension({
      sessionId: meta.id,
      sessionName: meta.name,
      sessionRoot: store.paths(meta.id).root,
      dataDir: root,
      store,
      editorStore: sessions.spineEditorStore,
      bridge: sessions.spineEditorBridge,
    });
    const collector = new ToolCollector().collect([ext]);
    const names = collector.names().sort();

    const expectedReadOnly = [
      "editor_get_context",
      "editor_inspect",
      "editor_render_frame",
      "editor_render_motion_sheet",
      "editor_validate",
    ];
    const expectedMutating = [
      "editor_animation_ops",
      "editor_auto_rig",
      "editor_bone_ops",
      "editor_constraint_ops",
      "editor_export_spine42",
      "editor_mesh_ops",
      "editor_slot_ops",
      "editor_sync_psd",
      "editor_undo_redo",
    ];
    expect(names).toEqual([...expectedReadOnly, ...expectedMutating].sort());
    expect(names.length).toBe(14);

    for (const ro of expectedReadOnly) {
      expect(isMutatingProjectTool(ro, {})).toBe(false);
    }
    for (const rw of expectedMutating) {
      expect(isMutatingProjectTool(rw, {})).toBe(true);
    }

    // 无活跃租约时调用工具应返回明确可读错误提示用户打开项目页签
    await expect(collector.execute("editor_get_context", {})).rejects.toThrow("未连接活跃浏览器标签页");
  });

  test("支持空白、散图、分层 PSD 建项，SessionStore.summaryAt 与 cloneFromSource / cloneProject 正确", async () => {
    const env = createTestEnv(root);
    activeServers.push(env.server);
    activeSessions.push(env.sessions);

    // 1) 空工程建项（POST /api/sessions）
    const emptyForm = new FormData();
    emptyForm.append("engine", "spine-editor");
    emptyForm.append("name", "空骨骼工程");
    const emptyRes = await fetch(`${env.baseUrl}/api/sessions`, { method: "POST", body: emptyForm });
    expect(emptyRes.status).toBe(201);
    const emptyMeta = (await emptyRes.json()) as { id: string; engine: string; inputKind: string };
    expect(emptyMeta.engine).toBe("spine-editor");
    const emptySummary = await env.store.summary(await env.store.get(emptyMeta.id));
    expect(emptySummary.savedAt).not.toBeNull();

    // 2) 多张散图建项
    const scatterForm = new FormData();
    scatterForm.append("engine", "spine-editor");
    scatterForm.append("name", "散图角色");
    scatterForm.append("files", new File([makeSolidPng(16, 24, 255, 0, 0)], "arm_L.png", { type: "image/png" }));
    scatterForm.append("files", new File([makeSolidPng(20, 30, 0, 255, 0)], "torso.png", { type: "image/png" }));
    const scatterRes = await fetch(`${env.baseUrl}/api/sessions`, { method: "POST", body: scatterForm });
    expect(scatterRes.status).toBe(201);
    const scatterMeta = (await scatterRes.json()) as { id: string; engine: string };
    const scatterStateRes = await fetch(`${env.baseUrl}/api/spine-editor/projects/${scatterMeta.id}/state`);
    expect(scatterStateRes.status).toBe(200);
    const scatterState = (await scatterStateRes.json()) as { snapshot: ExternalProjectSnapshot };
    expect(scatterState.snapshot.project.images.length).toBe(2);
    expect(scatterState.snapshot.project.skeleton.slots.length).toBe(2);
    expect(Object.keys(scatterState.snapshot.assetMap)).toEqual(["arm_L", "torso"]);

    // 3) 分层 PSD 建项 -> 自动初始化 PsdDocStore + images + project.json
    const psdBytes = makeLayeredPsdBytes(64, 64);
    const psdForm = new FormData();
    psdForm.append("engine", "spine-editor");
    psdForm.append("name", "分层角色");
    psdForm.append("psd", new File([psdBytes], "hero.psd", { type: "application/octet-stream" }));
    const psdRes = await fetch(`${env.baseUrl}/api/sessions`, { method: "POST", body: psdForm });
    expect(psdRes.status).toBe(201);
    const psdMeta = (await psdRes.json()) as { id: string; engine: string };

    const psdDoc = new PsdDocStore(env.store.paths(psdMeta.id).root);
    expect(await psdDoc.exists()).toBe(true);
    const psdStateRes = await fetch(`${env.baseUrl}/api/spine-editor/projects/${psdMeta.id}/state`);
    const psdState = (await psdStateRes.json()) as { snapshot: ExternalProjectSnapshot; psdSyncAvailable: boolean };
    expect(psdState.psdSyncAvailable).toBe(true);
    expect(psdState.snapshot.project.images.map((i) => i.name)).toEqual(["body", "head"]);
    expect(Object.keys(psdState.snapshot.assetMap)).toEqual(["body", "head"]);
    for (const entry of Object.values(psdState.snapshot.assetMap)) {
      expect(typeof entry.blobHash).toBe("string");
      expect(entry.blobHash!.length).toBeGreaterThan(0);
      expect(typeof entry.imageUrl).toBe("string");
      expect(entry.imageUrl).toContain("/psd-doc/blobs/");
      const imgRes = await fetch(`${env.baseUrl}${entry.imageUrl}`);
      expect(imgRes.status).toBe(200);
      expect(imgRes.headers.get("content-type")).toContain("image/png");
    }

    // 验证 DecomposeService 与 PSD 导出支持 spine-editor
    const decomposeSvc = await env.sessions.getDecomposeService(psdMeta.id);
    expect(decomposeSvc.engine).toBe("spine-editor");
    const capRes = await fetch(`${env.baseUrl}/api/projects/${psdMeta.id}/capabilities`);
    expect(capRes.status).toBe(200);
    const caps = (await capRes.json()) as { engine: string; psd: boolean; video: boolean };
    expect(caps).toMatchObject({ engine: "spine-editor", psd: true, video: true });

    // 验证 cloneProject (source_only 与 full)
    const clonedSrc = await env.sessions.cloneProject(psdMeta.id, { mode: "source_only", name: "克隆源" });
    expect(clonedSrc.engine).toBe("spine-editor");
    const clonedSnap = await env.sessions.spineEditorStore.readSnapshot(clonedSrc.id);
    expect(clonedSnap.project.images.length).toBe(2);

    const clonedFull = await env.sessions.cloneProject(psdMeta.id, { mode: "full", name: "完整副本" });
    expect(clonedFull.engine).toBe("spine-editor");
    expect(clonedFull.copiedFrom).toBe(psdMeta.id);
  });

  test("tabLease 单写租约抢占、PUT /snapshot 409 拒绝、检查点保存与图片穿越拦截", async () => {
    const env = createTestEnv(root);
    activeServers.push(env.server);
    activeSessions.push(env.sessions);

    const createRes = await fetch(`${env.baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine: "spine-editor", mode: "empty", name: "租约测试" }),
    });
    expect(createRes.status).toBe(201);
    const meta = (await createRes.json()) as { id: string };

    // 1) 无租约直接 PUT /snapshot 返回 409
    const baseSnap: ExternalProjectSnapshot = {
      format: "spine-editor",
      version: 1,
      spineTarget: "4.2",
      project: emptyProject("租约测试"),
      assetMap: {},
      updatedAt: new Date().toISOString(),
    };
    const noLeasePut = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/snapshot`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ leaseId: "fake-lease", snapshot: baseSnap }),
    });
    expect(noLeasePut.status).toBe(409);

    // 2) Tab A 通过 HTTP/WS 获取租约
    const leaseARes = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/lease`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: "tab-a" }),
    });
    const leaseA = (await leaseARes.json()) as { leaseId: string | null; holderClientId: string; granted: boolean };
    expect(leaseA.granted).toBe(true);
    expect(leaseA.holderClientId).toBe("tab-a");
    expect(typeof leaseA.leaseId).toBe("string");

    // 3) Tab B 不带 force 申请租约被礼貌拒绝（granted: false）
    const leaseBDenyRes = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/lease`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: "tab-b", force: false }),
    });
    const leaseBDeny = (await leaseBDenyRes.json()) as { leaseId: string | null; holderClientId: string; granted: boolean };
    expect(leaseBDeny.granted).toBe(false);
    expect(leaseBDeny.holderClientId).toBe("tab-a");
    expect(leaseBDeny.leaseId).toBeNull();

    // 4) Tab B 带 force: true 抢占租约；Tab A 旧 leaseId 提交快照遭 409 拒绝
    const leaseBForceRes = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/lease`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: "tab-b", force: true }),
    });
    const leaseB = (await leaseBForceRes.json()) as { leaseId: string; holderClientId: string; granted: boolean };
    expect(leaseB.granted).toBe(true);
    expect(leaseB.holderClientId).toBe("tab-b");
    expect(leaseB.leaseId).not.toBe(leaseA.leaseId);

    const stalePut = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/snapshot`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ leaseId: leaseA.leaseId, snapshot: baseSnap }),
    });
    expect(stalePut.status).toBe(409);
    const stalePutBody = (await stalePut.json()) as { holderClientId?: string | null };
    expect(stalePutBody.holderClientId).toBe("tab-b");

    // 5) Tab B 携带有效 leaseId 保存快照并创建检查点
    const okPut = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/snapshot`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        leaseId: leaseB.leaseId,
        snapshot: baseSnap,
        createCheckpoint: { label: "初版骨架" },
      }),
    });
    expect(okPut.status).toBe(200);
    const putData = (await okPut.json()) as {
      ok: boolean;
      checkpoint?: { revId: string; label: string };
      checkpoints?: Array<{ revId: string; label: string }>;
    };
    expect(putData.ok).toBe(true);
    expect(putData.checkpoint?.revId).toBe("rev-0001");
    expect(putData.checkpoint?.label).toBe("初版骨架");
    expect(putData.checkpoints?.length).toBe(1);

    const stateAfter = (await (await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/state`)).json()) as {
      checkpoints: Array<{ revId: string; label: string }>;
      activeLeaseId: string;
    };
    expect(stateAfter.activeLeaseId).toBe(leaseB.leaseId);
    expect(stateAfter.checkpoints.length).toBe(1);

    // 6) 图片上传/读取与严格路径穿越防护
    const png = makeSolidPng(12, 12, 10, 200, 100);
    const imgUp = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/images`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetId: "part_head", pngBase64: Buffer.from(png).toString("base64") }),
    });
    expect(imgUp.status).toBe(201);
    const imgGet = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/images/part_head`);
    expect(imgGet.status).toBe(200);
    expect(new Uint8Array(await imgGet.arrayBuffer())).toEqual(png);

    const traversal = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/images/..%2Fsession.yaml`);
    expect(traversal.status).toBe(400);
  });

  test("WS-RPC 成功、报错、AbortSignal 中止、断线熔断与画布上下文注入", async () => {
    const env = createTestEnv(root);
    activeServers.push(env.server);
    activeSessions.push(env.sessions);

    const psdBytes = makeLayeredPsdBytes(64, 64);
    const form = new FormData();
    form.append("engine", "spine-editor");
    form.append("name", "WS协同测试");
    form.append("psd", new File([psdBytes], "ws.psd", { type: "application/octet-stream" }));
    const meta = (await (await fetch(`${env.baseUrl}/api/sessions`, { method: "POST", body: form })).json()) as { id: string };

    // 验证画布上下文前置块格式化（同时兼容扁平与前端嵌套 EditorCanvasContext 结构）
    const ctxText = formatCanvasContextBlock({
      stageMode: "editor",
      mode: "animate",
      tool: "rotate",
      animation: { id: "a1", name: "walk", time: 0.25, duration: 1, fps: 30, playing: false },
      selection: { bones: [{ id: "b1", name: "arm_L" }], slot: null, attachment: null, constraint: null, vertices: [] },
    });
    expect(ctxText).toContain("[画布上下文]");
    expect(ctxText).toContain("stage=editor");
    expect(ctxText).toContain("mode=animate");
    expect(ctxText).toContain("animation=walk@0.250s");
    expect(ctxText).toContain("selectedBones=[arm_L]");
    expect(ctxText).toContain("tool=rotate");

    // 连接 WS 并发送 editor_attach + editor_context
    const wsUrl = `ws://127.0.0.1:${env.server.port}/ws/sessions/${meta.id}?history=none`;
    const receivedFrames: Array<Record<string, unknown>> = [];
    let attachedLeaseResolve!: (leaseId: string) => void;
    const attachedLeasePromise = new Promise<string>((r) => {
      attachedLeaseResolve = r;
    });

    const sampleRenderPng = makeSolidPng(8, 8, 255, 128, 0);
    let holdNextCall = false;
    let abortedCallIdResolve!: (callId: string) => void;
    const abortedCallIdPromise = new Promise<string>((r) => {
      abortedCallIdResolve = r;
    });

    const ws = new WebSocket(wsUrl);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      receivedFrames.push(msg);
      if (msg.type === "hello") {
        ws.send(JSON.stringify({ type: "editor_attach", clientId: "ws-tab-1" }));
        ws.send(
          JSON.stringify({
            type: "editor_context",
            context: { mode: "setup", selectedBoneNames: ["root"], time: 0 },
          }),
        );
      } else if (msg.type === "editor_lease" && msg.holderClientId === "ws-tab-1" && typeof msg.leaseId === "string") {
        attachedLeaseResolve(msg.leaseId);
      } else if (msg.type === "editor_rpc_req") {
        const callId = String(msg.callId);
        const op = String(msg.op);
        if (holdNextCall) {
          return;
        }
        if (op === "editor_render_frame" || op === "editor_render_motion_sheet") {
          expect(msg.lock).toBe(false);
          ws.send(
            JSON.stringify({
              type: "editor_rpc_res",
              callId,
              ok: true,
              result:
                op === "editor_render_motion_sheet"
                  ? { width: 640, height: 400, metrics: { animation: "walk", warnings: [] } }
                  : { width: 8, height: 8, time: 0.5 },
              images: [{ mimeType: "image/png", data: Buffer.from(sampleRenderPng).toString("base64") }],
            }),
          );
        } else if (op === "editor_bone_ops") {
          const ops = (msg.args as { ops?: Array<{ action?: string }> })?.ops;
          if (ops?.[0]?.action === "delete") {
            ws.send(JSON.stringify({ type: "editor_rpc_res", callId, ok: false, error: "禁止删除 root 根骨骼" }));
          } else {
            ws.send(JSON.stringify({ type: "editor_rpc_res", callId, ok: true, result: { created: ["arm_L"] } }));
          }
        } else {
          ws.send(JSON.stringify({ type: "editor_rpc_res", callId, ok: true, result: { op, synced: true } }));
        }
      } else if (msg.type === "editor_rpc_abort") {
        abortedCallIdResolve(String(msg.callId));
      }
    };

    const leaseId = await attachedLeasePromise;
    expect(leaseId.length).toBeGreaterThan(8);
    await new Promise((r) => setTimeout(r, 20));
    expect(env.sessions.spineEditorBridge.getCanvasContext(meta.id)?.selectedBoneNames).toEqual(["root"]);

    // 通过 /mcp 调用 editor_bone_ops (成功) 与 editor_render_frame (返回 ImageContent) & editor_sync_psd
    const mcpUrl = `${env.baseUrl}/mcp`;
    const initRes = await callMcp(mcpUrl, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    const sid = initRes.sessionId;
    expect(sid).toBeTruthy();

    const boneCall = await callMcp(
      mcpUrl,
      "tools/call",
      {
        name: "project_call",
        arguments: {
          project_id: meta.id,
          tool: "editor_bone_ops",
          args: { ops: [{ action: "create", name: "arm_L", parent: "root", x: 0, y: 10 }] },
        },
      },
      { sessionId: sid },
    );
    const boneResult = boneCall.body.result as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    expect(boneResult.isError).toBeUndefined();
    expect(JSON.parse(boneResult.content[0]!.text!)).toEqual({ created: ["arm_L"] });

    // editor_render_frame 返回 text + image ImageContent
    const renderCall = await callMcp(
      mcpUrl,
      "tools/call",
      {
        name: "project_call",
        arguments: {
          project_id: meta.id,
          tool: "editor_render_frame",
          args: { width: 8, height: 8 },
        },
      },
      { sessionId: sid },
    );
    const renderResult = renderCall.body.result as {
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      isError?: boolean;
    };
    expect(renderResult.isError).toBeUndefined();
    const imgBlock = renderResult.content.find((c) => c.type === "image");
    expect(imgBlock?.mimeType).toBe("image/png");
    expect(imgBlock?.data).toBe(Buffer.from(sampleRenderPng).toString("base64"));

    // editor_render_motion_sheet 以无锁只读方式返回分镜图与量化 metrics
    const sheetCall = await callMcp(
      mcpUrl,
      "tools/call",
      {
        name: "project_call",
        arguments: {
          project_id: meta.id,
          tool: "editor_render_motion_sheet",
          args: { animation: "walk", phaseCount: 8 },
        },
      },
      { sessionId: sid },
    );
    const sheetResult = sheetCall.body.result as {
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      isError?: boolean;
    };
    expect(sheetResult.isError).toBeUndefined();
    const sheetMeta = JSON.parse(sheetResult.content[0]!.text!) as { metrics: { animation: string; warnings: string[] } };
    expect(sheetMeta.metrics.animation).toBe("walk");
    expect(sheetResult.content.find((c) => c.type === "image")?.mimeType).toBe("image/png");

    // editor_sync_psd 从 PsdDocStore 写入 images/ 并下发 manifest 给浏览器
    const syncCall = await callMcp(
      mcpUrl,
      "tools/call",
      {
        name: "project_call",
        arguments: { project_id: meta.id, tool: "editor_sync_psd", args: {} },
      },
      { sessionId: sid },
    );
    expect((syncCall.body.result as { isError?: boolean }).isError).toBeUndefined();
    const syncReqFrame = receivedFrames.find((f) => f.type === "editor_rpc_req" && f.op === "editor_sync_psd") as
      | { args: { manifest: PsdSyncManifest } }
      | undefined;
    expect(syncReqFrame?.args.manifest.layers.length).toBe(2);

    // RPC 错误透传
    await expect(
      env.sessions.spineEditorBridge.invoke(meta.id, "editor_bone_ops", { ops: [{ action: "delete", bone: "root" }] }),
    ).rejects.toThrow("禁止删除 root 根骨骼");

    // AbortSignal 取消时向浏览器下发 editor_rpc_abort
    holdNextCall = true;
    const ac = new AbortController();
    const abortedPromise = env.sessions.spineEditorBridge.invoke(
      meta.id,
      "editor_inspect",
      {},
      { signal: ac.signal, lock: false },
    );
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    await expect(abortedPromise).rejects.toThrow("已中止");
    const abortedCallId = await abortedCallIdPromise;
    expect(abortedCallId.startsWith("rpc-")).toBe(true);

    // 断线时自动释放租约并拒绝挂起 RPC
    const disconnectPromise = env.sessions.spineEditorBridge.invoke(meta.id, "editor_inspect", {}, { lock: false });
    await new Promise((r) => setTimeout(r, 20));
    ws.close();
    await expect(disconnectPromise).rejects.toThrow("断开连接");
    await new Promise((r) => setTimeout(r, 30));
    expect(env.sessions.spineEditorBridge.getLeaseInfo(meta.id).activeLeaseId).toBeNull();
  });

  test("POST /exports/spine42 用 spine-core-42 二次校验并打包可解压 ZIP", async () => {
    const env = createTestEnv(root);
    activeServers.push(env.server);
    activeSessions.push(env.sessions);

    const createRes = await fetch(`${env.baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine: "spine-editor", mode: "empty", name: "导出测试" }),
    });
    const meta = (await createRes.json()) as { id: string };

    const pagePng = makeSolidPng(64, 64, 180, 120, 90, 255);
    const pageB64 = Buffer.from(pagePng).toString("base64");
    const atlasText = [
      "hero.png",
      "size: 64, 64",
      "filter: Linear, Linear",
      "pma: true",
      "body",
      "  bounds: 0, 0, 32, 40",
      "",
    ].join("\n");

    const validSpine42Json = JSON.stringify({
      skeleton: { hash: "test", spine: "4.2.0", x: -32, y: 0, width: 64, height: 64, fps: 30 },
      bones: [{ name: "root" }, { name: "hip", parent: "root", y: 20 }],
      slots: [{ name: "body", bone: "hip", attachment: "body" }],
      skins: [{ name: "default", attachments: { body: { body: { x: 0, y: 0, width: 32, height: 40 } } } }],
      animations: {
        idle: {
          bones: {
            hip: {
              rotate: [
                { time: 0, value: 0 },
                { time: 1, value: 5 },
              ],
            },
          },
        },
      },
    });

    const expRes = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/exports/spine42`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stem: "hero",
        jsonText: validSpine42Json,
        atlasText,
        pages: [{ filename: "hero.png", pngBase64: pageB64 }],
      }),
    });
    expect(expRes.status).toBe(200);
    const expData = (await expRes.json()) as {
      ok: boolean;
      downloadUrl: string;
      filename: string;
      warnings: string[];
    };
    expect(expData.ok).toBe(true);
    expect(expData.filename).toBe("hero-spine42.zip");
    expect(expData.warnings).toEqual([]);

    // 下载 ZIP 并解包校验内容
    const dlRes = await fetch(`${env.baseUrl}${expData.downloadUrl}`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("application/zip");
    const zipBytes = new Uint8Array(await dlRes.arrayBuffer());
    const entries = parseZipFileNamesAndTexts(zipBytes);
    expect([...entries.keys()].sort()).toEqual(["hero.atlas", "hero.json", "hero.png"]);
    expect(new TextDecoder().decode(entries.get("hero.atlas")!)).toContain("pma: true");

    // 拒绝 4.3 版本 JSON
    const badVersionRes = await fetch(`${env.baseUrl}/api/spine-editor/projects/${meta.id}/exports/spine42`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stem: "hero",
        jsonText: validSpine42Json.replace("4.2.0", "4.3.13"),
        atlasText,
        pages: [{ filename: "hero.png", pngBase64: pageB64 }],
      }),
    });
    expect(badVersionRes.status).toBe(400);

    // 校验视频导出路由允许 spine-editor（空 multipart 返回 400 缺视频内容而非 409 错引擎）
    const vidForm = new FormData();
    const vidRes = await fetch(`${env.baseUrl}/api/projects/${meta.id}/exports/video`, {
      method: "POST",
      body: vidForm,
    });
    expect(vidRes.status).toBe(400);

    // 构造 3 帧透明 PNG 帧流，验证默认导出 WebM Alpha (VP9 yuva420p)、MOV ProRes 4444 与非法 fps 拦截
    const alphaFrame = makeSolidPng(32, 32, 120, 200, 255, 128);
    const mpng = new Uint8Array(alphaFrame.byteLength * 3);
    for (let i = 0; i < 3; i++) mpng.set(alphaFrame, i * alphaFrame.byteLength);

    const prevFfmpeg = process.env.LIVE2D_ENV_FFMPEG;
    process.env.LIVE2D_ENV_FFMPEG = join(import.meta.dir, "..", "bin", "ffmpeg");
    try {
      const badFpsForm = new FormData();
      badFpsForm.append("video", new File([mpng], "capture.mpng", { type: "video/x-mpng" }));
      badFpsForm.append("motion", "idle");
      badFpsForm.append("fps", "999");
      const badFpsRes = await fetch(`${env.baseUrl}/api/projects/${meta.id}/exports/video`, {
        method: "POST",
        body: badFpsForm,
      });
      expect(badFpsRes.status).toBe(400);

      const webmForm = new FormData();
      webmForm.append("video", new File([mpng], "capture.mpng", { type: "video/x-mpng" }));
      webmForm.append("motion", "idle");
      webmForm.append("fps", "10");
      const webmRes = await fetch(`${env.baseUrl}/api/projects/${meta.id}/exports/video`, {
        method: "POST",
        body: webmForm,
      });
      expect(webmRes.status).toBe(201);
      const webmRec = (await webmRes.json()) as {
        target: string;
        fileName: string;
        report?: { codec?: string; pixFmt?: string; hasAlpha?: boolean };
      };
      expect(webmRec.target).toBe("webm");
      expect(webmRec.fileName.endsWith(".webm")).toBe(true);
      expect(webmRec.report?.codec).toBe("vp9");
      expect(webmRec.report?.pixFmt).toBe("yuva420p");
      expect(webmRec.report?.hasAlpha).toBe(true);

      const movForm = new FormData();
      movForm.append("video", new File([mpng], "capture.mpng", { type: "video/x-mpng" }));
      movForm.append("format", "mov");
      movForm.append("motion", "idle");
      movForm.append("fps", "10");
      const movRes = await fetch(`${env.baseUrl}/api/projects/${meta.id}/exports/video`, {
        method: "POST",
        body: movForm,
      });
      expect(movRes.status).toBe(201);
      const movRec = (await movRes.json()) as {
        target: string;
        fileName: string;
        report?: { codec?: string; hasAlpha?: boolean };
      };
      expect(movRec.target).toBe("mov");
      expect(movRec.fileName.endsWith(".mov")).toBe(true);
      expect(movRec.report?.codec).toBe("prores");
      expect(movRec.report?.hasAlpha).toBe(true);
    } finally {
      if (prevFfmpeg === undefined) delete process.env.LIVE2D_ENV_FFMPEG;
      else process.env.LIVE2D_ENV_FFMPEG = prevFfmpeg;
    }
  });

});

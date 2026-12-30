import { createCanvas } from "@napi-rs/canvas";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLive2dEditorExtension, COMPACT_MCP_GUIDE_LIVE2D_EDITOR, renderLive2dEditorSystemPrompt } from "../src/agent/live2d-editor-extension";
import type { AppConfig } from "../src/config";
import {
  applyPsdManifestOffline,
  createEmptyLive2dProject,
  Live2dEditorBridge,
  Live2dEditorError,
  Live2dEditorStore,
  normalizeSafeAssetId,
  parsePngDimensions,
  syncPsdToLive2dEditor,
  type L2dBridgeSocket,
  type Live2dProjectSnapshot,
  type PsdSyncManifest,
} from "../src/live2d-editor";
import type { Logger } from "../src/log";
import { isMutatingProjectTool, ToolCollector } from "../src/mcp/tool-collector";
import { PsdDocStore } from "../src/psd-doc";
import { startServer } from "../src/server";
import { SessionService } from "../src/session/service";
import { SessionStore } from "../src/session/store";

const SILENT_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
} as unknown as Logger;

function makePngBytes(w = 64, h = 64, color = "#38bdf8"): Uint8Array {
  const cvs = createCanvas(w, h);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, w, h);
  return new Uint8Array(cvs.toBuffer("image/png"));
}

function makeFakeSocket(): L2dBridgeSocket & { sent: Array<Record<string, unknown>>; readyState: number } {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent,
    readyState: 1,
    send(data: string) {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
  };
}

let tmpRoot: string;
let sessionStore: SessionStore;
let editorStore: Live2dEditorStore;

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "l2d-editor-bridge-test-"));
  sessionStore = new SessionStore(join(tmpRoot, "sessions"));
  editorStore = new Live2dEditorStore(sessionStore);
});

afterEach(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

describe("Live2dEditorStore & psd-sync", () => {
  test("初始化空工程、保存快照、创建不可变检查点与恢复", async () => {
    const meta = await sessionStore.create("测试角色", new Blob(["{}"], { type: "application/json" }), "empty.live2d-editor", "live2d-editor", undefined, { engine: "live2d-editor" });
    const snap = await editorStore.initializeEmpty(meta.id);
    expect(snap.format).toBe("live2d-editor");
    expect(snap.runtimeTarget).toBe("Cubism53");
    expect(snap.project.authoring).toMatchObject({ runtime: "Cubism53" });

    const nextSnap: Live2dProjectSnapshot = {
      ...snap,
      project: {
        ...snap.project,
        parameters: [{ id: "ParamAngleX", name: "角度X", min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] }],
      },
    };
    const saved1 = await editorStore.saveSnapshot(meta.id, nextSnap, { createCheckpoint: { label: "初版角度参数" } });
    expect(saved1.checkpoint?.revId).toBe("rev-0001");
    expect(saved1.checkpoint?.parameterCount).toBe(1);

    const modified: Live2dProjectSnapshot = {
      ...saved1.snapshot,
      project: { ...saved1.snapshot.project, parameters: [] },
    };
    await editorStore.saveSnapshot(meta.id, modified);
    expect((await editorStore.readSnapshot(meta.id)).project.parameters).toEqual([]);

    const restored = await editorStore.restoreCheckpoint(meta.id, "rev-0001");
    expect(restored.checkpoint?.revId).toBe("rev-0002");
    expect(((await editorStore.readSnapshot(meta.id)).project.parameters as unknown[]).length).toBe(1);
    const list = await editorStore.listCheckpoints(meta.id);
    expect(list.map((c) => c.revId)).toEqual(["rev-0002", "rev-0001"]);
  });

  test("图片资产读写、尺寸校验、路径穿越与软链接越界防护", async () => {
    const meta = await sessionStore.create("资产安全", new Blob(["{}"], { type: "application/json" }), "empty.live2d-editor", "live2d-editor", undefined, { engine: "live2d-editor" });
    await editorStore.initializeEmpty(meta.id);

    const png = makePngBytes(48, 32, "#f472b6");
    expect(parsePngDimensions(png)).toEqual({ width: 48, height: 32 });
    expect(() => parsePngDimensions(new Uint8Array([1, 2, 3, 4]))).toThrow(Live2dEditorError);
    expect(() => normalizeSafeAssetId("../secret")).toThrow(Live2dEditorError);
    expect(() => normalizeSafeAssetId("foo/bar")).toThrow(Live2dEditorError);

    const saved = await editorStore.saveImage(meta.id, "head_base.png", png);
    expect(saved.assetId).toBe("head_base");
    expect(saved.width).toBe(48);
    expect(saved.height).toBe(32);
    expect(saved.imageUrl).toContain(`/api/live2d-editor/projects/${meta.id}/images/head_base`);

    const readBack = await editorStore.readImageFile(meta.id, "head_base");
    expect((await readBack.file.bytes()).byteLength).toBe(png.byteLength);

    // 软链接逃逸必须被 realpath 校验拦截
    const outsidePng = join(tmpRoot, "outside.png");
    await writeFile(outsidePng, png);
    const evilLink = join(editorStore.paths(meta.id).images, "evil_link.png");
    await symlink(outsidePng, evilLink);
    await expect(editorStore.readImageFile(meta.id, "evil_link")).rejects.toThrow("软链接");
  });

  test("PsdDocStore 非破坏 lyid 同步保留既有变形器与关键形", async () => {
    const meta = await sessionStore.create("PSD同步", new Blob(["{}"], { type: "application/json" }), "empty.live2d-editor", "live2d-editor", undefined, { engine: "live2d-editor" });
    const sRoot = sessionStore.paths(meta.id).root;
    const origPng = join(sRoot, "decompose", "original.png");
    await Bun.write(origPng, makePngBytes(96, 80, "#22c55e"));
    const docStore = new PsdDocStore(sRoot);
    await docStore.initFromPng(origPng, "face");
    const manifest = await syncPsdToLive2dEditor(meta.id, sessionStore, editorStore);
    expect(manifest.layers.length).toBe(1);
    const layer = manifest.layers[0]!;

    const baseSnap = applyPsdManifestOffline(null, manifest);
    baseSnap.project.deformers = [{ id: "WarpHead", name: "头部弯曲", kind: "warp", parent: null, part: null, rows: 2, columns: 2, bilinear: true, lattice: null, channels: {}, opacity: 1, multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 }, selectable: true, visible: true, enabled: true, shapes: [] }];
    baseSnap.project.meshes = [{ id: "MeshFace", name: "脸" }];

    const updatedManifest: PsdSyncManifest = {
      canvas: { width: 96, height: 80 },
      revision: "rev-updated",
      layers: [{ ...layer, assetId: `lyid_${layer.lyid}_newver99`, width: 100, height: 84, left: 2, top: 4 }],
    };
    const synced = applyPsdManifestOffline(baseSnap, updatedManifest);
    expect((synced.project.deformers as unknown[]).length).toBe(1);
    expect((synced.project.meshes as unknown[]).length).toBe(1);
    expect(synced.psdRevision).toBe("rev-updated");
    const entry = Object.values(synced.assetMap)[0]!;
    expect(entry.lyid).toBe(layer.lyid);
    expect(entry.assetId).toBe(`lyid_${layer.lyid}_newver99`);
    expect(entry.width).toBe(100);
  });
});

describe("Live2dEditorBridge tabLease & WS-RPC", () => {
  test("单写租约互斥、强制接管中止旧 RPC 与断线自动释放", async () => {
    const events: Array<{ type: string; reason?: string; holderClientId: string | null }> = [];
    const bridge = new Live2dEditorBridge({
      emitEvent: (_id, evt) => events.push({ type: evt.type, reason: evt.reason, holderClientId: evt.holderClientId }),
    });

    const ws1 = makeFakeSocket();
    const ws2 = makeFakeSocket();
    const r1 = bridge.handleAttach("p1", ws1, "tab-a");
    expect(r1.granted).toBe(true);
    expect(r1.leaseId).toBeTruthy();

    const r2 = bridge.handleAttach("p1", ws2, "tab-b");
    expect(r2.granted).toBe(false);
    expect(r2.holderClientId).toBe("tab-a");
    expect(() => bridge.validateWriteLease("p1", "wrong-lease")).toThrow(Live2dEditorError);
    bridge.validateWriteLease("p1", r1.leaseId);

    // 旁观 tab-b 上报 context 必须忽略
    bridge.setCanvasContext("p1", { selectedMeshIds: ["from-owner"] }, ws1);
    bridge.setCanvasContext("p1", { selectedMeshIds: ["from-observer"] }, ws2);
    expect(bridge.getCanvasContext("p1")?.selectedMeshIds).toEqual(["from-owner"]);

    // 发起 RPC 后强制接管，旧挂起调用须被中止拒绝
    const pendingRpc = bridge.invoke("p1", "l2d_inspect", { scope: "all" }, { label: "检查工程", lock: false });
    expect(ws1.sent[0]?.type).toBe("l2d_rpc_req");
    const rTake = bridge.handleAttach("p1", ws2, "tab-b", true);
    expect(rTake.granted).toBe(true);
    await expect(pendingRpc).rejects.toThrow("强制接管");

    // 正常响应携带渲染图片
    const renderCall = bridge.invoke("p1", "l2d_render_pose_grid", {}, { label: "3x3自检", lock: false });
    const reqMsg = ws2.sent[ws2.sent.length - 1]!;
    expect(reqMsg.type).toBe("l2d_rpc_req");
    bridge.handleRpcResponse(ws2, {
      type: "l2d_rpc_res",
      callId: String(reqMsg.callId),
      ok: true,
      result: { tearPixels: 0 },
      images: [{ mimeType: "image/png", data: "ZmFrZQ==" }],
    });
    const renderRes = await renderCall;
    expect(renderRes.result).toEqual({ tearPixels: 0 });
    expect(renderRes.images[0]?.data).toBe("ZmFrZQ==");

    // AbortSignal 发送 l2d_rpc_abort
    const ac = new AbortController();
    const abortedCall = bridge.invoke("p1", "l2d_mesh_ops", { ops: [] }, { signal: ac.signal, lock: true });
    const abortReq = ws2.sent[ws2.sent.length - 1]!;
    ac.abort();
    await expect(abortedCall).rejects.toThrow("中止");
    expect(ws2.sent[ws2.sent.length - 1]).toMatchObject({ type: "l2d_rpc_abort", callId: abortReq.callId });

    // 断线自动释放写租约
    bridge.handleDisconnect(ws2);
    expect(bridge.getLeaseInfo("p1").activeLeaseId).toBeNull();
    expect(events.some((e) => e.reason === "disconnected")).toBe(true);
    await expect(bridge.invoke("p1", "l2d_get_context", {})).rejects.toThrow("NO_ACTIVE_EDITOR_LEASE".toLowerCase().includes("x") ? "" : "写租约");
  });
});

describe("Live2dEditorExtension, ToolCollector & HTTP Routes", () => {
  test("ToolCollector 零改写采集全部 28 个 l2d_* 工具并正确区分读写权限", () => {
    const bridge = new Live2dEditorBridge();
    const ext = createLive2dEditorExtension({
      sessionId: "20261220-000001-abcd",
      sessionName: "星海少女",
      sessionRoot: tmpRoot,
      dataDir: tmpRoot,
      store: sessionStore,
      editorStore,
      bridge,
    });
    const collector = new ToolCollector().collect([ext]);
    const expected = [
      "l2d_get_context",
      "l2d_inspect",
      "l2d_tool_schema",
      "l2d_transaction",
      "l2d_camera_ops",
      "l2d_auto_rig",
      "l2d_sync_psd",
      "l2d_part_ops",
      "l2d_deformer_ops",
      "l2d_mesh_ops",
      "l2d_parameter_ops",
      "l2d_physics_ops",
      "l2d_motion_ops",
      "l2d_ghost_preview",
      "l2d_render_frame",
      "l2d_render_pose_grid",
      "l2d_render_region",
      "l2d_render_video",
      "l2d_analyze_motion",
      "l2d_weight_ops",
      "l2d_curve_ops",
      "l2d_sculpt_ops",
      "l2d_path_ops",
      "l2d_variant_ops",
      "l2d_undo_redo",
      "l2d_export_cubism53",
      "l2d_roundtrip_compare",
      "l2d_optimize_atlases",
    ];
    expect(collector.names().sort()).toEqual([...expected].sort());
    expect(isMutatingProjectTool("l2d_get_context", {})).toBe(false);
    expect(isMutatingProjectTool("l2d_tool_schema", {})).toBe(false);
    expect(isMutatingProjectTool("l2d_transaction", { action: "status" })).toBe(false);
    expect(isMutatingProjectTool("l2d_transaction", { action: "validate" })).toBe(false);
    expect(isMutatingProjectTool("l2d_transaction", { action: "begin" })).toBe(true);
    expect(isMutatingProjectTool("l2d_transaction", { action: "commit", txId: "t1" })).toBe(true);
    expect(isMutatingProjectTool("l2d_camera_ops", { action: "list_cameras" })).toBe(false);
    expect(isMutatingProjectTool("l2d_camera_ops", { action: "preview_pose", id: "c1", time: 0 })).toBe(false);
    expect(isMutatingProjectTool("l2d_camera_ops", { action: "create_camera", name: "主镜" })).toBe(true);
    expect(isMutatingProjectTool("l2d_render_pose_grid", {})).toBe(false);
    expect(isMutatingProjectTool("l2d_render_region", {})).toBe(false);
    expect(isMutatingProjectTool("l2d_analyze_motion", {})).toBe(false);
    expect(isMutatingProjectTool("l2d_weight_ops", { ops: [{ action: "list_weight_maps" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_weight_ops", { ops: [{ action: "shape_transfer", dryRun: true }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_weight_ops", { ops: [{ action: "shape_transfer" }] })).toBe(true);
    expect(isMutatingProjectTool("l2d_sculpt_ops", { ops: [{ action: "list_inheritance" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_sculpt_ops", { ops: [{ action: "bend", mesh: "M1", dryRun: true }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_sculpt_ops", { ops: [{ action: "bend", mesh: "M1" }] })).toBe(true);
    expect(isMutatingProjectTool("l2d_path_ops", { ops: [{ action: "list_paths" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_path_ops", { ops: [{ action: "preview_path", pathId: "P1" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_path_ops", { ops: [{ action: "extract_branches", mesh: "M1", dryRun: true }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_path_ops", { ops: [{ action: "extract_branches", mesh: "M1" }] })).toBe(true);
    expect(isMutatingProjectTool("l2d_variant_ops", { ops: [{ action: "list_expressions" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_variant_ops", { ops: [{ action: "eval_expression", id: "Smile" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_variant_ops", { ops: [{ action: "get_pose" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_variant_ops", { ops: [{ action: "resolve_pose", activeParts: [] }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_variant_ops", { ops: [{ action: "list_hit_areas" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_variant_ops", { ops: [{ action: "upsert_expression", id: "Smile", parameters: [], dryRun: true }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_variant_ops", { ops: [{ action: "upsert_expression", id: "Smile", parameters: [] }] })).toBe(true);
    expect(isMutatingProjectTool("l2d_deformer_ops", { ops: [{ action: "solve_ik", rootId: "S", midId: "E", target: [0, 0] }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_deformer_ops", { ops: [{ action: "apply_ik", rootId: "S", midId: "E", target: [0, 0], dryRun: true }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_deformer_ops", { ops: [{ action: "apply_ik", rootId: "S", midId: "E", target: [0, 0] }] })).toBe(true);
    expect(isMutatingProjectTool("l2d_roundtrip_compare", {})).toBe(false);
    expect(isMutatingProjectTool("l2d_deformer_ops", { ops: [{ action: "detect_joint", upperMeshId: "A", lowerMeshId: "B" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_deformer_ops", { ops: [{ action: "inspect_joint", id: "Rot1" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_deformer_ops", { ops: [{ action: "fit_pivot", id: "Rot1", dryRun: true }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_deformer_ops", { ops: [{ action: "fit_pivot", id: "Rot1" }] })).toBe(true);
    expect(isMutatingProjectTool("l2d_mesh_ops", { ops: [{ action: "detect_seam", meshA: "A", meshB: "B" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_mesh_ops", { ops: [{ action: "preview_glue_stress", glueId: "G1" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_mesh_ops", { ops: [{ action: "auto_glue", meshA: "A", meshB: "B", dryRun: true }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_mesh_ops", { ops: [{ action: "auto_glue", meshA: "A", meshB: "B" }] })).toBe(true);
    expect(isMutatingProjectTool("l2d_physics_ops", { ops: [{ action: "detect_conflicts" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_physics_ops", { ops: [{ action: "debug_simulate" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_physics_ops", { ops: [{ action: "set_blend_mode", groupId: "P1", mode: "weighted", dryRun: true }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_physics_ops", { ops: [{ action: "set_blend_mode", groupId: "P1", mode: "weighted" }] })).toBe(true);
    expect(isMutatingProjectTool("l2d_curve_ops", { ops: [{ action: "inspect", parameterId: "ParamX" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_curve_ops", { ops: [{ action: "get_curve", parameterId: "ParamX" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_curve_ops", { ops: [{ action: "layer_list" }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_curve_ops", { ops: [{ action: "layer_create", name: "L1" }] })).toBe(true);
    expect(isMutatingProjectTool("l2d_curve_ops", { ops: [{ action: "smooth_curve", parameterId: "ParamX", dryRun: true }] })).toBe(false);
    expect(isMutatingProjectTool("l2d_curve_ops", { ops: [{ action: "smooth_curve", parameterId: "ParamX" }] })).toBe(true);
    expect(isMutatingProjectTool("l2d_render_video", {})).toBe(true);
    expect(isMutatingProjectTool("l2d_render_video", { action: "start" })).toBe(true);
    expect(isMutatingProjectTool("l2d_render_video", { action: "status", jobId: "j1" })).toBe(false);
    expect(isMutatingProjectTool("l2d_render_video", { action: "list" })).toBe(false);
    expect(isMutatingProjectTool("l2d_render_video", { action: "cancel", jobId: "j1" })).toBe(false);
    expect(isMutatingProjectTool("l2d_ghost_preview", {})).toBe(false);
    expect(isMutatingProjectTool("l2d_deformer_ops", {})).toBe(true);
    expect(isMutatingProjectTool("l2d_parameter_ops", {})).toBe(true);
    expect(isMutatingProjectTool("l2d_export_cubism53", {})).toBe(true);
    expect(isMutatingProjectTool("l2d_optimize_atlases", {})).toBe(true);

    expect(COMPACT_MCP_GUIDE_LIVE2D_EDITOR).toContain("Cubism 5.3");
    expect(COMPACT_MCP_GUIDE_LIVE2D_EDITOR).toContain("l2d_render_pose_grid");
    const prompt = renderLive2dEditorSystemPrompt({ sessionName: "星海少女", rigStrategy: "front-25d", hasPsdSource: true });
    expect(prompt).toContain("<= 2".length > 0 ? "≤2" : "");
    expect(prompt).toContain("synthesize_corners");
    expect(prompt).toContain("reflect_keyform");
    expect(prompt).toContain("losses");
  });

  test("HTTP 路由覆盖 state/lease/snapshot/context/checkpoints/images/capabilities/WS 协议", async () => {
    const cfg = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir: tmpRoot,
      logging: { dir: join(tmpRoot, "logs"), level: "error" },
    } as AppConfig;
    const sessions = new SessionService(sessionStore, { cfg, agentDir: tmpRoot, systemTpl: "", log: SILENT_LOG }, SILENT_LOG, tmpRoot);
    const server = startServer({ cfg, sessions, log: SILENT_LOG, webDir: tmpRoot });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // 1. 创建空白 live2d-editor 项目
      const createRes = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engine: "live2d-editor", mode: "empty", name: "空白Live2D" }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id: string; engine: string };
      expect(created.engine).toBe("live2d-editor");

      // 2. capabilities 与 state
      const capRes = await fetch(`${base}/api/projects/${created.id}/capabilities`);
      expect(capRes.status).toBe(200);
      expect(await capRes.json()).toMatchObject({ engine: "live2d-editor", cubism53: true, live2d: true });

      const stateRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/state`);
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as { snapshot: Live2dProjectSnapshot; activeLeaseId: string | null };
      expect(stateJson.snapshot.format).toBe("live2d-editor");
      expect(stateJson.activeLeaseId).toBeNull();

      // 3. 无租约保存快照被 409 拒绝
      const noLeaseSave = await fetch(`${base}/api/live2d-editor/projects/${created.id}/snapshot`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ snapshot: stateJson.snapshot }),
      });
      expect(noLeaseSave.status).toBe(409);

      // 4. 申请租约并保存带检查点快照
      const leaseRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/lease`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: "client-1" }),
      });
      const lease = (await leaseRes.json()) as { granted: boolean; leaseId: string };
      expect(lease.granted).toBe(true);

      const updatedSnap: Live2dProjectSnapshot = {
        ...stateJson.snapshot,
        project: { ...createEmptyLive2dProject(1024, 1024), parts: [{ id: "PartHead", name: "头" }] },
      };
      const putRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/snapshot`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leaseId: lease.leaseId, snapshot: updatedSnap, createCheckpoint: { label: "v1" } }),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as { checkpoint: { revId: string } };
      expect(putJson.checkpoint.revId).toBe("rev-0001");

      // 5. 上下文读写与图片上传/读取
      const ctxPost = await fetch(`${base}/api/live2d-editor/projects/${created.id}/context`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedPartIds: ["PartHead"], activeTool: "warp" }),
      });
      expect(ctxPost.status).toBe(200);
      const ctxGet = await (await fetch(`${base}/api/live2d-editor/projects/${created.id}/context`)).json() as { canvasContext: { activeTool: string } };
      expect(ctxGet.canvasContext.activeTool).toBe("warp");

      const png = makePngBytes(16, 16, "#eab308");
      const upRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/images`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetId: "eye_l", pngBase64: Buffer.from(png).toString("base64") }),
      });
      expect(upRes.status).toBe(201);
      const imgGet = await fetch(`${base}/api/live2d-editor/projects/${created.id}/images/eye_l`);
      expect(imgGet.status).toBe(200);
      expect(imgGet.headers.get("content-type")).toBe("image/png");

      // 6. 检查点恢复接口
      const restoreRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/checkpoints/rev-0001/restore`, {
        method: "POST",
      });
      expect(restoreRes.status).toBe(200);
      const restoredJson = (await restoreRes.json()) as { ok: boolean; checkpoint: { revId: string } };
      expect(restoredJson.ok).toBe(true);
      expect(restoredJson.checkpoint.revId).toBe("rev-0002");

      // 7. rig-strategies 支持 live2d-editor
      const stratRes = await fetch(`${base}/api/rig-strategies?engine=live2d-editor`);
      expect(stratRes.status).toBe(200);
      const stratJson = (await stratRes.json()) as { strategies: unknown[] };
      expect(stratJson.strategies).toHaveLength(4);
    } finally {
      await server.stop(true);
    }
  });

  test("exports/video 仅接受 mp4 格式并按 项目名-动作名.mp4 落盘与直下", async () => {
    const ffmpegBin = join(import.meta.dir, "..", "bin", "ffmpeg");
    const sampleWebm = join(tmpRoot, "sample.webm");
    const gen = Bun.spawn(
      [ffmpegBin, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0x2288ff:s=64x64:d=0.3:r=10", "-c:v", "libvpx-vp9", sampleWebm],
      { stdout: "ignore", stderr: "pipe" },
    );
    const [genCode, genErr] = await Promise.all([gen.exited, new Response(gen.stderr).text()]);
    expect(genCode, genErr).toBe(0);
    const webmBytes = await Bun.file(sampleWebm).bytes();

    const prevFfmpeg = process.env.LIVE2D_ENV_FFMPEG;
    process.env.LIVE2D_ENV_FFMPEG = ffmpegBin;
    const cfg = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir: tmpRoot,
      logging: { dir: join(tmpRoot, "logs"), level: "error" },
    } as AppConfig;
    const sessions = new SessionService(sessionStore, { cfg, agentDir: tmpRoot, systemTpl: "", log: SILENT_LOG }, SILENT_LOG, tmpRoot);
    const server = startServer({ cfg, sessions, log: SILENT_LOG, webDir: tmpRoot });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      const createRes = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engine: "live2d-editor", mode: "empty", name: "DemoCharacter" }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id: string };

      // 拒绝非法视频格式（禁止静默回退）。
      const badForm = new FormData();
      badForm.append("video", new File([webmBytes], "capture.webm", { type: "video/webm" }));
      badForm.append("format", "avi");
      badForm.append("motion", "商业宣传演绎");
      const badRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video`, {
        method: "POST",
        body: badForm,
      });
      expect(badRes.status).toBe(400);
      const badErr = ((await badRes.json()) as { error?: string }).error ?? "";
      expect(badErr).toContain("webm");
      expect(badErr).toContain("mov");
      expect(badErr).toContain("mp4");

      // 导出 mp4 并核验命名与下载响应头。
      const okForm = new FormData();
      okForm.append("video", new File([webmBytes], "capture.webm", { type: "video/webm" }));
      okForm.append("format", "mp4");
      okForm.append("motion", "商业宣传演绎");
      const okRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video`, {
        method: "POST",
        body: okForm,
      });
      expect(okRes.status).toBe(201);
      const exported = (await okRes.json()) as { target: string; fileName: string; downloadUrl: string };
      expect(exported.target).toBe("mp4");
      expect(exported.fileName).toBe("DemoCharacter-商业宣传演绎.mp4");
      expect(exported.downloadUrl).toContain(encodeURIComponent("DemoCharacter-商业宣传演绎.mp4"));

      const dlRes = await fetch(`${base}${exported.downloadUrl}`);
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get("Content-Type")).toBe("video/mp4");
      const disp = dlRes.headers.get("Content-Disposition") ?? "";
      expect(disp).toContain("attachment");
      expect(disp).toContain(encodeURIComponent("DemoCharacter-商业宣传演绎.mp4"));
      const mp4Bytes = new Uint8Array(await dlRes.arrayBuffer());
      expect(Buffer.from(mp4Bytes.subarray(4, 8)).toString("ascii")).toBe("ftyp");

      // 拒绝 36 字节全零损坏 webm 流（复现 pos 36 EBML 报错并前置 400 拦截）。
      const badWebm = new Uint8Array(72);
      const badWebmForm = new FormData();
      badWebmForm.append("video", new File([badWebm], "corrupt.webm", { type: "video/webm" }));
      badWebmForm.append("format", "mp4");
      badWebmForm.append("motion", "坏流拦截");
      const badWebmRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video`, {
        method: "POST",
        body: badWebmForm,
      });
      expect(badWebmRes.status).toBe(400);
      expect(((await badWebmRes.json()) as { error?: string }).error ?? "").toContain("EBML");

      // 离屏 MJPEG 帧流转码为 H.264 MP4 并返回 ffprobe report 元数据。
      const sampleMjpeg = join(tmpRoot, "sample.mjpeg");
      const genMj = Bun.spawn(
        [ffmpegBin, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0xee66aa:s=64x64:d=0.4:r=15", "-f", "mjpeg", "-q:v", "5", sampleMjpeg],
        { stdout: "ignore", stderr: "pipe" },
      );
      const [mjCode, mjErr] = await Promise.all([genMj.exited, new Response(genMj.stderr).text()]);
      expect(mjCode, mjErr).toBe(0);
      const mjpegBytes = await Bun.file(sampleMjpeg).bytes();
      const mjForm = new FormData();
      mjForm.append("video", new File([mjpegBytes], "capture.mjpeg", { type: "video/x-mjpeg" }));
      mjForm.append("format", "mp4");
      mjForm.append("motion", "离屏MJPEG");
      mjForm.append("fps", "15");
      const mjRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video`, {
        method: "POST",
        body: mjForm,
      });
      expect(mjRes.status).toBe(201);
      const mjJson = (await mjRes.json()) as {
        fileName: string;
        report?: { durationSec: number; width: number; height: number; frameCount: number };
      };
      expect(mjJson.fileName).toBe("DemoCharacter-离屏MJPEG.mp4");
      expect(mjJson.report?.durationSec ?? 0).toBeGreaterThan(0.2);
      expect(mjJson.report?.width).toBe(64);
      expect(mjJson.report?.height).toBe(64);
      expect(mjJson.report?.frameCount ?? 0).toBeGreaterThan(0);

      // 分块 MJPEG 上传会话：2 块上传 -> finish 转码 MP4 -> 清理临时文件
      const mid = Math.floor(mjpegBytes.byteLength / 2);
      const sessRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "mp4", motion: "分块异步", fps: 15 }),
      });
      expect(sessRes.status).toBe(201);
      const sess = (await sessRes.json()) as { uploadId: string; fileName: string };
      expect(sess.fileName).toBe("DemoCharacter-分块异步.mp4");

      const c1 = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${sess.uploadId}/chunk`, {
        method: "POST",
        body: mjpegBytes.subarray(0, mid),
      });
      expect(c1.status).toBe(200);
      const c2 = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${sess.uploadId}/chunk`, {
        method: "POST",
        body: mjpegBytes.subarray(mid),
      });
      expect(c2.status).toBe(200);

      const finRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${sess.uploadId}/finish`, {
        method: "POST",
      });
      expect(finRes.status).toBe(201);
      const finJson = (await finRes.json()) as {
        fileName: string;
        outputDir: string;
        report?: { durationSec: number; width: number; height: number; frameCount: number | null };
      };
      expect(finJson.fileName).toBe("DemoCharacter-分块异步.mp4");
      expect(finJson.report?.durationSec ?? 0).toBeGreaterThan(0.2);
      expect(finJson.report?.width).toBe(64);
      expect(finJson.report?.height).toBe(64);
      expect(await Bun.file(join(finJson.outputDir, `.webgl-stream-${sess.uploadId}.mjpeg`)).exists()).toBe(false);

      // 坏首块缺 JPEG SOI 立即 400 拒绝并清理
      const badSessRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "mp4", motion: "坏首块", fps: 15 }),
      });
      const badSess = (await badSessRes.json()) as { uploadId: string };
      const badChunkRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${badSess.uploadId}/chunk`, {
        method: "POST",
        body: new Uint8Array(64),
      });
      expect(badChunkRes.status).toBe(400);
      expect(((await badChunkRes.json()) as { error?: string }).error ?? "").toContain("JPEG SOI");

      // DELETE 取消会话后清理临时文件且后续 finish 返回 404
      const cancelSessRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "mp4", motion: "中途取消", fps: 15 }),
      });
      const cancelSess = (await cancelSessRes.json()) as { uploadId: string };
      const delRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${cancelSess.uploadId}`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);
      const afterCancelFin = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${cancelSess.uploadId}/finish`, {
        method: "POST",
      });
      expect(afterCancelFin.status).toBe(404);

      // H1/H3：乱序 X-Chunk-Index 返回 409，超大 Content-Length 返回 413
      const oooSess = (await (await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "mp4", motion: "乱序校验", fps: 15 }),
      })).json()) as { uploadId: string };
      const oooRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${oooSess.uploadId}/chunk`, {
        method: "POST",
        headers: { "X-Chunk-Index": "2" },
        body: mjpegBytes.subarray(0, 64),
      });
      expect(oooRes.status).toBe(409);
      const hugeStream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          const mb = new Uint8Array(1024 * 1024);
          mb[0] = 0xff;
          mb[1] = 0xd8;
          for (let k = 0; k < 33; k++) ctrl.enqueue(mb);
          ctrl.close();
        },
      });
      const hugeRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${oooSess.uploadId}/chunk`, {
        method: "POST",
        headers: { "X-Chunk-Index": "0" },
        body: hugeStream,
      });
      expect(hugeRes.status).toBe(413);
      await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${oooSess.uploadId}`, { method: "DELETE" });

      // H5：同一自定义 outputDir + 同 motion 并发会话，会话 2 取消绝不删除会话 1 已提交的 MP4
      const sharedDir = join(tmpRoot, "shared-video-out");
      const sA = (await (await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "mp4", motion: "同目录", fps: 15, outputDir: sharedDir }),
      })).json()) as { uploadId: string };
      const sB = (await (await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "mp4", motion: "同目录", fps: 15, outputDir: sharedDir }),
      })).json()) as { uploadId: string };
      await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${sA.uploadId}/chunk`, {
        method: "POST",
        headers: { "X-Chunk-Index": "0" },
        body: mjpegBytes,
      });
      const finA = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${sA.uploadId}/finish`, { method: "POST" });
      expect(finA.status).toBe(201);
      const finAJson = (await finA.json()) as { filePath: string };
      await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${sB.uploadId}`, { method: "DELETE" });
      expect(await Bun.file(finAJson.filePath).exists()).toBe(true);

      // MOV 透明通道导出（MPNG 分块流 + 直传 + 坏首块 PNG 魔数拦截）
      const framePng = join(tmpRoot, "alpha-frame.png");
      const genPng = Bun.spawn(
        [
          ffmpegBin,
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "nullsrc=s=64x64:d=0.1:r=10,format=rgba,geq=r='if(between(X,16,47)*between(Y,16,47),220,0)':g='if(between(X,16,47)*between(Y,16,47),60,0)':b='if(between(X,16,47)*between(Y,16,47),140,0)':a='if(between(X,16,47)*between(Y,16,47),128,0)'",
          "-frames:v",
          "1",
          framePng,
        ],
        { stdout: "ignore", stderr: "pipe" },
      );
      const [pngCode, pngErr] = await Promise.all([genPng.exited, new Response(genPng.stderr).text()]);
      expect(pngCode, pngErr).toBe(0);
      const singlePng = await Bun.file(framePng).bytes();
      const mpngBytes = new Uint8Array(singlePng.byteLength * 3);
      for (let i = 0; i < 3; i++) mpngBytes.set(singlePng, i * singlePng.byteLength);

      const movSessRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "mov", motion: "透明待机", fps: 10 }),
      });
      expect(movSessRes.status).toBe(201);
      const movSess = (await movSessRes.json()) as { uploadId: string; fileName: string };
      expect(movSess.fileName).toBe("DemoCharacter-透明待机.mov");

      const movChunkRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${movSess.uploadId}/chunk`, {
        method: "POST",
        headers: { "X-Chunk-Index": "0" },
        body: mpngBytes,
      });
      expect(movChunkRes.status).toBe(200);

      const movFinRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${movSess.uploadId}/finish`, {
        method: "POST",
      });
      expect(movFinRes.status).toBe(201);
      const movFin = (await movFinRes.json()) as {
        target: string;
        fileName: string;
        outputDir: string;
        downloadUrl: string;
        report?: { codec?: string; pixFmt?: string; hasAlpha?: boolean };
      };
      expect(movFin.target).toBe("mov");
      expect(movFin.fileName).toBe("DemoCharacter-透明待机.mov");
      expect(movFin.report?.codec).toBe("prores");
      expect(movFin.report?.hasAlpha).toBe(true);
      expect(await Bun.file(join(movFin.outputDir, `.webgl-stream-${movSess.uploadId}.mpng`)).exists()).toBe(false);

      const movDlRes = await fetch(`${base}${movFin.downloadUrl}`);
      expect(movDlRes.status).toBe(200);
      expect(movDlRes.headers.get("Content-Type")).toBe("video/quicktime");

      // 直传 MPNG -> WebM Alpha（VP9 yuva420p），并核验 ffprobe alpha_mode=1 识别与 HTTP 206 Range
      const webmDirectForm = new FormData();
      webmDirectForm.append("video", new File([mpngBytes], "capture.mpng", { type: "video/x-mpng" }));
      webmDirectForm.append("format", "webm");
      webmDirectForm.append("motion", "透明预览");
      webmDirectForm.append("fps", "10");
      const webmDirectRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video`, {
        method: "POST",
        body: webmDirectForm,
      });
      expect(webmDirectRes.status).toBe(201);
      const webmDirect = (await webmDirectRes.json()) as {
        target: string;
        fileName: string;
        downloadUrl: string;
        report?: { codec?: string; pixFmt?: string; hasAlpha?: boolean };
      };
      expect(webmDirect.target).toBe("webm");
      expect(webmDirect.fileName).toBe("DemoCharacter-透明预览.webm");
      expect(webmDirect.report?.codec).toBe("vp9");
      expect(webmDirect.report?.pixFmt).toBe("yuva420p");
      expect(webmDirect.report?.hasAlpha).toBe(true);

      const rangeRes = await fetch(`${base}${webmDirect.downloadUrl}`, {
        headers: { Range: "bytes=0-63" },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("Accept-Ranges")).toBe("bytes");
      expect(rangeRes.headers.get("Content-Range")).toMatch(/^bytes 0-63\/\d+$/);
      expect((await rangeRes.arrayBuffer()).byteLength).toBe(64);

      // 分块上传默认缺省 format 应走 webm（MPNG 帧流 -> VP9 Alpha）
      const defSessRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ motion: "默认透明", fps: 10 }),
      });
      expect(defSessRes.status).toBe(201);
      const defSess = (await defSessRes.json()) as { uploadId: string; fileName: string };
      expect(defSess.fileName).toBe("DemoCharacter-默认透明.webm");
      const defChunkRes = await fetch(
        `${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${defSess.uploadId}/chunk`,
        { method: "POST", headers: { "X-Chunk-Index": "0" }, body: mpngBytes },
      );
      expect(defChunkRes.status).toBe(200);
      const defFinRes = await fetch(
        `${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${defSess.uploadId}/finish`,
        { method: "POST" },
      );
      expect(defFinRes.status).toBe(201);
      const defFin = (await defFinRes.json()) as {
        target: string;
        fileName: string;
        report?: { codec?: string; pixFmt?: string; hasAlpha?: boolean };
      };
      expect(defFin.target).toBe("webm");
      expect(defFin.fileName).toBe("DemoCharacter-默认透明.webm");
      expect(defFin.report?.codec).toBe("vp9");
      expect(defFin.report?.pixFmt).toBe("yuva420p");
      expect(defFin.report?.hasAlpha).toBe(true);

      // 损坏的 MPNG 首块返回 400 并提示 PNG 魔数缺失
      const badMovSessRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "mov", motion: "坏PNG", fps: 10 }),
      });
      const badMovSess = (await badMovSessRes.json()) as { uploadId: string };
      const badMovChunk = await fetch(`${base}/api/live2d-editor/projects/${created.id}/exports/video/sessions/${badMovSess.uploadId}/chunk`, {
        method: "POST",
        body: new Uint8Array(64),
      });
      expect(badMovChunk.status).toBe(400);
      expect(((await badMovChunk.json()) as { error?: string }).error ?? "").toContain("PNG 魔数");
    } finally {
      await server.stop(true);
      if (prevFfmpeg === undefined) delete process.env.LIVE2D_ENV_FFMPEG;
      else process.env.LIVE2D_ENV_FFMPEG = prevFfmpeg;
    }
  });

  test("sessions.isBusy 时写路由返回 409，携带活跃 pendingRpc callId 时放行", async () => {
    const cfg = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir: tmpRoot,
      logging: { dir: join(tmpRoot, "logs"), level: "error" },
    } as AppConfig;
    const sessions = new SessionService(sessionStore, { cfg, agentDir: tmpRoot, systemTpl: "", log: SILENT_LOG }, SILENT_LOG, tmpRoot);
    const server = startServer({ cfg, sessions, log: SILENT_LOG, webDir: tmpRoot });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      const createRes = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engine: "live2d-editor", mode: "empty", name: "忙态锁测" }),
      });
      const created = (await createRes.json()) as { id: string };
      await fetch(`${base}/api/live2d-editor/projects/${created.id}/state`);

      // 挂起一个假 WS + RPC，以产生真实的 pending callId
      const fakeWs = makeFakeSocket();
      sessions.live2dEditorBridge.handleAttach(created.id, fakeWs, "client-lock");
      const rpcPromise = sessions.live2dEditorBridge.invoke(created.id, "l2d_auto_rig", {}, { lock: true, timeoutMs: 5000 });
      const activeCallId = String(fakeWs.sent[fakeWs.sent.length - 1]?.callId ?? "");
      expect(activeCallId.startsWith("l2d-rpc-")).toBe(true);
      expect(sessions.live2dEditorBridge.hasPendingRpc(created.id, activeCallId)).toBe(true);
      expect(sessions.live2dEditorBridge.hasPendingRpc(created.id, "forged-call")).toBe(false);

      const origIsBusy = sessions.isBusy.bind(sessions);
      sessions.isBusy = (id: string) => id === created.id || origIsBusy(id);
      try {
        const restoreRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/checkpoints/rev-0001/restore`, {
          method: "POST",
        });
        expect(restoreRes.status).toBe(409);

        const blockedImport = await fetch(`${base}/api/live2d-editor/projects/${created.id}/import`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        expect(blockedImport.status).toBe(409);

        // 携带有效 x-l2d-rpc-call-id 应绕过忙态锁（后续因无源 PSD 报业务 400/500，而非 409）。
        const allowedImport = await fetch(`${base}/api/live2d-editor/projects/${created.id}/import`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-l2d-rpc-call-id": activeCallId },
          body: JSON.stringify({}),
        });
        expect(allowedImport.status).not.toBe(409);
      } finally {
        sessions.isBusy = origIsBusy;
        sessions.live2dEditorBridge.handleRpcResponse(fakeWs, { type: "l2d_rpc_res", callId: activeCallId, ok: true, result: {} }, created.id);
        await rpcPromise;
      }
    } finally {
      await server.stop(true);
    }
  });

  test("空白 live2d-editor 工程通过 /import 上传 PNG 自动初始化拆图、写出 source.psd 并可 sync-psd", async () => {
    const cfg = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir: tmpRoot,
      logging: { dir: join(tmpRoot, "logs"), level: "error" },
    } as AppConfig;
    const sessions = new SessionService(sessionStore, { cfg, agentDir: tmpRoot, systemTpl: "", log: SILENT_LOG }, SILENT_LOG, tmpRoot);
    const server = startServer({ cfg, sessions, log: SILENT_LOG, webDir: tmpRoot });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      const createRes = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engine: "live2d-editor", mode: "empty", name: "PNG拆图测试" }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id: string };

      const form = new FormData();
      form.append("file", new File([new Uint8Array(makePngBytes(64, 64, "#38bdf8"))], "hero.png", { type: "image/png" }));
      const impRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/import`, { method: "POST", body: form });
      expect(impRes.status).toBe(200);
      const impJson = (await impRes.json()) as { importedKind?: string; stageMode?: string; images: string[] };
      expect(impJson.importedKind).toBe("image");
      expect(impJson.stageMode).toBe("decompose");
      // 单源架构零拷贝：不再急切复制 PNG 到 images/ 或物化 source.psd
      expect(impJson.images.length).toBe(0);

      const sRoot = sessions.store.paths(created.id).root;
      expect(await Bun.file(join(sRoot, "decompose", "original.png")).exists()).toBe(true);
      expect(await Bun.file(join(sRoot, "live2d-editor", "source.psd")).exists()).toBe(false);

      const syncRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/sync-psd`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as { layers: Array<{ imageUrl: string; blobHash?: string }> };
      expect(syncJson.layers.length).toBe(1);
      expect(syncJson.layers[0]!.imageUrl).toContain("/psd-doc/blobs/");
      expect(syncJson.layers[0]!.blobHash).toMatch(/^[a-f0-9]{64}$/);

      // 直接读取单源内容寻址 Blob 应返回 200 + immutable 缓存头
      const blobRes = await fetch(`${base}${syncJson.layers[0]!.imageUrl}`);
      expect(blobRes.status).toBe(200);
      expect(blobRes.headers.get("cache-control")).toContain("immutable");

      // 未传 inputPath 时直接从 psd-doc 构建单源模式 RigIR，不再物化 source.psd
      const autoRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preset: "minimal" }),
      });
      expect(autoRes.status).toBe(200);
      const autoJson = (await autoRes.json()) as {
        rigIr: {
          canvas: { width: number; height: number };
          meshes: Array<{ page: number; tile: string | null }>;
          rootChildren: unknown[];
          textures: { uvsAddressPages: boolean; pages: unknown[] };
          authoring: { rendersFromSourceLayers: boolean };
        };
      };
      expect(autoJson.rigIr.meshes.length).toBe(1);
      expect(autoJson.rigIr.meshes[0]!.page).toBe(-1);
      expect(autoJson.rigIr.meshes[0]!.tile).toContain("lyid_1_");
      expect(autoJson.rigIr.textures.uvsAddressPages).toBe(false);
      expect(autoJson.rigIr.textures.pages.length).toBe(0);
      expect(autoJson.rigIr.authoring.rendersFromSourceLayers).toBe(true);
      expect(autoJson.rigIr.canvas.width).toBe(64);
      expect(autoJson.rigIr.rootChildren.length).toBe(1);

      // 按需导出 PSD 仍可随时物化并在相对路径导入验证通过
      const dlPsdRes = await fetch(`${base}/api/sessions/${created.id}/decompose/psd`);
      expect(dlPsdRes.status).toBe(200);

      // 越界相对路径必须被拒绝（400）
      const escapeRes = await fetch(`${base}/api/live2d-editor/projects/${created.id}/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ inputPath: "../escape.psd" }),
      });
      expect(escapeRes.status).toBe(400);
    } finally {
      await server.stop(true);
    }
  });
});

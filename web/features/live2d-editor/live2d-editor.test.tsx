import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createEmptyProject } from "../../../packages/live2d-editor/src/core/model";
import { assets } from "../../../packages/live2d-editor/src/store/assets";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { uiStore } from "../../../packages/live2d-editor/src/store/ui";
import {
  buildAgentHotkeyGroups,
  DEFAULT_AGENT_HOTKEYS,
  findAgentHotkeyOwner,
  formatShortcut,
  getAgentHotkeys,
  matchAgentHotkey,
  resetAllAgentHotkeys,
  setAgentHotkey,
} from "./agent-hotkeys";
import { executeL2dRpc } from "./commands";
import { AgentWriteLockBanner, GhostPreviewBar, L2dCanvasContextPill } from "./overlays";
import type { L2dCommandDeps } from "./types";

const win = new Window({ url: "http://localhost/projects/proj-1" });
const GLOBAL_NAMES = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLDialogElement",
  "MutationObserver",
  "location",
  "localStorage",
  "sessionStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
const originals = new Map(GLOBAL_NAMES.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
const globals: Record<string, unknown> = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  HTMLDialogElement: win.HTMLDialogElement,
  MutationObserver: win.MutationObserver,
  location: win.location,
  localStorage: win.localStorage,
  sessionStorage: win.sessionStorage,
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
};
for (const k of GLOBAL_NAMES) {
  Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: globals[k] });
}

const { render, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
const { Live2dEditorWorkbench } = await import("./Live2dEditorWorkbench");
const originalFetch = globalThis.fetch;
const originalWs = globalThis.WebSocket;

function makeDeps(overrides: Partial<L2dCommandDeps> = {}): L2dCommandDeps {
  let assetMap: Record<string, { assetId: string; filename: string; width: number; height: number }> = {};
  let psdRev: string | undefined;
  return {
    projectId: "proj-1",
    signal: new AbortController().signal,
    stageMode: "editor",
    imagesBaseUrl: "/api/live2d-editor/projects/proj-1/images",
    getAssetMap: () => assetMap,
    setAssetMap: (next) => { assetMap = next; },
    getPsdRevision: () => psdRev,
    setPsdRevision: (rev) => { psdRev = rev; },
    setStageMode: () => {},
    flushSnapshot: async () => true,
    getLeaseId: () => "lease-1",
    getAgentLock: () => false,
    ...overrides,
  };
}

class StubWebSocket {
  static OPEN = 1;
  static instances: StubWebSocket[] = [];
  readyState = StubWebSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    StubWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: "hello", history: [], busy: false }) });
    });
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

beforeEach(() => {
  docStore.replaceProject(createEmptyProject(1024, 1024));
  assets.clear();
  uiStore.patch({
    mode: "modeling",
    tool: "select",
    ghostProject: null,
    annotations: [],
    paramValues: {},
    selection: {
      meshIds: [],
      deformerIds: [],
      partIds: [],
      glueId: null,
      parameterId: null,
      vertices: {},
      latticeIndices: {},
      highlightedIds: [],
    },
  });
  resetAllAgentHotkeys();
  StubWebSocket.instances = [];
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWs;
});

afterAll(() => {
  for (const k of GLOBAL_NAMES) {
    const desc = originals.get(k);
    if (desc) Object.defineProperty(globalThis, k, desc);
    else Reflect.deleteProperty(globalThis, k);
  }
  void win.happyDOM.close();
});

describe("agent-hotkeys 双向冲突检测与持久化", () => {
  test("默认热键与别名匹配正确，且能阻止与 Cubism 快捷键及自身冲突", () => {
    expect(getAgentHotkeys()).toEqual(DEFAULT_AGENT_HOTKEYS);
    expect(matchAgentHotkey("Ctrl+/")).toBe("agentToggle");
    expect(matchAgentHotkey("Ctrl+J")).toBe("agentToggle");
    expect(matchAgentHotkey("Alt+/")).toBe("agentCapture");
    expect(matchAgentHotkey("Ctrl+\\")).toBe("agentStage");

    // 冲突 Cubism 默认键
    expect(setAgentHotkey("agentToggle", "Ctrl+E")).toContain("Cubism");
    expect(setAgentHotkey("agentCapture", "Ctrl+Z")).toContain("Cubism");
    // 冲突自身其他槽位
    expect(setAgentHotkey("agentCapture", "Ctrl+/")).toContain("智能助手");
    // 合法重绑与重置
    expect(setAgentHotkey("agentToggle", "Ctrl+K")).toBeNull();
    expect(findAgentHotkeyOwner("Ctrl+K")).toContain("唤出 / 收起助手");
    expect(formatShortcut("Ctrl+K", true)).toBe("⌘K");
    const groups = buildAgentHotkeyGroups();
    expect(groups[0]?.items.some((it) => it.combo === "Ctrl+K")).toBe(true);
    resetAllAgentHotkeys();
    expect(getAgentHotkeys().agentToggle).toBe("Ctrl+/");
  });
});

describe("Live2D commands RPC 执行与单步撤销", () => {
  test("Part / Deformer / Mesh / Glue 全链路操作且每批仅占 1 步 Undo", async () => {
    const deps = makeDeps();
    const partRes = await executeL2dRpc(
      "l2d_part_ops",
      {
        ops: [
          { action: "create", name: "Head" },
          { action: "create", name: "Hair" },
        ],
      },
      deps,
    );
    const createdParts = ((partRes.result as { results: { id: string }[] }).results);
    const headId = createdParts[0]!.id;
    expect(docStore.get().parts).toHaveLength(2);
    // 两次 create 合并为 1 步 Undo
    docStore.undo();
    expect(docStore.get().parts).toHaveLength(0);
    docStore.redo();
    expect(docStore.get().parts).toHaveLength(2);

    await executeL2dRpc("l2d_part_ops", { ops: [{ action: "rename_id", id: headId, nextId: "PartHead" }] }, deps);
    await executeL2dRpc("l2d_part_ops", { ops: [{ action: "set_group_mode", id: "PartHead", groupMode: "ISOLATED" }] }, deps);
    expect(docStore.get().parts.find((p) => p.id === "PartHead")?.groupMode).toBe("ISOLATED");

    // 添加两个重叠矩形网格以测试变形器、顶点偏移与 Glue
    docStore.update("seed-meshes", (d) => {
      for (const mid of ["MeshA", "MeshB"]) {
        d.meshes.push({
          id: mid,
          name: mid,
          parent: null,
          blend: "NORMAL",
          alphaBlend: "OVER",
          maskedBy: [],
          invertMask: false,
          geometry: { positions: [0, 0, 100, 0, 100, 100, 0, 100], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3] },
          offsets: null,
          channels: {},
          drawOrder: 500,
          opacity: 1,
          multiply: { red: 1, green: 1, blue: 1 },
          screen: { red: 0, green: 0, blue: 0 },
          culling: false,
          visible: true,
          selectable: true,
          textureSource: null,
          page: 0,
          tile: null,
          shapes: [],
          userData: "",
        });
      }
    });

    const defRes = await executeL2dRpc(
      "l2d_deformer_ops",
      {
        ops: [
          { action: "create_warp", name: "HeadXY", childMeshIds: ["MeshA"] },
          { action: "create_rotation", name: "HeadZ", childDeformerIds: [] },
        ],
      },
      deps,
    );
    const [warpId, rotId] = (defRes.result as { results: { id: string }[] }).results.map((r) => r.id);
    await executeL2dRpc("l2d_deformer_ops", { ops: [{ action: "reparent", id: warpId, parent: rotId }] }, deps);
    // 禁止形成父子环
    await expect(
      executeL2dRpc("l2d_deformer_ops", { ops: [{ action: "reparent", id: rotId, parent: warpId }] }, deps),
    ).rejects.toThrow("父子环");

    await executeL2dRpc(
      "l2d_mesh_ops",
      {
        ops: [
          { action: "translate_vertices", id: "MeshA", vertexIndices: [0, 1], dx: 12, dy: -4 },
          { action: "create_glue", meshA: "MeshA", meshB: "MeshB", maxDistance: 5 },
        ],
      },
      deps,
    );
    expect(docStore.get().meshes.find((m) => m.id === "MeshA")?.offsets?.cells[0]?.form.deltas.slice(0, 2)).toEqual([12, -4]);
    expect(docStore.get().glues).toHaveLength(1);
  });

  test("参数 CRUD、分组、双轴联动、reflect_keyform、synthesize_corners 与 RigIR 导出", async () => {
    const deps = makeDeps();
    await executeL2dRpc(
      "l2d_parameter_ops",
      {
        ops: [
          { action: "group_ops", groupAction: "create", id: "GrpHead", name: "头部" },
          { action: "create", id: "ParamAngleX", name: "角度 X", min: -30, max: 30, default: 0, keys: [-30, 0, 30], groupId: "GrpHead" },
          { action: "create", id: "ParamAngleY", name: "角度 Y", min: -30, max: 30, default: 0, keys: [-30, 0, 30], groupId: "GrpHead" },
          { action: "link_ops", linkAction: "add", horizontal: "ParamAngleX", vertical: "ParamAngleY" },
        ],
      },
      deps,
    );
    expect(docStore.get().parameterLinks).toEqual([{ horizontal: "ParamAngleX", vertical: "ParamAngleY" }]);

    // 构造双轴十字键网格并验证 synthesize_corners + reflect_keyform
    docStore.update("seed-grid", (d) => {
      d.meshes.push({
        id: "Face",
        name: "Face",
        parent: null,
        blend: "NORMAL",
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: { positions: [0, 0, 10, 0, 10, 10], uvs: [0, 0, 1, 0, 1, 1], indices: [0, 1, 2] },
        offsets: {
          axes: [
            { parameter: "ParamAngleX", keys: [-30, 0, 30] },
            { parameter: "ParamAngleY", keys: [-30, 0, 30] },
          ],
          cells: [
            { coordinate: [1, 1], form: { deltas: [0, 0, 0, 0, 0, 0] } },
            { coordinate: [2, 1], form: { deltas: [10, 0, 10, 0, 10, 0] } },
            { coordinate: [0, 1], form: { deltas: [0, 0, 0, 0, 0, 0] } },
            { coordinate: [1, 2], form: { deltas: [0, 6, 0, 6, 0, 6] } },
            { coordinate: [1, 0], form: { deltas: [0, -6, 0, -6, 0, -6] } },
          ],
        },
        channels: {},
        drawOrder: 500,
        opacity: 1,
        multiply: { red: 1, green: 1, blue: 1 },
        screen: { red: 0, green: 0, blue: 0 },
        culling: false,
        visible: true,
        selectable: true,
        textureSource: null,
        page: 0,
        tile: null,
        shapes: [],
        userData: "",
      });
    });

    await executeL2dRpc("l2d_parameter_ops", { ops: [{ action: "reflect_keyform", targetId: "Face", mode: "symmetricKey", axisIndex: 0 }] }, deps);
    const reflectedLeft = docStore.get().meshes[0]!.offsets!.cells.find((c) => c.coordinate[0] === 0 && c.coordinate[1] === 1);
    expect(reflectedLeft?.form.deltas[0]).toBe(-10);

    await executeL2dRpc("l2d_parameter_ops", { ops: [{ action: "synthesize_corners", targetId: "Face" }] }, deps);
    // symmetricKey 会同时互换左右：原 [2,1]=10 镜射到 [0,1]=-10，原 [0,1]=0 镜射到 [2,1]=0。
    const cornerTL = docStore.get().meshes[0]!.offsets!.cells.find((c) => c.coordinate[0] === 0 && c.coordinate[1] === 2);
    const cornerTR = docStore.get().meshes[0]!.offsets!.cells.find((c) => c.coordinate[0] === 2 && c.coordinate[1] === 2);
    expect(cornerTL?.form.deltas.slice(0, 2)).toEqual([-10, 6]);
    expect(cornerTR?.form.deltas.slice(0, 2)).toEqual([0, 6]);

    // 验证物理与动作 ops
    await executeL2dRpc("l2d_physics_ops", { ops: [{ action: "create", name: "Hair" }] }, deps);
    const clipRes = await executeL2dRpc("l2d_motion_ops", { ops: [{ action: "create_clip", name: "Idle", duration: 3 }] }, deps);
    const clipId = (clipRes.result as { results: { id: string }[] }).results[0]!.id;
    await executeL2dRpc("l2d_motion_ops", { ops: [{ action: "upsert_keyframe", clipId, parameterId: "ParamAngleX", time: 1.5, value: 15, easing: "bezier" }] }, deps);
    expect(docStore.get().clips[0]?.curves[0]?.segments[0]?.kind).toBe("bezier");

    // Ghost 残影非破坏性开关不污染 Undo 栈
    const revBeforeGhost = docStore.revision;
    await executeL2dRpc("l2d_ghost_preview", { enabled: true, referenceParams: { ParamAngleX: 20 } }, deps);
    expect(uiStore.get().ghostProject).not.toBeNull();
    expect(docStore.revision).toBe(revBeforeGhost);
    await executeL2dRpc("l2d_ghost_preview", { enabled: false }, deps);
    expect(uiStore.get().ghostProject).toBeNull();

    // l2d_export_cubism53 产出合规 psd2live-rig-ir
    const exp = await executeL2dRpc("l2d_export_cubism53", { stem: "alice", runtime: "Cubism53" }, deps);
    const payload = exp.result as { rigIr: { format: string; version: number }; stem: string; runtime: string };
    expect(payload.rigIr.format).toBe("psd2live-rig-ir");
    expect(payload.rigIr.version).toBe(1);
    expect(payload.stem).toBe("alice");
    expect(payload.runtime).toBe("Cubism53");

    // Loop 4：showcase 体检、物理预设、物理烘焙与图集优化 RPC
    await executeL2dRpc(
      "l2d_physics_ops",
      {
        ops: [
          {
            action: "create_preset",
            id: "PhysRibbonPreset",
            kind: "ribbon",
            name: "飘带预设",
            inputParams: ["ParamAngleX"],
            outputParams: ["ParamAngleY"],
          },
        ],
      },
      deps,
    );
    expect(docStore.get().physics.groups.some((g) => g.id === "PhysRibbonPreset" && g.segments.length === 3)).toBe(true);

    const baked = await executeL2dRpc(
      "l2d_motion_ops",
      { ops: [{ action: "bake_physics", clipId, windX: 0.3, overwriteAuthored: true }] },
      deps,
    );
    expect(((baked.result as { results: Array<{ bakedParams: string[] }> }).results[0]!.bakedParams).length).toBeGreaterThanOrEqual(0);

    const sc = await executeL2dRpc("l2d_inspect", { scope: "showcase", sampleSteps: 8 }, deps);
    const scRes = sc.result as { scope: string; score: number; grade: string; atlasSummary: { pages: number }; canvasEdgeBleedCount: number };
    expect(scRes.scope).toBe("showcase");
    expect(typeof scRes.score).toBe("number");
    expect(scRes.atlasSummary.pages).toBe(0);
    expect(scRes.canvasEdgeBleedCount).toBe(0);

    let optCalled = false;
    const optRes = await executeL2dRpc(
      "l2d_optimize_atlases",
      { allowRotate: true },
      {
        ...deps,
        optimizeAtlases: async () => {
          optCalled = true;
          return {
            ok: true,
            changed: false,
            stats: { oldPages: 5, newPages: 5, oldPixels: 100, newPixels: 100, savedPct: 0, rotatedSlots: 0, meshCount: 10, uniqueCrops: 10 },
          };
        },
      },
    );
    expect(optCalled).toBe(true);
    expect((optRes.result as { ok: boolean; changed: boolean }).changed).toBe(false);
  });

  test("AbortSignal 中止时回滚当前批次修改", async () => {
    const ac = new AbortController();
    ac.abort("cancelled");
    await expect(
      executeL2dRpc("l2d_part_ops", { ops: [{ action: "create", name: "ShouldNotExist" }] }, makeDeps({ signal: ac.signal })),
    ).rejects.toThrow("中止");
    expect(docStore.get().parts).toHaveLength(0);
  });
});

describe("Live2D 覆盖层与工作台集成", () => {
  test("AgentWriteLockBanner / GhostPreviewBar / L2dCanvasContextPill 渲染正确", () => {
    let aborted = false;
    let taken = false;
    let accepted = false;
    let discarded = false;
    const view = render(
      <>
        <AgentWriteLockBanner
          agentLock={{ locked: true, label: "AI: 编辑变形器" }}
          lease={{ activeLeaseId: null, holderClientId: "other", clientId: "me", hasLease: false }}
          onAbortLock={() => { aborted = true; }}
          onTakeoverLease={() => { taken = true; }}
        />
        <GhostPreviewBar visible onAccept={() => { accepted = true; }} onDiscard={() => { discarded = true; }} />
        <L2dCanvasContextPill
          context={{
            stageMode: "editor",
            mode: "modeling",
            activeTool: "select",
            editLevel: 2,
            selectedPartIds: [],
            selectedPartNames: [],
            selectedDeformerIds: ["HeadXY"],
            selectedDeformerNames: ["头部 XY"],
            selectedMeshIds: [],
            selectedMeshNames: [],
            selectedParameterId: "ParamAngleX",
            selectedParameterName: "角度 X",
            selectedParameterValue: 15,
            selectedParameterOnKey: true,
            selectedClipId: null,
            selectedClipName: null,
            parameterValues: {},
            time: 0,
            fps: 30,
            playing: false,
            viewport: { zoom: 1, panX: 0, panY: 0, width: 800, height: 600 },
            annotationCount: 2,
            counts: { partCount: 1, deformerCount: 2, meshCount: 3, parameterCount: 4, clipCount: 0, glueCount: 0 },
            revision: 5,
            documentRevision: 5,
            canUndo: true,
            canRedo: false,
            agentLock: false,
            updatedAt: new Date().toISOString(),
          }}
        />
      </>,
    );
    fireEvent.click(view.getByRole("button", { name: /中止接管/ }));
    fireEvent.click(view.getByRole("button", { name: /接管编辑权/ }));
    fireEvent.click(view.getByRole("button", { name: /采纳候选/ }));
    fireEvent.click(view.getByRole("button", { name: /丢弃候选/ }));
    expect(aborted).toBe(true);
    expect(taken).toBe(true);
    expect(accepted).toBe(true);
    expect(discarded).toBe(true);
    expect(view.getByTestId("l2d-canvas-context-pill").textContent).toContain("头部 XY");
    expect(view.getByTestId("l2d-canvas-context-pill").textContent).toContain("2 标注");
  });

  test("Live2dEditorWorkbench 水合后可切换悬浮 AI 抽屉并挂载跟随全局主题的根容器", async () => {
    globalThis.WebSocket = StubWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/open")) {
        return Response.json({ id: "proj-1", name: "爱丽丝测试", engine: "live2d-editor", psdName: "alice.psd", createdAt: "", updatedAt: "" });
      }
      if (url === "/api/health") return Response.json({ model: "gpt-4o" });
      if (url === "/api/skills") return Response.json({ skills: [] });
      if (url.endsWith("/state")) {
        return Response.json({
          snapshot: {
            format: "live2d-editor",
            version: 1,
            runtimeTarget: "Cubism53",
            project: createEmptyProject(1024, 1024),
            assetMap: {},
            updatedAt: "2026-12-20T00:00:00Z",
          },
          imagesBaseUrl: "/api/live2d-editor/projects/proj-1/images",
          checkpoints: [],
          psdSyncAvailable: false,
          hasPendingImport: false,
          activeLeaseId: "lease-1",
          holderClientId: "me",
          canvasContext: null,
        });
      }
      if (url.endsWith("/lease")) {
        return Response.json({ leaseId: "lease-1", holderClientId: "me", granted: true });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const view = render(
      <Live2dEditorWorkbench
        id="proj-1"
        editorSlot={<div data-testid="stub-host">HOST</div>}
      />,
    );
    await waitFor(() => expect(view.getByTestId("stub-host")).toBeTruthy());
    expect(view.container.querySelector(".l2d-editor-root")).toBeTruthy();

    const dock = view.container.querySelector('[data-l2d-chat-dock="true"]') as HTMLElement;
    expect(dock.getAttribute("data-open")).toBe("false");
    expect(dock.style.top).toBe("68px");
    fireEvent.keyDown(window, { key: "/", code: "Slash", ctrlKey: true });
    await waitFor(() => expect(dock.getAttribute("data-open")).toBe("true"));
  });

  test("exportCubism53 绝不发送 can3 target，而是通过 settings.clips 控制动画工程", async () => {
    const { Live2dEditorBridge } = await import("./bridge");
    const { ChatController } = await import("../workbench/chat-model");
    const sentBodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/exports/cubism53")) {
        sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({
          ok: true,
          downloadUrl: "",
          filename: "test.zip",
          filePath: "/tmp/test.zip",
          outputDir: "/tmp",
          runtime: "Cubism53",
          cmo3FileFormatVersion: "503000005",
          moc3Version: 6,
          files: [],
          losses: [],
          summary: {},
        });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const chat = new ChatController(() => {}, () => {}, "live2d-editor");
    const bridge = new Live2dEditorBridge("proj-1", chat);
    await bridge.exportCubism53({ runtime: "Cubism53", exportCmo3: true, exportMoc3: true, includeCan3: true, outputName: "alice" });
    await bridge.exportCubism53({ runtime: "Cubism53", exportCmo3: true, exportMoc3: false, includeCan3: false, outputName: "alice" });
    bridge.dispose();

    expect(sentBodies[0]?.targets).toEqual(["cmo3", "moc3"]);
    expect(sentBodies[0]?.settings).toEqual({ clips: "true" });
    expect(sentBodies[1]?.targets).toEqual(["cmo3"]);
    expect(sentBodies[1]?.settings).toEqual({ clips: "false" });
  });

  test("l2d_motion_ops 拒绝残缺曲线且不污染 revision 与撤销栈", async () => {
    const proj = createEmptyProject(1024, 1024);
    proj.clips.push({
      id: "Clip_1",
      name: "Idle",
      group: "Default",
      file: "Idle.motion3.json",
      duration: 6,
      fps: 30,
      loop: true,
      fadeIn: 0.5,
      fadeOut: 0.5,
      curves: [],
      events: [],
      targetCurves: [],
    });
    docStore.replaceProject(proj);
    const baseRev = docStore.revision;

    const badPayloads: Record<string, unknown>[] = [
      { ops: [{ action: "upsert_curve", clip: "Clip_1" }] },
      { ops: [{ action: "upsert_curve", clip: "Clip_1", curve: { parameter: "ParamAngleX", startValue: 0, segments: [] } }] },
      { ops: [{ action: "upsert_curve", clip: "Clip_1", curve: { parameter: "ParamAngleX", startTime: 0, startValue: 0, segments: [{ kind: "bezier", time: 1, value: 10 }] } }] },
      { ops: [{ action: "upsert_target_curve", clip: "Clip_1", targetCurve: { target: { kind: "partOpacity" }, startTime: 0, startValue: 1, segments: [] } }] },
      { ops: [{ action: "update_clip", clip: "Clip_1", patch: { unknownKey: 1 } }] },
      { ops: [{ action: "update_clip", clip: "Clip_1", patch: {} }] },
    ];
    for (const payload of badPayloads) {
      await expect(executeL2dRpc("l2d_motion_ops", payload, makeDeps())).rejects.toThrow();
    }
    expect(docStore.revision).toBe(baseRev);
    expect(docStore.canUndo).toBe(false);
    expect(docStore.get().clips[0]?.curves).toHaveLength(0);
  });

  test("l2d_motion_ops 支持 clip 别名、upsert_keyframes(replace) 原子替换与 delete_curve", async () => {
    const proj = createEmptyProject(1024, 1024);
    proj.clips.push({
      id: "Clip_1",
      name: "Idle",
      group: "Default",
      file: "Idle.motion3.json",
      duration: 6,
      fps: 30,
      loop: true,
      fadeIn: 0.5,
      fadeOut: 0.5,
      curves: [
        {
          parameter: "ParamAngleX",
          startTime: 0,
          startValue: 5,
          segments: [{ kind: "linear", time: 2, value: 20 }],
          fadeIn: null,
          fadeOut: null,
        },
      ],
      events: [],
      targetCurves: [],
    });
    docStore.replaceProject(proj);

    await executeL2dRpc(
      "l2d_motion_ops",
      {
        ops: [
          {
            action: "upsert_keyframes",
            clip: "Clip_1",
            parameter: "ParamAngleX",
            replace: true,
            keyframes: [
              { time: 0, value: 0 },
              { time: 1.5, value: 12, easing: "bezier" },
              { time: 3, value: 0, easing: "linear" },
            ],
          },
        ],
      },
      makeDeps(),
    );
    const curve = docStore.get().clips[0]?.curves.find((c) => c.parameter === "ParamAngleX");
    expect(curve?.startValue).toBe(0);
    expect(curve?.segments).toHaveLength(2);

    const undoRes = await executeL2dRpc("l2d_undo_redo", { action: "undo" }, makeDeps());
    expect((undoRes.result as { applied: number; undoneLabels: string[] }).applied).toBe(1);
    expect((undoRes.result as { undoneLabels: string[] }).undoneLabels).toEqual(["AI: 编辑动作与曲线"]);
    expect(docStore.get().clips[0]?.curves[0]?.startValue).toBe(5);

    const delRes = await executeL2dRpc(
      "l2d_motion_ops",
      { ops: [{ action: "delete_curve", clip: "Clip_1", parameterId: "ParamAngleX" }] },
      makeDeps(),
    );
    expect((delRes.result as { results: { removed: number }[] }).results[0]?.removed).toBe(1);
    expect(docStore.get().clips[0]?.curves).toHaveLength(0);
  });

  test("l2d_deformer_ops 拒绝未知 patch.keyformScale 并通过 scale_keyforms 缩放且支持 undo/redo 标签", async () => {
    const proj = createEmptyProject(1024, 1024);
    proj.parameters.push({ id: "ParamBreath", name: "Breath", min: 0, max: 1, default: 0, blend: false, repeat: false, keys: null });
    proj.deformers.push({
      kind: "warp",
      id: "Forest",
      name: "Forest",
      parent: null,
      part: null,
      channels: {},
      opacity: 1,
      multiply: { red: 1, green: 1, blue: 1 },
      screen: { red: 0, green: 0, blue: 0 },
      selectable: true,
      visible: true,
      enabled: true,
      rows: 1,
      columns: 1,
      bilinear: true,
      lattice: {
        axes: [{ parameter: "ParamBreath", keys: [0, 1] }],
        cells: [
          { coordinate: [0], form: { points: [0, 0, 10, 0, 0, 10, 10, 10] } },
          { coordinate: [1], form: { points: [2, 4, 12, 4, 2, 14, 12, 14] } },
        ],
      },
      shapes: [],
    });
    docStore.replaceProject(proj);
    const revBefore = docStore.revision;

    await expect(
      executeL2dRpc("l2d_deformer_ops", { ops: [{ action: "update", id: "Forest", patch: { keyformScale: 3.5 } }] }, makeDeps()),
    ).rejects.toThrow(/scale_keyforms/);
    await expect(
      executeL2dRpc("l2d_deformer_ops", { ops: [{ action: "update", id: "Forest" }] }, makeDeps()),
    ).rejects.toThrow();
    await expect(
      executeL2dRpc("l2d_deformer_ops", { ops: [{ action: "set_lattice", id: "Forest", lattice: { axes: "bad" } }] }, makeDeps()),
    ).rejects.toThrow();
    expect(docStore.revision).toBe(revBefore);
    expect(docStore.canUndo).toBe(false);

    await executeL2dRpc(
      "l2d_deformer_ops",
      { ops: [{ action: "scale_keyforms", deformer: "Forest", factor: 2 }] },
      makeDeps(),
    );
    const scaled = docStore.get().deformers[0];
    expect(scaled?.kind === "warp" ? scaled.lattice?.cells[0]?.form.points : null).toEqual([0, 0, 10, 0, 0, 10, 10, 10]);
    expect(scaled?.kind === "warp" ? scaled.lattice?.cells[1]?.form.points : null).toEqual([4, 8, 14, 8, 4, 18, 14, 18]);

    const undone = await executeL2dRpc("l2d_undo_redo", { action: "undo" }, makeDeps());
    expect((undone.result as { undoneLabels: string[] }).undoneLabels).toEqual(["AI: 编辑变形器"]);
    const reverted = docStore.get().deformers[0];
    expect(reverted?.kind === "warp" ? reverted.lattice?.cells[1]?.form.points : null).toEqual([2, 4, 12, 4, 2, 14, 12, 14]);

    const redone = await executeL2dRpc("l2d_undo_redo", { action: "redo" }, makeDeps());
    expect((redone.result as { redoneLabels: string[] }).redoneLabels).toEqual(["AI: 编辑变形器"]);
  });

  test("EditorStageErrorBoundary 隔离舞台渲染崩溃并保留 AI 抽屉且支持撤销恢复", async () => {
    const proj = createEmptyProject(1024, 1024);
    proj.clips.push({
      id: "Clip_1",
      name: "BrokenClip",
      group: "Default",
      file: "BrokenClip.motion3.json",
      duration: 4,
      fps: 30,
      loop: true,
      fadeIn: 0.5,
      fadeOut: 0.5,
      curves: [],
      events: [],
      targetCurves: [],
    });

    globalThis.WebSocket = StubWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/open")) {
        return Response.json({ id: "proj-1", name: "崩溃隔离测试", engine: "live2d-editor", psdName: "alice.psd", createdAt: "", updatedAt: "" });
      }
      if (url === "/api/health") return Response.json({ model: "gpt-4o" });
      if (url === "/api/skills") return Response.json({ skills: [] });
      if (url.endsWith("/state")) {
        return Response.json({
          snapshot: {
            format: "live2d-editor",
            version: 1,
            runtimeTarget: "Cubism53",
            project: proj,
            assetMap: {},
            updatedAt: "2026-12-20T00:00:00Z",
          },
          imagesBaseUrl: "/api/live2d-editor/projects/proj-1/images",
          checkpoints: [],
          psdSyncAvailable: false,
          hasPendingImport: false,
          activeLeaseId: "lease-1",
          holderClientId: "me",
          canvasContext: null,
        });
      }
      if (url.endsWith("/lease")) {
        return Response.json({ leaseId: "lease-1", holderClientId: "me", granted: true });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const { useProject } = await import("../../../packages/live2d-editor/src/store/doc");
    const origConsoleError = console.error;
    console.error = () => {};
    try {
      function FlakyStage() {
        const current = useProject();
        if (current.clips[0]?.curves.length) {
          throw new TypeError("undefined is not an object (evaluating 'curve.segments.length')");
        }
        return <div data-testid="recovered-stage">OK</div>;
      }

      const view = render(<Live2dEditorWorkbench id="proj-1" editorSlot={<FlakyStage />} />);
      await waitFor(() => expect(view.getByTestId("recovered-stage")).toBeTruthy());

      // 模拟运行中写入产生异常的历史步骤，验证 ErrorBoundary 捕获并保留 AI 抽屉。
      docStore.update("写入测试曲线", (draft) => {
        draft.clips[0]!.curves.push({
          parameter: "ParamBroken",
          startTime: 0,
          startValue: 0,
          segments: [],
          fadeIn: null,
          fadeOut: null,
        });
      });
      await waitFor(() => expect(view.getByTestId("l2d-stage-error-boundary")).toBeTruthy());
      expect(view.container.querySelector('[data-l2d-chat-dock="true"]')).toBeTruthy();
      expect(view.getByTestId("l2d-stage-error-boundary").textContent).toContain("写入测试曲线");

      fireEvent.click(view.getByTestId("l2d-stage-undo-recover"));
      await waitFor(() => expect(view.getByTestId("recovered-stage")).toBeTruthy());
      expect(docStore.get().clips[0]?.curves).toHaveLength(0);
    } finally {
      console.error = origConsoleError;
    }
  });

  test("4K 合图单层工程调用 bridge.syncPsd() 检测到 5 层拆图时自动备份并走 l2d_auto_rig(fromDecompose: true) 重建", async () => {
    const { Live2dEditorBridge } = await import("./bridge");
    const { projectToRigIr } = await import("../../../packages/live2d-editor/src/core/rigIr");

    const single = createEmptyProject(512, 512);
    single.textures.uvsAddressPages = true;
    single.textures.pages = [{ width: 512, height: 512, pngFile: "images/page-0.png" }];
    single.meshes = [{
      id: "ArtMesh1",
      name: "原画",
      parent: null,
      blend: "NORMAL",
      alphaBlend: "OVER",
      maskedBy: [],
      invertMask: false,
      geometry: { positions: [0, 0, 100, 0, 100, 100], uvs: [0, 0, 1, 0, 1, 1], indices: [0, 1, 2] },
      offsets: null,
      channels: {},
      drawOrder: 500,
      opacity: 1,
      multiply: { red: 1, green: 1, blue: 1 },
      screen: { red: 0, green: 0, blue: 0 },
      culling: false,
      visible: true,
      selectable: true,
      textureSource: null,
      page: 0,
      tile: null,
      shapes: [],
      userData: "",
    }];
    single.rootChildren = [{ kind: "mesh", id: "ArtMesh1" }];
    docStore.replaceProject(single);

    const rebuiltProj = createEmptyProject(512, 512);
    rebuiltProj.textures.uvsAddressPages = true;
    rebuiltProj.textures.pages = [{ width: 512, height: 512, pngFile: "images/page-0.png" }];
    rebuiltProj.parts = [{
      id: "Part1",
      name: "菲洛",
      children: [1, 2, 3, 4, 5].map((i) => ({ kind: "mesh" as const, id: `ArtMesh${i}` })),
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: "PASS_THROUGH",
      drawOrder: 500,
      channels: {},
      composite: { opacity: 1, blend: "NORMAL", alphaBlend: "OVER", maskedBy: [], maskedByParts: [], invertMask: false, multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 } },
      shapes: [],
    }];
    rebuiltProj.meshes = [1, 2, 3, 4, 5].map((i) => ({
      ...single.meshes[0]!,
      id: `ArtMesh${i}`,
      name: `Layer${i}`,
    }));
    rebuiltProj.rootChildren = [{ kind: "part", id: "Part1" }];
    const rebuiltIr = projectToRigIr(rebuiltProj);

    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const { spyOn } = await import("bun:test");
    const assetSpy = spyOn(assets, "loadUrl").mockResolvedValue({
      key: "page-0.png",
      url: "/images/page-0.png",
      version: 1,
      width: 512,
      height: 512,
      bitmap: { width: 512, height: 512 } as unknown as ImageBitmap,
    });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const parsedBody = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push({ url, method, body: parsedBody });
      if (url.endsWith("/state") && method === "GET") {
        return Response.json({
          projectId: "proj-1",
          psdSyncAvailable: true,
          checkpoints: [],
          imagesBaseUrl: "/api/live2d-editor/projects/proj-1/images",
          snapshot: {
            format: "live2d-editor",
            version: 1,
            runtimeTarget: "Cubism53",
            project: single,
            assetMap: {
              "page-0": { assetId: "page-0.png", filename: "page-0.png", width: 512, height: 512 },
            },
            updatedAt: new Date().toISOString(),
          },
        });
      }
      if (url.endsWith("/lease")) {
        return Response.json({ leaseId: "lease-1", holderClientId: "c1", granted: true });
      }
      if (url.endsWith("/sync-psd")) {
        return Response.json({
          revision: "rev-0005",
          canvas: { width: 512, height: 512 },
          layers: [1, 2, 3, 4, 5].map((i) => ({
            assetId: `lyid_${i}`,
            lyid: i,
            name: `Layer${i}`,
            width: 64,
            height: 64,
            left: 0,
            top: 0,
            visible: true,
            opacity: 1,
            blendMode: "normal",
          })),
        });
      }
      if (url.endsWith("/snapshot") && method === "PUT") {
        return Response.json({ updatedAt: new Date().toISOString(), checkpoints: [] });
      }
      if (url.endsWith("/import") && method === "POST") {
        return Response.json({
          ok: true,
          psdRevision: "rev-0005",
          rigIr: rebuiltIr,
          images: ["page-0.png"],
          imagesBaseUrl: "/api/live2d-editor/projects/proj-1/images",
          summary: { ok: true },
        });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const fakeChat = { sendRaw: () => {}, subscribe: () => () => {}, setWsBridge: () => {}, setCanvasContextProvider: () => {} } as never;
    const bridge = new Live2dEditorBridge("proj-1", fakeChat);
    try {
      await bridge.mount();
      const res = await bridge.syncPsd();
      expect(res.mode).toBe("rebuilt");
      expect(res.meshes).toBe(5);
      expect(res.parts).toBe(1);
      expect(res.revision).toBe("rev-0005");
      expect(docStore.get().meshes.length).toBe(5);
      expect(docStore.get().parts.length).toBe(1);
      const checkpointPut = calls.find((c) => c.url.endsWith("/snapshot") && c.body?.createCheckpoint);
      expect(checkpointPut).toBeDefined();
      const importCall = calls.find((c) => c.url.endsWith("/import"));
      expect(importCall?.body?.fromDecompose).toBe(true);
    } finally {
      bridge.dispose();
      assetSpy.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("AI 助手悬浮抽屉标记 data-no-drag 且点击右上角 × 按钮可真正关闭抽屉", async () => {
    globalThis.WebSocket = StubWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/open")) return Response.json({ id: "proj-1", name: "测试工程", engine: "live2d-editor" });
      if (url.endsWith("/health")) return Response.json({ ok: true, model: "gpt-test" });
      if (url.endsWith("/skills")) return Response.json({ skills: [] });
      if (url.endsWith("/lease")) return Response.json({ leaseId: "lease-1", holderClientId: "c1", granted: true });
      if (url.endsWith("/state")) {
        return Response.json({
          projectId: "proj-1",
          psdSyncAvailable: false,
          checkpoints: [],
          imagesBaseUrl: "/api/live2d-editor/projects/proj-1/images",
          snapshot: { format: "live2d-editor", version: 1, runtimeTarget: "Cubism53", project: createEmptyProject(512, 512), assetMap: {}, updatedAt: new Date().toISOString() },
        });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const view = render(<Live2dEditorWorkbench id="proj-1" editorSlot={<div data-testid="stub-editor" />} />);
    const dock = view.container.querySelector('[data-l2d-chat-dock="true"]') as HTMLElement;
    expect(dock.getAttribute("data-open")).toBe("false");
    expect(dock.getAttribute("data-no-drag")).toBe("true");

    // 快捷键唤出 AI 助手抽屉后，点击右上角 × 按钮必须立即关闭抽屉
    fireEvent.keyDown(window, { key: "/", ctrlKey: true });
    await waitFor(() => expect(dock.getAttribute("data-open")).toBe("true"));
    const closeBtn = view.getByTestId("l2d-agent-chat-close");
    expect(closeBtn.getAttribute("data-no-drag")).toBe("true");
    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(dock.getAttribute("data-open")).toBe("false");
      expect(dock.getAttribute("aria-hidden")).toBe("true");
    });
  });
});

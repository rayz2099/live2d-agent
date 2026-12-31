import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createRef, useCallback, useState } from "react";
import { decomposePipelineRoutes } from "../../../src/decompose/pipeline-routes";
import { decomposeRoutes } from "../../../src/decompose/routes";
import type { DecomposeService } from "../../../src/decompose/service";
import type { Logger } from "../../../src/log";
import { Live2dEditorBridge } from "../live2d-editor/bridge";
import { SpineEditorBridge } from "../spine-editor/bridge";
import { Chat, type ChatHandle } from "./chat";
import { ChatController } from "./chat-model";
import type { DecomposeStateView } from "./decompose-api";
import { useDecomposeController } from "./decompose-controller";
import { LayerPsWorkspace } from "./layer-ps-workspace";

const win = new Window({ url: "http://localhost/projects/sess-autorefresh" });
const globals = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  HTMLDialogElement: win.HTMLDialogElement,
  SVGElement: win.SVGElement,
  MutationObserver: win.MutationObserver,
  ResizeObserver: win.ResizeObserver,
  location: win.location,
  history: win.history,
  localStorage: win.localStorage,
  sessionStorage: win.sessionStorage,
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
};
const originals = new Map(
  Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
);
for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

const { render, fireEvent, cleanup, waitFor, act } = await import("@testing-library/react");
const originalFetch = globalThis.fetch;
const originalWs = globalThis.WebSocket;

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function makeState(revId: string, layers: DecomposeStateView["layers"]): DecomposeStateView {
  return {
    sessionId: "sess-autorefresh",
    engine: "live2d",
    initialized: true,
    canvas: { width: 1024, height: 1024 },
    revId,
    revisions:
      revId === "rev-0004"
        ? [
            { revId: "rev-0004", parentRevId: "rev-0003", createdAt: "2026-12-31T01:04:00Z", summary: "拆出眼部与头发" },
            { revId: "rev-0001", parentRevId: null, createdAt: "2026-12-31T01:00:00Z", summary: "init from PNG" },
          ]
        : [{ revId: "rev-0001", parentRevId: null, createdAt: "2026-12-31T01:00:00Z", summary: "init from PNG" }],
    layers,
    isFlatSingleLayer: layers.length <= 1,
    plan: null,
    batches: [],
    latestRsi: null,
    latestPreflight: null,
    latestPoseStress: null,
    accelerators: [],
    activeAccelJob: null,
    activePipelineJob: null,
  };
}

const REV1_STATE = makeState("rev-0001", [
  {
    lyid: 1,
    name: "原画底图",
    kind: "layer",
    hidden: false,
    opacity: 1,
    blendMode: "normal",
    clipping: false,
    left: 0,
    top: 0,
    width: 1024,
    height: 1024,
    variantRole: "base",
  },
]);

const REV4_STATE = makeState("rev-0004", [
  {
    lyid: 1,
    name: "原画底图",
    kind: "layer",
    hidden: false,
    opacity: 1,
    blendMode: "normal",
    clipping: false,
    left: 0,
    top: 0,
    width: 1024,
    height: 1024,
    variantRole: "base",
  },
  {
    lyid: 2,
    name: "前发",
    kind: "layer",
    hidden: false,
    opacity: 1,
    blendMode: "normal",
    clipping: false,
    left: 200,
    top: 80,
    width: 500,
    height: 360,
    variantRole: "base",
  },
  {
    lyid: 3,
    name: "脸部",
    kind: "layer",
    hidden: false,
    opacity: 1,
    blendMode: "normal",
    clipping: false,
    left: 260,
    top: 160,
    width: 380,
    height: 400,
    variantRole: "base",
  },
]);

/** 模拟工作台首帧以 editor 模式挂载、随后切到 decompose 模式的真实生命周期。 */
function AutoRefreshHarness() {
  const [stageMode, setStageMode] = useState<"editor" | "decompose">("editor");
  const chatRef = createRef<ChatHandle>();
  const ctrl = useDecomposeController("sess-autorefresh", { active: stageMode === "decompose" });
  const handleChanged = useCallback(() => {
    if (stageMode === "decompose") void ctrl.refresh();
  }, [stageMode, ctrl]);
  const handleBusy = useCallback(() => {}, []);

  return (
    <div>
      <button type="button" onClick={() => setStageMode("decompose")}>
        切到拆图
      </button>
      <div data-testid="rev-id">{ctrl.state?.revId ?? "none"}</div>
      <div data-testid="layer-count">{ctrl.state?.layers.length ?? 0}</div>
      <div data-testid="layer-names">{(ctrl.state?.layers ?? []).map((l) => l.name).join(",")}</div>
      <Chat id="sess-autorefresh" ref={chatRef} changed={handleChanged} busy={handleBusy} />
    </div>
  );
}

describe("拆图图层面板后台修订自动刷新回归测试", () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWs;
  });

  afterAll(() => {
    for (const [name, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  });

  test("首帧在 editor 挂载后切到 decompose：收到 tool_end / project_updated / psd_doc_changed 后自动从 rev-0001 刷新到 rev-0004", async () => {
    let serverState: DecomposeStateView = REV1_STATE;
    const decomposeFetchCaches: Array<RequestCache | undefined> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/skills") return Response.json({ skills: [] });
      if (path === "/api/sessions/sess-autorefresh/decompose") {
        decomposeFetchCaches.push(init?.cache);
        return Response.json(serverState, { headers: { "Cache-Control": "no-store" } });
      }
      if (path === "/api/sessions/sess-autorefresh/images") {
        return Response.json({ images: [] }, { headers: { "Cache-Control": "no-store" } });
      }
      return Response.json({});
    }) as unknown as typeof fetch;

    const view = render(<AutoRefreshHarness />);
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
    const ws = FakeSocket.instances[0]!;

    // 切到拆图视图，首轮加载应停留在 rev-0001（1 个图层），且请求禁用缓存。
    fireEvent.click(view.getByText("切到拆图"));
    await waitFor(() => expect(view.getByTestId("rev-id").textContent).toBe("rev-0001"));
    expect(view.getByTestId("layer-count").textContent).toBe("1");
    expect(decomposeFetchCaches.at(-1)).toBe("no-store");

    // 后端推进至 rev-0004 并通过 WS 推送 tool_end（模拟 AI 调用 decompose_apply_ops）。
    serverState = REV4_STATE;
    act(() => {
      ws.emit({
        type: "tool_end",
        id: "call-1",
        name: "decompose_apply_ops",
        isError: false,
        summary: "已推进至 rev-0004",
        images: [],
        ms: 120,
      });
    });

    await waitFor(() => expect(view.getByTestId("rev-id").textContent).toBe("rev-0004"));
    expect(view.getByTestId("layer-count").textContent).toBe("3");
    expect(view.getByTestId("layer-names").textContent).toBe("原画底图,前发,脸部");

    // 再次验证 project_updated 与 psd_doc_changed 均能驱动刷新。
    const rev5 = makeState("rev-0005", [
      ...REV4_STATE.layers,
      {
        lyid: 4,
        name: "后发",
        kind: "layer",
        hidden: false,
        opacity: 1,
        blendMode: "normal",
        clipping: false,
        left: 180,
        top: 60,
        width: 600,
        height: 700,
        variantRole: "base",
      },
    ]);
    serverState = rev5;
    act(() => {
      ws.emit({ type: "project_updated", reason: "mcp_tool", tool: "decompose_auto_pipeline", at: Date.now() });
    });
    await waitFor(() => expect(view.getByTestId("rev-id").textContent).toBe("rev-0005"));
    expect(view.getByTestId("layer-count").textContent).toBe("4");

    const rev6 = makeState("rev-0006", rev5.layers);
    serverState = rev6;
    act(() => {
      ws.emit({
        type: "psd_doc_changed",
        revId: "rev-0006",
        prevRevId: "rev-0005",
        summary: "refine",
        canvas: { width: 1024, height: 1024 },
        changedLyids: [],
        addedLyids: [],
        removedLyids: [],
        layers: [],
      });
    });
    await waitFor(() => expect(view.getByTestId("rev-id").textContent).toBe("rev-0006"));
  });

  test("Live2dEditorBridge 收到 psd_doc_changed 即使画布无匹配网格变更也必须通知 onPsdDocChangedHook", async () => {
    const chat = new ChatController(() => {}, () => {}, "live2d-editor");
    const bridge = new Live2dEditorBridge("sess-autorefresh", chat);
    const received: string[] = [];
    bridge.setOnPsdDocChanged((ev) => {
      received.push(ev.revId);
    });

    // 通过私有 handleWsMessage 模拟空 Live2D 画布（PNG 拆图阶段）收到后台 rev-0004 推送。
    const handled = (bridge as unknown as { handleWsMessage(msg: Record<string, unknown>): boolean }).handleWsMessage({
      type: "psd_doc_changed",
      revId: "rev-0004",
      prevRevId: "rev-0001",
      summary: "拆图完成",
      canvas: { width: 1024, height: 1024 },
      changedLyids: [],
      addedLyids: [],
      removedLyids: [],
      layers: [],
    });
    expect(handled).toBe(true);
    await waitFor(() => expect(received).toEqual(["rev-0004"]));
    bridge.dispose();
  });

  test("SpineEditorBridge 收到 psd_doc_changed 即使尚未水合也必须通知 onPsdDocChangedHook", async () => {
    const chat = new ChatController(() => {}, () => {}, "spine-editor");
    const bridge = new SpineEditorBridge("sess-autorefresh", chat);
    const received: string[] = [];
    bridge.setOnPsdDocChanged((ev) => {
      received.push(ev.revId);
    });

    const handled = (bridge as unknown as { handleWsMessage(msg: Record<string, unknown>): boolean }).handleWsMessage({
      type: "psd_doc_changed",
      revId: "rev-0004",
      prevRevId: "rev-0001",
      summary: "Spine 拆图完成",
      canvas: { width: 1024, height: 1024 },
      changedLyids: [],
      addedLyids: [],
      removedLyids: [],
      layers: [],
    });
    expect(handled).toBe(true);
    await waitFor(() => expect(received).toEqual(["rev-0004"]));
    bridge.dispose();
  });

  test("后端拆图与流水线状态查询接口必须返回 Cache-Control: no-store 防止 Electron 缓存旧 rev", async () => {
    const fakeSvc = {
      inspect: async () => REV4_STATE,
      getPipelineJob: () => ({
        jobId: "job-1",
        status: "done",
        phase: "done",
        tier: "standard",
        backend: "auto",
        elapsedSec: 1.2,
        cacheHits: [],
        notes: [],
      }),
    } as unknown as DecomposeService;

    const stubLog = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as unknown as Logger;
    const routes = decomposeRoutes({
      getService: async () => fakeSvc,
      getImageStore: async () => ({ listImages: async () => [] }) as never,
      onPublishToEngine: async () => undefined,
      log: stubLog,
    });
    const req = Object.assign(new Request("http://localhost/api/sessions/sess-autorefresh/decompose"), {
      params: { id: "sess-autorefresh" },
    }) as unknown as Bun.BunRequest;
    const inspectRes = await routes["/api/sessions/:id/decompose"].GET(req);
    expect(inspectRes.status).toBe(200);
    expect(inspectRes.headers.get("Cache-Control")).toBe("no-store");
    const inspectJson = (await inspectRes.json()) as DecomposeStateView;
    expect(inspectJson.revId).toBe("rev-0004");

    const pRoutes = decomposePipelineRoutes({
      getService: async () => fakeSvc,
      log: stubLog,
    });
    const jobReq = Object.assign(
      new Request("http://localhost/api/sessions/sess-autorefresh/decompose/pipeline/jobs/job-1"),
      { params: { id: "sess-autorefresh", jobId: "job-1" } },
    ) as unknown as Bun.BunRequest;
    const jobRes = await pRoutes["/api/sessions/:id/decompose/pipeline/jobs/:jobId"]!.GET!(jobReq);
    expect(jobRes.status).toBe(200);
    expect(jobRes.headers.get("Cache-Control")).toBe("no-store");
  });

  test("只读态与 AI 运行态切换历史修订立即切换图层且不被自动刷新弹回，切回最新后恢复自动跟随", async () => {
    let headRev = "rev-0004";
    const requestedUrls: string[] = [];
    const rev5Layers: DecomposeStateView["layers"] = [
      ...REV4_STATE.layers,
      {
        lyid: 4,
        name: "后发",
        kind: "layer",
        hidden: false,
        opacity: 1,
        blendMode: "normal",
        clipping: false,
        left: 150,
        top: 60,
        width: 600,
        height: 520,
        variantRole: "base",
      },
    ];
    const buildRevList = (head: string): DecomposeStateView["revisions"] => {
      const list: DecomposeStateView["revisions"] = [
        { revId: "rev-0001", parentRevId: null, createdAt: "2026-12-31T01:00:00Z", summary: "init from PNG" },
        { revId: "rev-0004", parentRevId: "rev-0001", createdAt: "2026-12-31T01:04:00Z", summary: "拆出眼部与头发" },
      ];
      if (head === "rev-0005") {
        list.push({ revId: "rev-0005", parentRevId: "rev-0004", createdAt: "2026-12-31T01:05:00Z", summary: "补全后发" });
      }
      return list;
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/images")) {
        return new Response(JSON.stringify({ images: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const u = new URL(url, "http://localhost");
      const reqRev = u.searchParams.get("rev");
      const targetRev = reqRev || headRev;
      const layers = targetRev === "rev-0001" ? REV1_STATE.layers : targetRev === "rev-0005" ? rev5Layers : REV4_STATE.layers;
      const body: DecomposeStateView = {
        ...REV4_STATE,
        revId: targetRev,
        headRevId: headRev,
        revisions: buildRevList(headRev),
        layers,
        isFlatSingleLayer: layers.length <= 1,
      };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    let refreshHandle: (() => Promise<void>) | null = null;
    function RevSwitchHarness({ locked }: { locked: boolean }) {
      const ctrl = useDecomposeController("sess-autorefresh", { active: true });
      refreshHandle = ctrl.refresh;
      return <LayerPsWorkspace ctrl={ctrl} agentLocked={locked} onBackToEditor={() => {}} onAttach={() => {}} />;
    }

    const view = render(<RevSwitchHarness locked={false} />);
    await waitFor(() => expect(view.getByText("前发")).toBeTruthy());
    const select = view.getByLabelText("切换修订版本") as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe("rev-0004");

    // 1) 在只读态切到历史修订 rev-0001：图层立即切换为 rev-0001 内容且无 POST checkout
    fireEvent.change(select, { target: { value: "rev-0001" } });
    await waitFor(() => {
      expect((view.getByLabelText("切换修订版本") as HTMLSelectElement).value).toBe("rev-0001");
      expect(view.queryByText("前发")).toBeNull();
      expect(view.getByText("原画底图")).toBeTruthy();
    });
    expect(requestedUrls.some((u) => u.includes("/checkout"))).toBe(false);
    expect(view.getByTestId("ps-back-to-head-rev")).toBeTruthy();

    // 2) 进入 AI 运行态且后台推进到 rev-0005 并触发自动刷新：必须保持停留在 rev-0001，同时下拉选项更新出 rev-0005
    view.rerender(<RevSwitchHarness locked={true} />);
    headRev = "rev-0005";
    await act(async () => {
      await refreshHandle?.();
    });
    await waitFor(() => {
      const sel = view.getByLabelText("切换修订版本") as HTMLSelectElement;
      expect(sel.disabled).toBe(false);
      expect(sel.value).toBe("rev-0001");
      expect(Array.from(sel.options).some((o) => o.value === "rev-0005")).toBe(true);
      expect(view.queryByText("后发")).toBeNull();
    });

    // 3) 用户切回最新修订 rev-0005：立即显示后发图层，并恢复自动跟随最新 HEAD
    fireEvent.change(view.getByLabelText("切换修订版本"), { target: { value: "rev-0005" } });
    await waitFor(() => {
      expect((view.getByLabelText("切换修订版本") as HTMLSelectElement).value).toBe("rev-0005");
      expect(view.getByText("后发")).toBeTruthy();
      expect(view.queryByTestId("ps-back-to-head-rev")).toBeNull();
    });
  });
});

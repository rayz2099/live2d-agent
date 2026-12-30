import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { RIG_STRATEGIES, type RigStrategyId } from "../../../src/rig-strategy/catalog";
import type { Attachment } from "./chat";
import { CreateDialog } from "./create-dialog";
import type { DecomposeStateView } from "./decompose-api";
import { useDecomposeController } from "./decompose-controller";
import { DecomposePanel } from "./decompose-panel";
import { RigStrategyBar } from "./rig-strategy-selector";

const win = new Window({ url: "http://localhost/projects/sess-strat" });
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

const { render, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;

function makeDecomposeState(engine: "live2d" | "spine" = "spine"): DecomposeStateView {
  return {
    sessionId: "sess-strat",
    engine,
    initialized: true,
    canvas: { width: 1024, height: 1024 },
    revId: "rev-0001",
    revisions: [{ revId: "rev-0001", parentRevId: null, createdAt: "2026-11-21T00:00:00Z", summary: "初始化" }],
    layers: [
      {
        lyid: 1,
        name: "head_base",
        kind: "layer",
        hidden: false,
        opacity: 1,
        blendMode: "normal",
        clipping: false,
        left: 200,
        top: 100,
        width: 300,
        height: 300,
        variantRole: "base",
      },
    ],
    isFlatSingleLayer: true,
    plan: null,
    batches: [],
    latestRsi: null,
    latestPreflight: null,
    latestPoseStress: null,
    accelerators: [],
  };
}

/** 轻量挂载拆图控制器与面板，用于验证策略栏切换与预检透传。 */
function StrategyDecomposeHarness({
  sessionId,
  initialStrategy,
  attach,
}: {
  sessionId: string;
  initialStrategy?: RigStrategyId;
  attach?(val: Attachment): void;
}) {
  const ctrl = useDecomposeController(sessionId, { rigStrategy: initialStrategy });
  return <DecomposePanel ctrl={ctrl} attach={attach} />;
}

beforeEach(() => {
  win.localStorage.clear();
  win.location.href = "http://localhost/projects/sess-strat";
});

afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 0));
  globalThis.fetch = originalFetch;
  globalThis.XMLHttpRequest = originalXhr;
});

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 0));
  for (const [name, desc] of originals) {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else Reflect.deleteProperty(globalThis, name);
  }
  await win.happyDOM.close();
});

describe("建模策略 UI 选择器与工作台联调", () => {
  test("CreateDialog 渲染 2×2 策略卡片、随模式给出默认推荐并在上传 FormData 携带 rigStrategy", () => {
    const sentRequests: Array<{ method: string; url: string; form: FormData }> = [];

    class MockXhr {
      upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      status = 201;
      responseText = "";
      private method = "";
      private url = "";
      open(method: string, url: string) {
        this.method = method;
        this.url = url;
      }
      send(body: FormData) {
        sentRequests.push({ method: this.method, url: this.url, form: body });
        this.status = 201;
        this.responseText = JSON.stringify({
          id: "20261121-120000-abcd",
          name: "测试角色",
          createdAt: "2026-11-21T12:00:00Z",
          psdName: "char.png",
          psdBytes: 100,
          engine: "live2d",
          rigStrategy: body.get("rigStrategy") ?? undefined,
          savedAt: null,
          lastExportAt: null,
          thumbnail: false,
        });
        this.onload?.();
      }
      abort() {}
    }
    globalThis.XMLHttpRequest = MockXhr as unknown as typeof XMLHttpRequest;

    const imgFile = new File(["png"], "char.png", { type: "image/png" });
    const openedMetas: Array<{ id: string; rigStrategy?: RigStrategyId }> = [];
    const view = render(
      <CreateDialog
        initial={imgFile}
        close={() => {}}
        opened={(meta) => openedMetas.push({ id: meta.id, rigStrategy: meta.rigStrategy })}
      />,
    );

    // 1. Live2D 默认推荐「正面 2.5D」，展示 4 个策略卡片与输入建议。
    const radios = view.getAllByRole("radio");
    expect(radios).toHaveLength(4);
    expect(view.getByRole("radio", { name: /正面 2.5D/ }).getAttribute("aria-checked")).toBe("true");
    expect(view.getByText(/建议输入：/)).toBeTruthy();

    // 2. 未手动覆盖前切换引擎模式，自动联动推荐策略。
    const engineSel = view.getByLabelText("建模引擎") as HTMLSelectElement;
    fireEvent.change(engineSel, { target: { value: "spine-editor" } });
    expect(view.getByRole("radio", { name: /3\/4 微侧/ }).getAttribute("aria-checked")).toBe("true");

    // 3. 切回 live2d-editor 后手动切换策略并提交，FormData 精确附带选中的 rigStrategy。
    fireEvent.change(engineSel, { target: { value: "live2d-editor" } });
    fireEvent.click(view.getByRole("radio", { name: /多朝向分片/ }));
    expect(view.getByRole("radio", { name: /多朝向分片/ }).getAttribute("aria-checked")).toBe("true");

    fireEvent.submit(view.container.querySelector("form")!);
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0]!.url).toBe("/api/sessions");
    expect(sentRequests[0]!.form.get("rigStrategy")).toBe("multi-view-turnaround");
    expect(openedMetas[0]?.rigStrategy).toBe("multi-view-turnaround");

    // 4. 重新打开建项弹窗，点选「自动/不固定」后清除策略字段，FormData 不再附带 rigStrategy。
    view.unmount();
    const view2 = render(<CreateDialog initial={imgFile} close={() => {}} opened={() => {}} />);
    fireEvent.click(view2.getByRole("button", { name: "自动/不固定" }));
    fireEvent.submit(view2.container.querySelector("form")!);
    expect(sentRequests).toHaveLength(2);
    expect(sentRequests[1]!.form.has("rigStrategy")).toBe(false);
  });

  test("RigStrategyBar 展示规则、提交 PATCH、显式呈现 409 冲突错误并触发引擎专属指令", async () => {
    const patchCalls: Array<{ path: string; body: unknown }> = [];
    const attached: Attachment[] = [];
    let currentStrategy = "front-25d" as RigStrategyId | undefined;
    const readStrategy = () => currentStrategy;
    let rejectWith409 = false;

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        if (path === "/api/sessions/sess-1/rig-strategy" && method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { rigStrategy: RigStrategyId | null };
          patchCalls.push({ path, body });
          if (rejectWith409) {
            return Response.json({ error: "AI 正在执行修改，请停止后再切换建模策略" }, { status: 409 });
          }
          currentStrategy = body.rigStrategy ?? undefined;
          return Response.json({
            id: "sess-1",
            name: "测试",
            createdAt: "2026-11-21T00:00:00Z",
            psdName: "a.psd",
            psdBytes: 100,
            engine: "spine",
            rigStrategy: currentStrategy,
            savedAt: null,
            lastExportAt: null,
            thumbnail: false,
          });
        }
        return Response.json({ error: "unexpected" }, { status: 404 });
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <RigStrategyBar
        sessionId="sess-1"
        engine="spine-editor"
        value={currentStrategy}
        onChanged={(next) => {
          currentStrategy = next;
          view.rerender(
            <RigStrategyBar
              sessionId="sess-1"
              engine="spine-editor"
              value={currentStrategy}
              onChanged={(n) => {
                currentStrategy = n;
              }}
              attach={(val) => attached.push(val)}
            />,
          );
        }}
        attach={(val) => attached.push(val)}
      />,
    );

    // 1. 展开策略约束可查看头耳、软布与视角边界规则。
    fireEvent.click(view.getByRole("button", { name: /查看头耳\/软布\/视角约束/ }));
    expect(view.getByText(RIG_STRATEGIES["front-25d"].headTopologyRule)).toBeTruthy();
    expect(view.getByText(RIG_STRATEGIES["front-25d"].viewBoundaryRule)).toBeTruthy();

    // 2. 一键生成引擎专属起步指令。
    fireEvent.click(view.getByRole("button", { name: "按此策略生成建模指令" }));
    expect(attached).toHaveLength(1);
    expect(attached[0]!.text).toBe(RIG_STRATEGIES["front-25d"].quickStarterPrompt["spine-editor"]);

    // 3. 切换策略触发 PATCH 成功更新。
    const select = view.getByLabelText("建模策略") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "three-quarter-sd" } });
    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0]!.body).toEqual({ rigStrategy: "three-quarter-sd" });
    await waitFor(() => expect(readStrategy()).toBe("three-quarter-sd"));

    // 4. AI 忙碌返回 409 时页面显式报错且不回退选中态。
    rejectWith409 = true;
    fireEvent.change(select, { target: { value: "hybrid-pose-swap" } });
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("AI 正在执行修改"));
    expect(readStrategy()).toBe("three-quarter-sd");
  });

  test("DecomposePanel 挂载策略栏并把切换后的策略透传给原画预检接口", async () => {
    const preflightBodies: unknown[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        if (path === "/api/sessions/sess-strat/decompose" && method === "GET") {
          return Response.json(makeDecomposeState("spine"));
        }
        if (path === "/api/sessions/sess-strat/images" && method === "GET") {
          return Response.json({ images: [] });
        }
        if (path === "/api/sessions/sess-strat/rig-strategy" && method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { rigStrategy: RigStrategyId | null };
          return Response.json({
            id: "sess-strat",
            name: "测试",
            createdAt: "2026-11-21T00:00:00Z",
            psdName: "a.png",
            psdBytes: 100,
            engine: "spine",
            rigStrategy: body.rigStrategy ?? undefined,
            savedAt: null,
            lastExportAt: null,
            thumbnail: false,
          });
        }
        if (path === "/api/sessions/sess-strat/decompose/preflight" && method === "POST") {
          preflightBodies.push(JSON.parse(String(init?.body ?? "{}")));
          return Response.json({
            preflight: {
              rigStrategy: "three-quarter-sd",
              score: 92,
              readiness: "ready",
              backdrop: { kind: "transparent", borderOpaquePct: 0 },
              margins: { top: 80, bottom: 80, left: 80, right: 80, minPct: 7.8 },
              symmetryScore: 0.44,
              limbSeparationScore: 0.85,
              outlineThicknessPx: 3,
              grainProfile: { grainStd: 5 },
              checks: [],
              recommendations: [],
            },
            state: makeDecomposeState("spine"),
          });
        }
        return Response.json({ error: `unexpected ${method} ${path}` }, { status: 404 });
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(<StrategyDecomposeHarness sessionId="sess-strat" initialStrategy="front-25d" />);
    await waitFor(() => expect(view.getByLabelText("建模策略")).toBeTruthy());

    fireEvent.change(view.getByLabelText("建模策略"), { target: { value: "three-quarter-sd" } });
    await waitFor(() => expect((view.getByLabelText("建模策略") as HTMLSelectElement).value).toBe("three-quarter-sd"));

    fireEvent.click(view.getByRole("button", { name: "原画预检" }));
    await waitFor(() => expect(preflightBodies).toHaveLength(1));
    expect(preflightBodies[0]).toEqual({ rigStrategy: "three-quarter-sd" });
  });
});

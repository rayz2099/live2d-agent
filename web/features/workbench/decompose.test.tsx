import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { CreateDialog } from "./create-dialog";
import {
  extractDecomposeError,
  polishSeam,
  type DecomposePoseStressSummary,
  type DecomposePreflightSummary,
  type DecomposeStateView,
} from "./decompose-api";
import { computeMaskStrokesBounds, useDecomposeController } from "./decompose-controller";
import { DecomposePanel } from "./decompose-panel";
import { DecomposeStage } from "./decompose-stage";

const win = new Window({ url: "http://localhost/projects/sess-1" });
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

const { render, fireEvent, cleanup, waitFor, within } = await import("@testing-library/react");
const originalFetch = globalThis.fetch;
const originalWs = globalThis.WebSocket;

class FakeSocket {
  static OPEN = 1;
  readyState = 1;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {}
  send() {}
  close() {
    this.readyState = 3;
  }
}

function makeInitializedState(overrides: Partial<DecomposeStateView> = {}): DecomposeStateView {
  return {
    sessionId: "sess-1",
    engine: "spine",
    initialized: true,
    canvas: { width: 1024, height: 1024 },
    revId: "rev-0002",
    revisions: [
      { revId: "rev-0002", parentRevId: "rev-0001", createdAt: "2026-11-19T08:01:00Z", summary: "剥离围巾" },
      { revId: "rev-0001", parentRevId: null, createdAt: "2026-11-19T08:00:00Z", summary: "初始化编辑态 PSD" },
    ],
    layers: [
      {
        lyid: 10,
        name: "头部",
        kind: "group",
        hidden: false,
        opacity: 1,
        blendMode: "pass through",
        clipping: false,
        children: [
          {
            lyid: 11,
            name: "脸部底图",
            kind: "layer",
            hidden: false,
            opacity: 1,
            blendMode: "normal",
            clipping: false,
            left: 200,
            top: 100,
            width: 400,
            height: 400,
            variantRole: "base",
          },
          {
            lyid: 12,
            name: "开心闭眼",
            kind: "layer",
            hidden: true,
            opacity: 1,
            blendMode: "normal",
            clipping: false,
            left: 260,
            top: 200,
            width: 180,
            height: 80,
            variantRole: "variant",
          },
        ],
      },
      {
        lyid: 13,
        name: "灯泡道具",
        kind: "layer",
        hidden: true,
        opacity: 1,
        blendMode: "normal",
        clipping: false,
        left: 620,
        top: 80,
        width: 120,
        height: 140,
        variantRole: "prop",
      },
    ],
    isFlatSingleLayer: false,
    plan: null,
    batches: [
      {
        batchId: "batch-1",
        kind: "peel",
        targetLyid: 11,
        name: "前发",
        prompt: "移除前发并补全额头",
        createdAt: "2026-11-19T08:02:00Z",
        candidates: [
          {
            index: 0,
            previewUrl: "/api/sessions/sess-1/decompose/batches/batch-1/cand-0-preview.png",
            metrics: { rmse: 1.12 },
          },
        ],
      },
    ],
    latestRsi: {
      revId: "rev-0002",
      passed: false,
      issues: ["边缘残留 18px 透明光晕"],
      metrics: {
        compositeRmse: 2.35,
        maxChannelDiff: 14,
        outsideMaskDriftPct: 0.08,
        alphaHaloPixels: 18,
        emptyLayerLyids: [],
        layerCount: 3,
        visibleLayerCount: 1,
      },
      artifacts: {
        compositeUrl: "/api/sessions/sess-1/decompose/rsi/rev-0002/composite.png",
        diffUrl: "/api/sessions/sess-1/decompose/rsi/rev-0002/diff.png",
        checkerUrl: "/api/sessions/sess-1/decompose/rsi/rev-0002/checker.png",
        contactUrl: "/api/sessions/sess-1/decompose/rsi/rev-0002/contact.png",
      },
    },
    accelerators: [],
    ...overrides,
  };
}

function DecomposeHarness({ sessionId, attach }: { sessionId: string; attach?: (v: { text?: string }) => void }) {
  const ctrl = useDecomposeController(sessionId, { active: true });
  return (
    <div>
      <DecomposePanel ctrl={ctrl} attach={attach} />
      <DecomposeStage ctrl={ctrl} />
    </div>
  );
}

beforeEach(() => {
  win.localStorage.clear();
  win.location.href = "http://localhost/projects/sess-1";
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});

afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 0));
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWs;
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const [name, desc] of originals) {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else Reflect.deleteProperty(globalThis, name);
  }
  await win.happyDOM.close();
});

describe("拆图工作台 UI 与共享契约", () => {
  test("严格错误提取与选区包围盒计算", () => {
    expect(extractDecomposeError(400, JSON.stringify({ error: "未配置加速器" }))).toBe("未配置加速器");
    expect(extractDecomposeError(502, "Bad Gateway")).toBe("Bad Gateway");
    expect(extractDecomposeError(500, "")).toContain("500");

    const rect = computeMaskStrokesBounds(
      [
        { mode: "add", shape: "rect", points: [100, 120, 200, 150] },
        { mode: "add", shape: "brush", points: [350, 200], radius: 30 },
      ],
      { width: 512, height: 512 },
    );
    expect(rect).toEqual({ x: 100, y: 120, width: 280, height: 150 });
  });

  test("单层提醒初始化、修订回滚、图层树算子、剥离/MCP/候选采纳与 RSI 视图切换", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let currentState = makeInitializedState({
      initialized: false,
      isFlatSingleLayer: true,
      revId: null,
      revisions: [],
      layers: [],
      batches: [],
      latestRsi: null,
    });

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method, path, body });

        if (path === "/api/sessions/sess-1/decompose" && method === "GET") {
          return Response.json(currentState);
        }
        if (path === "/api/sessions/sess-1/images" && method === "GET") {
          return Response.json({
            images: [{ id: "img-ref-1", filename: "motion-sheet.png", width: 1200, height: 900, url: "/api/sessions/sess-1/images/img-ref-1" }],
          });
        }
        if (path === "/api/sessions/sess-1/decompose/init" && method === "POST") {
          currentState = makeInitializedState();
          return Response.json(currentState);
        }
        if (path === "/api/sessions/sess-1/decompose/ops" && method === "POST") {
          return Response.json({ revId: "rev-0003", state: { ...currentState, revId: "rev-0003" } });
        }
        if (path === "/api/sessions/sess-1/decompose/checkout" && method === "POST") {
          const revId = (body as { revId: string }).revId;
          return Response.json({ revId, state: { ...currentState, revId } });
        }
        if (path === "/api/sessions/sess-1/decompose/peel" && method === "POST") {
          return Response.json({ batch: currentState.batches[0], state: currentState });
        }
        if (path === "/api/sessions/sess-1/decompose/apply" && method === "POST") {
          const applied = makeInitializedState({
            revId: "rev-0004",
            batches: [{ ...currentState.batches[0]!, appliedIndex: 0 }],
          });
          currentState = applied;
          return Response.json({ revId: "rev-0004", state: applied });
        }
        if (path === "/api/sessions/sess-1/decompose/verify" && method === "POST") {
          return Response.json({ rsi: currentState.latestRsi, state: currentState });
        }
        if (path === "/api/sessions/sess-1/decompose/publish" && method === "POST") {
          return Response.json({ ok: true, revId: currentState.revId, psdPath: "/tmp/out.psd", state: currentState });
        }
        return Response.json({ error: `unexpected ${method} ${path}` }, { status: 404 });
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(<DecomposeHarness sessionId="sess-1" />);

    // 1. 单层原画提醒与一键初始化编辑态 PSD。
    await waitFor(() => expect(view.getByText(/当前素材为单层原画，建议先完成拆图与补底再绑定/)).toBeTruthy());
    fireEvent.click(view.getAllByRole("button", { name: "初始化编辑态 PSD" })[0]!);
    await waitFor(() => expect(view.getByText("脸部底图")).toBeTruthy());

    // 2. 图层树展示 lyid、变体/道具徽标，并触发显隐、内联改名、连通域拆层、烘焙合组与删除。
    expect(view.getAllByText("#11").length).toBeGreaterThanOrEqual(2);
    expect(view.getByText("变体")).toBeTruthy();
    expect(view.getByText("道具")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "隐藏 脸部底图" }));
    await waitFor(() =>
      expect(calls.some((c) => c.path.endsWith("/decompose/ops") && (c.body as { ops: Array<{ op: string }> }).ops[0]?.op === "set_layer_props")).toBe(true),
    );
    fireEvent.click(view.getByRole("button", { name: "烘焙合组" }));
    await waitFor(() =>
      expect(calls.some((c) => c.path.endsWith("/decompose/ops") && (c.body as { ops: Array<{ op: string }> }).ops[0]?.op === "flatten_group")).toBe(true),
    );
    fireEvent.click(view.getAllByRole("button", { name: "连通域拆层" })[0]!);
    await waitFor(() =>
      expect(calls.some((c) => c.path.endsWith("/decompose/ops") && (c.body as { ops: Array<{ op: string }> }).ops[0]?.op === "split_connected")).toBe(true),
    );
    fireEvent.click(view.getAllByRole("button", { name: "改名" })[1]!);
    const renameInput = view.getByLabelText("重命名 #11");
    fireEvent.change(renameInput, { target: { value: "干净脸底" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await waitFor(() =>
      expect(calls.some((c) => c.path.endsWith("/decompose/ops") && (c.body as { ops: Array<{ op: string }> }).ops[0]?.op === "rename_node")).toBe(true),
    );

    // 3. 修订下拉切换与水平镜像/刷新 RSI/同步到绑定。
    fireEvent.change(view.getByLabelText("切换编辑态修订"), { target: { value: "rev-0001" } });
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/decompose/checkout"))).toBe(true));
    fireEvent.click(view.getByRole("button", { name: "水平镜像" }));
    await waitFor(() =>
      expect(calls.some((c) => c.path.endsWith("/decompose/ops") && (c.body as { ops: Array<{ op: string }> }).ops[0]?.op === "flip_canvas_horizontal")).toBe(true),
    );

    // 4. 剥离提交携带参考图；MCP 未配置时显式提示 config.yaml。
    fireEvent.change(view.getByLabelText("剥离部件名"), { target: { value: "围巾" } });
    fireEvent.change(view.getByLabelText("选择会话参考图"), { target: { value: "img-ref-1" } });
    fireEvent.change(view.getByLabelText("剥离提示词"), { target: { value: "移除围巾补全脖颈" } });
    fireEvent.click(view.getByRole("button", { name: "生成剥离候选" }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/decompose/peel"))).toBe(true));
    const peelCall = calls.find((c) => c.path.endsWith("/decompose/peel"))!;
    expect((peelCall.body as { referenceImageId?: string }).referenceImageId).toBe("img-ref-1");

    fireEvent.click(view.getByRole("tab", { name: "MCP 加速器" }));
    expect(view.getByText(/decompose\.accelerators/)).toBeTruthy();

    // 5. 采纳候选与 RSI 质量门禁信息展示。
    fireEvent.click(view.getByRole("button", { name: "采纳候选" }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/decompose/apply"))).toBe(true));
    expect(view.getByText("边缘残留 18px 透明光晕")).toBeTruthy();

    // 6. 中心画布切换到原图差分与单层检视。
    fireEvent.click(view.getByRole("button", { name: "原图差分" }));
    const diffImg = view.getByAltText("拆图预览 · 原图差分") as HTMLImageElement;
    expect(diffImg.getAttribute("src")).toContain("/rsi/rev-0002/diff.png");

    fireEvent.click(view.getByRole("button", { name: "单层检视" }));
    const layerImg = view.getByAltText("拆图预览 · 单层检视") as HTMLImageElement;
    expect(layerImg.getAttribute("src")).toContain("/decompose/layers/11.png?full=1");

    fireEvent.click(view.getByRole("button", { name: "同步到绑定" }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/decompose/publish"))).toBe(true));
  });

  test("接口异常显式展示错误横幅，不做静默降级", async () => {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = String(input);
        if (path.endsWith("/decompose")) {
          return Response.json({ error: "未配置图像编辑网关 API" }, { status: 500 });
        }
        return Response.json({ images: [] });
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(<DecomposeHarness sessionId="sess-err" />);
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("未配置图像编辑网关 API"));
  });

  test("CreateDialog 在 live2d-editor 与 spine-editor 模式下均接受 png/jpg/jpeg/webp 原画输入", () => {
    const imgFile = new File(["img"], "char.webp", { type: "image/webp" });
    const view = render(<CreateDialog initial={imgFile} close={() => {}} opened={() => {}} />);

    const l2dInput = view.getByLabelText("Live2D 交互编辑器工程文件") as HTMLInputElement;
    expect(l2dInput.accept).toContain(".png");
    expect(l2dInput.accept).toContain(".jpg");
    expect(l2dInput.accept).toContain(".jpeg");
    expect(l2dInput.accept).toContain(".webp");
    expect(view.getByRole("button", { name: "上传并导入" }).hasAttribute("disabled")).toBe(false);

    const engineSel = view.getByLabelText("建模引擎") as HTMLSelectElement;
    fireEvent.change(engineSel, { target: { value: "spine-editor" } });
    const spineInput = view.getByLabelText("PSD 或 PNG/JPG/WebP 图片（可选）") as HTMLInputElement;
    expect(spineInput.accept).toContain(".png");
    expect(spineInput.accept).toContain(".jpg");
    expect(spineInput.accept).toContain(".jpeg");
    expect(spineInput.accept).toContain(".webp");
    expect(view.getByText(/已选 1 个文件/)).toBeTruthy();
  });

  test("单层检视默认开启「组件 + 整体」叠加并支持切换，悬停图层树在画布实时显示虚线定位框", async () => {
    const state = makeInitializedState();
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = String(input);
        if (path === "/api/sessions/sess-1/decompose") return Response.json(state);
        if (path === "/api/sessions/sess-1/images") return Response.json({ images: [] });
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(<DecomposeHarness sessionId="sess-1" />);
    await waitFor(() => expect(view.getByText("灯泡道具")).toBeTruthy());

    // 1. 合成还原模式下悬停图层树任意行，中心画布实时出现虚线定位框与坐标浮标。
    const propRow = view.getByText("灯泡道具").closest("div[data-hidden]")!;
    fireEvent.mouseEnter(propRow);
    const hoverRect = view.getByTestId("decompose-hover-bbox").querySelector("rect")!;
    expect(hoverRect.getAttribute("x")).toBe("620");
    expect(hoverRect.getAttribute("y")).toBe("80");
    expect(hoverRect.getAttribute("width")).toBe("120");
    expect(hoverRect.getAttribute("height")).toBe("140");
    expect(hoverRect.getAttribute("stroke-dasharray")).toBe("6 4");
    expect(view.getByTestId("decompose-hover-badge").textContent).toContain("灯泡道具 · #13 · (620,80) 120×140");

    fireEvent.mouseLeave(propRow);
    expect(view.queryByTestId("decompose-hover-bbox")).toBeNull();

    // 2. 切换「单层检视」：默认「叠加整体」同时渲染暗化合成图、高亮单层、SVG 包围盒与坐标浮标。
    fireEvent.click(view.getByRole("button", { name: "单层检视" }));
    const overlayBtn = view.getByRole("button", { name: "叠加整体" });
    const soloBtn = view.getByRole("button", { name: "仅看单层" });
    expect(overlayBtn.getAttribute("aria-pressed")).toBe("true");
    expect(soloBtn.getAttribute("aria-pressed")).toBe("false");

    const wholeImg = view.getByTestId("decompose-layer-whole") as HTMLImageElement;
    expect(wholeImg.getAttribute("src")).toContain("/rsi/rev-0002/composite.png");
    expect(wholeImg.style.opacity).toBe("0.26");

    const layerImg = view.getByAltText("拆图预览 · 单层检视") as HTMLImageElement;
    expect(layerImg.getAttribute("src")).toContain("/decompose/layers/11.png?full=1");

    const selRect = view.getByTestId("decompose-layer-bbox").querySelector("rect")!;
    expect(selRect.getAttribute("x")).toBe("200");
    expect(selRect.getAttribute("y")).toBe("100");
    expect(selRect.getAttribute("width")).toBe("400");
    expect(selRect.getAttribute("height")).toBe("400");
    expect(view.getByTestId("decompose-layer-bbox-badge").textContent).toContain("脸部底图 · #11 · (200,100) 400×400");

    // 3. 一键切换「仅看单层」隐藏底图，再次切回「叠加整体」恢复底图。
    fireEvent.click(soloBtn);
    expect(soloBtn.getAttribute("aria-pressed")).toBe("true");
    expect(view.queryByTestId("decompose-layer-whole")).toBeNull();
    expect(view.getByAltText("拆图预览 · 单层检视")).toBeTruthy();

    fireEvent.click(overlayBtn);
    expect(overlayBtn.getAttribute("aria-pressed")).toBe("true");
    expect(view.getByTestId("decompose-layer-whole")).toBeTruthy();
  });

  test("原画预检、绿幕抠图去溢色横幅、姿态压测与 4 面板压测视图完整闭环", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const greenPreflight: DecomposePreflightSummary = {
      score: 74,
      readiness: "needs_prep",
      backdrop: { kind: "chroma_green", borderOpaquePct: 98.4 },
      margins: { top: 82, bottom: 76, left: 90, right: 88, minPct: 7.42 },
      symmetryScore: 0.91,
      limbSeparationScore: 0.84,
      outlineThicknessPx: 3.2,
      grainProfile: { grainStd: 6.8 },
      checks: [
        { id: "backdrop", label: "背景幕布", status: "warn", detail: "检测到纯绿幕背景，需抠图去溢色" },
        { id: "margins", label: "四周留白", status: "pass", detail: "最小留白 7.42%，满足安全边要求" },
      ],
      recommendations: ["执行一键绿幕抠图去溢色，避免边缘绿边污染拆图基线"],
    };
    const cleanPreflight: DecomposePreflightSummary = {
      ...greenPreflight,
      score: 94,
      readiness: "ready",
      backdrop: { kind: "transparent", borderOpaquePct: 0 },
      checks: [{ id: "backdrop", label: "背景幕布", status: "pass", detail: "透明底已就绪" }],
      recommendations: [],
    };
    const poseStressReport: DecomposePoseStressSummary = {
      revId: "rev-0003",
      passed: false,
      issues: ["肩部抬臂压测发现 22px 接缝撕裂"],
      metrics: {
        tearSlitPixels: 22,
        headGapPixels: 0,
        shoulderGapPixels: 18,
        hipGapPixels: 4,
        expressionsTested: 3,
      },
      artifactUrl: "/api/sessions/sess-1/decompose/rsi/rev-0003/pose-stress.png",
    };

    let currentState = makeInitializedState({
      latestPreflight: null,
      latestPoseStress: null,
    });

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method, path, body });

        if (path === "/api/sessions/sess-1/decompose" && method === "GET") {
          return Response.json(currentState);
        }
        if (path === "/api/sessions/sess-1/images" && method === "GET") {
          return Response.json({ images: [] });
        }
        if (path === "/api/sessions/sess-1/decompose/preflight" && method === "POST") {
          currentState = { ...currentState, latestPreflight: greenPreflight };
          return Response.json({ preflight: greenPreflight, state: currentState });
        }
        if (path === "/api/sessions/sess-1/decompose/chroma-key" && method === "POST") {
          currentState = {
            ...currentState,
            revId: "rev-0003",
            latestPreflight: cleanPreflight,
          };
          return Response.json({
            result: { keyRgb: [0, 255, 0], keyedPixels: 41200, despilledPixels: 1280, remainingHaloPixels: 0 },
            revId: "rev-0003",
            state: currentState,
          });
        }
        if (path === "/api/sessions/sess-1/decompose/stress-rsi" && method === "POST") {
          currentState = { ...currentState, latestPoseStress: poseStressReport };
          return Response.json({ stressRsi: poseStressReport, state: currentState });
        }
        if (path === "/api/sessions/sess-1/decompose/seam-polish" && method === "POST") {
          const polishedState = { ...currentState, revId: "rev-0004" };
          return Response.json({ revId: "rev-0004", state: polishedState });
        }
        return Response.json({ error: `unexpected ${method} ${path}` }, { status: 404 });
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(<DecomposeHarness sessionId="sess-1" />);
    await waitFor(() => expect(view.getByText("脸部底图")).toBeTruthy());

    // 1. 未运行姿态压测前切换到中心画布「姿态压测」视图，展示空态引导提示。
    const modeGroup = view.getByRole("group", { name: "拆图画布模式" });
    fireEvent.click(within(modeGroup).getByRole("button", { name: "姿态压测" }));
    expect(view.getByText(/当前修订尚未运行姿态压测/)).toBeTruthy();

    // 2. 点击顶部工具栏「原画预检」，展示预检卡片、绿幕背景横幅与一键「绿幕抠图去溢色」按钮。
    const toolbar = view.getByLabelText("编辑态修订工具栏");
    fireEvent.click(within(toolbar).getByRole("button", { name: "原画预检" }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/decompose/preflight"))).toBe(true));

    const preflightCard = view.getByLabelText("原画预检卡片");
    expect(within(preflightCard).getByText("需预处理")).toBeTruthy();
    expect(within(preflightCard).getByText("74/100")).toBeTruthy();
    expect(within(preflightCard).getByText("绿幕背景 (98%)")).toBeTruthy();
    expect(within(preflightCard).getByText(/检测到纯绿幕背景/)).toBeTruthy();
    expect(within(preflightCard).getByText(/执行一键绿幕抠图去溢色/)).toBeTruthy();

    const chromaBanner = view.getByRole("region", { name: "幕布背景抠图提示" });
    expect(chromaBanner.textContent).toContain("检测到绿幕背景");

    // 3. 点击「绿幕抠图去溢色」，触发 chroma-key 并收起幕布提示横幅。
    fireEvent.click(within(chromaBanner).getByRole("button", { name: "绿幕抠图去溢色" }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/decompose/chroma-key"))).toBe(true));
    await waitFor(() => expect(view.queryByRole("region", { name: "幕布背景抠图提示" })).toBeNull());
    expect(within(view.getByLabelText("原画预检卡片")).getByText("就绪")).toBeTruthy();

    // 4. 点击顶部工具栏「姿态压测」，渲染姿态压测卡片指标与问题，并在中心画布渲染 pose-stress.png。
    fireEvent.click(within(toolbar).getByRole("button", { name: "姿态压测" }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/decompose/stress-rsi"))).toBe(true));

    const stressCard = view.getByLabelText("姿态压测卡片");
    expect(within(stressCard).getByText("发现接缝风险")).toBeTruthy();
    expect(within(stressCard).getByText("22 px")).toBeTruthy();
    expect(within(stressCard).getByText("18 px")).toBeTruthy();
    expect(within(stressCard).getByText("3 项")).toBeTruthy();
    expect(within(stressCard).getByText("肩部抬臂压测发现 22px 接缝撕裂")).toBeTruthy();

    // 分别验证「姿态压测」舞台药丸与卡片「查看 4 面板压测图」均可渲染 pose-stress.png。
    const stageStressBtn = within(modeGroup).getByRole("button", { name: "姿态压测" });
    fireEvent.click(within(modeGroup).getByRole("button", { name: "合成还原" }));
    fireEvent.click(stageStressBtn);
    expect(stageStressBtn.getAttribute("aria-pressed")).toBe("true");
    const pillStressImg = view.getByAltText("拆图预览 · 姿态压测") as HTMLImageElement;
    expect(pillStressImg.getAttribute("src")).toBe("/api/sessions/sess-1/decompose/rsi/rev-0003/pose-stress.png");

    fireEvent.click(within(modeGroup).getByRole("button", { name: "合成还原" }));
    fireEvent.click(within(stressCard).getByRole("button", { name: "查看 4 面板压测图" }));
    const stressImg = view.getByAltText("拆图预览 · 姿态压测") as HTMLImageElement;
    expect(stressImg.getAttribute("src")).toBe("/api/sessions/sess-1/decompose/rsi/rev-0003/pose-stress.png");
    expect(view.queryByTestId("decompose-mask-svg")).toBeNull();

    // 5. 验证接缝润色 API 契约直通 POST /seam-polish。
    const polished = await polishSeam("sess-1", { targetLyid: 11, edge: "top", featherPx: 14 });
    expect(polished.revId).toBe("rev-0004");
    const polishCall = calls.find((c) => c.path.endsWith("/decompose/seam-polish"))!;
    expect(polishCall.body).toEqual({ targetLyid: 11, edge: "top", featherPx: 14 });
  });

  test("空白会话缺少源素材时在拆图面板与画布提供上传原画入口并走 multipart init", async () => {
    const emptyState: DecomposeStateView = {
      sessionId: "sess-empty",
      engine: "live2d",
      initialized: false,
      canvas: null,
      revId: null,
      revisions: [],
      layers: [],
      isFlatSingleLayer: false,
      hasSourceAsset: false,
      plan: null,
      batches: [],
      latestRsi: null,
      accelerators: [],
    };
    const initedState = makeInitializedState({ sessionId: "sess-empty", isFlatSingleLayer: true });
    let uploadedFileName: string | null = null;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (path === "/api/sessions/sess-empty/decompose" && method === "GET") return Response.json(emptyState);
        if (path === "/api/sessions/sess-empty/images" && method === "GET") return Response.json({ images: [] });
        if (path === "/api/sessions/sess-empty/decompose/init" && method === "POST") {
          expect(init?.body instanceof FormData).toBe(true);
          const f = (init!.body as FormData).get("file");
          expect(f instanceof File).toBe(true);
          uploadedFileName = (f as File).name;
          return Response.json({ ...initedState, hasSourceAsset: true });
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(<DecomposeHarness sessionId="sess-empty" />);
    await waitFor(() => expect(view.getByTestId("decompose-upload-source-btn")).toBeTruthy());
    expect(view.getByTestId("decompose-stage-upload-source-btn")).toBeTruthy();

    const fileInput = view.getByLabelText("上传拆图原画或 PSD 文件") as HTMLInputElement;
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "xiaoyue.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });
    await waitFor(() => expect(uploadedFileName).toBe("xiaoyue.png"));
    await waitFor(() => expect(view.getByText("脸部底图")).toBeTruthy());
  });

  test("DecomposeAcceleratorPane 展示实时健康、引擎分类、0-999 BBox 插入与异步任务进度/取消", async () => {
    const state = makeInitializedState({
      accelerators: ["local_decompose"],
      imageProvider: { api: "gemini-native", model: "gemini-2.5-flash-image-preview", source: "system-decompose" },
    });
    let submittedPayload: Record<string, unknown> | null = null;
    let cancelled = false;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (path === "/api/sessions/sess-1/decompose" && method === "GET") return Response.json(state);
        if (path === "/api/sessions/sess-1/images" && method === "GET") return Response.json({ images: [] });
        if (path === "/api/sessions/sess-1/decompose/accelerators/health") {
          return Response.json({
            accelerators: [
              {
                name: "local_decompose",
                url: "http://127.0.0.1:18420/mcp",
                toolName: "decompose_layers",
                reachable: true,
                status: "ok",
                latencyMs: 12,
                supportsAsync: true,
                defaultEngine: "ming-image",
                gpu: { available: true, name: "NVIDIA GeForce RTX 4090", memoryFreeMb: 22000, memoryTotalMb: 24564 },
                engines: [
                  {
                    id: "ming-image",
                    name: "Ming-Image 0.2",
                    category: "macro_layered",
                    description: "宏观分层",
                    available: true,
                    supportsPrompt: true,
                    supportsBbox: true,
                    resolutions: [512, 1024],
                    defaultResolution: 512,
                    maxLayers: 12,
                    presets: ["rigging_11layers"],
                  },
                  {
                    id: "custom-anatomy",
                    name: "Custom Anatomy",
                    category: "anatomy_slots",
                    description: "通用解剖分层",
                    available: true,
                    resolutions: [1024, 1280],
                    defaultResolution: 1280,
                  },
                ],
              },
            ],
          });
        }
        if (path === "/api/sessions/sess-1/decompose/accelerate/jobs" && method === "POST") {
          submittedPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return Response.json(
            {
              job: {
                jobId: "acc-test-1",
                sessionId: "sess-1",
                acceleratorName: "local_decompose",
                engine: "ming-image",
                status: "running",
                phase: "stage2",
                elapsedSec: 2.3,
                createdAt: new Date().toISOString(),
              },
            },
            { status: 202 },
          );
        }
        if (path === "/api/sessions/sess-1/decompose/accelerate/jobs/acc-test-1/cancel" && method === "POST") {
          cancelled = true;
          return Response.json({
            job: {
              jobId: "acc-test-1",
              sessionId: "sess-1",
              acceleratorName: "local_decompose",
              engine: "ming-image",
              status: "cancelled",
              phase: "cancelled",
              elapsedSec: 3.1,
              createdAt: new Date().toISOString(),
            },
          });
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(<DecomposeHarness sessionId="sess-1" />);
    await waitFor(() => expect(view.getByTestId("decompose-image-provider-badge")).toBeTruthy());
    expect(view.getByTestId("decompose-image-provider-badge").textContent).toContain("gemini-native");

    fireEvent.click(view.getByRole("tab", { name: "MCP 加速器" }));
    await waitFor(() => expect(view.getByText(/RTX 4090/)).toBeTruthy());
    expect(view.getByLabelText("选择拆图引擎").textContent).toContain("[宏观分层]");
    expect(view.getByLabelText("选择拆图引擎").textContent).toContain("[解剖槽位]");

    fireEvent.click(view.getByLabelText("仅提取遮罩"));
    fireEvent.click(view.getByTestId("run-accelerate-btn"));
    await waitFor(() => expect(submittedPayload).not.toBeNull());
    const sent = submittedPayload! as Record<string, unknown>;
    expect(sent.engine).toBe("ming-image");
    expect(sent.maskOnly).toBe(true);
    expect(sent.preserveSourcePixels).toBe(false);
    expect(sent.preserveSourceAlpha).toBe(true);
    expect(sent.autoOrderLayers).toBe(true);
    await waitFor(() => expect(view.getByTestId("accel-job-status")).toBeTruthy());
    expect(view.getByTestId("accel-job-status").textContent).toContain("Stage 2 扩散分层生成");
    expect(view.getByTestId("regenerate-layer-btn")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "取消拆图任务" }));
    await waitFor(() => expect(cancelled).toBe(true));
  });

  test("修图清理 Tab 支持污点扫描、勾选删岛、一键清微尘、边缘去晕与框选交 AI", async () => {
    const decomposeState = makeInitializedState({ sessionId: "sess-cleanup" });
    const calls: Array<{ path: string; body: unknown }> = [];
    const attachedTexts: string[] = [];

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
        calls.push({ path, body });
        if (path === "/api/sessions/sess-cleanup/decompose") return Response.json(decomposeState);
        if (path === "/api/sessions/sess-cleanup/images") return Response.json({ images: [] });
        if (path.endsWith("/cleanup/inspect") && method === "POST") {
          return Response.json({
            revId: decomposeState.revId,
            targetLyid: 11,
            layerName: "主体",
            canvas: { width: 512, height: 512 },
            layerBounds: { x: 0, y: 0, width: 512, height: 512 },
            mainComponent: { area: 50000, bbox: [50, 50, 200, 300] },
            totalIslands: 2,
            dustCount: 1,
            suspiciousCount: 1,
            secondaryPartCount: 0,
            edgeHaloPixels: 42,
            islands: [
              { id: 1, kind: "suspicious", area: 120, maxAlpha: 180, meanAlpha: 90, score: 85, bbox: [320, 80, 12, 10], bbox1000: [625, 156, 648, 176], distanceToMainPx: 70 },
              { id: 2, kind: "dust", area: 4, maxAlpha: 120, meanAlpha: 60, score: 2, bbox: [300, 60, 2, 2], bbox1000: [586, 117, 590, 121], distanceToMainPx: 50 },
            ],
            haloClusters: [],
            artifactFile: "inspect-11-rev-0002-12345678.png",
            previewUrl: "/api/sessions/sess-cleanup/decompose/cleanup/preview/inspect-11-rev-0002-12345678.png",
          });
        }
        if (path.endsWith("/cleanup/erase") && method === "POST") {
          return Response.json({
            changed: true,
            revId: "rev-0003",
            affectedPixels: 120,
            removedIslandIds: [1],
            remainingOpaquePixels: 49880,
            state: { ...decomposeState, revId: "rev-0003" },
          });
        }
        if (path.endsWith("/cleanup/defringe") && method === "POST") {
          return Response.json({
            changed: true,
            revId: "rev-0004",
            affectedPixels: 30,
            defringedPixels: 25,
            chokedPixels: 5,
            remainingOpaquePixels: 49875,
            state: { ...decomposeState, revId: "rev-0004" },
          });
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <DecomposeHarness sessionId="sess-cleanup" attach={(val) => attachedTexts.push(val.text ?? "")} />,
    );
    await waitFor(() => expect(view.getByRole("tab", { name: "修图清理" })).toBeTruthy());
    fireEvent.click(view.getByRole("tab", { name: "修图清理" }));
    fireEvent.click(view.getByTestId("cleanup-inspect-btn"));
    await waitFor(() => expect(view.getByText("42px")).toBeTruthy());

    // 勾选可疑孤岛并交 AI 精修
    const checkboxes = view.getByTestId("decompose-cleanup-pane").querySelectorAll('input[type="checkbox"]');
    expect(checkboxes.length).toBeGreaterThan(0);
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(view.getByTestId("cleanup-handoff-ai-btn"));
    expect(attachedTexts[0]).toContain("decompose_run_script");
    expect(attachedTexts[0]).toContain("#1");

    // 执行删除勾选孤岛
    fireEvent.click(view.getByTestId("cleanup-delete-islands-btn"));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/cleanup/erase"))).toBe(true));

    // 执行整层边缘去晕
    fireEvent.click(view.getByTestId("cleanup-defringe-btn"));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/cleanup/defringe"))).toBe(true));
  });
});

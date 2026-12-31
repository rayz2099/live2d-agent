import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://localhost/projects/sess-ps" });
const globals = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  SVGElement: win.SVGElement,
  MutationObserver: win.MutationObserver,
  ResizeObserver: win.ResizeObserver,
  localStorage: win.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
};
for (const [k, v] of Object.entries(globals)) {
  Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
}

const { render, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
const { LayerPsWorkspace } = await import("./layer-ps-workspace");
const { useDecomposeController, resolveRevisionHistoryTargets } = await import("./decompose-controller");
const { pointsToSvgPath, resolveExtractSelectionGeometry } = await import("./decompose-stage-helpers");
import type { DecomposeRevisionItem, DecomposeStateView } from "./decompose-api";

const origFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = origFetch;
  win.localStorage.clear();
});

function makeAscendingState(
  revId: string,
  revisions: DecomposeRevisionItem[],
  layers?: DecomposeStateView["layers"],
): DecomposeStateView {
  return {
    sessionId: "sess-ps",
    engine: "live2d",
    initialized: true,
    canvas: { width: 1000, height: 1000 },
    revId,
    headRevId: revId,
    revisions,
    layers: layers ?? [
      { lyid: 2, name: "主体", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 500, height: 800 },
      { lyid: 1, name: "前发", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 200, height: 200 },
      { lyid: 10, name: "头发组", kind: "group", hidden: false, opacity: 1, blendMode: "pass through", clipping: false, children: [] },
    ],
    isFlatSingleLayer: false,
    hasSourceAsset: true,
    plan: null,
    batches: [],
    latestRsi: null,
    latestPreflight: null,
    latestPoseStress: null,
    accelerators: [],
    imageProvider: null,
  };
}

function Harness() {
  const ctrl = useDecomposeController("sess-ps", { active: true });
  return <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />;
}

/** 为 SVG 注入固定画布几何框与指针捕获空实现，确保 happy-dom 中指针坐标换算确定。 */
function stubSvgRect(svg: SVGSVGElement) {
  svg.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 1000, height: 1000, right: 1000, bottom: 1000, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  svg.setPointerCapture = () => {};
  svg.releasePointerCapture = () => {};
}

describe("PS tools audit & Undo/Redo round-trip", () => {
  test("resolveRevisionHistoryTargets handles ascending backend revisions, branching DAG and redo stack", () => {
    const linear: DecomposeRevisionItem[] = [
      { revId: "rev-0001", parentRevId: null, createdAt: "t1", summary: "init" },
      { revId: "rev-0002", parentRevId: "rev-0001", createdAt: "t2", summary: "erase" },
      { revId: "rev-0003", parentRevId: "rev-0002", createdAt: "t3", summary: "restore" },
    ];
    // 位于最新 HEAD（升序数组末尾）：允许撤销至 rev-0002，禁止重做
    expect(resolveRevisionHistoryTargets(linear, "rev-0003", [])).toEqual({
      undoRevId: "rev-0002",
      redoRevId: null,
    });
    // 撤销一次后位于 rev-0002：可继续撤销至 rev-0001，也可重做回 rev-0003
    expect(resolveRevisionHistoryTargets(linear, "rev-0002", ["rev-0003"])).toEqual({
      undoRevId: "rev-0001",
      redoRevId: "rev-0003",
    });
    // 撤销至根修订 rev-0001：不可再撤销，可沿 redo 栈重做至 rev-0002
    expect(resolveRevisionHistoryTargets(linear, "rev-0001", ["rev-0003", "rev-0002"])).toEqual({
      undoRevId: null,
      redoRevId: "rev-0002",
    });

    // 分支历史：从 rev-0002 回退到 rev-0001 后做了新编辑 rev-0003(parent=rev-0001)
    const branched: DecomposeRevisionItem[] = [
      { revId: "rev-0001", parentRevId: null, createdAt: "t1", summary: "init" },
      { revId: "rev-0002", parentRevId: "rev-0001", createdAt: "t2", summary: "old branch" },
      { revId: "rev-0003", parentRevId: "rev-0001", createdAt: "t3", summary: "new branch" },
    ];
    // 位于 rev-0003 时必须撤销回 parentRevId(rev-0001)，绝不可误跳到兄弟分支 rev-0002
    expect(resolveRevisionHistoryTargets(branched, "rev-0003", [])).toEqual({
      undoRevId: "rev-0001",
      redoRevId: null,
    });
    // 刷新后 redoStack 为空时在 rev-0001 优先重做至最新子修订 rev-0003
    expect(resolveRevisionHistoryTargets(branched, "rev-0001", [])).toEqual({
      undoRevId: null,
      redoRevId: "rev-0003",
    });
  });

  test("pointsToSvgPath renders single-point brush dots & resolveExtractSelectionGeometry supports brush strokes", () => {
    expect(pointsToSvgPath([120, 240])).toBe("M 120 240 L 120.01 240");
    expect(pointsToSvgPath([10, 20, 30, 40])).toBe("M 10 20 L 30 40");

    const brushGeom = resolveExtractSelectionGeometry(
      [],
      [{ mode: "add", shape: "brush", points: [100, 100, 150, 140], radius: 20 }],
      { width: 1000, height: 1000 },
    );
    expect(brushGeom).toEqual({
      regionRect: { x: 80, y: 80, width: 90, height: 80 },
    });
  });

  test("end-to-end Eraser -> Undo -> Redo -> New Edit clears redo & supports button and hotkeys", async () => {
    let headRev = "rev-0002";
    const revisions: DecomposeRevisionItem[] = [
      { revId: "rev-0001", parentRevId: null, createdAt: "t1", summary: "init" },
      { revId: "rev-0002", parentRevId: "rev-0001", createdAt: "t2", summary: "initial edit" },
    ];
    const reqLog: Array<{ path: string; body: Record<string, unknown> | null }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://localhost");
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      reqLog.push({ path: url.pathname, body });

      if (url.pathname.endsWith("/images")) {
        return Response.json({ images: [] });
      }
      if (url.pathname.endsWith("/decompose")) {
        return Response.json(makeAscendingState(headRev, [...revisions]));
      }
      if (url.pathname.endsWith("/cleanup/erase")) {
        const nextId = `rev-000${revisions.length + 1}`;
        revisions.push({ revId: nextId, parentRevId: headRev, createdAt: `t${revisions.length + 1}`, summary: "erase" });
        headRev = nextId;
        return Response.json({
          changed: true,
          revId: nextId,
          affectedPixels: 128,
          state: makeAscendingState(headRev, [...revisions]),
        });
      }
      if (url.pathname.endsWith("/checkout")) {
        headRev = String(body?.revId ?? headRev);
        return Response.json({
          revId: headRev,
          state: makeAscendingState(headRev, [...revisions]),
        });
      }
      return Response.json({});
    }) as typeof fetch;

    const view = render(<Harness />);
    await waitFor(() => {
      expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("rev-0002");
    });

    // 切至编辑模式：此时位于升序历史末尾 rev-0002，撤销可用、重做禁用
    fireEvent.click(view.getByTestId("ps-mode-edit"));
    const undoBtn = view.getByLabelText("撤销修订") as HTMLButtonElement;
    const redoBtn = view.getByLabelText("重做修订") as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(false);
    expect(redoBtn.disabled).toBe(true);

    // 选中橡皮擦在画布拖拽：提交 cleanup/erase -> 推进至 rev-0003 并展示状态栏提示
    fireEvent.click(view.getByLabelText("橡皮擦 (E)"));
    const svg = view.getByTestId("decompose-mask-svg") as unknown as SVGSVGElement;
    stubSvgRect(svg);

    fireEvent.pointerDown(svg, { button: 0, pointerId: 1, clientX: 50, clientY: 50 });
    fireEvent.pointerMove(svg, { button: 0, pointerId: 1, clientX: 90, clientY: 80 });
    expect(view.getByTestId("decompose-draft-brush")).toBeTruthy();
    fireEvent.pointerUp(svg, { button: 0, pointerId: 1, clientX: 90, clientY: 80 });

    await waitFor(() => {
      expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("rev-0003");
    });
    expect(view.getByTestId("ps-stage-status-note").textContent).toContain("已擦除 128px");
    expect(reqLog.some((r) => r.path.endsWith("/cleanup/erase"))).toBe(true);

    // 点击撤销按钮 ↶：从 rev-0003 回退至 rev-0002，且重做按钮 ↷ 亮起
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("rev-0002");
    });
    expect(undoBtn.disabled).toBe(false);
    expect(redoBtn.disabled).toBe(false);

    // 按 Cmd/Ctrl+Shift+Z 重做：恢复至 rev-0003，重做按钮重新禁用
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("rev-0003");
    });
    expect(redoBtn.disabled).toBe(true);

    // 按 Cmd/Ctrl+Z 撤销回 rev-0002，再点击 ↷ 按钮重做回 rev-0003
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => {
      expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("rev-0002");
    });
    fireEvent.click(redoBtn);
    await waitFor(() => {
      expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("rev-0003");
    });
  });

  test("PS tools guard non-leaf layers, clear incomplete polygon blue line on tool switch, and support wand/restore/brush", async () => {
    const revisions: DecomposeRevisionItem[] = [
      { revId: "rev-0001", parentRevId: null, createdAt: "t1", summary: "init" },
    ];
    const reqLog: Array<{ path: string; body: Record<string, unknown> | null }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://localhost");
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      reqLog.push({ path: url.pathname, body });

      if (url.pathname.endsWith("/images")) return Response.json({ images: [] });
      if (url.pathname.endsWith("/decompose")) return Response.json(makeAscendingState("rev-0001", [...revisions]));
      if (url.pathname.endsWith("/cleanup/erase")) {
        return Response.json({ changed: true, revId: "rev-0001", affectedPixels: 64, state: makeAscendingState("rev-0001", [...revisions]) });
      }
      if (url.pathname.endsWith("/cleanup/restore")) {
        return Response.json({ changed: true, revId: "rev-0001", affectedPixels: 32, state: makeAscendingState("rev-0001", [...revisions]) });
      }
      if (url.pathname.endsWith("/batch-split")) {
        return Response.json({
          revId: "rev-0001",
          createdLayers: [{ lyid: 99, name: "画笔提取" }],
          remainderLyid: 2,
          inpaintedCount: 1,
          state: makeAscendingState("rev-0001", [...revisions]),
        });
      }
      return Response.json({});
    }) as typeof fetch;

    const view = render(<Harness />);
    await waitFor(() => {
      expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("rev-0001");
    });
    fireEvent.click(view.getByTestId("ps-mode-edit"));

    const svg = view.getByTestId("decompose-mask-svg") as unknown as SVGSVGElement;
    stubSvgRect(svg);

    // 1) 多边形套索点击 2 个点产生蓝色未闭合折线，切到橡皮擦时必须自动清理，绝不残留蓝色细线
    fireEvent.click(view.getByLabelText("多边形套索 (L)"));
    fireEvent.pointerDown(svg, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerDown(svg, { button: 0, pointerId: 1, clientX: 200, clientY: 150 });
    expect(view.getByTestId("decompose-polygon-overlay")).toBeTruthy();

    fireEvent.click(view.getByLabelText("橡皮擦 (E)"));
    expect(view.queryByTestId("decompose-polygon-overlay")).toBeNull();

    // 2) 悬停橡皮擦时显示实时笔刷半径圆环光标
    fireEvent.pointerMove(svg, { clientX: 120, clientY: 120 });
    expect(view.getByTestId("decompose-brush-cursor").getAttribute("r")).toBe("24");

    // 3) 选中分组层（非叶子层）使用橡皮擦：弹出可见错误提示，绝不静默降级为选区笔迹
    fireEvent.click(view.getByText("头发组"));
    fireEvent.pointerDown(svg, { button: 0, pointerId: 2, clientX: 120, clientY: 120 });
    expect(view.getByTestId("ps-stage-error").textContent).toContain("像素图层");
    expect(reqLog.some((r) => r.path.endsWith("/cleanup/erase"))).toBe(false);
    fireEvent.click(view.getByLabelText("关闭错误提示"));
    expect(view.queryByTestId("ps-stage-error")).toBeNull();

    // 4) 选回叶子层，验证魔棒与原画还原刷正确提交对应后端接口
    fireEvent.click(view.getByText("主体"));
    fireEvent.click(view.getByLabelText("魔棒 (W)"));
    fireEvent.pointerDown(svg, { button: 0, pointerId: 3, clientX: 160, clientY: 180 });
    await waitFor(() => {
      expect(reqLog.some((r) => r.path.endsWith("/cleanup/erase") && Boolean(r.body?.magicWand))).toBe(true);
    });

    fireEvent.click(view.getByLabelText("原画还原刷 (Y)"));
    fireEvent.pointerDown(svg, { button: 0, pointerId: 4, clientX: 160, clientY: 180 });
    fireEvent.pointerMove(svg, { button: 0, pointerId: 4, clientX: 200, clientY: 200 });
    fireEvent.pointerUp(svg, { button: 0, pointerId: 4, clientX: 200, clientY: 200 });
    await waitFor(() => {
      expect(reqLog.some((r) => r.path.endsWith("/cleanup/restore"))).toBe(true);
    });

    // 5) 画笔选区涂抹 -> 支持本地撤销/重做选区笔迹，且提取新层自动带上笔迹包围盒 regionRect
    fireEvent.click(view.getByLabelText("画笔选区 (B)"));
    fireEvent.pointerDown(svg, { button: 0, pointerId: 5, clientX: 300, clientY: 300 });
    fireEvent.pointerMove(svg, { button: 0, pointerId: 5, clientX: 360, clientY: 340 });
    fireEvent.pointerUp(svg, { button: 0, pointerId: 5, clientX: 360, clientY: 340 });
    expect(view.getByRole("toolbar", { name: "选区快捷操作" })).toBeTruthy();

    // 本地笔迹撤销与重做闭环
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(view.queryByRole("toolbar", { name: "选区快捷操作" })).toBeNull();
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(view.getByRole("toolbar", { name: "选区快捷操作" })).toBeTruthy();

    // 点击「提取新层(+补底)」必须携带计算后的 regionRect
    fireEvent.click(view.getByRole("button", { name: "提取新层(+补底)" }));
    fireEvent.change(view.getByLabelText("新图层名称"), { target: { value: "画笔提取" } });
    fireEvent.click(view.getByRole("button", { name: "确定" }));
    await waitFor(() => {
      const splitCall = reqLog.find((r) => r.path.endsWith("/batch-split"));
      expect(splitCall).toBeTruthy();
      const items = splitCall?.body?.items as Array<{ name: string; regionRect?: { width: number; height: number } }>;
      expect(items?.[0]?.name).toBe("画笔提取");
      expect((items?.[0]?.regionRect?.width ?? 0) > 0).toBe(true);
    });
  });
});

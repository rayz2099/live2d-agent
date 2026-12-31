import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://localhost/projects/sess-1" });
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
const { LayerToolRail } = await import("./layer-tool-rail");
const { LayerSelectionBar } = await import("./layer-selection-bar");
const { LayerPsWorkspace } = await import("./layer-ps-workspace");
const { DecomposeStage } = await import("./decompose-stage");
const { ModelPicker } = await import("../settings/model-picker");
const {
  LAYER_CHROME_STORAGE_KEY,
  PS_SHORTCUT_GROUPS,
  computeShowAllLayerOps,
  computeSoloLayerOps,
  formatPsKey,
  stepBrushRadius,
} = await import("./layer-ps-hotkeys");
const { collectVisibleRenderLayers, flattenLayersTopFirst } = await import("./decompose-stage-helpers");
import type { DecomposeController } from "./decompose-controller";
import { flattenDecomposeLayers } from "./decompose-controller";
import type { DecomposeStateView } from "./decompose-api";

afterEach(() => {
  cleanup();
  win.localStorage.clear();
});

function makeMockController(overrides?: Partial<DecomposeController>): {
  ctrl: DecomposeController;
  calls: {
    tool: string[];
    radius: number[];
    stageMode: string[];
    erased: number;
    smartInpaint: number;
    cleared: number;
    undoneStrokes: number;
    checkouts: string[];
    inspectedRevs: Array<string | null>;
    selected: Array<number | null>;
    ops: unknown[];
  };
} {
  const calls = {
    tool: [] as string[],
    radius: [] as number[],
    stageMode: [] as string[],
    erased: 0,
    smartInpaint: 0,
    cleared: 0,
    undoneStrokes: 0,
    checkouts: [] as string[],
    inspectedRevs: [] as Array<string | null>,
    selected: [] as Array<number | null>,
    ops: [] as unknown[],
  };
  const state: DecomposeStateView = {
    sessionId: "sess-1",
    engine: "live2d-editor",
    initialized: true,
    isFlatSingleLayer: false,
    hasSourceAsset: true,
    revId: "rev-0002",
    canvas: { width: 1000, height: 1000 },
    // psd-doc 节点按自底向上存储：[主体(2, 底层), 前发(1, 顶层)]
    layers: [
      { lyid: 2, name: "主体", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 500, height: 800 },
      { lyid: 1, name: "前发", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 200, height: 200 },
    ],
    revisions: [
      { revId: "rev-0002", summary: "edit", createdAt: "2026-12-27T00:00:00Z", parentRevId: "rev-0001" },
      { revId: "rev-0001", summary: "init", createdAt: "2026-12-27T00:00:00Z", parentRevId: null },
    ],
    batches: [],
    latestRsi: null,
    latestPreflight: null,
    latestPoseStress: null,
    accelerators: [],
    imageBackend: { provider: "openai", model: "mock", isOverride: false },
  } as unknown as DecomposeStateView;

  const ctrl: DecomposeController = {
    sessionId: "sess-1",
    engine: "live2d-editor",
    rigStrategy: undefined,
    state,
    viewedRevId: null,
    loading: false,
    busyAction: null,
    busy: false,
    error: null,
    statusNote: null,
    selectedLyid: 1,
    hoveredLyid: null,
    stageMode: "composite",
    maskTool: "rect",
    brushRadius: 24,
    maskStrokes: [{ mode: "add", shape: "rect", points: [10, 10, 80, 80] }],
    referenceImages: [],
    previewCandidate: null,
    acceleratorsHealth: [],
    healthLoading: false,
    activeAccelJob: null,
    latestCleanupInspect: null,
    clearError: () => {},
    clearStatus: () => {},
    setRigStrategy: () => {},
    setSelectedLyid: (id) => { calls.selected.push(id); },
    setHoveredLyid: () => {},
    setStageMode: (m) => { calls.stageMode.push(m); },
    setMaskTool: (t) => { calls.tool.push(t); },
    setBrushRadius: (r) => { calls.radius.push(r); },
    addMaskStroke: () => {},
    undoMaskStroke: () => { calls.undoneStrokes += 1; },
    clearMaskStrokes: () => { calls.cleared += 1; },
    setPreviewCandidate: () => {},
    refresh: async () => {},
    inspectRevision: async (revId) => { calls.inspectedRevs.push(revId); return state; },
    init: async () => state,
    applyOp: async (op) => { calls.ops.push(op); return state; },
    checkout: async (revId) => { calls.checkouts.push(revId); return state; },
    peel: async () => null,
    inpaint: async () => null,
    variant: async () => null,
    accelerate: async () => state,
    refreshAcceleratorsHealth: async () => [],
    startAccelerateJob: async () => null,
    cancelAccelerateJob: async () => null,
    reassignMask: async () => state,
    regenerateLayer: async () => state,
    applyBatch: async () => state,
    verifyRsi: async () => null,
    runPreflight: async () => null,
    extractChromaKey: async () => null,
    polishSeam: async () => state,
    runPoseStressRsi: async () => null,
    inspectArtifacts: async () => null,
    eraseRegion: async () => { calls.erased += 1; return null; },
    restoreSource: async () => null,
    defringeEdge: async () => null,
    healPatch: async () => null,
    smartInpaint: async () => { calls.smartInpaint += 1; return null; },
    batchSplit: async () => null,
    publish: async () => null,
    downloadPsd: () => {},
    ...overrides,
  };
  return { ctrl, calls };
}

describe("PS-style Layer UI & ModelPicker reasoning switcher", () => {
  test("LayerToolRail switches tools on click & PS hotkeys (incl. Y restore) and supports green backdrop", () => {
    let tool = "none" as Parameters<typeof LayerToolRail>[0]["tool"];
    let backdrop = "checker" as Parameters<typeof LayerToolRail>[0]["backdrop"];
    const view = render(
      <LayerToolRail
        tool={tool}
        brushRadius={24}
        backdrop={backdrop}
        onSelectTool={(t) => { tool = t; }}
        onChangeBrushRadius={() => {}}
        onChangeBackdrop={(b) => { backdrop = b; }}
      />,
    );
    fireEvent.click(view.getByLabelText("多边形套索 (L)"));
    expect(tool).toBe("polygon");
    fireEvent.keyDown(window, { key: "w" });
    expect(tool).toBe("wand");
    fireEvent.keyDown(window, { key: "y" });
    expect(tool).toBe("restore");
    fireEvent.click(view.getByLabelText("绿幕底检查羽尖漏底"));
    expect(backdrop).toBe("green");
  });

  test("LayerSelectionBar triggers built-in smart inpaint and extract-with-fill", () => {
    let inpaintMode = "";
    const extracted: Array<[string, boolean]> = [];
    const view = render(
      <LayerSelectionBar
        strokeCount={1}
        polygonCount={0}
        targetLayerName="左羽翼"
        busy={false}
        onSmartInpaint={(m) => { inpaintMode = m; }}
        onExtractLayer={(name, fill) => { extracted.push([name, fill]); }}
        onErase={() => {}}
        onRestore={() => {}}
        onDefringe={() => {}}
        onClear={() => {}}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: "智能补图" }));
    expect(inpaintMode).toBe("auto");
    fireEvent.click(view.getByRole("button", { name: "提取新层(+补底)" }));
    const input = view.getByLabelText("新图层名称");
    fireEvent.change(input, { target: { value: "主羽尖" } });
    fireEvent.click(view.getByRole("button", { name: "确定" }));
    expect(extracted).toEqual([["主羽尖", true]]);
  });

  test("LayerPsWorkspace collapses/restores all chrome with Tab, Shift+Tab, F7, F and individual buttons", () => {
    const { ctrl } = makeMockController();
    const view = render(
      <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />,
    );

    expect(view.getByTestId("ps-tool-rail")).toBeTruthy();
    expect(view.getByTestId("ps-layers-panel")).toBeTruthy();
    expect(view.getByTestId("ps-stage-topbar")).toBeTruthy();
    expect(view.getByTestId("ps-stage-statusbar")).toBeTruthy();

    // Tab 隐藏全部工具栏并显示边缘恢复入口
    fireEvent.keyDown(window, { key: "Tab" });
    expect(view.queryByTestId("ps-tool-rail")).toBeNull();
    expect(view.queryByTestId("ps-layers-panel")).toBeNull();
    expect(view.queryByTestId("ps-stage-topbar")).toBeNull();
    expect(view.queryByTestId("ps-stage-statusbar")).toBeNull();
    expect(view.getByTestId("ps-restore-tools")).toBeTruthy();
    expect(view.getByTestId("ps-restore-layers")).toBeTruthy();
    expect(view.getByTestId("ps-restore-topbar")).toBeTruthy();

    // 再次 Tab 恢复全部
    fireEvent.keyDown(window, { key: "Tab" });
    expect(view.getByTestId("ps-tool-rail")).toBeTruthy();
    expect(view.getByTestId("ps-layers-panel")).toBeTruthy();

    // Shift+Tab 仅隐藏右侧图层面板
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(view.getByTestId("ps-tool-rail")).toBeTruthy();
    expect(view.queryByTestId("ps-layers-panel")).toBeNull();

    // F7 恢复右侧图层面板
    fireEvent.keyDown(window, { key: "F7" });
    expect(view.getByTestId("ps-layers-panel")).toBeTruthy();

    // F 在标准 -> 工具+画布 -> 纯净画布 -> 标准之间循环
    fireEvent.keyDown(window, { key: "f" });
    expect(view.getByTestId("ps-tool-rail")).toBeTruthy();
    expect(view.queryByTestId("ps-layers-panel")).toBeNull();
    expect(view.queryByTestId("ps-stage-topbar")).toBeNull();

    fireEvent.keyDown(window, { key: "f" });
    expect(view.queryByTestId("ps-tool-rail")).toBeNull();

    fireEvent.keyDown(window, { key: "f" });
    expect(view.getByTestId("ps-tool-rail")).toBeTruthy();
    expect(view.getByTestId("ps-layers-panel")).toBeTruthy();
    expect(view.getByTestId("ps-stage-topbar")).toBeTruthy();
    expect(view.getByTestId("ps-stage-statusbar")).toBeTruthy();

    // 单栏按钮折叠与恢复并持久化到 localStorage
    fireEvent.click(view.getByLabelText("隐藏左侧工具栏"));
    expect(view.queryByTestId("ps-tool-rail")).toBeNull();
    expect(JSON.parse(win.localStorage.getItem(LAYER_CHROME_STORAGE_KEY) || "{}").showTools).toBe(false);
    fireEvent.click(view.getByTestId("ps-restore-tools"));
    expect(view.getByTestId("ps-tool-rail")).toBeTruthy();
  });

  test("LayerPsWorkspace aligns PS hotkeys (Space pan, [/], Ctrl+D, Delete, Shift+BS, Ctrl+Z, Alt+[, ?) and respects editable/chat focus", async () => {
    const { ctrl, calls } = makeMockController();
    const view = render(
      <div>
        <div data-l2d-chat-dock="true">
          <input aria-label="聊天输入" />
        </div>
        <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />
      </div>,
    );

    // 切至编辑模式后验证 PS 编辑快捷键
    fireEvent.click(view.getByTestId("ps-mode-edit"));

    // 聚焦输入框或对话抽屉时不抢键
    const chatInput = view.getByLabelText("聊天输入");
    fireEvent.keyDown(chatInput, { key: "Tab" });
    fireEvent.keyDown(chatInput, { key: "y" });
    expect(view.getByTestId("ps-tool-rail")).toBeTruthy();
    expect(calls.tool).toEqual([]);

    // 笔刷 [ / ] 阶梯调整
    expect(stepBrushRadius(24, -1)).toBe(18);
    expect(stepBrushRadius(24, 1)).toBe(36);
    fireEvent.keyDown(window, { key: "[" });
    fireEvent.keyDown(window, { key: "]" });
    expect(calls.radius).toEqual([18, 36]);

    // Y 还原刷与 Space 临时抓手
    fireEvent.keyDown(window, { key: "y" });
    expect(calls.tool).toContain("restore");
    fireEvent.keyDown(window, { key: " ", code: "Space" });
    expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("空格抓手");
    fireEvent.keyUp(window, { key: " ", code: "Space" });

    // 选区操作与撤销
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(calls.cleared).toBe(1);
    fireEvent.keyDown(window, { key: "Backspace" });
    fireEvent.keyDown(window, { key: "Backspace", shiftKey: true });
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    fireEvent.keyDown(window, { key: "[", altKey: true });
    fireEvent.keyDown(window, { key: "]", ctrlKey: true });
    await waitFor(() => {
      expect(calls.erased).toBe(1);
      expect(calls.smartInpaint).toBe(1);
      expect(calls.undoneStrokes).toBe(1);
      expect(calls.selected).toEqual([2]);
      expect(calls.ops.length).toBe(0); // 已在最顶层 (pos 0, delta -1)
    });

    // Ctrl+J 在有选区时打开提取新层输入框；聚焦该输入框时全局快捷键不抢键，失焦后再测试速查卡片
    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    const nameInput = view.getByLabelText("新图层名称") as HTMLInputElement;
    expect(nameInput).toBeTruthy();
    fireEvent.keyDown(window, { key: "/", code: "Slash", shiftKey: true });
    expect(view.queryByTestId("ps-shortcuts-modal")).toBeNull();
    nameInput.blur();

    // Cmd/Ctrl+1 与浏览器标签页切换冲突，不拦截且不出现在速查表
    expect(fireEvent.keyDown(window, { key: "1", metaKey: true })).toBe(true);
    expect(PS_SHORTCUT_GROUPS.flatMap((g) => g.rows.flatMap((r) => r.keys))).not.toContain("Ctrl+1");

    // Shift+/ (即使 Playwright 派发 key: "/" code: "Slash" shiftKey: true) 打开速查卡片，Esc 关闭
    fireEvent.keyDown(window, { key: "/", code: "Slash", shiftKey: true });
    expect(view.getByTestId("ps-shortcuts-modal")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(view.queryByTestId("ps-shortcuts-modal")).toBeNull();
  });

  test("collectVisibleRenderLayers & DecomposeStage live composite reflect hidden/group opacity immediately", () => {
    const rendered = collectVisibleRenderLayers(
      [
        { lyid: 10, name: "底图", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 100, height: 100, blobUrl: "/api/sessions/sess-1/psd-doc/blobs/aaa.png" },
        { lyid: 11, name: "隐藏层", kind: "layer", hidden: true, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 50, height: 50 },
        {
          lyid: 20,
          name: "隐藏组",
          kind: "group",
          hidden: true,
          opacity: 1,
          blendMode: "pass through",
          clipping: false,
          children: [
            { lyid: 21, name: "组内层", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 20, height: 20 },
          ],
        },
        {
          lyid: 30,
          name: "半透组",
          kind: "group",
          hidden: false,
          opacity: 0.5,
          blendMode: "pass through",
          clipping: false,
          children: [
            { lyid: 31, name: "特效", kind: "layer", hidden: false, opacity: 0.8, blendMode: "multiply", clipping: false, left: 10, top: 20, width: 30, height: 40 },
          ],
        },
      ],
      "sess-1",
      "rev-0009",
    );
    expect(rendered.map((r) => r.lyid)).toEqual([10, 31]);
    expect(rendered[0]!.src).toBe("/api/sessions/sess-1/psd-doc/blobs/aaa.png");
    expect(rendered[1]!.opacity).toBeCloseTo(0.4, 5);
    expect(rendered[1]!.cssBlendMode).toBe("multiply");
    expect(rendered[1]!.src).toBe("/api/sessions/sess-1/decompose/layers/31.png?rev=rev-0009");

    const topFirst = flattenLayersTopFirst([
      { lyid: 2, name: "底层", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false },
      { lyid: 1, name: "顶层", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false },
    ]);
    expect(topFirst.map((f) => f.item.lyid)).toEqual([1, 2]);

    const { ctrl: visibleCtrl } = makeMockController();
    const view = render(<DecomposeStage ctrl={visibleCtrl} />);
    expect(view.getByTestId("decompose-live-composite")).toBeTruthy();
    expect(view.getByTestId("live-layer-1")).toBeTruthy();
    expect(view.getByTestId("live-layer-2")).toBeTruthy();

    const { ctrl: hiddenCtrl } = makeMockController({
      state: {
        ...visibleCtrl.state!,
        layers: [
          { lyid: 2, name: "主体", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 500, height: 800 },
          { lyid: 1, name: "前发", kind: "layer", hidden: true, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 200, height: 200 },
        ],
      },
    });
    view.rerender(<DecomposeStage ctrl={hiddenCtrl} />);
    expect(view.queryByTestId("live-layer-1")).toBeNull();
    expect(view.getByTestId("live-layer-2")).toBeTruthy();

    const { ctrl: allHiddenCtrl } = makeMockController({
      state: {
        ...visibleCtrl.state!,
        layers: [
          { lyid: 2, name: "主体", kind: "layer", hidden: true, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 500, height: 800 },
          { lyid: 1, name: "前发", kind: "layer", hidden: true, opacity: 1, blendMode: "normal", clipping: false, left: 0, top: 0, width: 200, height: 200 },
        ],
      },
    });
    view.rerender(<DecomposeStage ctrl={allHiddenCtrl} />);
    expect(view.getByTestId("decompose-live-composite").querySelectorAll("img").length).toBe(0);
  });

  test("formatPsKey, Solo/ShowAll helpers, visibility hotkeys, Alt+Click eye and \\ single-layer toggle", () => {
    expect(formatPsKey("Ctrl++", true)).toBe("⌘+");
    expect(formatPsKey("Ctrl+,", true)).toBe("⌘,");
    expect(formatPsKey("Alt+,", true)).toBe("⌥,");
    expect(formatPsKey("Ctrl+Shift+,", true)).toBe("⌘⇧,");

    const sampleFlat = flattenDecomposeLayers([
      { lyid: 1, name: "前发", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false },
      { lyid: 2, name: "主体", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false },
      { lyid: 3, name: "饰品", kind: "layer", hidden: true, opacity: 1, blendMode: "normal", clipping: false },
    ]);
    const soloOn = computeSoloLayerOps(sampleFlat, 1, null);
    expect(soloOn.soloed).toBe(true);
    expect(soloOn.ops).toEqual([{ op: "set_layer_props", lyid: 2, hidden: true }]);
    expect(soloOn.nextSnapshot).toEqual({ 1: false, 2: false, 3: true });

    const soloFlat = flattenDecomposeLayers([
      { lyid: 1, name: "前发", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", clipping: false },
      { lyid: 2, name: "主体", kind: "layer", hidden: true, opacity: 1, blendMode: "normal", clipping: false },
      { lyid: 3, name: "饰品", kind: "layer", hidden: true, opacity: 1, blendMode: "normal", clipping: false },
    ]);
    const soloOff = computeSoloLayerOps(soloFlat, 1, soloOn.nextSnapshot);
    expect(soloOff.soloed).toBe(false);
    expect(soloOff.nextSnapshot).toBeNull();
    expect(soloOff.ops).toEqual([{ op: "set_layer_props", lyid: 2, hidden: false }]);
    expect(computeShowAllLayerOps(soloFlat)).toEqual([
      { op: "set_layer_props", lyid: 2, hidden: false },
      { op: "set_layer_props", lyid: 3, hidden: false },
    ]);

    const { ctrl, calls } = makeMockController({
      state: {
        sessionId: "sess-1",
        engine: "live2d-editor",
        initialized: true,
        isFlatSingleLayer: false,
        hasSourceAsset: true,
        revId: "rev-0002",
        canvas: { width: 1000, height: 1000 },
        layers: [
          { lyid: 1, name: "前发", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", left: 0, top: 0, width: 200, height: 200 },
          { lyid: 2, name: "主体", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", left: 0, top: 0, width: 500, height: 800 },
          { lyid: 3, name: "羽翼", kind: "layer", hidden: true, opacity: 1, blendMode: "normal", left: 0, top: 0, width: 400, height: 400 },
        ],
        revisions: [],
        batches: [],
        latestRsi: null,
        latestPreflight: null,
        latestPoseStress: null,
        accelerators: [],
        imageBackend: { provider: "openai", model: "mock", isOverride: false },
      } as unknown as DecomposeStateView,
    });
    const view = render(
      <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />,
    );

    // 切至编辑模式后验证显隐/Solo/显示全部会写入后端修订
    fireEvent.click(view.getByTestId("ps-mode-edit"));

    fireEvent.keyDown(window, { key: ",", code: "Comma", ctrlKey: true });
    expect(calls.ops[0]).toEqual([{ op: "set_layer_props", lyid: 1, hidden: true }]);

    fireEvent.keyDown(window, { key: ",", code: "Comma", altKey: true });
    expect(calls.ops[1]).toEqual([{ op: "set_layer_props", lyid: 2, hidden: true }]);

    fireEvent.keyDown(window, { key: "<", code: "Comma", ctrlKey: true, shiftKey: true });
    expect(calls.ops[2]).toEqual([{ op: "set_layer_props", lyid: 3, hidden: false }]);

    fireEvent.click(view.getByLabelText("隐藏 前发"), { altKey: true });
    expect(calls.ops[3]).toEqual([{ op: "set_layer_props", lyid: 2, hidden: true }]);

    fireEvent.keyDown(window, { key: "\\", code: "Backslash" });
    expect(calls.stageMode).toEqual(["layer"]);
  });

  test("LayerPsWorkspace defaults to readonly mode with local preview visibility and zero backend mutations", () => {
    const { ctrl, calls } = makeMockController({
      maskTool: "eraser",
      state: {
        sessionId: "sess-1",
        engine: "live2d-editor",
        initialized: true,
        isFlatSingleLayer: false,
        hasSourceAsset: true,
        revId: "rev-0002",
        canvas: { width: 1000, height: 1000 },
        layers: [
          { lyid: 1, name: "前发", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", left: 0, top: 0, width: 200, height: 200 },
          { lyid: 2, name: "主体", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", left: 0, top: 0, width: 500, height: 800 },
          { lyid: 3, name: "羽翼", kind: "layer", hidden: true, opacity: 1, blendMode: "normal", left: 0, top: 0, width: 400, height: 400 },
        ],
        revisions: [
          { revId: "rev-0002", summary: "edit", createdAt: "2026-12-27T00:00:00Z", parentRevId: "rev-0001" },
          { revId: "rev-0001", summary: "init", createdAt: "2026-12-27T00:00:00Z", parentRevId: null },
        ],
        batches: [],
        latestRsi: null,
        latestPreflight: null,
        latestPoseStress: null,
        accelerators: [],
        imageBackend: { provider: "openai", model: "mock", isOverride: false },
      } as unknown as DecomposeStateView,
    });
    const view = render(
      <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />,
    );

    // 默认处于只读模式
    expect(view.getByTestId("ps-mode-readonly").getAttribute("aria-pressed")).toBe("true");
    expect(view.getByTestId("ps-mode-edit").getAttribute("aria-pressed")).toBe("false");
    expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("只读预览");

    // 写控件与编辑工具锁定，浏览/抓手/导出保持可用
    expect((view.getByLabelText("原画还原刷 (Y)") as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByLabelText("抓手 (H)") as HTMLButtonElement).disabled).toBe(false);
    expect((view.getByLabelText("撤销修订") as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByLabelText("图层混合模式") as HTMLSelectElement).disabled).toBe(true);
    expect((view.getByLabelText("下载 PSD") as HTMLButtonElement).disabled).toBe(false);

    // 眼睛点击 / Solo / 显示全部仅改变本地合成预览，零 applyOp 写入
    expect(view.getByTestId("live-layer-1")).toBeTruthy();
    expect(view.getByTestId("live-layer-2")).toBeTruthy();
    expect(view.queryByTestId("live-layer-3")).toBeNull();

    fireEvent.click(view.getByLabelText("隐藏 前发"));
    expect(view.queryByTestId("live-layer-1")).toBeNull();
    expect(view.getByTestId("live-layer-2")).toBeTruthy();
    expect(view.getByTestId("ps-reset-local-preview")).toBeTruthy();

    fireEvent.keyDown(window, { key: ",", code: "Comma", altKey: true });
    expect(view.getByTestId("live-layer-1")).toBeTruthy();
    expect(view.queryByTestId("live-layer-2")).toBeNull();

    fireEvent.keyDown(window, { key: "<", code: "Comma", ctrlKey: true, shiftKey: true });
    expect(view.getByTestId("live-layer-3")).toBeTruthy();

    // 只读模式下屏蔽全部编辑快捷键
    fireEvent.keyDown(window, { key: "y" });
    fireEvent.keyDown(window, { key: "[" });
    fireEvent.keyDown(window, { key: "]" });
    fireEvent.keyDown(window, { key: "Backspace" });
    fireEvent.keyDown(window, { key: "Backspace", shiftKey: true });
    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    fireEvent.keyDown(window, { key: "]", ctrlKey: true });
    expect(calls.ops.length).toBe(0);
    expect(calls.tool.length).toBe(0);
    expect(calls.radius.length).toBe(0);
    expect(calls.erased).toBe(0);
    expect(calls.smartInpaint).toBe(0);
    expect(calls.checkouts.length).toBe(0);

    // 切至编辑模式：清除本地预览并解锁写工具与同步状态
    fireEvent.click(view.getByTestId("ps-mode-edit"));
    expect(view.getByTestId("ps-mode-edit").getAttribute("aria-pressed")).toBe("true");
    expect(view.queryByTestId("live-layer-3")).toBeNull();
    expect((view.getByLabelText("原画还原刷 (Y)") as HTMLButtonElement).disabled).toBe(false);
    expect((view.getByLabelText("图层混合模式") as HTMLSelectElement).disabled).toBe(false);
    expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("编辑同步");

    // 切回只读：重置工具为抓手并清空选区
    fireEvent.click(view.getByTestId("ps-mode-readonly"));
    expect(calls.tool).toContain("none");
    expect(calls.cleared).toBe(1);
  });

  test("LayerPsWorkspace allows readonly browsing and local solo while agentLocked=true and blocks all writes", () => {
    const { ctrl, calls } = makeMockController({
      maskTool: "brush",
      state: {
        sessionId: "sess-1",
        engine: "live2d-editor",
        initialized: true,
        isFlatSingleLayer: false,
        hasSourceAsset: true,
        revId: "rev-0002",
        canvas: { width: 1000, height: 1000 },
        layers: [
          { lyid: 1, name: "前发", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", left: 0, top: 0, width: 200, height: 200 },
          { lyid: 2, name: "主体", kind: "layer", hidden: false, opacity: 1, blendMode: "normal", left: 0, top: 0, width: 500, height: 800 },
          { lyid: 3, name: "羽翼", kind: "layer", hidden: true, opacity: 1, blendMode: "normal", left: 0, top: 0, width: 400, height: 400 },
        ],
        revisions: [],
        batches: [],
        latestRsi: null,
        latestPreflight: null,
        latestPoseStress: null,
        accelerators: [],
        imageBackend: { provider: "openai", model: "mock", isOverride: false },
      } as unknown as DecomposeStateView,
    });
    let backed = 0;
    const view = render(
      <LayerPsWorkspace
        ctrl={ctrl}
        agentLocked
        onBackToEditor={() => {
          backed += 1;
        }}
        onAttach={() => {}}
      />,
    );

    // 加锁时自动回退抓手并清空选区，状态栏标识 AI 运行只读预览
    expect(calls.tool).toContain("none");
    expect(calls.cleared).toBeGreaterThanOrEqual(1);
    expect(view.getByTestId("ps-stage-statusbar").textContent).toContain("AI 运行 · 只读预览");
    expect((view.getByTestId("ps-mode-edit") as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByLabelText("抓手 (H)") as HTMLButtonElement).disabled).toBe(false);
    expect((view.getByLabelText("原画还原刷 (Y)") as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByLabelText("图层混合模式") as HTMLSelectElement).disabled).toBe(true);

    // 允许点选图层、返回建模以及纯本地眼睛/Solo/显示全部预览
    fireEvent.click(view.getByText("主体"));
    expect(calls.selected).toContain(2);
    fireEvent.click(view.getByRole("button", { name: "返回建模" }));
    expect(backed).toBe(1);

    fireEvent.click(view.getByLabelText("隐藏 前发"));
    expect(view.queryByTestId("live-layer-1")).toBeNull();
    fireEvent.keyDown(window, { key: ",", code: "Comma", altKey: true });
    expect(view.getByTestId("live-layer-1")).toBeTruthy();
    expect(view.queryByTestId("live-layer-2")).toBeNull();
    fireEvent.keyDown(window, { key: "<", code: "Comma", ctrlKey: true, shiftKey: true });
    expect(view.getByTestId("live-layer-3")).toBeTruthy();

    // 尝试点击禁用的编辑模式或按编辑快捷键不得写入任何变更
    fireEvent.click(view.getByTestId("ps-mode-edit"));
    fireEvent.keyDown(window, { key: "y" });
    fireEvent.keyDown(window, { key: "Backspace" });
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(calls.ops.length).toBe(0);
    expect(calls.erased).toBe(0);
    expect(calls.checkouts.length).toBe(0);
  });

  test("ps-stage-topbar keeps single-row min-h-8 flex-nowrap in composite and layer modes", () => {
    const { ctrl } = makeMockController({ stageMode: "composite" });
    const view = render(
      <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />,
    );
    const barComposite = view.getByTestId("ps-stage-topbar");
    expect(barComposite.className).toContain("min-h-8");
    expect(barComposite.className).toContain("flex-nowrap");
    expect(barComposite.className).toContain("overflow-y-hidden");
    expect(barComposite.className).not.toContain("flex-wrap");

    const { ctrl: layerCtrl } = makeMockController({ stageMode: "layer" });
    view.rerender(
      <LayerPsWorkspace ctrl={layerCtrl} onBackToEditor={() => {}} onAttach={() => {}} />,
    );
    const barLayer = view.getByTestId("ps-stage-topbar");
    expect(barLayer.className).toContain("min-h-8");
    expect(barLayer.className).toContain("flex-nowrap");
    expect(barLayer.className).not.toContain("flex-wrap");
  });

  test("ModelPicker shows effective reasoning and emits reasoning override", () => {
    let emitted: unknown = null;
    const view = render(
      <ModelPicker
        compact
        value={{ providerId: "work", modelId: "work/gpt-6.3-astra" }}
        models={[
          {
            providerId: "work",
            providerLabel: "Work",
            modelId: "work/gpt-6.3-astra",
            modelName: "Astra 6.3",
            api: "openai-responses",
            reasoning: "medium",
            contextWindow: 1_000_000,
            maxTokens: 128_000,
            source: "system",
          },
        ]}
        onChange={(next) => { emitted = next; }}
      />,
    );
    expect(view.getByText(/\[medium\]/)).toBeTruthy();
    fireEvent.change(view.getByLabelText("切换推理强度"), { target: { value: "xhigh" } });
    expect(emitted).toEqual({
      providerId: "work",
      modelId: "work/gpt-6.3-astra",
      reasoning: "xhigh",
    });
  });

  test("LayerPsWorkspace topFlush adds macOS traffic-light inset only on darwin and keeps win32 / embedded clean", () => {
    const win = window as unknown as { live2dDesktop?: Record<string, unknown> };
    const prevBridge = win.live2dDesktop;
    try {
      // 1) macOS 贴顶（Live2D 拆图视图）：工具栏展开留 46px（+36px=82px），折叠留 78px，顶栏抬高至 40px 可拖拽
      win.live2dDesktop = { isDesktop: true, platform: "darwin" };
      const { ctrl } = makeMockController({ stageMode: "composite" });
      const macView = render(
        <LayerPsWorkspace ctrl={ctrl} topFlush onBackToEditor={() => {}} onAttach={() => {}} />,
      );
      expect(document.documentElement.dataset.desktopPlatform).toBe("darwin");
      expect(macView.getByTestId("ps-tool-rail-mac-drag")).toBeTruthy();
      const macTopbar = macView.getByTestId("ps-stage-topbar");
      expect(macTopbar.getAttribute("data-mac-titlebar")).toBe("true");
      expect(macTopbar.className).toContain("desktop-titlebar-drag");
      expect(macTopbar.className).toContain("h-10");
      expect(macTopbar.className).toContain("pl-[46px]");

      // 折叠左侧工具栏后顶栏自动切换为 78px 左侧留白，避免「只读」按钮被交通灯覆盖
      fireEvent.click(macView.getByLabelText("隐藏左侧工具栏"));
      expect(macView.queryByTestId("ps-tool-rail-mac-drag")).toBeNull();
      expect(macView.getByTestId("ps-stage-topbar").className).toContain("pl-[78px]");
      macView.unmount();

      // 2) Spine 嵌入式（topFlush=false）在 macOS 下不重复留白
      localStorage.removeItem("live2d-agent.layer-ps-chrome.v1");
      const embeddedView = render(
        <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />,
      );
      expect(embeddedView.queryByTestId("ps-tool-rail-mac-drag")).toBeNull();
      expect(embeddedView.getByTestId("ps-stage-topbar").className).toContain("min-h-8");
      expect(embeddedView.getByTestId("ps-stage-topbar").className).not.toContain("pl-[78px]");
      embeddedView.unmount();

      // 3) Windows 桌面端（win32）严格隔离：绝不出现 macOS 左侧空洞或拖拽带，且顶栏保留 min-h-8 防 6px 横向滚动条裁切按钮
      win.live2dDesktop = { isDesktop: true, platform: "win32" };
      const winView = render(
        <LayerPsWorkspace ctrl={ctrl} topFlush onBackToEditor={() => {}} onAttach={() => {}} />,
      );
      expect(document.documentElement.dataset.desktopPlatform).toBe("win32");
      expect(winView.queryByTestId("ps-tool-rail-mac-drag")).toBeNull();
      const winTopbar = winView.getByTestId("ps-stage-topbar");
      expect(winTopbar.getAttribute("data-mac-titlebar")).toBeNull();
      expect(winTopbar.className).toContain("min-h-8");
      expect(winTopbar.className).not.toContain("pl-[78px]");
      expect(winTopbar.className).not.toContain("pl-[46px]");
      expect(winTopbar.className).not.toContain("desktop-titlebar-drag");
      winView.unmount();
    } finally {
      if (prevBridge === undefined) delete win.live2dDesktop;
      else win.live2dDesktop = prevBridge;
      delete document.documentElement.dataset.desktopPlatform;
    }
  });

  test("拆图顶栏左侧统一展示返回库与返回建模，右侧图层栏不再重复放返回建模，且顶栏右侧仅保留极简 2 个按钮", () => {
    let backCount = 0;
    const { ctrl } = makeMockController({ stageMode: "composite" });
    const view = render(
      <LayerPsWorkspace
        ctrl={ctrl}
        topFlush
        onBackToEditor={() => { backCount += 1; }}
        onAttach={() => {}}
      />,
    );

    const topbar = view.getByTestId("ps-stage-topbar");
    const navGroup = view.getByTestId("ps-topbar-nav");
    expect(topbar.contains(navGroup)).toBe(true);
    expect(navGroup.querySelector('[data-testid="ps-back-to-library"]')?.getAttribute("href")).toBe("/");
    const backBtn = view.getByTestId("ps-back-to-editor");
    expect(navGroup.contains(backBtn)).toBe(true);
    fireEvent.click(backBtn);
    expect(backCount).toBe(1);

    // 右侧图层面板顶部不再出现「返回建模」按钮
    const layersPanel = view.getByTestId("ps-layers-panel");
    expect(layersPanel.textContent).not.toContain("返回建模");

    // 顶栏右侧精简为仅 2 个清晰按钮（切换右侧图层栏 + 快捷键），移除冗余小方块与隐藏顶栏按钮
    const rightActions = view.getByTestId("ps-topbar-actions");
    const actionBtns = rightActions.querySelectorAll("button");
    expect(actionBtns.length).toBe(2);
    expect(view.queryByLabelText("隐藏顶栏")).toBeNull();
    expect(view.queryByLabelText("隐藏/恢复全部工具栏 (Tab)")).toBeNull();
    expect(view.queryByLabelText("隐藏工具栏")).toBeNull();
  });

  test("修订下拉框在只读态与 AI 运行态均可切换只读查看历史修订，混合模式/不透明度在只读态带提示且编辑态可顺畅修改", () => {
    const { ctrl, calls } = makeMockController();
    const view = render(
      <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />,
    );

    // 1) 默认只读态：修订下拉框不被禁用，切换只读预览历史修订且不触发 checkout 写入
    const revSelect = view.getByLabelText("切换修订版本") as HTMLSelectElement;
    expect(revSelect.disabled).toBe(false);
    fireEvent.change(revSelect, { target: { value: "rev-0001" } });
    expect(calls.inspectedRevs).toEqual(["rev-0001"]);
    expect(calls.checkouts.length).toBe(0);

    // 只读态下混合模式与不透明度被禁用且带有清晰提示
    const blendSelect = view.getByLabelText("图层混合模式") as HTMLSelectElement;
    const opacitySlider = view.getByLabelText("图层不透明度") as HTMLInputElement;
    expect(blendSelect.disabled).toBe(true);
    expect(opacitySlider.disabled).toBe(true);
    expect(blendSelect.title).toContain("切换到顶部「编辑」模式后可修改");
    expect(opacitySlider.title).toContain("切换到顶部「编辑」模式后可修改");

    // 2) 切换到编辑态：混合模式与拖动不透明度立即生效
    fireEvent.click(view.getByTestId("ps-mode-edit"));
    expect(blendSelect.disabled).toBe(false);
    expect(opacitySlider.disabled).toBe(false);

    fireEvent.change(blendSelect, { target: { value: "multiply" } });
    expect(calls.ops[0]).toEqual([{ op: "set_layer_props", lyid: 1, blendMode: "multiply" }]);

    // 拖拽不透明度滑块：pointerDown -> 多次 change 不中断 -> pointerUp 一次提交
    fireEvent.pointerDown(opacitySlider);
    fireEvent.change(opacitySlider, { target: { value: "65" } });
    fireEvent.change(opacitySlider, { target: { value: "40" } });
    expect(calls.ops.length).toBe(1);
    fireEvent.pointerUp(opacitySlider);
    expect(calls.ops[1]).toEqual([{ op: "set_layer_props", lyid: 1, opacity: 0.4 }]);

    // 3) AI 运行加锁态：修订下拉框仍保持可用，切历史不触发写入
    view.rerender(
      <LayerPsWorkspace ctrl={ctrl} agentLocked onBackToEditor={() => {}} onAttach={() => {}} />,
    );
    const lockedRevSelect = view.getByLabelText("切换修订版本") as HTMLSelectElement;
    expect(lockedRevSelect.disabled).toBe(false);
    fireEvent.change(lockedRevSelect, { target: { value: "rev-0001" } });
    expect(calls.inspectedRevs).toEqual(["rev-0001", "rev-0001"]);
    expect(calls.checkouts.length).toBe(0);
    expect((view.getByLabelText("图层混合模式") as HTMLSelectElement).title).toContain("AI 运行期间已锁定");
  });
});

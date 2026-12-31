import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { DecomposeStateView } from "./decompose-api";
import type { DecomposeController } from "./decompose-controller";

const win = new Window({ url: "http://localhost/projects/sess-ctx" });
const globals = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  SVGElement: win.SVGElement,
  Element: win.Element,
  Node: win.Node,
  MouseEvent: win.MouseEvent,
  PointerEvent: win.PointerEvent,
  KeyboardEvent: win.KeyboardEvent,
  MutationObserver: win.MutationObserver,
  ResizeObserver: win.ResizeObserver,
  localStorage: win.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const originalGlobals = new Map(
  Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
);
for (const [k, v] of Object.entries(globals)) {
  Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
}

const { render, fireEvent, cleanup, waitFor, act } = await import("@testing-library/react");
const { LayerPsWorkspace } = await import("./layer-ps-workspace");
const { DecomposeLayerTree } = await import("./decompose-layer-tree");
const { computeContextMenuPosition, shouldAllowNativeContextMenu } = await import("./layer-context-menu");

const originalClipboard = Object.getOwnPropertyDescriptor(win.navigator, "clipboard");

function makeState(): DecomposeStateView {
  return {
    sessionId: "sess-ctx",
    engine: "live2d-editor",
    initialized: true,
    isFlatSingleLayer: false,
    hasSourceAsset: true,
    revId: "rev-0005",
    canvas: { width: 1000, height: 1000 },
    layers: [
      {
        lyid: 2,
        name: "后发_主体",
        kind: "layer",
        hidden: false,
        opacity: 1,
        blendMode: "normal",
        clipping: false,
        left: 0,
        top: 0,
        width: 400,
        height: 600,
      },
      {
        lyid: 1,
        name: "前发_刘海",
        kind: "layer",
        hidden: false,
        opacity: 1,
        blendMode: "normal",
        clipping: false,
        left: 100,
        top: 50,
        width: 240,
        height: 200,
      },
    ],
    revisions: [
      { revId: "rev-0005", summary: "edit", createdAt: "2026-12-30T00:00:00Z", parentRevId: "rev-0004" },
    ],
    batches: [],
    latestRsi: null,
    latestPreflight: null,
    latestPoseStress: null,
    accelerators: [],
    imageBackend: { provider: "openai", model: "mock", isOverride: false },
  } as unknown as DecomposeStateView;
}

function makeMockController(overrides?: Partial<DecomposeController>) {
  const calls = {
    selected: [] as Array<number | null>,
    stageMode: [] as string[],
    tool: [] as string[],
    ops: [] as unknown[],
  };
  const state = makeState();
  const ctrl: DecomposeController = {
    sessionId: "sess-ctx",
    engine: "live2d-editor",
    rigStrategy: undefined,
    state,
    viewedRevId: null,
    loading: false,
    busyAction: null,
    busy: false,
    error: null,
    statusNote: null,
    selectedLyid: 2,
    hoveredLyid: null,
    stageMode: "composite",
    maskTool: "none",
    brushRadius: 24,
    maskStrokes: [],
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
    setBrushRadius: () => {},
    addMaskStroke: () => {},
    undoMaskStroke: () => {},
    clearMaskStrokes: () => {},
    setPreviewCandidate: () => {},
    refresh: async () => {},
    inspectRevision: async () => state,
    init: async () => state,
    applyOp: async (op) => { calls.ops.push(op); return state; },
    checkout: async () => state,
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
    eraseRegion: async () => null,
    restoreSource: async () => null,
    defringeEdge: async () => null,
    healPatch: async () => null,
    smartInpaint: async () => null,
    batchSplit: async () => null,
    publish: async () => null,
    downloadPsd: () => {},
    ...overrides,
  };
  return { ctrl, calls };
}

describe("图层工作区禁用原生右键与右键复制图层名", () => {
  let copied: string[] = [];
  let shouldFailClipboard = false;

  beforeEach(() => {
    copied = [];
    shouldFailClipboard = false;
    win.localStorage.clear();
    Object.defineProperty(win.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (shouldFailClipboard) throw new Error("permission denied");
          copied.push(text);
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    if (originalClipboard) Object.defineProperty(win.navigator, "clipboard", originalClipboard);
    else delete (win.navigator as { clipboard?: unknown }).clipboard;
  });

  afterAll(() => {
    for (const [k, desc] of originalGlobals) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  });

  test("图层页面屏蔽非编辑区原生右键，放行输入框、contenteditable 与 data-allow-native-contextmenu", () => {
    const { ctrl } = makeMockController();
    const view = render(
      <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />,
    );

    const workspace = view.getByTestId("ps-layer-workspace");
    const panel = view.getByTestId("ps-layers-panel");
    const stageTopbar = view.getByTestId("ps-stage-topbar");

    for (const target of [workspace, panel, stageTopbar]) {
      const ev = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      target.dispatchEvent(ev as unknown as Event);
      expect(ev.defaultPrevented).toBe(true);
    }

    const searchInput = view.getByLabelText("筛选图层");
    const inputEv = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    searchInput.dispatchEvent(inputEv as unknown as Event);
    expect(inputEv.defaultPrevented).toBe(false);

    const allowZone = document.createElement("div");
    allowZone.setAttribute("data-allow-native-contextmenu", "true");
    workspace.appendChild(allowZone);
    const allowEv = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    allowZone.dispatchEvent(allowEv as unknown as Event);
    expect(allowEv.defaultPrevented).toBe(false);
    expect(shouldAllowNativeContextMenu(allowZone)).toBe(true);

    const editableEmpty = document.createElement("div");
    editableEmpty.setAttribute("contenteditable", "");
    expect(shouldAllowNativeContextMenu(editableEmpty)).toBe(true);

    const editableFalse = document.createElement("div");
    editableFalse.setAttribute("contenteditable", "false");
    workspace.appendChild(editableFalse);
    const falseEv = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    editableFalse.dispatchEvent(falseEv as unknown as Event);
    expect(falseEv.defaultPrevented).toBe(true);
    expect(shouldAllowNativeContextMenu(editableFalse)).toBe(false);
  });

  test("只读模式与 agentLocked 模式下右键图层行可复制图层名且写操作禁用", async () => {
    for (const agentLocked of [false, true]) {
      const { ctrl, calls } = makeMockController();
      const view = render(
        <LayerPsWorkspace
          ctrl={ctrl}
          agentLocked={agentLocked}
          onBackToEditor={() => {}}
          onAttach={() => {}}
        />,
      );

      const row = view.getByText("前发_刘海").closest("li")!;
      const ev = new win.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 180,
        clientY: 220,
      });
      act(() => {
        row.dispatchEvent(ev as unknown as Event);
      });
      expect(ev.defaultPrevented).toBe(true);
      expect(calls.selected).toContain(1);

      const menu = view.getByTestId("ps-layer-context-menu");
      expect(menu).toBeTruthy();

      const renameItem = menu.querySelector('[data-menu-item-id="rename-layer"]') as HTMLButtonElement;
      const deleteItem = menu.querySelector('[data-menu-item-id="delete-layer"]') as HTMLButtonElement;
      expect(renameItem.disabled).toBe(true);
      expect(deleteItem.disabled).toBe(true);

      const copyItem = menu.querySelector('[data-menu-item-id="copy-layer-name"]') as HTMLButtonElement;
      expect(copyItem.disabled).toBe(false);
      fireEvent.click(copyItem);

      await waitFor(() => {
        expect(view.queryByTestId("ps-layer-context-menu")).toBeNull();
        expect(view.getByTestId("ps-layer-copy-notice").textContent).toContain("已复制图层名「前发_刘海」");
      });
      expect(copied.at(-1)).toBe("前发_刘海");
      expect(calls.ops.length).toBe(0);
      cleanup();
    }
  });

  test("剪贴板抛错或不可用时显式显示 alert 错误提示", async () => {
    shouldFailClipboard = true;
    const { ctrl } = makeMockController();
    const view = render(
      <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />,
    );

    const row = view.getByText("前发_刘海").closest("li")!;
    fireEvent.contextMenu(row, { clientX: 80, clientY: 90 });
    fireEvent.click(view.getByRole("menuitem", { name: "复制图层名" }));
    await waitFor(() => {
      const notice = view.getByTestId("ps-layer-copy-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain("复制图层名失败：permission denied");
    });

    Object.defineProperty(win.navigator, "clipboard", { configurable: true, value: undefined });
    fireEvent.contextMenu(row, { clientX: 80, clientY: 90 });
    fireEvent.click(view.getByRole("menuitem", { name: "复制图层名" }));
    await waitFor(() => {
      const notice = view.getByTestId("ps-layer-copy-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain("复制图层名失败：剪贴板不可用");
    });
  });

  test("编辑模式启用重命名、Esc 关闭菜单恢复焦点不穿透热键，且编辑态图层树支持右键复制图层名", async () => {
    const { ctrl, calls } = makeMockController();
    const view = render(
      <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />,
    );

    fireEvent.click(view.getByTestId("ps-mode-edit"));
    const searchInput = view.getByLabelText("筛选图层") as HTMLInputElement;
    searchInput.focus();

    const row = view.getByText("前发_刘海").closest("li")!;
    fireEvent.contextMenu(row, { clientX: 120, clientY: 120 });

    const menu = view.getByTestId("ps-layer-context-menu");
    const renameItem = menu.querySelector('[data-menu-item-id="rename-layer"]') as HTMLButtonElement;
    expect(renameItem.disabled).toBe(false);

    // 菜单展开时按 Esc 关闭菜单并恢复焦点，同时按单键工具热键不得穿透切工具。
    fireEvent.keyDown(window, { key: "y" });
    expect(calls.tool).not.toContain("restore");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(view.queryByTestId("ps-layer-context-menu")).toBeNull();
    expect(document.activeElement).toBe(searchInput);

    // 进入行内重命名后，输入框内右键必须放行原生菜单。
    fireEvent.contextMenu(row, { clientX: 120, clientY: 120 });
    fireEvent.click(view.getByRole("menuitem", { name: "重命名" }));
    const renameInput = row.querySelector("input") as HTMLInputElement;
    expect(renameInput).toBeTruthy();
    const renameInputEv = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    renameInput.dispatchEvent(renameInputEv as unknown as Event);
    expect(renameInputEv.defaultPrevented).toBe(false);

    cleanup();

    // 验证高级抽屉中的 DecomposeLayerTree 同样支持右键复制图层名。
    const { ctrl: treeCtrl } = makeMockController();
    const treeView = render(
      <DecomposeLayerTree layers={treeCtrl.state!.layers} ctrl={treeCtrl} />,
    );
    const treeRow = treeView.getByText("后发_主体").closest("div[data-selected]")!;
    fireEvent.contextMenu(treeRow, { clientX: 60, clientY: 60 });
    fireEvent.click(treeView.getByRole("menuitem", { name: "复制图层名" }));
    await waitFor(() => {
      expect(treeView.getByTestId("ps-layer-copy-notice").textContent).toContain("已复制图层名「后发_主体」");
    });
    expect(copied.at(-1)).toBe("后发_主体");
  });

  test("右键菜单使用无边框现代样式且靠近窗口右边缘/底边缘时自动向左/向上翻折防裁切", () => {
    // 常规区域保持右下展开
    expect(computeContextMenuPosition(120, 140, 200, 180, 1280, 720)).toEqual({ left: 120, top: 140 });
    // 靠近右边缘自动向左翻折，绝不溢出视口
    const nearRight = computeContextMenuPosition(1250, 140, 200, 180, 1280, 720);
    expect(nearRight.left).toBe(1050);
    expect(nearRight.left + 200).toBeLessThanOrEqual(1280 - 8);
    // 靠近底部自动向上翻折
    const nearBottom = computeContextMenuPosition(200, 690, 200, 180, 1280, 720);
    expect(nearBottom.top).toBe(510);
    expect(nearBottom.top + 180).toBeLessThanOrEqual(720 - 8);
    // 极小视口钳制到安全边距
    expect(computeContextMenuPosition(10, 10, 200, 180, 120, 100)).toEqual({ left: 8, top: 8 });

    const { ctrl } = makeMockController();
    const view = render(
      <LayerPsWorkspace ctrl={ctrl} onBackToEditor={() => {}} onAttach={() => {}} />,
    );
    const row = view.getByText("前发_刘海").closest("li")!;
    fireEvent.contextMenu(row, { clientX: 1200, clientY: 660 });

    const menu = view.getByTestId("ps-layer-context-menu");
    expect(menu.className).toContain("rounded-xl");
    expect(menu.className).toContain("bg-background/95");
    expect(menu.className).not.toContain("bg-panel");
    expect(menu.className).toContain("box-border");
    expect(menu.getAttribute("data-no-drag")).toBe("true");

    const copyBtn = menu.querySelector('[data-menu-item-id="copy-layer-name"]') as HTMLButtonElement;
    expect(copyBtn.className).toContain("border-0");
    expect(copyBtn.className).toContain("appearance-none");
    expect(copyBtn.className).toContain("bg-transparent");
    expect(copyBtn.className).toContain("hover:bg-slate-100");
  });
});

/**
 * 工具栏/状态栏审计修复、富帮助 Tooltip 与可扩展右键上下文菜单回归测试。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import {
  createEmptyProject,
  RGB_BLACK,
  RGB_WHITE,
  type ArtMesh,
  type WarpDeformer,
} from "../../../packages/live2d-editor/src/core/model";
import { Live2dEditorHost } from "../../../packages/live2d-editor/src/editor/App";
import {
  closeContextMenu,
  getActiveContextMenu,
  openContextMenu,
  registerContextMenuProvider,
  resolveContextMenuItems,
  shouldAllowNativeContextMenu,
  unregisterContextMenuProvider,
} from "../../../packages/live2d-editor/src/editor/contextMenu";
import { dispatchEditorKey } from "../../../packages/live2d-editor/src/editor/keyDispatch";
import { DeformerPanel } from "../../../packages/live2d-editor/src/editor/panels/DeformerPanel";
import { ParameterPanel } from "../../../packages/live2d-editor/src/editor/panels/ParameterPanel";
import { PartsPanel } from "../../../packages/live2d-editor/src/editor/panels/PartsPanel";
import { EditorStatusLine } from "../../../packages/live2d-editor/src/editor/StatusLine";
import { ContextMenuOverlay } from "../../../packages/live2d-editor/src/editor/ui/ContextMenu";
import { EditorTooltip } from "../../../packages/live2d-editor/src/editor/ui/Tooltip";
import {
  applyBrushSelection,
  applyLassoSelection,
  handleGlueCanvasClick,
} from "../../../packages/live2d-editor/src/editor/viewport/toolHandlers";
import {
  deleteGlue,
  deleteMeshVertices,
  insertMeshVertexAtWorld,
} from "../../../packages/live2d-editor/src/store/actions/meshTopology";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { resetAllKeyBindings, setSettings } from "../../../packages/live2d-editor/src/store/settings";
import { patchSelection, uiStore } from "../../../packages/live2d-editor/src/store/ui";

const win = new Window({ url: "http://localhost:10800/" });
const domGlobals = globalThis as Record<string, unknown>;
domGlobals.window = win;
domGlobals.document = win.document;
domGlobals.HTMLElement = win.HTMLElement;
domGlobals.SVGElement = win.SVGElement;
domGlobals.Element = win.Element;
domGlobals.Node = win.Node;
domGlobals.MouseEvent = win.MouseEvent;
domGlobals.PointerEvent = win.PointerEvent;
domGlobals.KeyboardEvent = win.KeyboardEvent;
domGlobals.localStorage = win.localStorage;
domGlobals.ResizeObserver = class {
  observe() {}
  disconnect() {}
};

function makeQuadMesh(id: string, x0: number, y0: number, size: number): ArtMesh {
  return {
    id,
    name: id,
    parent: null,
    blend: "NORMAL",
    alphaBlend: "OVER",
    maskedBy: [],
    invertMask: false,
    geometry: {
      positions: [x0, y0, x0 + size, y0, x0 + size, y0 + size, x0, y0 + size],
      uvs: [0, 0, 1, 0, 1, 1, 0, 1],
      indices: [0, 1, 2, 0, 2, 3],
    },
    offsets: {
      axes: [{ parameter: "ParamX", keys: [0, 1] }],
      cells: [
        { coordinate: [0], form: { deltas: [0, 0, 0, 0, 0, 0, 0, 0] } },
        { coordinate: [1], form: { deltas: [10, 0, 20, 0, 20, 10, 10, 10] } },
      ],
    },
    channels: {},
    drawOrder: 500,
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    culling: false,
    visible: true,
    selectable: true,
    textureSource: null,
    page: 0,
    tile: null,
    userData: "",
    shapes: [],
  };
}

function makeTestProject() {
  const proj = createEmptyProject(512, 512);
  proj.parameters.push({
    id: "ParamX",
    name: "X",
    min: 0,
    max: 1,
    default: 0,
    blend: false,
    repeat: false,
    keys: null,
  });
  const warp: WarpDeformer = {
    kind: "warp",
    id: "WarpA",
    name: "WarpA",
    parent: null,
    part: null,
    rows: 1,
    columns: 1,
    bilinear: true,
    lattice: {
      axes: [],
      cells: [{ coordinate: [], form: { points: [0, 0, 100, 0, 0, 100, 100, 100] } }],
    },
    channels: {},
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: true,
    visible: true,
    enabled: true,
    shapes: [],
  };
  proj.meshes.push(makeQuadMesh("MeshA", 0, 0, 100), makeQuadMesh("MeshB", 104, 0, 100));
  proj.deformers.push(warp);
  proj.renderRoot.children = [
    { kind: "mesh", id: "MeshA" },
    { kind: "mesh", id: "MeshB" },
  ];
  return proj;
}

beforeEach(() => {
  docStore.replaceProject(makeTestProject());
  uiStore.patch({
    mode: "modeling",
    tool: "select",
    editLevel: 2,
    independentBox: false,
    physicsEnabled: false,
    readOnly: false,
    agentLocked: false,
    lockMessage: null,
    paramValues: { ParamX: 0 },
    selection: {
      meshIds: [],
      deformerIds: [],
      partIds: [],
      glueId: null,
      vertices: {},
      latticeIndices: {},
      highlightedIds: [],
      parameterId: "ParamX",
    },
    view: {
      ...uiStore.get().view,
      physics: false,
      mesh: false,
      warpCage: false,
      rotationArm: false,
      clipping: true,
      grid: false,
      origin: false,
    },
  });
  resetAllKeyBindings();
  closeContextMenu();
});

afterEach(() => {
  cleanup();
  closeContextMenu();
  unregisterContextMenuProvider("test:custom-high");
  unregisterContextMenuProvider("test:dup-1");
  unregisterContextMenuProvider("test:dup-2");
});

describe("EditorTooltip 富帮助与热键同步", () => {
  test("悬停展示名称、键帽快捷键与描述，且移除原生 title", async () => {
    const view = render(
      <EditorTooltip title="网格编辑" shortcut="Ctrl+E" description="单击加点，Delete 删除选中顶点" status="当前工具">
        <button type="button" title="legacy">
          切
        </button>
      </EditorTooltip>,
    );
    const btn = view.getByRole("button");
    expect(btn.getAttribute("title")).toBeNull();
    expect(btn.getAttribute("aria-label")).toContain("网格编辑");
    fireEvent.pointerEnter(btn);
    await waitFor(() => expect(view.getByTestId("l2d-rich-tooltip")).toBeTruthy());
    const tip = view.getByTestId("l2d-rich-tooltip");
    expect(tip.textContent).toContain("网格编辑");
    expect(tip.textContent).toContain("Ctrl");
    expect(tip.textContent).toContain("E");
    expect(tip.textContent).toContain("单击加点");
    expect(tip.textContent).toContain("当前工具");
    fireEvent.pointerLeave(btn);
    await waitFor(() => expect(view.queryByTestId("l2d-rich-tooltip")).toBeNull());
  });

  test("重绑快捷键后工具栏 Tooltip 即时同步新键位", async () => {
    setSettings({ keyMap: { toolGlue: "J" } });
    const view = render(<Live2dEditorHost />);
    const glueBtn = view.getByRole("button", { name: /胶水绑定.*\(J\)/ });
    expect(glueBtn).toBeTruthy();
  });

  test("禁用按钮经外层容器在悬停与聚焦时仍可展示富 Tooltip", async () => {
    const view = render(
      <EditorTooltip title="撤销" shortcut="Ctrl+Z" description="回退上一步修改">
        <button type="button" disabled>
          撤销
        </button>
      </EditorTooltip>,
    );
    const anchor = view.container.querySelector(".l2d-tooltip-anchor") as HTMLElement;
    expect(anchor).toBeTruthy();
    fireEvent.pointerEnter(anchor);
    await waitFor(() => expect(view.getByTestId("l2d-rich-tooltip").textContent).toContain("撤销"));
    fireEvent.pointerLeave(anchor);
    await waitFor(() => expect(view.queryByTestId("l2d-rich-tooltip")).toBeNull());

    fireEvent.focus(anchor);
    await waitFor(() => expect(view.getByTestId("l2d-rich-tooltip").textContent).toContain("Ctrl"));
    fireEvent.blur(anchor);
    await waitFor(() => expect(view.queryByTestId("l2d-rich-tooltip")).toBeNull());
  });
});

describe("禁用原生右键与可扩展 ContextMenuRegistry", () => {
  test("宿主根节点屏蔽原生右键，但放行输入框与 data-allow-native-contextmenu", () => {
    const view = render(
      <Live2dEditorHost
        topBarRightSlot={
          <div data-allow-native-contextmenu="true" data-testid="allow-zone">
            可选文本
          </div>
        }
      />,
    );
    const root = view.container.querySelector(".l2d-editor-root")!;
    const rootEv = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    root.dispatchEvent(rootEv as unknown as Event);
    expect(rootEv.defaultPrevented).toBe(true);

    const input = document.createElement("input");
    document.body.appendChild(input);
    expect(shouldAllowNativeContextMenu(input)).toBe(true);
    const allowEv = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    root.appendChild(input);
    input.dispatchEvent(allowEv as unknown as Event);
    expect(allowEv.defaultPrevented).toBe(false);
    input.remove();

    const zone = view.getByTestId("allow-zone");
    expect(shouldAllowNativeContextMenu(zone)).toBe(true);
  });

  test("支持外部 provider 注册、优先级排序、分隔线折叠及注销，且锁定态禁用写操作", () => {
    const unsub = registerContextMenuProvider({
      id: "test:custom-high",
      scopes: ["canvas"],
      priority: 10,
      getItems: () => [
        { id: "sep-lead", kind: "separator" },
        { id: "custom-1", label: "自定义动作", shortcut: "Alt+Q", onSelect: () => {} },
        { id: "sep-tail", kind: "separator" },
      ],
    });
    const items = resolveContextMenuItems({
      scope: "canvas",
      clientX: 100,
      clientY: 100,
      readOnly: true,
      agentLocked: true,
    });
    expect(items[0]?.kind).not.toBe("separator");
    expect(items[items.length - 1]?.kind).not.toBe("separator");
    expect(items[0]?.id).toBe("custom-1");
    for (let i = 1; i < items.length; i++) {
      expect(items[i]?.kind === "separator" && items[i - 1]?.kind === "separator").toBe(false);
    }
    const undoItem = items.find((it) => it.id === "canvas-undo");
    expect(undoItem?.kind !== "separator" && undoItem?.disabled).toBe(true);

    unsub();
    const afterUnsub = resolveContextMenuItems({
      scope: "canvas",
      clientX: 100,
      clientY: 100,
      readOnly: false,
      agentLocked: false,
    });
    expect(afterUnsub.some((it) => it.id === "custom-1")).toBe(false);
  });

  test("锁态变化自动关闭菜单且旧快照写回调被二次校验拦截", () => {
    patchSelection({ meshIds: ["MeshA"] });
    uiStore.patch({ readOnly: false, agentLocked: false });
    openContextMenu({
      scope: "canvas",
      clientX: 40,
      clientY: 40,
      readOnly: false,
      agentLocked: false,
    });
    const active = getActiveContextMenu();
    expect(active).not.toBeNull();
    const delItem = active!.items.find((it) => it.id === "canvas-delete-mesh");
    expect(delItem && delItem.kind !== "separator" && !delItem.disabled).toBe(true);

    uiStore.patch({ agentLocked: true });
    expect(getActiveContextMenu()).toBeNull();

    // 即使仍持有旧菜单项回调，锁定态下也不得删除网格。
    if (delItem && delItem.kind !== "separator") delItem.onSelect();
    expect(docStore.get().meshes.some((m) => m.id === "MeshA")).toBe(true);
  });

  test("contenteditable（空值/plaintext-only）与内部文本节点放行原生右键，false 仍拦截", () => {
    const editableEmpty = document.createElement("div");
    editableEmpty.setAttribute("contenteditable", "");
    const textEmpty = document.createTextNode("可编辑");
    editableEmpty.appendChild(textEmpty);
    expect(shouldAllowNativeContextMenu(editableEmpty)).toBe(true);
    expect(shouldAllowNativeContextMenu(textEmpty)).toBe(true);

    const editablePlain = document.createElement("div");
    editablePlain.setAttribute("contenteditable", "plaintext-only");
    expect(shouldAllowNativeContextMenu(editablePlain)).toBe(true);

    const editableFalse = document.createElement("div");
    editableFalse.setAttribute("contenteditable", "false");
    const textFalse = document.createTextNode("不可编辑");
    editableFalse.appendChild(textFalse);
    expect(shouldAllowNativeContextMenu(editableFalse)).toBe(false);
    expect(shouldAllowNativeContextMenu(textFalse)).toBe(false);
  });

  test("冲突菜单项 ID 自动隔离，window blur 关闭菜单，Esc 恢复原焦点", () => {
    registerContextMenuProvider({
      id: "test:dup-1",
      scopes: ["canvas"],
      priority: 10,
      getItems: () => [{ id: "dup-id", label: "甲", onSelect: () => {} }],
    });
    registerContextMenuProvider({
      id: "test:dup-2",
      scopes: ["canvas"],
      priority: 20,
      getItems: () => [{ id: "dup-id", label: "乙", onSelect: () => {} }],
    });
    const merged = resolveContextMenuItems({
      scope: "canvas",
      clientX: 0,
      clientY: 0,
      readOnly: false,
      agentLocked: false,
    });
    const ids = merged.map((it) => it.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.some((id) => id === "dup-id")).toBe(true);
    expect(ids.some((id) => id === "test:dup-2:dup-id")).toBe(true);

    const view = render(
      <>
        <button type="button" data-testid="opener">
          打开者
        </button>
        <ContextMenuOverlay />
      </>,
    );
    const opener = view.getByTestId("opener") as HTMLButtonElement;
    opener.focus();
    act(() => {
      openContextMenu({ scope: "canvas", clientX: 20, clientY: 20, readOnly: false, agentLocked: false });
    });
    expect(view.getByTestId("l2d-context-menu")).toBeTruthy();

    act(() => {
      win.dispatchEvent(new win.Event("blur"));
    });
    expect(view.queryByTestId("l2d-context-menu")).toBeNull();

    opener.focus();
    act(() => {
      openContextMenu({ scope: "canvas", clientX: 20, clientY: 20, readOnly: false, agentLocked: false });
    });
    opener.blur();
    act(() => {
      win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(view.queryByTestId("l2d-context-menu")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  test("readOnly=false 且 agentLocked=true 时部件与变形器面板禁用全部写按钮", () => {
    docStore.update("补充部件用于锁态测试", (draft) => {
      draft.parts.push({
        id: "PartTest",
        name: "测试部件",
        visible: true,
        sketch: false,
        selectable: true,
        drawOrder: 500,
        groupMode: "PASS_THROUGH",
        channels: {},
        composite: {
          blend: "NORMAL",
          alphaBlend: "OVER",
          maskedBy: [],
          maskedByParts: [],
          invertMask: false,
          opacity: 1,
          multiply: { ...RGB_WHITE },
          screen: { ...RGB_BLACK },
        },
        shapes: [],
        children: [{ kind: "mesh", id: "MeshA" }],
      });
      draft.rootChildren.push({ kind: "part", id: "PartTest" });
    });
    uiStore.patch({ readOnly: false, agentLocked: true });

    const partsView = render(<PartsPanel />);
    expect((partsView.getByTitle("新建部件") as HTMLButtonElement).disabled).toBe(true);
    expect((partsView.getByTitle("隐藏部件") as HTMLButtonElement).disabled).toBe(true);
    expect((partsView.getByTitle("锁定部件") as HTMLButtonElement).disabled).toBe(true);
    expect((partsView.getByTitle("删除部件 测试部件") as HTMLButtonElement).disabled).toBe(true);
    expect((partsView.getByTitle("删除网格 MeshA") as HTMLButtonElement).disabled).toBe(true);
    partsView.unmount();

    const defView = render(<DeformerPanel />);
    expect((defView.getByTitle("删除变形器 WarpA") as HTMLButtonElement).disabled).toBe(true);
    expect((defView.getByTitle("删除网格 MeshA") as HTMLButtonElement).disabled).toBe(true);
  });

  test("Live2D 建模菜单在只读与 AI 锁态支持复制图层名/部件名/变形器名并显式报告剪贴板错误", async () => {
    const origNavClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
    const copied: string[] = [];
    let failMode: "none" | "reject" | "missing" = "none";

    const installClipboard = () => {
      if (failMode === "missing") {
        Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: undefined });
        return;
      }
      Object.defineProperty(globalThis.navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            if (failMode === "reject") throw new Error("denied");
            copied.push(text);
          },
        },
      });
    };

    try {
      installClipboard();
      docStore.update("补充部件与中文名称", (draft) => {
        draft.meshes.find((m) => m.id === "MeshA")!.name = "左眼虹膜";
        draft.deformers.find((d) => d.id === "WarpA")!.name = "头部弯曲";
        draft.parts.push({
          id: "PartEye",
          name: "眼部组件",
          visible: true,
          sketch: false,
          selectable: true,
          drawOrder: 500,
          groupMode: "PASS_THROUGH",
          channels: {},
          composite: {
            blend: "NORMAL",
            alphaBlend: "OVER",
            maskedBy: [],
            maskedByParts: [],
            invertMask: false,
            opacity: 1,
            multiply: { ...RGB_WHITE },
            screen: { ...RGB_BLACK },
          },
          shapes: [],
          children: [{ kind: "mesh", id: "MeshA" }],
        });
        draft.rootChildren.push({ kind: "part", id: "PartEye" });
      });
      uiStore.patch({ readOnly: true, agentLocked: true, toasts: [] });

      // 1. PartsPanel 右键部件与网格
      const partsView = render(
        <>
          <PartsPanel />
          <ContextMenuOverlay />
        </>,
      );
      fireEvent.contextMenu(partsView.getByText("眼部组件").closest(".l2d-tree-row")!);
      const copyPartBtn = partsView.getByRole("menuitem", { name: "复制部件名" }) as HTMLButtonElement;
      expect(copyPartBtn.disabled).toBe(false);
      fireEvent.click(copyPartBtn);
      await waitFor(() => expect(copied.at(-1)).toBe("眼部组件"));
      expect(uiStore.get().toasts.at(-1)?.message).toContain("已复制部件名「眼部组件」");

      fireEvent.contextMenu(partsView.getByText("左眼虹膜").closest(".l2d-tree-row")!);
      const copyMeshBtn = partsView.getByRole("menuitem", { name: "复制图层名" }) as HTMLButtonElement;
      expect(copyMeshBtn.disabled).toBe(false);
      fireEvent.click(copyMeshBtn);
      await waitFor(() => expect(copied.at(-1)).toBe("左眼虹膜"));
      expect(uiStore.get().toasts.at(-1)?.message).toContain("已复制图层名「左眼虹膜」");
      partsView.unmount();

      // 2. DeformerPanel 右键变形器
      const defView = render(
        <>
          <DeformerPanel />
          <ContextMenuOverlay />
        </>,
      );
      fireEvent.contextMenu(defView.getByText("头部弯曲").closest(".l2d-tree-row")!);
      const copyDefBtn = defView.getByRole("menuitem", { name: "复制变形器名" }) as HTMLButtonElement;
      expect(copyDefBtn.disabled).toBe(false);
      fireEvent.click(copyDefBtn);
      await waitFor(() => expect(copied.at(-1)).toBe("头部弯曲"));
      expect(uiStore.get().toasts.at(-1)?.message).toContain("已复制变形器名「头部弯曲」");
      defView.unmount();

      // 3. 画布单选网格与单选变形器右键菜单
      patchSelection({ meshIds: ["MeshA"], deformerIds: [], partIds: [] });
      const canvasMeshItems = resolveContextMenuItems({
        scope: "canvas",
        clientX: 10,
        clientY: 10,
        readOnly: true,
        agentLocked: true,
      });
      const canvasCopyMesh = canvasMeshItems.find((it) => it.id === "canvas-copy-mesh-name");
      expect(canvasCopyMesh && canvasCopyMesh.kind !== "separator" && !canvasCopyMesh.disabled).toBe(true);
      if (canvasCopyMesh && canvasCopyMesh.kind !== "separator") canvasCopyMesh.onSelect();
      await waitFor(() => expect(copied.at(-1)).toBe("左眼虹膜"));

      patchSelection({ meshIds: [], deformerIds: ["WarpA"], partIds: [] });
      const canvasDefItems = resolveContextMenuItems({
        scope: "canvas",
        clientX: 10,
        clientY: 10,
        readOnly: true,
        agentLocked: true,
      });
      const canvasCopyDef = canvasDefItems.find((it) => it.id === "canvas-copy-deformer-name");
      expect(canvasCopyDef && canvasCopyDef.kind !== "separator" && !canvasCopyDef.disabled).toBe(true);
      if (canvasCopyDef && canvasCopyDef.kind !== "separator") canvasCopyDef.onSelect();
      await waitFor(() => expect(copied.at(-1)).toBe("头部弯曲"));

      // 4. 剪贴板抛错与不可用时显式弹出 error toast
      failMode = "reject";
      installClipboard();
      if (canvasCopyMesh && canvasCopyMesh.kind !== "separator") canvasCopyMesh.onSelect();
      await waitFor(() => {
        const last = uiStore.get().toasts.at(-1);
        expect(last?.level).toBe("error");
        expect(last?.message).toContain("复制图层名失败：denied");
      });

      failMode = "missing";
      installClipboard();
      if (canvasCopyDef && canvasCopyDef.kind !== "separator") canvasCopyDef.onSelect();
      const missingToast = uiStore.get().toasts.at(-1);
      expect(missingToast?.level).toBe("error");
      expect(missingToast?.message).toContain("复制变形器名失败：剪贴板不可用");
    } finally {
      if (origNavClipboard) Object.defineProperty(globalThis.navigator, "clipboard", origNavClipboard);
      else delete (globalThis.navigator as { clipboard?: unknown }).clipboard;
    }
  });
});

describe("工具栏与状态栏按钮功能审计修复", () => {
  test("meshEdit 支持 1->3 内部插点并同步 offsets，且 Delete 仅删除选中顶点不误删网格", () => {
    const newIdx = insertMeshVertexAtWorld("MeshA", 60, 20, { ParamX: 0 });
    expect(newIdx).toBe(4);
    const afterInsert = docStore.get().meshes.find((m) => m.id === "MeshA")!;
    expect(afterInsert.geometry!.positions.length / 2).toBe(5);
    expect(afterInsert.geometry!.indices.length / 3).toBe(4); // 2 拆为 4（1->3 + 1）
    expect(afterInsert.offsets!.cells[1]!.form.deltas.length).toBe(10);
    // 重心插值后偏移值应位于 [10, 20] 之间
    const dx = afterInsert.offsets!.cells[1]!.form.deltas[newIdx! * 2]!;
    expect(dx).toBeGreaterThan(10);
    expect(dx).toBeLessThan(20);

    uiStore.patch({ tool: "meshEdit" });
    patchSelection({ meshIds: ["MeshA"], vertices: { MeshA: [newIdx!] } });
    const ev = new win.KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true });
    dispatchEditorKey(ev as unknown as KeyboardEvent, {});
    const afterDel = docStore.get().meshes.find((m) => m.id === "MeshA");
    expect(afterDel).toBeDefined();
    expect(afterDel!.geometry!.positions.length / 2).toBe(4);
    expect(deleteMeshVertices("MeshA", [0, 1, 2])).toBe(false); // 保护至少保留 3 个顶点
  });

  test("边界插点无零面积三角形，且删除顶点拒绝覆盖域外假三角形", () => {
    // 点击既有顶点应拒绝重复插入。
    expect(insertMeshVertexAtWorld("MeshA", 0, 0, { ParamX: 0 })).toBeNull();

    // 点击顶边中点 (50, 0) 应做边界 1->2 拆分，所有新三角形面积均为正。
    const edgeVert = insertMeshVertexAtWorld("MeshA", 50, 0, { ParamX: 0 });
    expect(edgeVert).toBe(4);
    const afterEdge = docStore.get().meshes.find((m) => m.id === "MeshA")!;
    const p = afterEdge.geometry!.positions;
    const idx = afterEdge.geometry!.indices;
    expect(idx.length / 3).toBe(3);
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const a = idx[t]!;
      const b = idx[t + 1]!;
      const c = idx[t + 2]!;
      const area2 = Math.abs(
        (p[b * 2]! - p[a * 2]!) * (p[c * 2 + 1]! - p[a * 2 + 1]!) -
          (p[b * 2 + 1]! - p[a * 2 + 1]!) * (p[c * 2]! - p[a * 2]!),
      );
      expect(area2).toBeGreaterThan(1e-4);
    }

    // 构造单三角形 + 孤立外部顶点 3，删除顶点 0 时不得生成覆盖域外假三角形 (1,2,3)。
    docStore.update("构造孤立顶点测试网格", (draft) => {
      const m = draft.meshes.find((item) => item.id === "MeshA")!;
      m.geometry = {
        positions: [0, 0, 100, 0, 0, 100, 200, 200],
        uvs: [0, 0, 1, 0, 0, 1, 1, 1],
        indices: [0, 1, 2],
      };
      m.offsets = {
        axes: [{ parameter: "ParamX", keys: [0] }],
        cells: [{ coordinate: [0], form: { deltas: [0, 0, 0, 0, 0, 0, 0, 0] } }],
      };
    });
    const revBefore = docStore.revision;
    expect(deleteMeshVertices("MeshA", [0])).toBe(false);
    expect(docStore.revision).toBe(revBefore);
    expect(docStore.get().meshes.find((m) => m.id === "MeshA")!.geometry!.indices).toEqual([0, 1, 2]);
  });

  test("glue 两点点击创建并选中胶水绑定，deleteGlue 可移除", () => {
    const state: { source: string | null } = { source: null };
    handleGlueCanvasClick(50, 50, state.source, (next) => { state.source = next; });
    expect(state.source).toBe("MeshA");
    handleGlueCanvasClick(150, 50, state.source, (next) => { state.source = next; });
    expect(state.source).toBeNull();
    expect(docStore.get().glues).toHaveLength(1);
    const gid = docStore.get().glues[0]!.id!;
    expect(uiStore.get().selection.glueId).toBe(gid);
    expect(deleteGlue(gid)).toBe(true);
    expect(docStore.get().glues).toHaveLength(0);
  });

  test("套索 Shift 加选 / Alt 减选支持顶点与 Warp 格点；笔刷支持连续涂抹", () => {
    patchSelection({ meshIds: ["MeshA"], deformerIds: ["WarpA"] });
    // 先套索框选左上角顶点 0 与 Warp 控制点 0
    applyLassoSelection([[-10, -10], [10, -10], [10, 10], [-10, 10]], false, false);
    expect(uiStore.get().selection.vertices.MeshA).toEqual([0]);
    expect(uiStore.get().selection.latticeIndices.WarpA).toEqual([0]);

    // Shift 追加右上角顶点 1
    applyLassoSelection([[90, -10], [110, -10], [110, 10], [90, 10]], true, false);
    expect(uiStore.get().selection.vertices.MeshA?.sort()).toEqual([0, 1]);

    // Alt 减选顶点 0
    applyLassoSelection([[-10, -10], [10, -10], [10, 10], [-10, 10]], false, true);
    expect(uiStore.get().selection.vertices.MeshA).toEqual([1]);

    // 笔刷连续涂抹（第 1 笔重置，第 2 笔累加）
    applyBrushSelection(0, 100, 15, false, false);
    applyBrushSelection(100, 100, 15, true, false);
    expect(uiStore.get().selection.vertices.MeshA?.sort()).toEqual([2, 3]);
    expect(uiStore.get().selection.latticeIndices.WarpA?.sort()).toEqual([2, 3]);
  });

  test("按 M 仅切换标注工具不触发截图；editLevel 联动方向键微调步长", () => {
    let captured = 0;
    dispatchEditorKey(
      new win.KeyboardEvent("keydown", { key: "m", code: "KeyM", bubbles: true, cancelable: true }) as unknown as KeyboardEvent,
      { onCaptureAnnotate: () => { captured += 1; } },
    );
    expect(uiStore.get().tool).toBe("annotate");
    expect(captured).toBe(0);

    patchSelection({ meshIds: ["MeshA"], vertices: { MeshA: [0] } });
    uiStore.patch({ editLevel: 1 });
    dispatchEditorKey(
      new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }) as unknown as KeyboardEvent,
      {},
    );
    expect(docStore.get().meshes.find((m) => m.id === "MeshA")!.offsets!.cells[0]!.form.deltas[0]).toBeCloseTo(0.5, 4);

    uiStore.patch({ editLevel: 3 });
    dispatchEditorKey(
      new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }) as unknown as KeyboardEvent,
      {},
    );
    expect(docStore.get().meshes.find((m) => m.id === "MeshA")!.offsets!.cells[0]!.form.deltas[0]).toBeCloseTo(4.5, 4);
  });

  test("状态栏开启实时物理预览时同步唤醒 physicsEnabled", () => {
    uiStore.patch({ physicsEnabled: false, view: { ...uiStore.get().view, physics: false } });
    const view = render(<EditorStatusLine />);
    const physBtn = view.getByRole("button", { name: /实时物理预览/ });
    fireEvent.click(physBtn);
    expect(uiStore.get().view.physics).toBe(true);
    expect(uiStore.get().physicsEnabled).toBe(true);

    // 当 view.physics 已为 true 但物理总开关关闭时，单击一次即可重新激活两者。
    act(() => {
      uiStore.patch({ physicsEnabled: false, view: { ...uiStore.get().view, physics: true } });
    });
    fireEvent.click(physBtn);
    expect(uiStore.get().view.physics).toBe(true);
    expect(uiStore.get().physicsEnabled).toBe(true);
  });

  test("ParameterPanel 渲染进度填充、双击归零、XY 折叠与 agentLocked 禁用", () => {
    docStore.update("补充 XY 参数", (draft) => {
      draft.parameters.push(
        { id: "ParamAngleX", name: "转头左右", min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] },
        { id: "ParamAngleY", name: "抬头低头", min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] },
      );
      draft.parameterLinks.push({ horizontal: "ParamAngleX", vertical: "ParamAngleY" });
    });
    uiStore.patch({
      readOnly: false,
      agentLocked: false,
      paramValues: { ParamX: 0.6, ParamAngleX: 15, ParamAngleY: -12 },
    });

    const view = render(<ParameterPanel />);
    const fills = view.container.querySelectorAll(".l2d-param-fill");
    expect(fills.length).toBeGreaterThanOrEqual(1);
    expect((fills[0] as HTMLElement).style.width).toBe("60%");
    expect((fills[0] as HTMLElement).style.left).toBe("0%");

    // 双击滑轨将 ParamX 复位到默认值 0。
    const firstTrack = view.container.querySelector(".l2d-param-track") as HTMLElement;
    fireEvent.doubleClick(firstTrack);
    expect(uiStore.get().paramValues.ParamX).toBe(0);

    // XY 控制器支持折叠/展开与双击归零。
    const xyHead = view.container.querySelector(".l2d-xy-head") as HTMLButtonElement;
    expect(xyHead.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(xyHead);
    expect(xyHead.getAttribute("aria-expanded")).toBe("false");
    expect(view.container.querySelector(".l2d-xy-pad")).toBeNull();
    fireEvent.click(xyHead);
    const xyPad = view.container.querySelector(".l2d-xy-pad") as HTMLElement;
    expect(xyPad).toBeTruthy();
    fireEvent.doubleClick(xyPad);
    expect(uiStore.get().paramValues.ParamAngleX).toBe(0);
    expect(uiStore.get().paramValues.ParamAngleY).toBe(0);

    // readOnly=false 且 agentLocked=true 时全部写按钮与归零均禁用。
    act(() => {
      uiStore.patch({ readOnly: false, agentLocked: true });
    });
    expect((view.getByTestId("l2d-param-create-toggle") as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByTitle("删除参数 ParamX") as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByRole("button", { name: "归零" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

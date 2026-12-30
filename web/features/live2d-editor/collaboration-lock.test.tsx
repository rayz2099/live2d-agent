import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createEmptyProject, RGB_BLACK, RGB_WHITE } from "../../../packages/live2d-editor/src/core/model";
import { dispatchEditorKey } from "../../../packages/live2d-editor/src/editor/keyDispatch";
import { DeformerPanel } from "../../../packages/live2d-editor/src/editor/panels/DeformerPanel";
import { ParameterPanel } from "../../../packages/live2d-editor/src/editor/panels/ParameterPanel";
import { PartsPanel } from "../../../packages/live2d-editor/src/editor/panels/PartsPanel";
import { TimelinePanel } from "../../../packages/live2d-editor/src/editor/panels/TimelinePanel";
import { EditorStatusLine } from "../../../packages/live2d-editor/src/editor/StatusLine";
import { ViewportController } from "../../../packages/live2d-editor/src/editor/viewport/controller";
import { setTelemetryCursor, setTelemetryFps } from "../../../packages/live2d-editor/src/editor/viewport/telemetry";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { createEmptySelection, DEFAULT_VIEW_FLAGS, uiStore } from "../../../packages/live2d-editor/src/store/ui";
import { Live2dEditorHost } from "../../../packages/live2d-editor/src/index";
import { TopCollaborationStatus } from "./workbench-bars";

const win = new Window({ url: "http://localhost/projects/lock-test" });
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

const { act, render, fireEvent, cleanup } = await import("@testing-library/react");

function seedProject() {
  const proj = createEmptyProject(800, 800);
  proj.parameters.push({ id: "ParamAngleX", name: "转头", min: -30, max: 30, default: 0, blend: false, repeat: false, keys: [-30, 0, 30] });
  proj.parameterTree.push({ kind: "param", id: "ParamAngleX" });
  proj.parts.push({
    id: "PartBody",
    name: "身体",
    children: [],
    drawOrder: 500,
    visible: true,
    sketch: false,
    selectable: true,
    groupMode: "PASS_THROUGH",
    composite: { blend: "NORMAL", alphaBlend: "OVER", maskedBy: [], maskedByParts: [], invertMask: false, opacity: 1, multiply: { ...RGB_WHITE }, screen: { ...RGB_BLACK } },
    channels: {},
    shapes: [],
  });
  proj.rootChildren.push({ kind: "part", id: "PartBody" });
  proj.deformers.push({
    kind: "rotation",
    id: "RotHead",
    name: "头旋转",
    parent: null,
    part: null,
    channels: {},
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: true,
    visible: true,
    enabled: true,
    baseAngle: 0,
    flipX: false,
    flipY: false,
    handleLength: 60,
    pivot: { axes: [], cells: [{ coordinate: [], form: { x: 400, y: 400, angle: 0, scale: 1 } }] },
    shapes: [],
  });
  proj.clips.push({
    id: "Clip_1",
    name: "待机",
    group: "Default",
    file: "idle.motion3.json",
    duration: 4,
    fps: 30,
    loop: true,
    fadeIn: 0.5,
    fadeOut: 0.5,
    curves: [
      {
        parameter: "ParamAngleX",
        startTime: 0,
        startValue: 0,
        segments: [{ kind: "linear", time: 2, value: 10 }],
        fadeIn: null,
        fadeOut: null,
      },
    ],
    events: [],
    targetCurves: [],
  });
  docStore.replaceProject(proj);
  uiStore.patch({
    mode: "animation",
    tool: "select",
    activeClipId: "Clip_1",
    readOnly: false,
    agentLocked: false,
    lockMessage: null,
    playing: false,
    time: 0,
    paramValues: { ParamAngleX: 0 },
    selection: createEmptySelection(),
    view: { ...DEFAULT_VIEW_FLAGS },
    toasts: [],
  });
  setTelemetryCursor(null);
  setTelemetryFps(null);
}

beforeEach(() => {
  seedProject();
  (win as unknown as { confirm: () => boolean }).confirm = () => true;
});

afterEach(() => {
  cleanup();
});

afterAll(() => {
  for (const k of GLOBAL_NAMES) {
    const desc = originals.get(k);
    if (desc) Object.defineProperty(globalThis, k, desc);
    else Reflect.deleteProperty(globalThis, k);
  }
  void win.happyDOM.close();
});

describe("Turn 级协作锁、顶部 Status Line 与画布光标边界", () => {
  test("EditorStatusLine 移出画布显示 —，并展示协作锁、停止接管与撤销本轮修改按钮", () => {
    let stopped = 0;
    let rolledBack = 0;
    const baseBridge = {
      loading: false,
      hydrated: true,
      error: "",
      stageMode: "editor" as const,
      lease: { activeLeaseId: "lease-1", holderClientId: "me", clientId: "me", hasLease: true },
      agentLock: { locked: true, op: "l2d_motion_ops", label: "编辑曲线" },
      canvasContext: {} as never,
      checkpoints: [],
      psdSyncAvailable: false,
      saving: false,
      dirty: false,
      lastSavedAt: null,
      lastExport: null,
    };

    const view = render(
      <EditorStatusLine
        leftSlot={
          <TopCollaborationStatus
            bridgeState={baseBridge}
            agentLocked
            externalBusy={false}
            lockPhase="编辑曲线"
            elapsedSec={4}
            canStop
            turnRollbackSteps={0}
            onStopAndTakeover={() => { stopped += 1; }}
            onUndoAiTurn={() => { rolledBack += 1; }}
            onTakeoverLease={() => {}}
          />
        }
      />,
    );
    expect(view.getByTestId("l2d-status-cursor").textContent).toBe("—");
    expect(view.getByTestId("l2d-status-fps").textContent).toBe("待机");
    expect(view.container.querySelectorAll(".l2d-statusline button.is-active, .l2d-statusline button.is-warn").length).toBe(0);
    act(() => {
      setTelemetryFps(120);
    });
    expect(view.getByTestId("l2d-status-fps").textContent).toBe("120 帧/秒");
    act(() => {
      setTelemetryFps(null);
      uiStore.patch({ view: { ...DEFAULT_VIEW_FLAGS, clipping: false } });
    });
    expect(view.container.querySelectorAll(".l2d-statusline button.is-warn").length).toBe(1);
    act(() => {
      uiStore.patch({ view: DEFAULT_VIEW_FLAGS });
    });
    expect(view.getByTestId("l2d-agent-write-lock-badge").textContent).toContain("编辑曲线");
    fireEvent.click(view.getByTestId("l2d-stop-takeover-btn"));
    expect(stopped).toBe(1);

    view.rerender(
      <EditorStatusLine
        leftSlot={
          <TopCollaborationStatus
            bridgeState={{ ...baseBridge, agentLock: { locked: false } }}
            agentLocked={false}
            externalBusy={false}
            lockPhase=""
            elapsedSec={0}
            canStop={false}
            turnRollbackSteps={3}
            onStopAndTakeover={() => {}}
            onUndoAiTurn={() => { rolledBack += 1; }}
            onTakeoverLease={() => {}}
          />
        }
      />,
    );
    fireEvent.click(view.getByTestId("l2d-undo-ai-turn-btn"));
    expect(rolledBack).toBe(1);
  });

  test("锁定期间 keyDispatch 放行动画只读播放、拦截写快捷键并保留缩放与红线标注", () => {
    uiStore.patch({ mode: "animation", playing: false, agentLocked: true, readOnly: true, camera: { x: 0, y: 0, zoom: 1 }, toasts: [] });
    let captured = 0;
    const makeKey = (key: string, code: string, extra: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean } = {}) =>
      new win.KeyboardEvent("keydown", { key, code, cancelable: true, ...extra }) as unknown as KeyboardEvent;

    dispatchEditorKey(makeKey(" ", "Space"), { onCaptureAnnotate: () => { captured += 1; } });
    expect(uiStore.get().playing).toBe(true);

    dispatchEditorKey(makeKey("z", "KeyZ", { ctrlKey: true }), {});
    expect(uiStore.get().toasts.length).toBeGreaterThan(0);

    dispatchEditorKey(makeKey("m", "KeyM"), { onCaptureAnnotate: () => { captured += 1; } });
    expect(uiStore.get().tool).toBe("annotate");
    // M 键仅切换至标注工具，不再误触发截图回调
    expect(captured).toBe(0);

    dispatchEditorKey(makeKey("=", "Equal", { ctrlKey: true }), {});
    expect(uiStore.get().camera.zoom).toBeGreaterThan(1);
  });

  test("ViewportController 在 pointerleave 时清空 cursorWorld，且默认 select 工具下 pointermove 不触发重绘或布局回流", () => {
    const host = win.document.createElement("div") as unknown as HTMLElement;
    Object.defineProperty(host, "clientWidth", { value: 400 });
    Object.defineProperty(host, "clientHeight", { value: 300 });
    let rectCalls = 0;
    host.getBoundingClientRect = () => {
      rectCalls += 1;
      return { left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300, x: 0, y: 0, toJSON() {} };
    };
    let dirtyCalls = 0;
    const ctrl = new ViewportController(host, () => { dirtyCalls += 1; });
    ctrl.attach();
    const callsAfterAttach = rectCalls;

    host.dispatchEvent(new win.PointerEvent("pointerenter", { clientX: 200, clientY: 150 }) as unknown as Event);
    expect(ctrl.cursorWorld).not.toBeNull();
    const callsBeforeMove = rectCalls;
    for (let i = 0; i < 10; i++) {
      win.dispatchEvent(new win.PointerEvent("pointermove", { clientX: 100 + i * 10, clientY: 120, target: host } as EventInit));
    }
    expect(rectCalls).toBe(callsBeforeMove);
    expect(callsAfterAttach).toBeGreaterThanOrEqual(1);
    expect(dirtyCalls).toBe(0);

    host.dispatchEvent(new win.PointerEvent("pointerleave") as unknown as Event);
    expect(ctrl.cursorWorld).toBeNull();
    expect(dirtyCalls).toBe(0);
    win.dispatchEvent(new win.PointerEvent("pointermove", { clientX: 999, clientY: 999 }));
    expect(ctrl.cursorWorld).toBeNull();
    ctrl.detach();
  });

  test("四大面板 CRUD（复制/改时长/删 Clip/删轨道/删部件/删变形器/新建删除参数）与锁态禁用", () => {
    const tl = render(<TimelinePanel />);
    // 加锁瞬间自动关闭重命名输入框，堵住锁前打开→锁后 Enter 写 docStore 漏口
    const origClipName = docStore.get().clips[0]!.name;
    fireEvent.click(tl.getByTitle("重命名当前片段"));
    const renameInput = tl.getByLabelText("重命名动画片段");
    act(() => {
      uiStore.patch({ agentLocked: true, readOnly: true });
    });
    expect(tl.queryByLabelText("重命名动画片段")).toBeNull();
    fireEvent.change(renameInput, { target: { value: "不应生效" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    expect(docStore.get().clips[0]!.name).toBe(origClipName);
    act(() => {
      uiStore.patch({ agentLocked: false, readOnly: false });
    });

    fireEvent.click(tl.getByTestId("l2d-clip-duplicate-btn"));
    expect(docStore.get().clips).toHaveLength(2);
    fireEvent.change(tl.getByLabelText("动画时长"), { target: { value: "8" } });
    expect(docStore.get().clips[1]?.duration).toBe(8);
    fireEvent.click(tl.getByTestId("l2d-clip-delete-btn"));
    expect(docStore.get().clips).toHaveLength(1);
    fireEvent.click(tl.getByTitle("删除轨道 转头"));
    expect(docStore.get().clips[0]?.curves).toHaveLength(0);
    cleanup();

    const parts = render(<PartsPanel />);
    fireEvent.click(parts.getByTitle("删除部件 身体"));
    expect(docStore.get().parts).toHaveLength(0);
    cleanup();

    const defs = render(<DeformerPanel />);
    fireEvent.click(defs.getByTitle("删除变形器 头旋转"));
    expect(docStore.get().deformers).toHaveLength(0);
    cleanup();

    const params = render(<ParameterPanel />);
    fireEvent.click(params.getByTestId("l2d-param-create-toggle"));
    fireEvent.click(params.getByRole("button", { name: "创建" }));
    expect(docStore.get().parameters.some((p) => p.id === "ParamCustom")).toBe(true);
    fireEvent.click(params.getByTitle("删除参数 ParamCustom"));
    expect(docStore.get().parameters.some((p) => p.id === "ParamCustom")).toBe(false);

    act(() => {
      uiStore.patch({ agentLocked: true, readOnly: true });
    });
    expect((params.getByTestId("l2d-param-create-toggle") as HTMLButtonElement).disabled).toBe(true);
    expect((params.getByRole("button", { name: "归零" }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("agentLocked=true 时顶栏「图层」tab 保持可点击并触发 onStageModeChange('decompose')", () => {
    const switched: string[] = [];
    const view = render(
      <Live2dEditorHost
        projectName="lock-test"
        stageMode="editor"
        agentLocked
        readOnly
        onStageModeChange={(next) => {
          switched.push(next);
        }}
      />,
    );
    const layerTab = view.getByRole("tab", { name: "图层与修图" }) as HTMLButtonElement;
    expect(layerTab.disabled).toBe(false);
    fireEvent.click(layerTab);
    expect(switched).toEqual(["decompose"]);
  });
});

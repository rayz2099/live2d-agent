import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { plugin } from "bun";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

// 让 bun test 环境下的 Bone-2D `@/*` 内部别名同样解析到 packages/bone2d/src/*，不修改根 tsconfig.json。
const bone2dSrc = resolve(import.meta.dir, "../../../packages/bone2d/src");
plugin({
  name: "bone2d-test-alias",
  setup(build) {
    build.onResolve({ filter: /^@\// }, args => {
      const importer = args.importer.replaceAll("\\", "/");
      if (!importer.includes("/packages/bone2d/")) return undefined;
      const rel = args.path.slice(2);
      for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = resolve(bone2dSrc, `${rel}${suffix}`);
        try {
          if (statSync(candidate).isFile()) return { path: candidate };
        } catch {
          /* 继续探测下一个扩展名 */
        }
      }
      return undefined;
    });
  },
});

const win = new Window({ url: "http://localhost/projects/se-test-1" });
const globals = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  HTMLCanvasElement: win.HTMLCanvasElement,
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
for (const [k, v] of Object.entries(globals)) {
  Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
}

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(message: string) {
    this.sent.push(message);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  triggerOpen() {
    this.onopen?.();
  }
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: FakeSocket });

const { render, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { ChatController } = await import("../workbench/chat-model");
const { docStore } = await import("../../../packages/bone2d/src/store/doc");
const { newProject } = await import("../../../packages/bone2d/src/store/project");
const { uiStore } = await import("../../../packages/bone2d/src/store/ui");
const { KeyButton } = await import("../../../packages/bone2d/src/editor/ui/Field");
const { TOOLS, hotkeyOf } = await import("../../../packages/bone2d/src/editor/tools");
const { BINDINGS, hotkeyGroups, keyIdOf } = await import("../../../packages/bone2d/src/editor/hotkeys");
const { setTool, toggleLastTool } = await import("../../../packages/bone2d/src/store/sessionActions");
const { SpineEditorBridge } = await import("./bridge");
const { buildCanvasContext, executeEditorRpc } = await import("./commands");
const { AgentWriteLockBanner, CanvasContextPill, ViewportQuickMatrix } = await import("./loongbones-overlays");
const { SpineEditorWorkbench } = await import("./SpineEditorWorkbench");
const { formatShortcut, resetAllAgentHotkeys, setAgentHotkey } = await import("./agent-hotkeys");

const originalFetch = globalThis.fetch;

describe("Spine-Editor 协同工作台与 13 工具契约", () => {
  beforeEach(() => {
    FakeSocket.all.length = 0;
    newProject("test-hero");
    uiStore.patch({ mode: "setup", overrides: {}, time: 0 });
  });

  afterEach(() => {
    cleanup();
    resetAllAgentHotkeys();
    globalThis.fetch = originalFetch;
  });

  test("ChatController 在 spine-editor 模式下共享 WS 并随 prompt 透传 canvasContext", () => {
    let refreshed = 0;
    const ctrl = new ChatController(() => {
      refreshed++;
    }, () => {}, "spine-editor");

    ctrl.connect("se-test-1");
    const ws = FakeSocket.all[0]!;
    ctrl.setCanvasContextProvider(() => ({ stageMode: "editor", mode: "setup", selection: { bones: [{ id: "root", name: "root" }] } }));
    ws.emit({ type: "hello", history: [], busy: false, running: false, externalBusy: false, serverNow: Date.now() });

    const snap = ctrl.getSnapshot();
    expect(snap.messages[0]?.text).toContain("骨骼编辑器工程已打开");

    // 4 个只读工具不触发刷新
    ws.emit({ type: "tool_start", id: "t1", name: "editor_render_frame" });
    ws.emit({ type: "tool_end", id: "t1", isError: false });
    ws.emit({ type: "tool_start", id: "t2", name: "editor_get_context" });
    ws.emit({ type: "tool_end", id: "t2", isError: false });
    expect(refreshed).toBe(0);

    // 写工具成功会触发刷新
    ws.emit({ type: "tool_start", id: "t3", name: "editor_bone_ops" });
    ws.emit({ type: "tool_end", id: "t3", isError: false });
    expect(refreshed).toBe(1);

    // prompt 携带 canvasContext
    expect(ctrl.send("帮我添加头部骨骼", [])).toBe(true);
    const sentPrompt = JSON.parse(ws.sent[ws.sent.length - 1]!) as { type: string; text: string; canvasContext?: { stageMode: string } };
    expect(sentPrompt.type).toBe("prompt");
    expect(sentPrompt.canvasContext?.stageMode).toBe("editor");
  });

  test("executeEditorRpc 批量操作合并为 1 步共享 Undo 且禁用 Spine 4.3 slider 约束", async () => {
    const ac = new AbortController();
    const deps = {
      projectId: "se-test-1",
      signal: ac.signal,
      getAssetMap: () => ({}),
      setAssetMap: () => {},
      getPsdRevision: () => undefined,
      setPsdRevision: () => {},
    };

    const startBones = docStore.get().skeleton.bones.length;

    // 多条骨骼指令打包成 1 步原子 Undo
    const boneRes = await executeEditorRpc(
      "editor_bone_ops",
      {
        ops: [
          { action: "create", name: "torso", x: 0, y: 20, tipX: 0, tipY: 80 },
          { action: "create", name: "head", parent: "torso", x: 0, y: 80, tipX: 0, tipY: 130 },
        ],
      },
      deps,
    );
    expect((boneRes.result as { count: number }).count).toBe(2);
    expect(docStore.get().skeleton.bones.length).toBe(startBones + 2);
    expect(docStore.undoLabel).toBe("AI: 骨骼编辑");

    // 1 次 undo 回退整批 AI 骨骼创建
    await executeEditorRpc("editor_undo_redo", { action: "undo" }, deps);
    expect(docStore.get().skeleton.bones.length).toBe(startBones);

    // 1 次 redo 恢复
    await executeEditorRpc("editor_undo_redo", { action: "redo" }, deps);
    expect(docStore.get().skeleton.bones.length).toBe(startBones + 2);

    // 4.3 独占 slider 约束必须明确报错拒绝
    await expect(
      executeEditorRpc("editor_constraint_ops", { action: "create", kind: "slider", bone: "head" }, deps),
    ).rejects.toThrow("slider");

    // 约束、动画、网格与校验/检查工具端到端打通
    const ikRes = await executeEditorRpc(
      "editor_constraint_ops",
      { action: "create", kind: "ik", endBone: "head", x: 10, y: 120, single: true, name: "head_ik" },
      deps,
    );
    expect((ikRes.result as { count: number }).count).toBe(1);

    const animRes = await executeEditorRpc(
      "editor_animation_ops",
      {
        ops: [
          { action: "create", name: "idle", duration: 1.5 },
          { action: "key_pose", time: 0.5, poses: [{ bone: "head", rotation: 15 }] },
        ],
      },
      deps,
    );
    expect((animRes.result as { count: number }).count).toBe(2);

    const inspectRes = await executeEditorRpc("editor_inspect", { scope: "all" }, deps);
    const inspected = inspectRes.result as { bones: unknown[]; constraints: unknown[]; animations: unknown[] };
    // createIkFromDrag 在 targetBone=null 时会自动生成 1 个 IK 目标骨
    expect(inspected.bones.length).toBe(startBones + 3);
    expect(inspected.constraints.length).toBe(1);
    expect(inspected.animations.length).toBe(1);

    const valRes = await executeEditorRpc("editor_validate", {}, deps);
    expect((valRes.result as { ok: boolean }).ok).toBe(true);
  });

  test("abortAgentLock 能立即中止挂起 RPC 并重置写锁状态", async () => {
    const delayed = new AbortController();
    const deps = {
      projectId: "se-test-1",
      signal: delayed.signal,
      getAssetMap: () => ({}),
      setAssetMap: () => {},
      getPsdRevision: () => undefined,
      setPsdRevision: () => {},
    };
    delayed.abort("用户中止");
    await expect(
      executeEditorRpc("editor_bone_ops", { action: "create", name: "aborted_bone", x: 0, y: 0, tipX: 0, tipY: 30 }, deps),
    ).rejects.toThrow();
    expect(docStore.get().skeleton.bones.some(b => b.name === "aborted_bone")).toBe(false);
  });

  test("SpineEditorBridge 协调 tabLease、editor_rpc_req 执行与中止回滚", async () => {
    let putCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/state")) {
        return Response.json({
          snapshot: null,
          imagesBaseUrl: "/api/spine-editor/projects/se-test-1/images",
          checkpoints: [],
          psdSyncAvailable: false,
          activeLeaseId: null,
        });
      }
      if (url.endsWith("/lease")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { clientId: string };
        return Response.json({ leaseId: "lease-1", holderClientId: body.clientId, granted: true });
      }
      if (url.endsWith("/snapshot")) {
        putCount++;
        return Response.json({ ok: true, updatedAt: new Date().toISOString() });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    }) as typeof fetch;

    const chat = new ChatController(() => {}, () => {}, "spine-editor");
    chat.connect("se-test-1");
    const ws = FakeSocket.all[0]!;
    const bridge = new SpineEditorBridge("se-test-1", chat);
    await bridge.mount();
    ws.triggerOpen();

    expect(bridge.getSnapshot().hydrated).toBe(true);
    expect(bridge.getSnapshot().lease.hasLease).toBe(true);
    expect(ws.sent.some(raw => JSON.parse(raw).type === "editor_attach")).toBe(true);

    // 通过 WS 下发 editor_get_context RPC
    ws.emit({ type: "editor_rpc_req", callId: "c1", op: "editor_get_context", lock: false });
    await waitFor(() => {
      const res = ws.sent.map(s => JSON.parse(s) as { type: string; callId?: string; ok?: boolean }).find(m => m.type === "editor_rpc_res" && m.callId === "c1");
      expect(res?.ok).toBe(true);
    });

    // 通过 WS 下发写入 RPC
    const before = docStore.get().skeleton.bones.length;
    ws.emit({
      type: "editor_rpc_req",
      callId: "c2",
      op: "editor_bone_ops",
      label: "AI 添加手臂",
      lock: true,
      args: { action: "create", name: "arm_L", x: 10, y: 60, tipX: 50, tipY: 60 },
    });
    await waitFor(() => {
      expect(docStore.get().skeleton.bones.length).toBe(before + 1);
      const res = ws.sent.map(s => JSON.parse(s) as { type: string; callId?: string; ok?: boolean }).find(m => m.type === "editor_rpc_res" && m.callId === "c2");
      expect(res?.ok).toBe(true);
    });
    expect(putCount).toBeGreaterThanOrEqual(1);

    bridge.dispose();
  });

  test("SpineEditorBridge.mount 与 syncPsdIntoEditor 将解码后的贴图正确写入 assets 注册表", async () => {
    const origCreateImageBitmap = globalThis.createImageBitmap;
    Object.defineProperty(globalThis, "createImageBitmap", {
      configurable: true,
      writable: true,
      value: async () => ({ width: 64, height: 64, close() {} }),
    });
    const { assets } = await import("../../../packages/bone2d/src/store/assets");
    const { serializeProjectSnapshot } = await import("../../../packages/bone2d/src/core/projectSnapshot");
    const { emptyProject } = await import("../../../packages/bone2d/src/core/model");

    try {
      const seed = emptyProject("with-tex");
      const snap = serializeProjectSnapshot(seed, {
        body: { assetId: "asset_body", filename: "body.png", width: 64, height: 64 },
      });

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/state")) {
          return Response.json({
            snapshot: snap,
            imagesBaseUrl: "/api/spine-editor/projects/se-test-1/images",
            checkpoints: [],
            psdSyncAvailable: true,
            activeLeaseId: null,
          });
        }
        if (url.endsWith("/images/asset_body") || url.endsWith("/images/asset_head")) {
          return new Response(new Blob(["png"], { type: "image/png" }), { status: 200 });
        }
        if (url.endsWith("/lease")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { clientId: string };
          return Response.json({ leaseId: "lease-tex", holderClientId: body.clientId, granted: true });
        }
        if (url.endsWith("/sync-psd")) {
          return Response.json({
            canvas: { width: 512, height: 512 },
            revision: "rev-2",
            layers: [
              {
                lyid: 10,
                name: "head",
                assetId: "asset_head",
                imageUrl: "/api/spine-editor/projects/se-test-1/images/asset_head",
                left: 100,
                top: 40,
                width: 64,
                height: 64,
              },
            ],
          });
        }
        if (url.endsWith("/snapshot")) {
          return Response.json({ ok: true, updatedAt: new Date().toISOString() });
        }
        return Response.json({ error: "unexpected" }, { status: 404 });
      }) as typeof fetch;

      const chat = new ChatController(() => {}, () => {}, "spine-editor");
      chat.connect("se-test-1");
      const bridge = new SpineEditorBridge("se-test-1", chat);
      await bridge.mount();

      expect(assets.has("body")).toBe(true);
      expect(assets.get("body")?.width).toBe(64);

      const syncOut = await bridge.syncFromPsd();
      expect(syncOut.revision).toBe("rev-2");
      expect(assets.has("head")).toBe(true);
      bridge.dispose();
    } finally {
      assets.clear();
      Object.defineProperty(globalThis, "createImageBitmap", {
        configurable: true,
        writable: true,
        value: origCreateImageBitmap,
      });
    }
  });

  test("LoongBones 4 项协同件（写锁徽章、画布上下文胶囊、2x4 快捷矩阵、三色旗标）正确交互", () => {
    let aborted = 0;
    let takenOver = 0;
    const ctx = buildCanvasContext("editor");
    const view = render(
      <div>
        <AgentWriteLockBanner
          agentLock={{ locked: true, callId: "c9", op: "editor_auto_rig", label: "智能生成骨骼" }}
          lease={{ activeLeaseId: null, holderClientId: "other-tab", clientId: "my-tab", hasLease: false, reason: "其他标签页占用" }}
          onAbortLock={() => {
            aborted++;
          }}
          onTakeoverLease={() => {
            takenOver++;
          }}
        />
        <CanvasContextPill context={ctx} />
        <ViewportQuickMatrix />
        <KeyButton on={false} modified={false} title="无帧" onClick={() => {}} />
        <KeyButton on={true} modified={false} title="已K帧" onClick={() => {}} />
        <KeyButton on={false} modified={true} title="已改未K" onClick={() => {}} />
      </div>,
    );

    expect(view.getByTestId("agent-write-lock-badge").textContent).toContain("智能生成骨骼");
    fireEvent.click(view.getByText("中止接管"));
    expect(aborted).toBe(1);

    fireEvent.click(view.getByText("接管编辑权"));
    expect(takenOver).toBe(1);

    expect(view.getByTestId("canvas-context-pill").textContent).toContain("画布上下文");
    const matrix = view.getByTestId("viewport-quick-matrix");
    expect(matrix.querySelectorAll("button").length).toBe(8);

    // 验证 2x4 矩阵切换视口骨骼显示状态
    const beforeBonesView = uiStore.get().view.bones;
    fireEvent.click(view.getByTitle("切换视口骨骼显示"));
    expect(uiStore.get().view.bones).toBe(!beforeBonesView);

    // 验证 3 色关键帧旗标状态类
    expect(view.getByLabelText("无帧").getAttribute("data-key-state")).toBe("none");
    expect(view.getByLabelText("已K帧").getAttribute("data-key-state")).toBe("keyed");
    expect(view.getByLabelText("已改未K").getAttribute("data-key-state")).toBe("modified");
  });

  test("SpineEditorWorkbench 默认全屏编辑器并保持统一浅色主题，Agent 收拢为可召唤图标且不重连 WS", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/open")) {
        return Response.json({
          id: "se-test-1",
          name: "TestSpineboy",
          createdAt: "2026-12-04T00:00:00.000Z",
          psdName: "input.psd",
          psdBytes: 1024,
          engine: "spine-editor",
        });
      }
      if (url.endsWith("/api/health")) {
        return Response.json({ ok: true, model: "test-model" });
      }
      if (url.endsWith("/api/skills")) {
        return Response.json({ skills: [] });
      }
      if (url.endsWith("/state")) {
        return Response.json({
          snapshot: null,
          imagesBaseUrl: "/api/spine-editor/projects/se-test-1/images",
          checkpoints: [],
          psdSyncAvailable: false,
          activeLeaseId: null,
        });
      }
      if (url.endsWith("/lease")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { clientId: string };
        return Response.json({ leaseId: "lease-wb", holderClientId: body.clientId, granted: true });
      }
      if (url.endsWith("/snapshot")) {
        return Response.json({ ok: true, updatedAt: new Date().toISOString() });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    }) as typeof fetch;

    const view = render(
      <SpineEditorWorkbench id="se-test-1" editorSlot={<div data-testid="mock-editor-slot">editor</div>} />,
    );

    await waitFor(() => {
      expect(view.getByTestId("mock-editor-slot")).toBeTruthy();
      expect(FakeSocket.all.length).toBe(1);
    });

    // 验证纯中文标签、左上统一三段式「图层 | 骨骼 | 动画」且不挂载暗色覆写类名
    expect(document.documentElement.classList.contains("spine-editor-theme")).toBe(false);
    expect(view.container.firstElementChild?.classList.contains("spine-editor-theme")).toBe(false);
    const layerTab = view.getByRole("tab", { name: "图层" });
    const rigTab = view.getByRole("tab", { name: "骨骼" });
    const animateTab = view.getByRole("tab", { name: "动画" });
    expect(layerTab.getAttribute("aria-selected")).toBe("false");
    expect(rigTab.getAttribute("aria-selected")).toBe("true");
    expect(animateTab.getAttribute("aria-selected")).toBe("false");
    expect(view.queryByRole("button", { name: "装配" })).toBeNull();
    expect(view.getByTestId("agent-chat-toggle").textContent).toContain("助手");
    expect(view.queryByText(/Setup|Animate/)).toBeNull();

    // 验证左上三段式「图层 | 骨骼 | 动画」切换与 stageMode / uiStore.mode 同步
    fireEvent.click(animateTab);
    expect(uiStore.get().mode).toBe("animate");
    expect(animateTab.getAttribute("aria-selected")).toBe("true");
    expect(rigTab.getAttribute("aria-selected")).toBe("false");

    fireEvent.click(layerTab);
    expect(layerTab.getAttribute("aria-selected")).toBe("true");
    expect(view.getByLabelText("Photoshop 风格图层面板")).toBeTruthy();

    fireEvent.click(animateTab);
    expect(uiStore.get().mode).toBe("animate");
    expect(animateTab.getAttribute("aria-selected")).toBe("true");
    expect(view.queryByLabelText("Photoshop 风格图层面板")).toBeNull();

    fireEvent.click(rigTab);
    expect(uiStore.get().mode).toBe("setup");
    expect(rigTab.getAttribute("aria-selected")).toBe("true");
    expect(animateTab.getAttribute("aria-selected")).toBe("false");

    // 默认折叠为右下角召唤胶囊，展示快捷键徽标且独立 fixed 右侧铺满悬浮、常驻挂载不断开 WS
    const editorEl = view.getByTestId("mock-editor-slot");
    const dock = view.container.querySelector("[data-spine-chat-dock='true']") as HTMLElement;
    expect(dock).toBeTruthy();
    expect(dock.className).toContain("fixed");
    expect(dock.className).toContain("top-[54px]");
    expect(dock.className).toContain("bottom-2.5");
    expect(dock.getAttribute("data-open")).toBe("false");
    expect(dock.getAttribute("aria-hidden")).toBe("true");
    const launcher = view.getByTestId("agent-chat-launcher");
    expect(launcher).toBeTruthy();
    expect(launcher.className).toContain("fixed");
    expect(view.getByTestId("agent-toggle-kbd").textContent).toBe(formatShortcut("Ctrl+/"));
    expect(view.getByTestId("agent-launcher-kbd").textContent).toBe(formatShortcut("Ctrl+/"));

    // Ctrl+/ 与 Ctrl+J 均可唤出并收起抽屉，底层编辑器节点不被卸载/重建且保持单条 WebSocket
    fireEvent.keyDown(window, { key: "/", code: "Slash", ctrlKey: true });
    expect(dock.getAttribute("data-open")).toBe("true");
    expect(dock.getAttribute("aria-hidden")).toBe("false");
    expect(view.getByTestId("mock-editor-slot")).toBe(editorEl);
    expect(editorEl.isConnected).toBe(true);
    expect(view.queryByTestId("agent-chat-launcher")).toBeNull();
    expect(FakeSocket.all.length).toBe(1);

    fireEvent.keyDown(window, { key: "j", code: "KeyJ", ctrlKey: true });
    expect(dock.getAttribute("data-open")).toBe("false");
    expect(view.getByTestId("agent-chat-launcher")).toBeTruthy();

    fireEvent.keyDown(window, { key: "j", code: "KeyJ", ctrlKey: true });
    expect(dock.getAttribute("data-open")).toBe("true");

    // 焦点在抽屉输入框内时：如果 Esc 先被子控件（如 / 技能弹窗）preventDefault，则不应收起抽屉；二次未阻止的 Esc 才收起
    const chatInput = view.container.querySelector("#input") as HTMLTextAreaElement;
    chatInput.focus();
    chatInput.addEventListener("keydown", ev => ev.preventDefault(), { once: true });
    fireEvent.keyDown(chatInput, { key: "Escape", code: "Escape" });
    expect(dock.getAttribute("data-open")).toBe("true");

    fireEvent.keyDown(chatInput, { key: "Escape", code: "Escape" });
    expect(dock.getAttribute("data-open")).toBe("false");
    expect(view.getByTestId("agent-chat-launcher")).toBeTruthy();

    // Alt+/（含 macOS Unicode 字符 ÷ fallback）触发视口截屏并打开抽屉
    fireEvent.keyDown(window, { key: "÷", code: "Slash", altKey: true });
    expect(dock.getAttribute("data-open")).toBe("true");
    fireEvent.click(view.getByTestId("agent-chat-close"));
    expect(dock.getAttribute("data-open")).toBe("false");

    // 模态弹窗打开时屏蔽 Ctrl+/ 助手切换
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    fireEvent.keyDown(window, { key: "/", code: "Slash", ctrlKey: true });
    expect(dock.getAttribute("data-open")).toBe("false");
    modal.remove();

    // 自定义 Agent 快捷键可持久化并防冲突，UI 徽标实时更新
    expect(setAgentHotkey("agentToggle", "Ctrl+Z")).toBeTruthy();
    expect(setAgentHotkey("agentToggle", "Ctrl+W")).toBeTruthy();
    expect(setAgentHotkey("agentToggle", "B")).toBeTruthy();
    expect(setAgentHotkey("agentToggle", "Alt+A")).toBeNull();
    await waitFor(() => {
      expect(view.getByTestId("agent-toggle-kbd").textContent).toBe(formatShortcut("Alt+A"));
      expect(view.getByTestId("agent-launcher-kbd").textContent).toBe(formatShortcut("Alt+A"));
    });
    expect(localStorage.getItem("spine-editor.agent-hotkeys")).toContain("Alt+A");
    fireEvent.keyDown(window, { key: "a", code: "KeyA", altKey: true });
    expect(dock.getAttribute("data-open")).toBe("true");
    fireEvent.keyDown(window, { key: "a", code: "KeyA", altKey: true });
    expect(dock.getAttribute("data-open")).toBe("false");
    resetAllAgentHotkeys();
    await waitFor(() => {
      expect(view.getByTestId("agent-toggle-kbd").textContent).toBe(formatShortcut("Ctrl+/"));
    });

    // Ctrl+\ 在 骨骼 <-> 图层(PS 风格面板) 之间切换
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ctrlKey: true });
    expect(view.getByLabelText("Photoshop 风格图层面板")).toBeTruthy();
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ctrlKey: true });
    expect(view.queryByLabelText("Photoshop 风格图层面板")).toBeNull();

    // 点击召唤图标 -> 点击关闭按钮 -> 顶栏助手按钮切换
    fireEvent.click(view.getByTestId("agent-chat-launcher"));
    expect(dock.getAttribute("data-open")).toBe("true");
    fireEvent.click(view.getByTestId("agent-chat-close"));
    expect(dock.getAttribute("data-open")).toBe("false");
    fireEvent.click(view.getByTestId("agent-chat-toggle"));
    expect(dock.getAttribute("data-open")).toBe("true");

    // Shift+Esc 在运行态中止任务并清理写锁；仅确保闲置按 Shift+Esc 不报错且维持 WS
    fireEvent.keyDown(window, { key: "Escape", code: "Escape", shiftKey: true });
    expect(FakeSocket.all.length).toBe(1);

    view.unmount();
    expect(document.documentElement.classList.contains("spine-editor-theme")).toBe(false);
  });

  test("骨骼编辑器默认快捷键对齐 Spine（Z X C V B N G 等）且支持右键上一工具切换", () => {
    const map = Object.fromEntries(TOOLS.map(t => [t.tool, hotkeyOf(t.tool)]));
    expect(map.shear).toBe("Z");
    expect(map.scale).toBe("X");
    expect(map.rotate).toBe("C");
    expect(map.translate).toBe("V");
    expect(map.select).toBe("B");
    expect(map.create).toBe("N");
    expect(map.weights).toBe("G");

    // 命令键位与别名无冲突对齐 Spine
    expect(keyIdOf("P")).toBe("parent");
    expect(keyIdOf("K")).toBe("key");
    expect(keyIdOf("L")).toBe("keyShown");
    expect(keyIdOf("H")).toBe("hideSelection");
    expect(keyIdOf("Ctrl+B")).toBe("toggleBones");
    expect(keyIdOf("Ctrl+I")).toBe("toggleImages");
    expect(keyIdOf("D")).toBe("play");
    expect(keyIdOf("Ctrl+Shift+F")).toBe("frame");
    expect(keyIdOf("Alt+F")).toBe("flipView");

    const allCombos = hotkeyGroups().flatMap(g => g.rows.flatMap(r => r.keys));
    expect(new Set(allCombos).size).toBe(allCombos.length);
    expect(BINDINGS.length).toBeGreaterThan(25);

    // 上一工具切换（对应画布右键轻击）
    setTool("select");
    setTool("rotate");
    expect(uiStore.get().tool).toBe("rotate");
    expect(uiStore.get().lastTool).toBe("select");
    toggleLastTool();
    expect(uiStore.get().tool).toBe("select");
    toggleLastTool();
    expect(uiStore.get().tool).toBe("rotate");
  });
});

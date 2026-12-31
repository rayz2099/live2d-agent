import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { LoginGate } from "../auth/login-gate";
import type { DesktopMenuCommand, Live2dDesktopBridge } from "../settings/desktop-bridge";
import { formatKeybinding, getKeybinding, resetAllKeybindings } from "../settings/keybindings";
import type { ProjectSummary } from "./model";
import { QuickSwitcher, fuzzyMatch } from "./quick-switcher";

const win = new Window({ url: "http://localhost/projects/20261111-120000-live" });
const globals = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  HTMLDialogElement: win.HTMLDialogElement,
  MutationObserver: win.MutationObserver,
  location: win.location,
  localStorage: win.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const originals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

const { render, fireEvent, cleanup, waitFor, act } = await import("@testing-library/react");
const originalFetch = globalThis.fetch;

const sampleProjects: ProjectSummary[] = [
  {
    id: "20261111-120000-live",
    name: "星野立绘 Live2D",
    psdName: "hoshino.psd",
    psdBytes: 1024,
    engine: "live2d-editor",
    createdAt: "2026-11-11T12:00:00Z",
    savedAt: "2026-11-11T13:00:00Z",
    lastExportAt: null,
    thumbnail: true,
    thumbnailUrl: "/api/projects/20261111-120000-live/thumbnail",
    running: true,
    runPhase: "自动绑定中",
    runElapsedMs: 12000,
  },
  {
    id: "20261111-140000-spin",
    name: "机械少女骨骼",
    psdName: "mecha.psd",
    psdBytes: 2048,
    engine: "spine-editor",
    createdAt: "2026-11-11T14:00:00Z",
    savedAt: "2026-11-11T15:00:00Z",
    lastExportAt: null,
    thumbnail: false,
    thumbnailUrl: null,
  },
];

function createDesktopBridge(platform: "darwin" | "win32" = "darwin"): {
  bridge: Live2dDesktopBridge;
  emitCommand(cmd: DesktopMenuCommand): void;
} {
  let commandCb: ((cmd: DesktopMenuCommand) => void) | null = null;
  const bridge: Live2dDesktopBridge = {
    isDesktop: true,
    platform,
    arch: "arm64",
    appVersion: "0.0.8",
    runtimeEnvRef: "env-v1",
    getEnvState: async () => ({ ready: true, runtimeEnvRef: "env-v1" }),
    installEnvPack: async () => ({ ok: true }),
    onEnvInstallProgress: () => () => {},
    onCommand: (cb) => {
      commandCb = cb;
      return () => {
        if (commandCb === cb) commandCb = null;
      };
    },
    openPath: async () => ({ ok: true }),
    openExternal: async () => ({ ok: true }),
    restartBackend: async () => ({ ok: true }),
    checkUpdate: async () => ({
      currentVersion: "0.0.8",
      latestVersion: "0.0.8",
      hasUpdate: false,
      releaseUrl: null,
      notes: null,
    }),
    copyText: async () => true,
  };
  return {
    bridge,
    emitCommand(cmd: DesktopMenuCommand) {
      commandCb?.(cmd);
    },
  };
}

beforeEach(() => {
  resetAllKeybindings();
  win.location.href = "http://localhost/projects/20261111-120000-live";
  delete (win as unknown as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = String(input);
    if (path === "/api/projects") return Response.json(sampleProjects);
    if (path === "/api/health") return Response.json({ ok: true, mode: "desktop", version: "0.0.8" });
    if (path === "/api/auth/me") return Response.json({ username: "local", authEnabled: false });
    if (path === "/api/settings") {
      return Response.json({
        settings: { providers: {}, mcp: { agentServers: [] } },
        effective: { defaultModel: null, providers: {}, availableModels: [], mcp: { agentServers: [] } },
      });
    }
    throw new Error(`非预期请求 ${path}`);
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  delete (win as unknown as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop;
});

afterAll(() => {
  for (const [name, desc] of originals.entries()) {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else Reflect.deleteProperty(globalThis, name);
  }
  void win.happyDOM.close();
});

describe("快速切项目面板 (Cmd/Ctrl+K)", () => {
  test("general.quickSwitch 默认绑定为 Mod+K，Windows 格式化为 Ctrl+K、macOS 为 ⌘K", () => {
    const binding = getKeybinding("general.quickSwitch");
    expect(binding).toBe("Mod+K");
    expect(formatKeybinding(binding, false)).toBe("Ctrl+K");
    expect(formatKeybinding(binding, true)).toBe("⌘K");
  });

  test("fuzzyMatch 支持项目名、引擎关键词与 ID 模糊匹配", () => {
    expect(fuzzyMatch("spine", "机械少女骨骼", "20261111-140000-spin", "spine-editor")).toBe(true);
    expect(fuzzyMatch("140000", "机械少女骨骼", "20261111-140000-spin")).toBe(true);
    expect(fuzzyMatch("星立", "星野立绘 Live2D")).toBe(true);
    expect(fuzzyMatch("不存在的关键词", "星野立绘 Live2D")).toBe(false);
  });

  test("在 LoginGate 下支持 Cmd/Ctrl+K 与桌面菜单 quick-switch 命令呼出与关闭", async () => {
    const { bridge, emitCommand } = createDesktopBridge("win32");
    (win as unknown as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop = bridge;

    const view = render(
      <LoginGate>
        <div data-testid="editor-canvas">工作台画布</div>
      </LoginGate>,
    );
    await view.findByTestId("editor-canvas");

    // Windows Ctrl+K 呼出
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await view.findByTestId("quick-switcher-dialog");
    expect(dialog.getAttribute("data-no-drag")).toBe("true");
    // Windows 平台下键帽显示 Ctrl+K 与 Ctrl+Enter 新窗口提示
    expect(dialog.textContent).toContain("Ctrl+K");
    expect(dialog.textContent).toContain("Ctrl+Enter 新窗口");

    // 再次 Ctrl+K 关闭
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => expect(view.queryByTestId("quick-switcher-dialog")).toBeNull());

    // 桌面原生菜单派发 quick-switch 命令呼出
    act(() => emitCommand({ type: "quick-switch" }));
    await view.findByTestId("quick-switcher-dialog");

    // Escape 关闭
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(view.queryByTestId("quick-switcher-dialog")).toBeNull());
  });

  test("打开时自动拉取项目并展示运行态呼吸点，支持模糊搜索、↑/↓ + Enter 跳转与 Cmd/Ctrl+Enter 新窗口", async () => {
    const opened: string[] = [];
    const openedNewWin: string[] = [];
    let closedCount = 0;

    const view = render(
      <QuickSwitcher
        isDesktop
        onClose={() => {
          closedCount += 1;
        }}
        onOpenSettings={() => {}}
        onOpenProject={(p) => opened.push(p.id)}
        onOpenProjectNewWindow={(p) => openedNewWin.push(p.id)}
      />,
    );

    const input = (await view.findByLabelText("搜索项目或快捷操作")) as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    // 等待项目列表加载完成并展示运行态呼吸点
    await view.findByText("星野立绘 Live2D");
    expect(view.getByTestId("quick-running-20261111-120000-live").textContent).toContain("自动绑定中");
    expect(view.getByText("返回项目库")).toBeTruthy();
    expect(view.getByText("打开设置")).toBeTruthy();

    // ↓ 切换到第二项（Spine 项目）后按 Enter 当前窗口打开
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(opened).toEqual(["20261111-140000-spin"]);
    expect(closedCount).toBe(1);

    // 模糊搜索按引擎过滤后，Cmd/Ctrl+Enter 在新窗口打开
    fireEvent.change(input, { target: { value: "spine" } });
    expect(view.queryByText("星野立绘 Live2D")).toBeNull();
    expect(view.getByText("机械少女骨骼")).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(openedNewWin).toEqual(["20261111-140000-spin"]);
    expect(closedCount).toBe(2);

    // 点击遮罩关闭
    fireEvent.mouseDown(view.getByTestId("quick-switcher-backdrop"));
    expect(closedCount).toBe(3);
  });
});

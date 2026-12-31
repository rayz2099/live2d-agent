import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { LoginGate, useAuthSettings } from "../auth/login-gate";
import { Chat } from "../workbench/chat";
import {
  isMacDesktop,
  type DesktopMenuCommand,
  type DesktopUpdateProgress,
  type EnvInstallProgress,
  type Live2dDesktopBridge,
} from "./desktop-bridge";
import { generateProviderId } from "./provider-presets";
import {
  KEYBINDINGS_STORAGE_KEY,
  eventToBinding,
  findKeybindingConflicts,
  formatKeybinding,
  getKeybinding,
  matchesKeybinding,
  reloadKeybindingsFromStorage,
  resetAllKeybindings,
  setKeybinding,
} from "./keybindings";
import { settingsStore } from "../../../packages/live2d-editor/src/store/settings";
import { matchPsToolEvent } from "../workbench/layer-ps-hotkeys";

const win = new Window({ url: "http://localhost/" });
const globals = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  HTMLDialogElement: win.HTMLDialogElement,
  MutationObserver: win.MutationObserver,
  ResizeObserver: win.ResizeObserver,
  location: win.location,
  localStorage: win.localStorage,
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
};
const originals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
const { render, fireEvent, cleanup, waitFor, act } = await import("@testing-library/react");
const originalFetch = globalThis.fetch;
const originalWs = globalThis.WebSocket;

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 1;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const baseSettings = {
  settings: { providers: {}, mcp: { agentServers: [] } },
  effective: {
    defaultModel: { providerId: "work", modelId: "gpt-work" },
    providers: {
      work: {
        id: "work",
        label: "work",
        api: "openai-responses",
        baseUrl: "https://work.example.com/v1",
        apiKey: "k",
        reasoning: "medium",
        contextWindow: 1000000,
        maxTokens: 128000,
        models: [
          { id: "gpt-work", name: "gpt-work" },
          { id: "gpt-fast", name: "gpt-fast" },
        ],
        source: "system",
      },
    },
    availableModels: [
      {
        providerId: "work",
        providerLabel: "work",
        modelId: "gpt-work",
        modelName: "gpt-work",
        api: "openai-responses",
        reasoning: "medium",
        contextWindow: 1000000,
        maxTokens: 128000,
        source: "system",
      },
      {
        providerId: "work",
        providerLabel: "work",
        modelId: "gpt-fast",
        modelName: "gpt-fast",
        api: "openai-responses",
        reasoning: "medium",
        contextWindow: 1000000,
        maxTokens: 128000,
        source: "system",
      },
    ],
    mcp: { agentServers: [], decomposeAccelerators: {}, spine: null },
  },
};

const sampleDesktopStatus = {
  mode: "desktop",
  version: "0.0.8",
  runtimeEnvRef: "env-v1",
  dataDir: "/Users/demo/Library/Application Support/sekilive/data",
  runtimeDir: "/Users/demo/Library/Application Support/sekilive/runtime/env-v1",
  logDir: "/Users/demo/Library/Logs/sekilive",
  mcpUrl: "http://127.0.0.1:10800/mcp",
  lanShare: false,
  highPerformance: true,
  env: {
    bun: { available: true, path: "/runtime/env-v1/bun", version: "1.4.0" },
    ffmpeg: { available: true, path: "/runtime/env-v1/bin/ffmpeg", version: "7.1" },
    ffprobe: { available: true, path: "/runtime/env-v1/bin/ffprobe", version: "7.1" },
    cubismCore: { available: true, path: "/runtime/env-v1/vendor/live2dcubismcore.min.js" },
    pythonCv: { available: false, optional: true },
  },
  hardwareEncoders: {
    h264: { available: true, encoder: "h264_videotoolbox", hardware: true },
    prores: { available: true, encoder: "prores_videotoolbox", hardware: true },
    vp9: { available: false, encoder: "libvpx-vp9", hardware: false },
  },
  sharp: { cacheMemoryMb: 256, concurrency: 8, cacheItems: 64 },
  windowsSandbox: { supported: true, provisioned: false, needsAdminHint: true },
};

function DummyApp() {
  const ctx = useAuthSettings()!;
  return (
    <div>
      <span data-testid="current-user">{ctx.username}</span>
      <span data-testid="app-mode">{ctx.appMode}</span>
      <span data-testid="auth-enabled">{String(ctx.authEnabled)}</span>
      {ctx.hasUpdate && <span data-testid="update-dot">has-update</span>}
      <button type="button" onClick={() => ctx.openSettings()}>
        打开设置
      </button>
      <Chat
        id="20261111-120000-abcd"
        changed={() => undefined}
        busy={() => undefined}
        ref={() => undefined}
        providerConfigured
        modelRef={{ providerId: "work", modelId: "gpt-work" }}
      />
    </div>
  );
}

beforeEach(() => {
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  delete (window as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop;
  win.localStorage.removeItem(KEYBINDINGS_STORAGE_KEY);
  resetAllKeybindings();
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWs;
  delete (window as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop;
  win.localStorage.removeItem(KEYBINDINGS_STORAGE_KEY);
  resetAllKeybindings();
});
afterAll(() => {
  for (const [name, desc] of originals) {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else Reflect.deleteProperty(globalThis, name);
  }
  void win.happyDOM.close();
});

describe("LoginGate、5 分区桌面级 SettingsDialog 与工作台模型切换 UI", () => {
  test("服务端模式：未登录先展示登录页，登录 ray/ray 后可拉取并勾选 models、配置 MCP 及切换项目模型", async () => {
    let loggedIn = false;
    let savedPayload: Record<string, unknown> | null = null;
    let patchedModel: unknown = null;
    let updateCheckCalled = false;

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        if (path === "/api/health") {
          return Response.json({ mode: "server", version: "0.0.8", runtimeEnvRef: "env-v1", mcpUrl: "http://127.0.0.1:10800/mcp", lanShare: false });
        }
        if (path === "/api/auth/me") {
          return loggedIn
            ? Response.json({ username: "ray", authEnabled: true })
            : Response.json({ error: "未登录" }, { status: 401 });
        }
        if (path === "/api/auth/login") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { username: string; password: string };
          if (body.username === "ray" && body.password === "ray") {
            loggedIn = true;
            return Response.json({ username: "ray", authEnabled: true });
          }
          return Response.json({ error: "用户名或密码错误" }, { status: 401 });
        }
        if (path === "/api/settings" && (!init?.method || init.method === "GET")) {
          return Response.json(baseSettings);
        }
        if (path === "/api/desktop/status") {
          return Response.json({ ...sampleDesktopStatus, mode: "server" });
        }
        if (path === "/api/desktop/update-check") {
          updateCheckCalled = true;
          return Response.json({
            currentVersion: "0.0.8",
            latestVersion: "0.0.8",
            hasUpdate: false,
            releaseUrl: "https://github.com/example/sekilive/releases/tag/v0.0.8",
            notes: "当前已是最新版",
            checkedAt: "2026-12-30T08:00:00Z",
          });
        }
        if (path === "/api/settings/providers/models") {
          return Response.json({
            models: [
              { id: "gpt-work", owned_by: "openai" },
              { id: "gpt-new-checked", owned_by: "openai" },
              { id: "gpt-unchecked", owned_by: "openai" },
            ],
          });
        }
        if (path === "/api/settings" && init?.method === "PUT") {
          savedPayload = JSON.parse(String(init.body)) as Record<string, unknown>;
          return Response.json(baseSettings);
        }
        if (path === "/api/skills") {
          return Response.json({ skills: [] });
        }
        if (path === "/api/sessions/20261111-120000-abcd/model" && init?.method === "PATCH") {
          patchedModel = JSON.parse(String(init.body));
          return Response.json({ id: "20261111-120000-abcd", modelRef: { providerId: "work", modelId: "gpt-fast" } });
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <LoginGate>
        <DummyApp />
      </LoginGate>,
    );

    // 1) 未登录展示登录卡片并登录
    const userInput = await view.findByLabelText("用户名");
    const passInput = view.getByLabelText("密码");
    fireEvent.change(userInput, { target: { value: "ray" } });
    fireEvent.change(passInput, { target: { value: "ray" } });
    fireEvent.click(view.getByRole("button", { name: "登录" }));

    await view.findByTestId("current-user");
    expect(view.getByTestId("current-user").textContent).toBe("ray");
    expect(view.getByTestId("app-mode").textContent).toBe("server");

    // 2) 工作台模型切换下拉框
    const modelSelect = (await view.findByLabelText("切换对话模型")) as HTMLSelectElement;
    fireEvent.change(modelSelect, { target: { value: "work\u0000gpt-fast" } });
    await waitFor(() => expect(patchedModel).toEqual({ modelRef: { providerId: "work", modelId: "gpt-fast" } }));

    // 3) 打开 Settings 弹窗，拉取 /models 并仅勾选 gpt-new-checked
    fireEvent.click(view.getByRole("button", { name: "打开设置" }));
    await view.findByRole("heading", { name: "设置" });
    fireEvent.click(view.getByRole("button", { name: "拉取 /models" }));
    const checkbox = await view.findByLabelText(/gpt-new-checked/);
    fireEvent.click(checkbox);

    // 4) 验证浏览器降级下「关于与更新」走后端 /api/desktop/update-check
    fireEvent.click(view.getByRole("button", { name: "关于与更新" }));
    fireEvent.click(view.getByRole("button", { name: "检查更新" }));
    await waitFor(() => expect(updateCheckCalled).toBe(true));
    await view.findByText("当前已是最新版本");

    // 5) 切换到「MCP 与本地 Agent」添加自定义 Agent MCP 后保存
    fireEvent.click(view.getByRole("button", { name: "MCP 与本地 Agent" }));
    fireEvent.click(view.getByRole("button", { name: "+ 添加 Agent MCP" }));
    fireEvent.click(view.getByRole("button", { name: "保存设置" }));

    await waitFor(() => expect(savedPayload).not.toBeNull());
    const payload = savedPayload as unknown as {
      providers: Record<string, { models: Array<{ id: string }> }>;
      mcp: { agentServers: Array<{ name: string }> };
    };
    expect(payload.providers.work?.models.map((m) => m.id)).toContain("gpt-new-checked");
    expect(payload.providers.work?.models.map((m) => m.id)).not.toContain("gpt-unchecked");
    expect(payload.mcp.agentServers).toHaveLength(1);
  });

  test("桌面模式与 Electron 桥：彻底免登录，支持 5 分区展示、一键复制 Codex 配置、环境包安装进度与局域网共享切换", async () => {
    const copiedTexts: string[] = [];
    const openedPaths: string[] = [];
    const openedUrls: string[] = [];
    let lanSharePayload: { enabled: boolean } | null = null;
    let progressCb: ((p: EnvInstallProgress) => void) | null = null;

    const fakeBridge: Live2dDesktopBridge = {
      isDesktop: true,
      platform: "darwin",
      arch: "arm64",
      appVersion: "0.0.8",
      runtimeEnvRef: "env-v1",
      async getEnvState() {
        return { ready: true, runtimeEnvRef: "env-v1" };
      },
      async installEnvPack(opts) {
        expect(opts?.mirrorUrl).toBe("https://mirror.example.com");
        progressCb?.({ stage: "downloading", percent: 55, message: "正在下载 env-v1" });
        return { ok: true };
      },
      onEnvInstallProgress(cb) {
        progressCb = cb;
        return () => {
          progressCb = null;
        };
      },
      async openPath(target) {
        openedPaths.push(target);
        return { ok: true };
      },
      async openExternal(url) {
        openedUrls.push(url);
        return { ok: true };
      },
      async restartBackend() {
        return { ok: true };
      },
      async checkUpdate() {
        return {
          currentVersion: "0.0.8",
          latestVersion: "0.0.9",
          hasUpdate: true,
          releaseUrl: "https://github.com/example/sekilive/releases/tag/v0.0.9",
          notes: "新增桌面端 Lite App 与 Env Pack 分离发布",
          checkedAt: "2026-12-30T08:10:00Z",
        };
      },
      async copyText(text) {
        copiedTexts.push(text);
        return true;
      },
    };
    window.live2dDesktop = fakeBridge;

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        if (path === "/api/health") {
          return Response.json({
            mode: "desktop",
            version: "0.0.8",
            runtimeEnvRef: "env-v1",
            mcpUrl: "http://127.0.0.1:10800/mcp",
            lanShare: false,
          });
        }
        if (path === "/api/auth/me") {
          return Response.json({ error: "disabled" }, { status: 401 });
        }
        if (path === "/api/settings") return Response.json(baseSettings);
        if (path === "/api/desktop/status") return Response.json(sampleDesktopStatus);
        if (path === "/api/desktop/lan-share" && init?.method === "POST") {
          lanSharePayload = JSON.parse(String(init.body)) as { enabled: boolean };
          return Response.json({ ok: true, enabled: lanSharePayload.enabled, restartRequired: true });
        }
        if (path === "/api/skills") return Response.json({ skills: [] });
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <LoginGate>
        <DummyApp />
      </LoginGate>,
    );

    // 免登录直接进入工作台，不显示用户名/密码输入框
    await view.findByTestId("app-mode");
    expect(view.getByTestId("app-mode").textContent).toBe("desktop");
    expect(view.getByTestId("auth-enabled").textContent).toBe("false");
    expect(view.queryByLabelText("用户名")).toBeNull();
    await view.findByTestId("update-dot");

    // 打开 5 分区设置面板
    fireEvent.click(view.getByRole("button", { name: "打开设置" }));
    await view.findByLabelText("快速切换默认对话模型");

    // MCP 与本地 Agent：复制 Codex TOML 与 Streamable HTTP JSON
    fireEvent.click(view.getByRole("button", { name: "MCP 与本地 Agent" }));
    await view.findByText("http://127.0.0.1:10800/mcp");
    fireEvent.click(view.getByRole("button", { name: /一键复制 Codex CLI \/ TOML 配置/ }));
    fireEvent.click(view.getByRole("button", { name: /一键复制通用 Streamable HTTP MCP JSON/ }));
    await waitFor(() => expect(copiedTexts.length).toBe(2));
    expect(copiedTexts[0]).toContain("[mcp_servers.live2d_agent]");
    expect(copiedTexts[1]).toContain('"type": "http"');

    // 性能与渲染：展示独显加速、硬编与 Sharp 并发
    fireEvent.click(view.getByRole("button", { name: "性能与渲染" }));
    await view.findByText("默认高性能模式 · 独显加速已开启");
    expect(view.getByText("h264_videotoolbox")).toBeTruthy();
    expect(view.getByText("256 MB")).toBeTruthy();
    expect(view.getByText("8 线程")).toBeTruthy();

    // 环境与数据：安装环境包、打开目录、切换局域网共享
    fireEvent.click(view.getByRole("button", { name: "环境与数据" }));
    fireEvent.change(view.getByLabelText("环境包镜像或代理地址"), {
      target: { value: "https://mirror.example.com" },
    });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /一键下载\/修复环境包（env-v1）/ }));
    });
    fireEvent.click(view.getByRole("button", { name: "打开数据目录" }));
    fireEvent.click(view.getByRole("button", { name: "打开运行时目录" }));
    expect(openedPaths).toEqual(["data", "runtime"]);

    fireEvent.click(view.getByLabelText("开启局域网共享"));
    await waitFor(() => expect(lanSharePayload).toEqual({ enabled: true }));

    // 关于与更新：展示品牌名、新版本日志、打开 Release 与日志目录
    fireEvent.click(view.getByRole("button", { name: /关于与更新/ }));
    expect(view.getByText("SekiLive")).toBeTruthy();
    await view.findByText(/发现新版本 0.0.9/);
    fireEvent.click(view.getByRole("button", { name: /下载最新 GitHub Release/ }));
    fireEvent.click(view.getByRole("button", { name: "打开日志目录" }));
    expect(openedUrls).toEqual(["https://github.com/example/sekilive/releases/tag/v0.0.9"]);
    expect(openedPaths).toContain("logs");
  });

  test("原生菜单 onCommand 契约：支持 open-settings 定位分区、check-update 自动检查更新、navigate-home 返回首页与 isMacDesktop 判断", async () => {
    let commandCb: ((cmd: DesktopMenuCommand) => void) | null = null;
    let checkUpdateCalls = 0;

    const fakeBridge: Live2dDesktopBridge = {
      isDesktop: true,
      platform: "darwin",
      arch: "arm64",
      appVersion: "0.0.9",
      runtimeEnvRef: "env-v1",
      async getEnvState() {
        return { ready: true, runtimeEnvRef: "env-v1" };
      },
      async installEnvPack() {
        return { ok: true };
      },
      onEnvInstallProgress() {
        return () => undefined;
      },
      onCommand(cb) {
        commandCb = cb;
        return () => {
          commandCb = null;
        };
      },
      async openPath() {
        return { ok: true };
      },
      async openExternal() {
        return { ok: true };
      },
      async restartBackend() {
        return { ok: true };
      },
      async checkUpdate() {
        checkUpdateCalls += 1;
        return {
          currentVersion: "0.0.9",
          latestVersion: "0.0.9",
          hasUpdate: false,
          releaseUrl: "https://github.com/example/sekilive/releases/tag/v0.0.9",
          notes: "已最新",
          checkedAt: "2026-12-30T08:30:00Z",
        };
      },
      async copyText() {
        return true;
      },
    };
    window.live2dDesktop = fakeBridge;
    expect(isMacDesktop()).toBe(true);
    window.live2dDesktop = { ...fakeBridge, platform: "win32" };
    expect(isMacDesktop()).toBe(false);
    window.live2dDesktop = fakeBridge;

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = String(input);
        if (path === "/api/health") {
          return Response.json({
            mode: "desktop",
            version: "0.0.9",
            runtimeEnvRef: "env-v1",
            mcpUrl: "http://127.0.0.1:10800/mcp",
            lanShare: false,
          });
        }
        if (path === "/api/settings") return Response.json(baseSettings);
        if (path === "/api/desktop/status") return Response.json(sampleDesktopStatus);
        if (path === "/api/skills") return Response.json({ skills: [] });
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <LoginGate>
        <DummyApp />
      </LoginGate>,
    );

    await view.findByTestId("app-mode");
    expect(commandCb).not.toBeNull();
    const initialChecks = checkUpdateCalls;

    // 1) open-settings 直达指定分区
    act(() => {
      commandCb?.({ type: "open-settings", tab: "mcp" });
    });
    await view.findByText("http://127.0.0.1:10800/mcp");

    // 2) check-update 切到 about 并自动触发一次更新检查
    act(() => {
      commandCb?.({ type: "check-update" });
    });
    await waitFor(() => expect(checkUpdateCalls).toBeGreaterThan(initialChecks));
    await view.findByText("当前已是最新版本");

    // 3) navigate-home 从子页面返回首页
    win.location.href = "http://localhost/projects/demo-1";
    act(() => {
      commandCb?.({ type: "navigate-home" });
    });
    expect(win.location.pathname).toBe("/");
  });

  test("聊天窗收到 403 模型禁用报错时展示中文说明与原始提示，并支持一键打开 providers 设置", async () => {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = String(input);
        if (path === "/api/health") {
          return Response.json({ mode: "desktop", version: "0.0.9", runtimeEnvRef: "env-v1" });
        }
        if (path === "/api/auth/me") return Response.json({ username: "local", authEnabled: false });
        if (path === "/api/settings") return Response.json(baseSettings);
        if (path === "/api/skills") return Response.json({ skills: [] });
        if (path === "/api/desktop/update-check") {
          return Response.json({ hasUpdate: false, currentVersion: "0.0.9", latestVersion: "0.0.9" });
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <LoginGate>
        <DummyApp />
      </LoginGate>,
    );

    await view.findByTestId("app-mode");
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
    const ws = FakeSocket.instances.at(-1)!;

    await act(async () => {
      ws.emit({ type: "hello", busy: false, history: [] });
      ws.emit({
        type: "assistant_end",
        stopReason: "error",
        error: 'live2d API error (403): {"type":"error","error":{"type":"permission_error","message":"Model gpt-6.2-astra is disabled"}}',
      });
    });

    await view.findByText(/当前模型不可用或已被禁用/);
    await view.findByText(/Model gpt-6\.2-astra is disabled/);

    const switchBtn = await view.findByRole("button", { name: "切换模型 / 打开设置" });
    fireEvent.click(switchBtn);

    // 确认设置弹窗打开并位于 providers（模型与 Key）分区
    await view.findByRole("heading", { name: "设置" });
    const providersNav = await view.findByRole("button", { name: /模型与 Key/ });
    expect(providersNav.getAttribute("aria-current")).toBe("page");
  });

  test("模型与 Key 整体新建流程：空态直接填表、快速模板切换、高级选项默认折叠、自动生成唯一 ID 与首网关自动默认", async () => {
    expect(generateProviderId("DeepSeek", "https://api.deepseek.com/v1", ["deepseek"])).toBe("deepseek-2");
    expect(generateProviderId("本地网关", "http://127.0.0.1:11434/v1", [])).toBe("local");
    expect(generateProviderId("我的代理", "https://api.acme-ai.dev/v1", [])).toBe("acme-ai");

    let currentView: Record<string, unknown> = {
      settings: { providers: {}, mcp: { agentServers: [] } },
      effective: {
        providers: {},
        availableModels: [],
        mcp: { agentServers: [], decomposeAccelerators: {}, spine: null },
      },
    };
    const savedPayloads: Array<Record<string, unknown>> = [];

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        if (path === "/api/health") {
          return Response.json({ mode: "desktop", version: "0.0.9", runtimeEnvRef: "env-v1" });
        }
        if (path === "/api/auth/me") return Response.json({ username: "local", authEnabled: false });
        if (path === "/api/desktop/status") return Response.json(sampleDesktopStatus);
        if (path === "/api/desktop/update-check") {
          return Response.json({ hasUpdate: false, currentVersion: "0.0.9", latestVersion: "0.0.9" });
        }
        if (path === "/api/skills") return Response.json({ skills: [] });
        if (path === "/api/settings" && (!init?.method || init.method === "GET")) {
          return Response.json(currentView);
        }
        if (path === "/api/settings" && init?.method === "PUT") {
          const body = JSON.parse(String(init.body)) as {
            defaultModel?: { providerId: string; modelId: string };
            providers: Record<string, Record<string, unknown>>;
            mcp: { agentServers: unknown[] };
          };
          savedPayloads.push(body);
          const effectiveProviders: Record<string, unknown> = {};
          const availableModels: unknown[] = [];
          for (const [id, p] of Object.entries(body.providers)) {
            effectiveProviders[id] = { ...p, id, source: "custom" };
            const models = (p.models as Array<{ id: string; name?: string }>) ?? [];
            for (const m of models) {
              availableModels.push({
                providerId: id,
                providerLabel: (p.label as string) || id,
                modelId: m.id,
                modelName: m.name || m.id,
                api: p.api,
                reasoning: p.reasoning,
                contextWindow: p.contextWindow,
                maxTokens: p.maxTokens,
                source: "custom",
              });
            }
          }
          currentView = {
            settings: body,
            effective: {
              defaultModel: body.defaultModel,
              providers: effectiveProviders,
              availableModels,
              mcp: { agentServers: body.mcp?.agentServers ?? [], decomposeAccelerators: {}, spine: null },
            },
          };
          return Response.json(currentView);
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <LoginGate>
        <DummyApp />
      </LoginGate>,
    );

    await view.findByTestId("app-mode");
    fireEvent.click(view.getByRole("button", { name: "打开设置" }));

    // 1) 空态直接进入整体新建表单，不存在手填 ID 输入框或空白提示
    await view.findByText("新建网关");
    expect(view.queryByLabelText("新 Provider ID")).toBeNull();
    expect(view.queryByText(/请选择或新增一个 Provider/)).toBeNull();

    // 2) 高级选项默认折叠，点击展开后显示协议格式与自定义 Headers
    const advBtn = view.getByRole("button", { name: /高级选项/ });
    expect(advBtn.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByLabelText("协议格式")).toBeNull();
    fireEvent.click(advBtn);
    expect(advBtn.getAttribute("aria-expanded")).toBe("true");
    const apiSelect = view.getByLabelText("协议格式") as HTMLSelectElement;
    expect(apiSelect.value).toBe("openai-responses");

    // 3) 切换快速模板 DeepSeek，自动预填名称、协议与 Base URL
    fireEvent.click(view.getByRole("button", { name: "DeepSeek" }));
    expect((view.getByLabelText("名称") as HTMLInputElement).value).toBe("DeepSeek");
    expect((view.getByLabelText("Base URL") as HTMLInputElement).value).toBe("https://api.deepseek.com/v1");
    expect((view.getByLabelText("协议格式") as HTMLSelectElement).value).toBe("openai-completions");

    // 4) 填写 API Key 与模型，点击「创建并保存」：自动生成 id=deepseek 且设为默认对话模型
    fireEvent.change(view.getByLabelText("API Key"), { target: { value: "sk-ds-1" } });
    fireEvent.change(view.getByLabelText("手动添加模型 ID"), { target: { value: "deepseek-chat" } });
    fireEvent.click(view.getByRole("button", { name: "添加" }));
    fireEvent.click(view.getByRole("button", { name: "创建并保存" }));

    await waitFor(() => expect(savedPayloads.length).toBe(1));
    const first = savedPayloads[0] as {
      defaultModel?: { providerId: string; modelId: string };
      providers: Record<string, { id: string; label: string; api: string; baseUrl: string; models: Array<{ id: string }> }>;
    };
    expect(first.providers.deepseek).toBeTruthy();
    expect(first.providers.deepseek?.label).toBe("DeepSeek");
    expect(first.providers.deepseek?.api).toBe("openai-completions");
    expect(first.providers.deepseek?.models.map((m) => m.id)).toEqual(["deepseek-chat"]);
    expect(first.defaultModel).toEqual({ providerId: "deepseek", modelId: "deepseek-chat" });

    // 5) 点击「+ 添加网关」再建一个同名 DeepSeek，通过弹窗底部总「保存设置」提交，自动生成唯一 id=deepseek-2
    fireEvent.click(view.getByRole("button", { name: /添加网关/ }));
    await view.findByText("新建网关");
    fireEvent.click(view.getByRole("button", { name: "DeepSeek" }));
    fireEvent.change(view.getByLabelText("API Key"), { target: { value: "sk-ds-2" } });
    fireEvent.change(view.getByLabelText("手动添加模型 ID"), { target: { value: "deepseek-reasoner" } });
    fireEvent.click(view.getByRole("button", { name: "保存设置" }));

    await waitFor(() => expect(savedPayloads.length).toBe(2));
    const second = savedPayloads[1] as {
      providers: Record<string, { id: string; models: Array<{ id: string }> }>;
    };
    expect(second.providers["deepseek-2"]).toBeTruthy();
    expect(second.providers["deepseek-2"]?.models.map((m) => m.id)).toEqual(["deepseek-reasoner"]);
  });

  test("测试连通性结果提示紧贴底部按钮展示（编辑态成功 + 新建态失败），表单顶部无重复提示条", async () => {
    let probeCall = 0;

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = String(input);
        if (path === "/api/health") {
          return Response.json({ mode: "desktop", version: "0.0.9", runtimeEnvRef: "env-v1" });
        }
        if (path === "/api/auth/me") return Response.json({ username: "local", authEnabled: false });
        if (path === "/api/settings") return Response.json(baseSettings);
        if (path === "/api/desktop/status") return Response.json(sampleDesktopStatus);
        if (path === "/api/desktop/update-check") {
          return Response.json({ hasUpdate: false, currentVersion: "0.0.9", latestVersion: "0.0.9" });
        }
        if (path === "/api/skills") return Response.json({ skills: [] });
        if (path === "/api/settings/providers/models") {
          probeCall += 1;
          if (probeCall === 1) {
            return Response.json({ models: [{ id: "gpt-work" }, { id: "gpt-fast" }] });
          }
          return Response.json({ error: "Upstream 401 Unauthorized" }, { status: 401 });
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <LoginGate>
        <DummyApp />
      </LoginGate>,
    );

    await view.findByTestId("app-mode");
    fireEvent.click(view.getByRole("button", { name: "打开设置" }));
    await view.findByRole("heading", { name: "设置" });

    // 1) 编辑态：点击底部「测试连通性」，成功提示渲染在底部 footer 内且位于按钮之后
    const editFooter = view.getByTestId("provider-form-footer");
    const editProbeBtn = view.getByRole("button", { name: "测试连通性" });
    expect(editFooter.contains(editProbeBtn)).toBe(true);
    fireEvent.click(editProbeBtn);

    const statusBanner = await view.findByRole("status");
    expect(statusBanner.textContent).toContain("连通正常 · 检测到 2 个可用模型");
    expect(editFooter.contains(statusBanner)).toBe(true);
    expect(view.getAllByText(/连通正常 · 检测到 2 个可用模型/)).toHaveLength(1);
    expect(
      Boolean(editProbeBtn.compareDocumentPosition(statusBanner) & win.Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // 2) 新建态：点击底部「测试连通性」失败时，报错提示同样渲染在底部 footer 内且无顶部/模型区重复报错
    fireEvent.click(view.getByRole("button", { name: /添加网关/ }));
    await view.findByText("新建网关");
    const createFooter = view.getByTestId("provider-form-footer");
    const createProbeBtn = view.getByRole("button", { name: "测试连通性" });
    expect(createFooter.contains(createProbeBtn)).toBe(true);
    fireEvent.click(createProbeBtn);

    const alertBanner = await view.findByRole("alert");
    expect(alertBanner.textContent).toContain("Upstream 401 Unauthorized");
    expect(createFooter.contains(alertBanner)).toBe(true);
    expect(view.getAllByText(/Upstream 401 Unauthorized/)).toHaveLength(1);
    expect(
      Boolean(createProbeBtn.compareDocumentPosition(alertBanner) & win.Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  test("拆图生图引擎展示最新默认模型、协议切换联动与保留自定义模型，且网关生图默认升级为 gpt-image-2.5-sunburst", async () => {
    const emptySettings = {
      settings: {
        providers: {},
        mcp: { agentServers: [] },
      },
      effective: {
        providers: {},
        availableModels: [],
        mcp: {
          agentServers: [],
          decomposeAccelerators: {},
          spine: null,
        },
      },
    };

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = String(input);
        if (path === "/api/health") {
          return Response.json({ mode: "desktop", version: "0.0.9", runtimeEnvRef: "env-v1" });
        }
        if (path === "/api/auth/me") return Response.json({ username: "local", authEnabled: false });
        if (path === "/api/settings") return Response.json(emptySettings);
        if (path === "/api/desktop/status") return Response.json(sampleDesktopStatus);
        if (path === "/api/desktop/update-check") {
          return Response.json({ hasUpdate: false, currentVersion: "0.0.9", latestVersion: "0.0.9" });
        }
        if (path === "/api/skills") return Response.json({ skills: [] });
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <LoginGate>
        <DummyApp />
      </LoginGate>,
    );

    await view.findByTestId("app-mode");
    fireEvent.click(view.getByRole("button", { name: "打开设置" }));
    await view.findByText("新建网关");

    // 1) 「模型与 Key」页添加生图模型默认预填 gpt-image-2.5-sunburst
    fireEvent.click(view.getByRole("button", { name: "+ 添加生图模型" }));
    const providerImgModel = view.getByLabelText("生图模型 ID") as HTMLInputElement;
    expect(providerImgModel.value).toBe("gpt-image-2.5-sunburst");
    expect(providerImgModel.placeholder).toContain("gpt-image-2.5-sunburst / gpt-image-2.5-flare");

    // 2) 切换到「MCP 与本地 Agent」页，未覆盖且无继承时显式提示未配置（避免误导用户以为已生效）
    fireEvent.click(view.getByRole("button", { name: /MCP 与本地 Agent/ }));
    const summary = await view.findByTestId("decompose-image-default-summary");
    expect(summary.textContent).toBe("未配置（点击「自定义覆盖」并填写 API Key 后启用）");
    expect(summary.className).toContain("text-warning");

    // 3) 点击「自定义覆盖」自动预填 gemini-interactions (Nano Banana 3) + gemini-nano-banana-3
    fireEvent.click(view.getByRole("button", { name: "自定义覆盖" }));
    const apiSelect = view.getByLabelText("协议 (api)") as HTMLSelectElement;
    const modelInput = view.getByLabelText("模型 (model)") as HTMLInputElement;
    const baseUrlInput = view.getByLabelText("Base URL（可选）") as HTMLInputElement;
    const revInput = view.getByLabelText(/API Revision/) as HTMLInputElement;

    expect(apiSelect.value).toBe("gemini-interactions");
    expect(apiSelect.options[0]?.textContent).toBe("gemini-interactions (Nano Banana 3)");
    expect(modelInput.value).toBe("gemini-nano-banana-3");
    expect(baseUrlInput.value).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(revInput.value).toBe("2026-05-20");

    // 4) 切换至 gemini-native：联动模型为 gemini-3-pro-image 且隐藏 API Revision
    fireEvent.change(apiSelect, { target: { value: "gemini-native" } });
    expect(modelInput.value).toBe("gemini-3-pro-image");
    expect(baseUrlInput.value).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(view.queryByLabelText(/API Revision/)).toBeNull();

    // 5) 切换至 openai-images：联动模型为 gpt-image-2.5-sunburst，Base URL 留空继承
    fireEvent.change(apiSelect, { target: { value: "openai-images" } });
    expect(modelInput.value).toBe("gpt-image-2.5-sunburst");
    expect(baseUrlInput.value).toBe("");

    // 6) 用户手动定制模型名后再切回 gemini-interactions：保留自定义模型名，自动恢复端点与 revision
    fireEvent.change(modelInput, { target: { value: "my-custom-banana" } });
    fireEvent.change(apiSelect, { target: { value: "gemini-interactions" } });
    expect(modelInput.value).toBe("my-custom-banana");
    expect(baseUrlInput.value).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect((view.getByLabelText(/API Revision/) as HTMLInputElement).value).toBe("2026-05-20");
  });

  test("快捷键注册表：格式化、持久化、同作用域冲突检测、跨作用域复用及实时同步至编辑器与拆图", () => {
    expect(formatKeybinding("Mod+Shift+Alt+Z", true)).toBe("⌘⇧⌥Z");
    expect(formatKeybinding("Mod+Shift+Alt+Z", false)).toBe("Ctrl+Shift+Alt+Z");
    expect(formatKeybinding("Mod+,", true)).toBe("⌘,");
    expect(formatKeybinding("Mod+,", false)).toBe("Ctrl+,");
    expect(eventToBinding({ key: "e", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe("Mod+E");
    expect(eventToBinding({ key: "Control", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBeNull();

    // 同作用域冲突被阻止，跨作用域允许复用
    const clash = findKeybindingConflicts("live2d.toolSelect", "L");
    expect(clash.map((c) => c.id)).toEqual(["live2d.toolLasso"]);
    expect(setKeybinding("live2d.toolSelect", "L").ok).toBe(false);
    expect(findKeybindingConflicts("decompose.toolWand", "Q")).toHaveLength(0);

    // 修改后立即持久化、同步到 Cubism settingsStore，并让拆图工具匹配实时生效
    expect(setKeybinding("live2d.toolSelect", "Q").ok).toBe(true);
    expect(setKeybinding("decompose.toolWand", "Q").ok).toBe(true);
    expect(JSON.parse(win.localStorage.getItem(KEYBINDINGS_STORAGE_KEY) || "{}")).toEqual({
      "live2d.toolSelect": "Q",
      "decompose.toolWand": "Q",
    });
    expect(settingsStore.get().keyMap.toolSelect).toBe("Q");
    expect(matchPsToolEvent({ key: "q", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })).toBe("wand");
    expect(matchPsToolEvent({ key: "w", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })).toBeNull();
    expect(matchesKeybinding({ key: "q", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }, "live2d.toolSelect")).toBe(true);

    // 模拟刷新重载，从 localStorage 恢复覆盖项
    reloadKeybindingsFromStorage();
    expect(getKeybinding("live2d.toolSelect")).toBe("Q");
    resetAllKeybindings();
    expect(getKeybinding("live2d.toolSelect")).toBe("A");
    expect(settingsStore.get().keyMap.toolSelect).toBeUndefined();
    expect(win.localStorage.getItem(KEYBINDINGS_STORAGE_KEY)).toBeNull();
  });

  test("设置面板「快捷键」分区：搜索、录制改键、Escape 取消、冲突微红提示与恢复默认", async () => {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = String(input);
        if (path === "/api/health") return Response.json({ mode: "desktop", version: "0.0.9", runtimeEnvRef: "env-v1" });
        if (path === "/api/auth/me") return Response.json({ username: "local", authEnabled: false });
        if (path === "/api/settings") return Response.json(baseSettings);
        if (path === "/api/desktop/status") return Response.json(sampleDesktopStatus);
        if (path === "/api/desktop/update-check") return Response.json({ hasUpdate: false, currentVersion: "0.0.9", latestVersion: "0.0.9" });
        if (path === "/api/skills") return Response.json({ skills: [] });
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <LoginGate>
        <DummyApp />
      </LoginGate>,
    );

    await view.findByTestId("app-mode");
    fireEvent.click(view.getByRole("button", { name: "打开设置" }));
    await view.findByRole("heading", { name: "设置" });

    fireEvent.click(view.getByRole("button", { name: "快捷键" }));
    const searchInput = await view.findByLabelText("搜索快捷键");
    fireEvent.change(searchInput, { target: { value: "选择工具" } });
    const pill = view.getByTestId("keybinding-pill-live2d.toolSelect");

    // 点击键帽进入录制态，Escape 取消且不关闭设置弹窗
    fireEvent.click(pill);
    expect(pill.textContent).toBe("请按键…");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(pill.textContent).toBe("A");
    expect(view.getByRole("heading", { name: "设置" })).toBeTruthy();

    // 录制冲突键 L 展示微红冲突提示；再录 Q 成功改键并展示恢复默认按钮
    fireEvent.click(pill);
    fireEvent.keyDown(window, { key: "l" });
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain("套索选择");
    fireEvent.keyDown(window, { key: "q" });
    expect(pill.textContent).toBe("Q");
    expect(getKeybinding("live2d.toolSelect")).toBe("Q");

    // 单项重置与全局恢复默认
    fireEvent.click(view.getByRole("button", { name: "恢复默认：选择工具" }));
    expect(pill.textContent).toBe("A");
    fireEvent.click(pill);
    fireEvent.keyDown(window, { key: "k" });
    expect(pill.textContent).toBe("K");
    fireEvent.click(view.getByRole("button", { name: "恢复默认" }));
    expect(pill.textContent).toBe("A");
  });

  test("桌面端「关于与更新」一键更新并重启：展示实时进度条、阶段文案、辅助外链及开发模式错误提示", async () => {
    const openedUrls: string[] = [];
    const installCalls: Array<{ downloadUrl: string; version?: string }> = [];
    let updateProgressCb: ((p: DesktopUpdateProgress) => void) | null = null;
    let nextInstallResult: { ok: boolean; error?: string } = { ok: true };

    const fakeBridge: Live2dDesktopBridge = {
      isDesktop: true,
      platform: "darwin",
      arch: "arm64",
      appVersion: "0.0.9",
      runtimeEnvRef: "env-v1",
      async getEnvState() {
        return { ready: true, runtimeEnvRef: "env-v1" };
      },
      async installEnvPack() {
        return { ok: true };
      },
      onEnvInstallProgress() {
        return () => undefined;
      },
      async openPath() {
        return { ok: true };
      },
      async openExternal(url) {
        openedUrls.push(url);
        return { ok: true };
      },
      async restartBackend() {
        return { ok: true };
      },
      async checkUpdate() {
        return {
          currentVersion: "0.0.9",
          latestVersion: "0.0.10",
          hasUpdate: true,
          releaseUrl: "https://github.com/rayz2099/sekilive/releases/tag/v0.0.10",
          downloadUrl: "https://github.com/rayz2099/sekilive/releases/download/v0.0.10/SekiLive-0.0.10-mac-arm64.zip",
          assetName: "SekiLive-0.0.10-mac-arm64.zip",
          notes: "支持应用内免信任一键覆盖更新",
          checkedAt: "2026-12-31T04:12:00Z",
        };
      },
      async installUpdate(opts) {
        installCalls.push(opts);
        if (nextInstallResult.ok) {
          updateProgressCb?.({ stage: "downloading", percent: 45, message: "正在下载安装包… 45%" });
        }
        return nextInstallResult;
      },
      onUpdateProgress(cb) {
        updateProgressCb = cb;
        return () => {
          updateProgressCb = null;
        };
      },
      async copyText() {
        return true;
      },
    };
    window.live2dDesktop = fakeBridge;

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = String(input);
        if (path === "/api/health") {
          return Response.json({ mode: "desktop", version: "0.0.9", runtimeEnvRef: "env-v1" });
        }
        if (path === "/api/settings") return Response.json(baseSettings);
        if (path === "/api/desktop/status") return Response.json(sampleDesktopStatus);
        if (path === "/api/skills") return Response.json({ skills: [] });
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <LoginGate>
        <DummyApp />
      </LoginGate>,
    );

    await view.findByTestId("app-mode");
    fireEvent.click(view.getByRole("button", { name: "打开设置" }));
    await view.findByRole("heading", { name: "设置" });
    fireEvent.click(view.getByRole("button", { name: /关于与更新/ }));

    // 1) 主按钮为「一键更新并重启」，同时保留「手动下载」与「Release 说明」辅助链接
    const updateBtn = (await view.findByRole("button", { name: /一键更新并重启/ })) as HTMLButtonElement;
    fireEvent.click(view.getByRole("button", { name: /手动下载/ }));
    fireEvent.click(view.getByRole("button", { name: /Release 说明/ }));
    expect(openedUrls).toEqual([
      "https://github.com/rayz2099/sekilive/releases/download/v0.0.10/SekiLive-0.0.10-mac-arm64.zip",
      "https://github.com/rayz2099/sekilive/releases/tag/v0.0.10",
    ]);

    // 2) 开发模式点击失败：展示清晰提示并恢复按钮可点击
    nextInstallResult = { ok: false, error: "开发模式不支持原地覆盖，请前往 Release 下载" };
    await act(async () => {
      fireEvent.click(updateBtn);
    });
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain("开发模式不支持原地覆盖，请前往 Release 下载");
    expect(updateBtn.disabled).toBe(false);

    // 3) 正式打包态点击成功：展示实时进度条并推进至 restarting
    nextInstallResult = { ok: true };
    await act(async () => {
      fireEvent.click(updateBtn);
    });
    expect(installCalls.at(-1)).toEqual({
      downloadUrl: "https://github.com/rayz2099/sekilive/releases/download/v0.0.10/SekiLive-0.0.10-mac-arm64.zip",
      version: "0.0.10",
    });
    const bar = await view.findByRole("progressbar", { name: "应用更新进度" });
    expect(bar.getAttribute("aria-valuenow")).toBe("45");
    await view.findByText(/下载安装包 · 正在下载安装包… 45%/);

    act(() => {
      updateProgressCb?.({ stage: "restarting", percent: 100, message: "即将重启并应用新版本…" });
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("100");
    await view.findByText(/即将重启 · 即将重启并应用新版本…/);
  });

  test("auto-provider 自动识别来源展示、一键禁用为 null、自定义覆盖预填、单网关 gemini-interactions 与 gpt-6.3 占位符", async () => {
    const autoSettings = {
      settings: {
        providers: {
          gemini: {
            id: "gemini",
            label: "Google 官方",
            api: "openai-completions",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            apiKey: "AIza-secret",
            reasoning: "medium",
            contextWindow: 1000000,
            maxTokens: 65536,
            models: [{ id: "gemini-nano-banana-3", name: "gemini-nano-banana-3" }],
          },
        },
        mcp: { agentServers: [] },
      },
      effective: {
        defaultModel: { providerId: "gemini", modelId: "gemini-nano-banana-3" },
        decomposeImage: {
          api: "gemini-interactions",
          model: "gemini-nano-banana-3",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          apiRevision: "2026-05-20",
          source: "auto-provider",
          hasApiKey: true,
          detectedFromProviderId: "gemini",
          detectedFromProviderLabel: "Google 官方",
        },
        providers: {
          gemini: {
            id: "gemini",
            label: "Google 官方",
            api: "openai-completions",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            apiKey: "AIza-secret",
            reasoning: "medium",
            contextWindow: 1000000,
            maxTokens: 65536,
            models: [{ id: "gemini-nano-banana-3", name: "gemini-nano-banana-3" }],
            source: "custom",
          },
        },
        availableModels: [
          {
            providerId: "gemini",
            providerLabel: "Google 官方",
            modelId: "gemini-nano-banana-3",
            modelName: "gemini-nano-banana-3",
            api: "openai-completions",
            reasoning: "medium",
            contextWindow: 1000000,
            maxTokens: 65536,
            source: "custom",
          },
        ],
        mcp: { agentServers: [], decomposeAccelerators: {}, spine: null },
      },
    };
    let savedBody: Record<string, unknown> | null = null;

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        if (path === "/api/health") {
          return Response.json({ mode: "desktop", version: "0.0.9", runtimeEnvRef: "env-v1" });
        }
        if (path === "/api/auth/me") return Response.json({ username: "local", authEnabled: false });
        if (path === "/api/settings" && (!init?.method || init.method === "GET")) {
          return Response.json(autoSettings);
        }
        if (path === "/api/settings" && init?.method === "PUT") {
          savedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          return Response.json(autoSettings);
        }
        if (path === "/api/desktop/status") return Response.json(sampleDesktopStatus);
        if (path === "/api/desktop/update-check") {
          return Response.json({ hasUpdate: false, currentVersion: "0.0.9", latestVersion: "0.0.9" });
        }
        if (path === "/api/skills") return Response.json({ skills: [] });
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const view = render(
      <LoginGate>
        <DummyApp />
      </LoginGate>,
    );

    await view.findByTestId("app-mode");
    fireEvent.click(view.getByRole("button", { name: "打开设置" }));
    await view.findByRole("heading", { name: "设置" });

    // 1) 编辑态手动模型占位符为 gpt-6.3，单网关生图协议下拉包含 gemini-interactions
    const editModelInput = view.getByLabelText("手动添加模型 ID") as HTMLInputElement;
    expect(editModelInput.placeholder).toContain("gpt-6.3");
    fireEvent.click(view.getByRole("button", { name: "+ 添加生图模型" }));
    const provImgApi = view.getByLabelText("生图协议") as HTMLSelectElement;
    expect(Array.from(provImgApi.options).map((o) => o.value)).toContain("gemini-interactions");

    // 2) 新建态 OpenAI / OpenRouter / 自定义模板占位符为 gpt-6.3
    fireEvent.click(view.getByRole("button", { name: /添加网关/ }));
    await view.findByText("新建网关");
    expect((view.getByLabelText("手动添加模型 ID") as HTMLInputElement).placeholder).toContain("gpt-6.3");
    fireEvent.click(view.getByRole("button", { name: "OpenRouter" }));
    expect((view.getByLabelText("手动添加模型 ID") as HTMLInputElement).placeholder).toContain("openai/gpt-6.3");
    fireEvent.click(view.getByRole("button", { name: "自定义" }));
    expect((view.getByLabelText("手动添加模型 ID") as HTMLInputElement).placeholder).toContain("gpt-6.3");

    // 3) MCP 页展示 auto-provider 来源信息（含网关名与 baseUrl），支持一键自定义覆盖与禁用
    fireEvent.click(view.getByRole("button", { name: /MCP 与本地 Agent/ }));
    const summary = await view.findByTestId("decompose-image-default-summary");
    expect(summary.textContent).toContain("自动识别自网关「Google 官方」：gemini-interactions · gemini-nano-banana-3");
    expect(summary.textContent).toContain("https://generativelanguage.googleapis.com/v1beta");

    fireEvent.click(view.getByRole("button", { name: "自定义覆盖" }));
    expect((view.getByLabelText("协议 (api)") as HTMLSelectElement).value).toBe("gemini-interactions");
    expect((view.getByLabelText("模型 (model)") as HTMLInputElement).value).toBe("gemini-nano-banana-3");
    fireEvent.click(view.getByRole("button", { name: "恢复继承" }));

    fireEvent.click(view.getByRole("button", { name: "禁用" }));
    expect((await view.findByTestId("decompose-image-default-summary")).textContent).toContain("已禁用");
    fireEvent.click(view.getByRole("button", { name: "保存设置" }));
    await waitFor(() => expect(savedBody).not.toBeNull());
    expect((savedBody as { decomposeImage?: unknown } | null)?.decomposeImage).toBeNull();
  });
});

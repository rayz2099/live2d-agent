import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { Dashboard } from "./dashboard";
import { StrictMode } from "react";
import { FolderDialog, ProjectDialog } from "./dialogs";
import { LoginGate } from "../auth/login-gate";
import type { ProjectAction } from "./model";
import type { DesktopMenuCommand, Live2dDesktopBridge } from "../settings/desktop-bridge";

// 这里只验证组件与协议，不将隔离的 HTTP 替身宣称为真实端到端。
const win = new Window({ url: "http://localhost/" });
const names = ["window", "document", "navigator", "HTMLElement", "HTMLDialogElement", "MutationObserver", "location", "IS_REACT_ACT_ENVIRONMENT"] as const;
const originals = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const globals: Record<string, unknown> = { window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement, HTMLDialogElement: win.HTMLDialogElement, MutationObserver: win.MutationObserver, location: win.location, IS_REACT_ACT_ENVIRONMENT: true };
for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: globals[name] });
const { render, fireEvent, cleanup, waitFor, act } = await import("@testing-library/react");
const originalFetch = globalThis.fetch;
const calls: string[] = [];
const project = { id: "20261111-120000-abcd", name: "角色工程", psdName: "character.psd", createdAt: "2026-11-11T12:00:00Z", savedAt: "2026-11-11T13:00:00Z", lastExportAt: "2026-11-11T12:00:00Z", thumbnail: false };
const assets = [
  { id: "psd-a", name: "原画 Alice", kind: "psd", entry: "alice.psd", folder: "/models", issues: [], supported: true },
  { id: "spine-a", name: "行走 Bob", kind: "spine", entry: "bob.json", folder: "/models", issues: [], supported: true },
];

beforeEach(() => {
  calls.length = 0;
  win.location.href = "http://localhost/";
  delete (win as unknown as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop;
  globalThis.fetch = (async (input: string | URL | Request, _opts?: RequestInit) => {
    const path = String(input); calls.push(path);
    if (path === "/api/projects") return Response.json([project]);
    if (path === "/api/projects/trash") return Response.json([]);
    if (path === "/api/library") return Response.json(assets);
    if (path.endsWith("/psd")) return Response.json({ error: "损坏的 PSD" }, { status: 422 });
    throw new Error(`非预期请求 ${path}`);
  }) as typeof fetch;
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  delete (win as unknown as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop;
});
afterAll(() => {
  for (const name of names) {
    const desc = originals.get(name);
    if (desc) Object.defineProperty(globalThis, name, desc);
    else Reflect.deleteProperty(globalThis, name);
  }
  void win.happyDOM.close();
});

describe("资源首页组件（隔离协议测试）", () => {
  test("浏览工程显示快照语义，不激活编辑器或创建项目", async () => {
    const view = render(<Dashboard />);
    const item = await view.findByRole("button", { name: /角色工程/ });
    fireEvent.click(item);
    expect(view.getByRole("link", { name: "打开项目" }).getAttribute("href")).toBe(`/projects/${project.id}`);
    expect(view.getByText(/工作状态保存时间晚于最后导出/)).toBeTruthy();
    expect(view.getByText("该项目还没有工作状态快照")).toBeTruthy();
    expect(calls).toEqual(["/api/projects", "/api/library", "/api/projects/trash"]);
  });
  test("搜索与格式共同筛选，切回最近项目不沿用资源格式过滤", async () => {
    const view = render(<Dashboard />);
    await view.findByRole("button", { name: /角色工程/ });
    fireEvent.click(view.getByRole("button", { name: "示例与资源" }));
    fireEvent.change(view.getByLabelText("格式"), { target: { value: "spine" } });
    expect(view.queryByRole("button", { name: /原画 Alice/ })).toBeNull();
    expect(view.getByRole("button", { name: /行走 Bob/ })).toBeTruthy();
    fireEvent.change(view.getByLabelText("搜索"), { target: { value: "alice" } });
    expect(view.getByText(/暂无匹配资源/)).toBeTruthy();
    fireEvent.change(view.getByLabelText("搜索"), { target: { value: "" } });
    fireEvent.click(view.getByRole("button", { name: "最近项目" }));
    expect(view.getByRole("button", { name: /角色工程/ })).toBeTruthy();
  });
  test("PSD 深链只请求图层；加载失败明确展示，不创建项目", async () => {
    win.location.search = "?asset=psd-a";
    const view = render(<Dashboard />);
    await view.findByText("PSD 读取失败：损坏的 PSD");
    expect(view.getByRole("button", { name: "用素材新建" })).toBeTruthy();
    expect(calls).toEqual(["/api/projects", "/api/library", "/api/projects/trash", "/api/library/assets/psd-a/psd"]);
  });
  test("StrictMode 重复清理后通过右键菜单打开复制弹窗仍保持打开，取消不创建项目", async () => {
    const view = render(<StrictMode><Dashboard /></StrictMode>);
    const item = await view.findByRole("button", { name: /角色工程/ });
    fireEvent.contextMenu(item, { clientX: 120, clientY: 160 });
    fireEvent.click(view.getByRole("menuitem", { name: "复制项目" }));
    const dialog = view.getByRole("dialog");
    expect(dialog.hasAttribute("open")).toBe(true);
    expect((view.getByLabelText("项目名称") as HTMLInputElement).value).toBe("角色工程 副本");
    fireEvent.click(view.getByRole("button", { name: "取消" }));
    expect(view.queryByRole("dialog")).toBeNull();
    expect(calls.every(path => path === "/api/projects" || path === "/api/library" || path === "/api/projects/trash")).toBe(true);
  });
  const actions: ProjectAction[] = [
    { type: "copy-project", id: project.id },
    { type: "asset", assetId: "psd-a", mode: "input" },
    { type: "upload", file: new File(["psd"], "character.psd") },
  ];
  for (const action of actions) {
    test(`${action.type} 取消后迟到的创建响应不得导航或影响新弹窗`, async () => {
      let complete!: (res: Response) => void;
      const pending = new Promise<Response>(resolve => { complete = resolve; });
      globalThis.fetch = Object.assign(() => pending, { preconnect: originalFetch.preconnect });
      const view = render(<StrictMode><ProjectDialog action={action} initialName="原请求" close={() => view.unmount()} /></StrictMode>);
      fireEvent.click(view.getByRole("button", { name: "创建并打开" }));
      expect(view.getByRole("button", { name: "创建并打开" }).hasAttribute("disabled")).toBe(true);
      fireEvent.click(view.getByRole("button", { name: "取消" }));
      expect(view.queryByRole("dialog")).toBeNull();
      const next = render(<ProjectDialog action={action} initialName="新弹窗" close={() => next.unmount()} />);
      await act(async () => { complete(Response.json({ id: "late-copy" })); await pending; });
      expect(win.location.href).toBe("http://localhost/");
      expect((next.getByLabelText("项目名称") as HTMLInputElement).value).toBe("新弹窗");
      expect(next.queryByRole("alert")).toBeNull();
    });
  }
  test("未取消的创建在 StrictMode 下仍正常导航", async () => {
    globalThis.fetch = Object.assign(async () => Response.json({ id: "created" }), { preconnect: originalFetch.preconnect });
    const view = render(<StrictMode><ProjectDialog action={actions[0]!} initialName="副本" close={() => view.unmount()} /></StrictMode>);
    fireEvent.click(view.getByRole("button", { name: "创建并打开" }));
    await waitFor(() => expect(win.location.pathname).toBe("/projects/created"));
  });
  test("文件夹弹窗 Escape 和取消关闭都恢复触发按钮焦点", () => {
    // DOM 环境不模拟浏览器原生焦点约束；这里只检验清理恢复，真实键盘行为另外用浏览器复验。
    const trigger = win.document.createElement("button");
    win.document.body.append(trigger);
    for (const cancel of [true, false]) {
      trigger.focus();
      const view = render(<StrictMode><FolderDialog close={() => view.unmount()} registered={async () => {}} /></StrictMode>);
      (view.getByLabelText("文件夹绝对路径") as HTMLInputElement).focus();
      if (cancel) fireEvent(view.getByRole("dialog"), new win.Event("cancel", { bubbles: false, cancelable: true }) as unknown as Event);
      else fireEvent.click(view.getByRole("button", { name: "取消" }));
      expect(view.queryByRole("dialog")).toBeNull();
      expect(win.document.activeElement).toBe(trigger);
    }
    trigger.remove();
  });
  test("列表请求失败保持可重试状态", async () => {
    globalThis.fetch = Object.assign(async () => Response.json({ error: "目录不可读" }, { status: 500 }), { preconnect: originalFetch.preconnect });
    const view = render(<Dashboard />);
    await view.findByText("目录不可读");
    await waitFor(() => expect(view.getByRole("button", { name: "刷新列表" }).hasAttribute("disabled")).toBe(false));
  });
  test("支持通过左侧右键菜单二次确认移入回收站并在回收站右键恢复项目", async () => {
    let activeList = [project];
    let trashList: Array<typeof project & { trashedAt?: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, opts?: RequestInit) => {
      const path = String(input); calls.push(`${opts?.method ?? "GET"} ${path}`);
      if (path === "/api/projects") return Response.json(activeList);
      if (path === "/api/projects/trash") return Response.json(trashList);
      if (path === "/api/library") return Response.json(assets);
      if (path === `/api/projects/${project.id}` && opts?.method === "DELETE") {
        const trashed = { ...project, trashedAt: "2026-11-16T08:00:00Z" };
        activeList = [];
        trashList = [trashed];
        return Response.json({ ok: true, project: trashed });
      }
      if (path === `/api/projects/${project.id}/restore` && opts?.method === "POST") {
        trashList = [];
        activeList = [project];
        return Response.json({ ok: true, project });
      }
      throw new Error(`非预期请求 ${opts?.method ?? "GET"} ${path}`);
    }) as typeof fetch;

    const view = render(<Dashboard />);
    const card = await view.findByRole("button", { name: /角色工程/ });
    fireEvent.contextMenu(card, { clientX: 100, clientY: 140 });
    fireEvent.click(view.getByRole("menuitem", { name: "移入回收站" }));
    fireEvent.click(view.getByRole("button", { name: "确认移入回收站" }));
    await view.findByText(/移入回收站，可在回收站页签随时恢复/);

    fireEvent.click(view.getByRole("button", { name: "回收站 (1)" }));
    const trashedCard = await view.findByRole("button", { name: /角色工程/ });
    // 双击回收站项目不直接跳转编辑器
    fireEvent.doubleClick(trashedCard);
    expect(win.location.pathname).toBe("/");

    // 回收站右键菜单包含「恢复项目」与「永久删除」
    fireEvent.contextMenu(trashedCard, { clientX: 110, clientY: 150 });
    const permanentDeleteItem = view.getByRole("menuitem", { name: "永久删除" });
    expect(permanentDeleteItem.hasAttribute("disabled")).toBe(true);
    fireEvent.click(view.getByRole("menuitem", { name: "恢复项目" }));
    await view.findByText(/已恢复项目「角色工程」/);
    expect(calls).toContain(`DELETE /api/projects/${project.id}`);
    expect(calls).toContain(`POST /api/projects/${project.id}/restore`);
  });
  test("支持通过左侧右键菜单重命名项目并保持 savedAt 不变，且移除卡片铅笔、预览顶栏与右侧冗余按钮", async () => {
    let current = { ...project };
    const patchBodies: Array<{ name: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, opts?: RequestInit) => {
      const path = String(input);
      const method = opts?.method ?? "GET";
      calls.push(`${method} ${path}`);
      if (path === "/api/projects") return Response.json([current]);
      if (path === "/api/projects/trash") return Response.json([]);
      if (path === "/api/library") return Response.json(assets);
      if (path === `/api/projects/${project.id}` && method === "PATCH") {
        const body = JSON.parse(String(opts?.body)) as { name: string };
        patchBodies.push(body);
        current = { ...current, name: body.name };
        return Response.json({ ok: true, project: current });
      }
      throw new Error(`非预期请求 ${method} ${path}`);
    }) as typeof fetch;

    const view = render(<Dashboard />);
    const card = await view.findByRole("button", { name: /角色工程/ });

    // 卡片不再渲染右侧小铅笔按钮
    expect(view.queryByRole("button", { name: "快捷重命名" })).toBeNull();

    // 选中项目后：右侧详情栏仅保留「打开项目」，不再堆叠冗余按钮，预览区顶栏也无「重命名」
    fireEvent.click(card);
    expect(view.getByRole("link", { name: "打开项目" })).toBeTruthy();
    expect(view.queryByRole("link", { name: "新窗口" })).toBeNull();
    expect(view.queryByRole("button", { name: "查看最后导出" })).toBeNull();
    expect(view.queryByRole("button", { name: "复制项目" })).toBeNull();
    expect(view.queryByRole("button", { name: "重命名" })).toBeNull();
    expect(view.queryByRole("button", { name: "移入回收站" })).toBeNull();

    // 右键菜单触发重命名：先校验空白拒绝，再提交合法名称
    fireEvent.contextMenu(card, { clientX: 96, clientY: 120 });
    fireEvent.click(view.getByRole("menuitem", { name: "重命名" }));
    const nameInput = view.getByLabelText("项目名称") as HTMLInputElement;
    expect(nameInput.value).toBe("角色工程");
    fireEvent.change(nameInput, { target: { value: "   " } });
    fireEvent.click(view.getByRole("button", { name: "保存名称" }));
    expect(view.getByRole("alert").textContent).toContain("1~120");
    expect(patchBodies).toHaveLength(0);

    fireEvent.change(nameInput, { target: { value: "  角色工程 · 第一版  " } });
    fireEvent.click(view.getByRole("button", { name: "保存名称" }));
    await view.findByText("已重命名为「角色工程 · 第一版」");
    expect(patchBodies).toEqual([{ name: "角色工程 · 第一版" }]);
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe("角色工程 · 第一版");
    expect(current.savedAt).toBe(project.savedAt);
  });

  test("左侧项目右键菜单支持打开、桌面端新窗口、查看最后导出、Escape/点击外部关闭以及双击打开", async () => {
    const noExportProject = {
      ...project,
      id: "20261111-120100-noex",
      name: "未导出工程",
      lastExportAt: null,
    };
    const openedUrls: Array<{ url: string; target?: string }> = [];
    const origOpen = win.open;
    win.open = ((url?: string | URL, target?: string) => {
      openedUrls.push({ url: String(url ?? ""), target });
      return null;
    }) as typeof win.open;

    const fakeBridge: Live2dDesktopBridge = {
      isDesktop: true,
      platform: "darwin",
      arch: "arm64",
      appVersion: "0.0.9",
      runtimeEnvRef: "env-v1",
      async getEnvState() { return { ready: true, runtimeEnvRef: "env-v1" }; },
      async installEnvPack() { return { ok: true }; },
      onEnvInstallProgress() { return () => undefined; },
      async openPath() { return { ok: true }; },
      async openExternal() { return { ok: true }; },
      async restartBackend() { return { ok: true }; },
      async checkUpdate() {
        return { currentVersion: "0.0.9", latestVersion: "0.0.9", hasUpdate: false, releaseUrl: null, notes: "" };
      },
      async copyText() { return true; },
    };
    (win as unknown as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop = fakeBridge;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = String(input);
      calls.push(path);
      if (path === "/api/projects") return Response.json([project, noExportProject]);
      if (path === "/api/projects/trash") return Response.json([]);
      if (path === "/api/library") return Response.json(assets);
      if (path === `/api/projects/${project.id}/exports`) {
        return Response.json({ assets: [], exportedAt: project.lastExportAt, downloadUrl: "/dl/out.zip", fileName: "out.zip", files: [{ path: "a.moc3", bytes: 10 }] });
      }
      throw new Error(`非预期请求 ${path}`);
    }) as typeof fetch;

    try {
      const view = render(<Dashboard />);
      const card = await view.findByRole("button", { name: /角色工程/ });
      const noExportCard = view.getByRole("button", { name: /未导出工程/ });

      // 1. 无导出记录的项目右键菜单中「查看最后导出」不可用，且按 Escape 关闭
      fireEvent.contextMenu(noExportCard, { clientX: 80, clientY: 160 });
      expect(view.getByRole("menuitem", { name: "查看最后导出" }).hasAttribute("disabled")).toBe(true);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(view.queryByTestId("project-context-menu")).toBeNull();

      // 2. 点击菜单外部自动关闭
      fireEvent.contextMenu(card, { clientX: 90, clientY: 120 });
      expect(view.getByTestId("project-context-menu")).toBeTruthy();
      fireEvent.pointerDown(document.body);
      expect(view.queryByTestId("project-context-menu")).toBeNull();

      // 3. 桌面端显示「在新窗口打开」并触发 window.open
      fireEvent.contextMenu(card, { clientX: 90, clientY: 120 });
      fireEvent.click(view.getByRole("menuitem", { name: "在新窗口打开" }));
      expect(openedUrls).toEqual([{ url: `/projects/${project.id}`, target: "_blank" }]);

      // 4. 有导出记录时点击「查看最后导出」展示导出预览
      fireEvent.contextMenu(card, { clientX: 90, clientY: 120 });
      fireEvent.click(view.getByRole("menuitem", { name: "查看最后导出" }));
      await view.findByText("最近一次导出交付");

      // 5. 右键「打开项目」导航至项目页
      fireEvent.contextMenu(card, { clientX: 90, clientY: 120 });
      fireEvent.click(view.getByRole("menuitem", { name: "打开项目" }));
      expect(win.location.pathname).toBe(`/projects/${project.id}`);

      // 6. 双击卡片直接打开项目
      win.location.href = "http://localhost/";
      fireEvent.doubleClick(noExportCard);
      expect(win.location.pathname).toBe(`/projects/${noExportProject.id}`);
    } finally {
      win.open = origOpen;
    }
  });

  test("?asset=<outputId> 不在示例与资源列表时仍按 ID 预览，且不混入左侧列表", async () => {
    const outAsset = {
      id: "2270218fd98b34d8d06db6f4",
      name: "导出成品",
      kind: "psd",
      entry: "out.psd",
      folder: "/data/output/proj/run-1",
      issues: [],
      supported: true,
    };
    win.location.search = `?asset=${outAsset.id}`;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = String(input);
      calls.push(path);
      if (path === "/api/projects") return Response.json([project]);
      if (path === "/api/projects/trash") return Response.json([]);
      if (path === "/api/library") return Response.json(assets);
      if (path === `/api/library/assets/${outAsset.id}`) return Response.json(outAsset);
      if (path === `/api/library/assets/${outAsset.id}/psd`) return Response.json({ error: "测试预览" }, { status: 422 });
      throw new Error(`非预期请求 ${path}`);
    }) as typeof fetch;

    const view = render(<Dashboard />);
    await view.findByText("导出成品");
    expect(calls).toContain(`/api/library/assets/${outAsset.id}`);
    fireEvent.click(view.getByRole("button", { name: "示例与资源" }));
    expect(view.queryByRole("button", { name: /导出成品/ })).toBeNull();
  });

  test("注入 __APP_GIT_HASH__ 时在首页顶栏显示短 hash", async () => {
    const g = globalThis as { __APP_GIT_HASH__?: string; __APP_VERSION__?: string };
    const prevHash = g.__APP_GIT_HASH__;
    const prevVer = g.__APP_VERSION__;
    delete g.__APP_VERSION__;
    g.__APP_GIT_HASH__ = "03b605a";
    try {
      const view = render(<Dashboard />);
      await view.findByRole("button", { name: /角色工程/ });
      const badge = view.getByText("03b605a");
      expect(badge.getAttribute("title")).toContain("03b605a");
    } finally {
      if (prevHash === undefined) delete g.__APP_GIT_HASH__;
      else g.__APP_GIT_HASH__ = prevHash;
      if (prevVer === undefined) delete g.__APP_VERSION__;
      else g.__APP_VERSION__ = prevVer;
    }
  });

  test("注入 __APP_VERSION__ 时在首页顶栏显示版本号徽章", async () => {
    const g = globalThis as { __APP_VERSION__?: string; __APP_GIT_HASH__?: string };
    const prevVer = g.__APP_VERSION__;
    const prevHash = g.__APP_GIT_HASH__;
    g.__APP_VERSION__ = "0.0.1";
    g.__APP_GIT_HASH__ = "abc1234";
    try {
      const view = render(<Dashboard />);
      await view.findByRole("button", { name: /角色工程/ });
      const badge = view.getByTestId("app-version-badge");
      expect(badge.textContent).toBe("v0.0.1");
      expect(badge.getAttribute("title")).toContain("v0.0.1");
      expect(badge.getAttribute("title")).toContain("abc1234");
    } finally {
      if (prevVer === undefined) delete g.__APP_VERSION__;
      else g.__APP_VERSION__ = prevVer;
      if (prevHash === undefined) delete g.__APP_GIT_HASH__;
      else g.__APP_GIT_HASH__ = prevHash;
    }
  });

  test("桌面模式采用通顶双栏移除横贯顶栏；仅 macOS 桌面启用 38px 侧栏与主区拖拽带", async () => {
    const g = globalThis as { __APP_VERSION__?: string };
    const prevVer = g.__APP_VERSION__;
    g.__APP_VERSION__ = "0.0.9";
    const baseBridge: Live2dDesktopBridge = {
      isDesktop: true,
      platform: "darwin",
      arch: "arm64",
      appVersion: "0.0.9",
      runtimeEnvRef: "env-v1",
      async getEnvState() { return { ready: true, runtimeEnvRef: "env-v1" }; },
      async installEnvPack() { return { ok: true }; },
      onEnvInstallProgress() { return () => undefined; },
      async openPath() { return { ok: true }; },
      async openExternal() { return { ok: true }; },
      async restartBackend() { return { ok: true }; },
      async checkUpdate() {
        return { currentVersion: "0.0.9", latestVersion: "0.0.9", hasUpdate: false, releaseUrl: null, notes: "" };
      },
      async copyText() { return true; },
    };
    try {
      (win as unknown as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop = baseBridge;
      const macView = render(<Dashboard />);
      await macView.findByRole("button", { name: /角色工程/ });
      expect(macView.queryByTestId("app-version-badge")).toBeNull();
      // 桌面模式彻底移除横贯全宽的顶栏，仅保留预览区内部标题头
      const macMain = macView.container.querySelector("main");
      expect(macMain?.previousElementSibling?.tagName).not.toBe("HEADER");
      expect(macView.container.querySelectorAll("header")).toHaveLength(1);
      expect(macView.container.textContent).not.toContain("项目与资源");
      const macSidebar = macView.container.querySelector("main > aside");
      expect(macSidebar?.className).toContain("bg-sidebar");
      const macSidebarDrag = macView.getByTestId("desktop-sidebar-drag");
      expect(macSidebarDrag.className).toContain("desktop-titlebar-drag");
      expect(macSidebarDrag.className).toContain("h-[38px]");
      expect(macSidebarDrag.className).toContain("pl-[78px]");
      expect(macSidebarDrag.className).not.toContain("border-b");
      expect(macSidebarDrag.getAttribute("data-mac-titlebar")).toBe("true");
      // 桌面模式彻底移除侧栏顶部的「新建」「导入」按钮，保持 38px 拖拽区纯洁留白
      expect(macView.queryByRole("button", { name: "新建" })).toBeNull();
      expect(macView.queryByRole("button", { name: "导入" })).toBeNull();
      const macMainDrag = macView.getByTestId("desktop-main-drag");
      expect(macMainDrag.className).toContain("desktop-titlebar-drag");
      expect(macMainDrag.className).toContain("h-[38px]");
      macView.unmount();

      (win as unknown as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop = { ...baseBridge, platform: "win32" };
      const winView = render(<Dashboard />);
      await winView.findByRole("button", { name: /角色工程/ });
      expect(winView.queryByTestId("app-version-badge")).toBeNull();
      const winMain = winView.container.querySelector("main");
      expect(winMain?.previousElementSibling?.tagName).not.toBe("HEADER");
      expect(winView.container.querySelectorAll("header")).toHaveLength(1);
      const winSidebar = winView.container.querySelector("main > aside");
      expect(winSidebar?.className).toContain("bg-sidebar");
      expect(winView.queryByRole("button", { name: "新建" })).toBeNull();
      expect(winView.queryByRole("button", { name: "导入" })).toBeNull();
      expect(winView.queryByTestId("desktop-sidebar-drag")).toBeNull();
      expect(winView.queryByTestId("desktop-main-drag")).toBeNull();
      expect(winView.container.querySelector('[data-mac-titlebar="true"]')).toBeNull();
      expect(winView.container.querySelector(".desktop-titlebar-drag")).toBeNull();
    } finally {
      if (prevVer === undefined) delete g.__APP_VERSION__;
      else g.__APP_VERSION__ = prevVer;
    }
  });

  test("桌面模式不渲染侧栏新建/导入按钮，但完整响应原生菜单 4 个文件命令", async () => {
    let commandCb: ((cmd: DesktopMenuCommand) => void) | null = null;
    const fakeBridge: Live2dDesktopBridge = {
      isDesktop: true,
      platform: "darwin",
      arch: "arm64",
      appVersion: "0.0.9",
      runtimeEnvRef: "env-v1",
      async getEnvState() { return { ready: true, runtimeEnvRef: "env-v1" }; },
      async installEnvPack() { return { ok: true }; },
      onEnvInstallProgress() { return () => undefined; },
      onCommand(cb) {
        commandCb = cb;
        return () => { commandCb = null; };
      },
      async openPath() { return { ok: true }; },
      async openExternal() { return { ok: true }; },
      async restartBackend() { return { ok: true }; },
      async checkUpdate() {
        return { currentVersion: "0.0.9", latestVersion: "0.0.9", hasUpdate: false, releaseUrl: null, notes: "" };
      },
      async copyText() { return true; },
    };
    (win as unknown as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop = fakeBridge;

    const view = render(<Dashboard />);
    await view.findByRole("button", { name: /角色工程/ });
    expect(commandCb).not.toBeNull();

    // 1) 桌面端不渲染侧栏「新建」与「导入」按钮
    expect(view.queryByRole("button", { name: "新建" })).toBeNull();
    expect(view.queryByRole("button", { name: "导入" })).toBeNull();

    // 2) 原生菜单命令 open-local-folder 打开本机文件夹弹窗
    act(() => { commandCb?.({ type: "open-local-folder" }); });
    expect(view.getByLabelText("文件夹绝对路径")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "取消" }));
    expect(view.queryByLabelText("文件夹绝对路径")).toBeNull();

    // 3) 原生菜单命令 new-project 打开新建项目弹窗
    act(() => { commandCb?.({ type: "new-project" }); });
    expect(view.getByRole("dialog")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "取消" }));

    // 4) 原生菜单命令 import-files / import-folder 分别触发对应隐藏文件选择器
    const fileInputs = Array.from(view.container.querySelectorAll('input[type="file"]')) as HTMLInputElement[];
    const filesInput = fileInputs.find((el) => el.hasAttribute("multiple") && !el.hasAttribute("webkitdirectory"));
    const folderInput = fileInputs.find((el) => el.hasAttribute("webkitdirectory"));
    expect(filesInput).toBeTruthy();
    expect(folderInput).toBeTruthy();

    let filesClicked = 0;
    let folderClicked = 0;
    filesInput!.click = () => { filesClicked += 1; };
    folderInput!.click = () => { folderClicked += 1; };

    act(() => { commandCb?.({ type: "import-files" }); });
    act(() => { commandCb?.({ type: "import-folder" }); });
    expect(filesClicked).toBe(1);
    expect(folderClicked).toBe(1);
  });

  test("Web 模式保留侧栏「新建」与「导入」下拉菜单入口", async () => {
    const view = render(<Dashboard />);
    await view.findByRole("button", { name: /角色工程/ });

    // 新建按钮打开新建弹窗
    fireEvent.click(view.getByRole("button", { name: "新建" }));
    expect(view.getByRole("dialog")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "取消" }));

    // 导入下拉菜单包含 3 个入口并可打开本机文件夹弹窗
    fireEvent.click(view.getByRole("button", { name: "导入" }));
    expect(view.getByRole("menuitem", { name: "导入文件" })).toBeTruthy();
    expect(view.getByRole("menuitem", { name: "导入文件夹" })).toBeTruthy();
    fireEvent.click(view.getByRole("menuitem", { name: "打开本机文件夹" }));
    expect(view.getByLabelText("文件夹绝对路径")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "取消" }));
    expect(view.queryByLabelText("文件夹绝对路径")).toBeNull();
  });

  test("桌面模式配合 LoginGate：设置入口下沉至左侧边栏底部带红点，且壳层正确转发原生菜单文件命令", async () => {
    let commandCb: ((cmd: DesktopMenuCommand) => void) | null = null;
    const fakeBridge: Live2dDesktopBridge = {
      isDesktop: true,
      platform: "darwin",
      arch: "arm64",
      appVersion: "0.0.9",
      runtimeEnvRef: "env-v1",
      async getEnvState() { return { ready: true, runtimeEnvRef: "env-v1" }; },
      async installEnvPack() { return { ok: true }; },
      onEnvInstallProgress() { return () => undefined; },
      onCommand(cb) {
        commandCb = cb;
        return () => { commandCb = null; };
      },
      async openPath() { return { ok: true }; },
      async openExternal() { return { ok: true }; },
      async restartBackend() { return { ok: true }; },
      async checkUpdate() {
        return {
          currentVersion: "0.0.9",
          latestVersion: "0.0.10",
          hasUpdate: true,
          releaseUrl: "https://github.com/example/live2d-agent/releases/tag/v0.0.10",
          notes: "新版本",
        };
      },
      async copyText() { return true; },
    };
    (win as unknown as { live2dDesktop?: Live2dDesktopBridge }).live2dDesktop = fakeBridge;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = String(input);
      if (path === "/api/health") {
        return Response.json({ mode: "desktop", version: "0.0.9", runtimeEnvRef: "env-v1", mcpUrl: "http://127.0.0.1:10800/mcp", lanShare: false });
      }
      if (path === "/api/auth/me") return Response.json({ username: "local", authEnabled: false });
      if (path === "/api/settings") {
        return Response.json({
          settings: { providers: {}, mcp: { agentServers: [] } },
          effective: { defaultModel: null, providers: {}, availableModels: [], mcp: { agentServers: [], decomposeAccelerators: {}, spine: null } },
        });
      }
      if (path === "/api/projects") return Response.json([project]);
      if (path === "/api/projects/trash") return Response.json([]);
      if (path === "/api/library") return Response.json(assets);
      return Response.json({});
    }) as typeof fetch;

    const view = render(
      <LoginGate>
        <Dashboard />
      </LoginGate>,
    );

    await view.findByRole("button", { name: /角色工程/ });
    // 顶栏无设置按钮，设置齿轮图标位于左侧边栏底部且展示更新红点
    const header = view.container.querySelector("header");
    expect(header?.querySelector('button[aria-label="设置"]')).toBeNull();
    const sidebar = view.container.querySelector("aside");
    const settingsBtn = sidebar?.querySelector('button[aria-label="设置"]');
    expect(settingsBtn).toBeTruthy();
    await waitFor(() => expect(sidebar?.querySelector('[aria-label="有可用更新"]')).toBeTruthy());

    // 原生菜单文件命令经 LoginGate 转发给 Dashboard
    act(() => { commandCb?.({ type: "open-local-folder" }); });
    expect(view.getByLabelText("文件夹绝对路径")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "取消" }));
  });

  test("最近项目包含 PNG 缩略图时直接渲染 img，加载失败时回退为文字占位", async () => {
    const pngProject = {
      ...project,
      id: "20261111-120500-ef01",
      name: "luofei-ban",
      thumbnail: true,
      thumbnailUrl: "/api/projects/20261111-120500-ef01/thumbnail",
    };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = String(input);
      if (path === "/api/projects") return Response.json([pngProject]);
      if (path === "/api/projects/trash") return Response.json([]);
      if (path === "/api/library") return Response.json(assets);
      throw new Error(`非预期请求 ${path}`);
    }) as typeof fetch;

    const view = render(<Dashboard />);
    const item = await view.findByRole("button", { name: /luofei-ban/ });
    const img = item.querySelector("img");
    expect(img).toBeTruthy();
    expect(img?.getAttribute("src")).toBe("/api/projects/20261111-120500-ef01/thumbnail");
    expect(img?.className).toContain("object-contain");
    expect(img?.className).toContain("rounded-md");

    // 点击项目后右侧预览区同样展示该缩略图
    fireEvent.click(item);
    const previewImg = view.getByAltText("luofei-ban 最近编辑快照");
    expect(previewImg.getAttribute("src")).toBe("/api/projects/20261111-120500-ef01/thumbnail");

    // 列表缩略图加载失败时安全降级为「项目」文字标签
    fireEvent.error(img!);
    expect(item.querySelector("img")).toBeNull();
    expect(item.textContent).toContain("项目");
  });

  test("Spine 骨骼项目在最近项目列表与右侧预览区均清晰展示缩略图，加载失败时回退占位", async () => {
    const spineProject = {
      ...project,
      id: "20261230-152717-addb",
      name: "spineboy-stress",
      engine: "spine-editor" as const,
      psdName: "input.psd",
      thumbnail: true,
      thumbnailUrl: "/api/projects/20261230-152717-addb/thumbnail",
    };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = String(input);
      if (path === "/api/projects") return Response.json([spineProject]);
      if (path === "/api/projects/trash") return Response.json([]);
      if (path === "/api/library") return Response.json(assets);
      throw new Error(`非预期请求 ${path}`);
    }) as typeof fetch;

    const view = render(<Dashboard />);
    const item = await view.findByRole("button", { name: /spineboy-stress/ });
    const listImg = item.querySelector("img");
    expect(listImg).toBeTruthy();
    expect(listImg?.getAttribute("src")).toBe("/api/projects/20261230-152717-addb/thumbnail");

    // 点击选中后右侧预览区展示 Spine 项目预览图而非空白占位
    fireEvent.click(item);
    const previewImg = view.getByAltText("spineboy-stress 最近编辑快照");
    expect(previewImg.getAttribute("src")).toBe("/api/projects/20261230-152717-addb/thumbnail");
    expect(previewImg.className).toContain("object-contain");

    // 列表缩略图加载失败时安全降级为「骨骼」文字标签
    fireEvent.error(listImg!);
    expect(item.querySelector("img")).toBeNull();
    expect(item.firstElementChild?.textContent).toBe("骨骼");
  });
});

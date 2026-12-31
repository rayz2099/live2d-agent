/**
 * Windows 桌面端（win32）UI 回归测试：
 * 覆盖 125%/150% DPI 矮窄视口适配、Portal 右键菜单无 UA 边框与深浅色作用域、
 * 快捷键符号强制走 Ctrl（绝不误显 ⌘）、以及全局样式表 select/option 与拖拽区隔离。
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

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
const originals = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
for (const [k, v] of Object.entries(globals)) {
  Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
}

const { render, cleanup } = await import("@testing-library/react");
const { ProjectContextMenu } = await import("../library/project-context-menu");
const { LayerPsShortcutsModal } = await import("./layer-stage-chrome");
const { formatPsKey } = await import("./layer-ps-hotkeys");
const { formatShortcut: formatL2dShortcut } = await import("../live2d-editor/agent-hotkeys");
const { formatShortcut: formatSpineShortcut } = await import("../spine-editor/agent-hotkeys");

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.desktopPlatform;
});

afterAll(() => {
  for (const [k, desc] of originals) {
    if (desc) Object.defineProperty(globalThis, k, desc);
    else delete (globalThis as Record<string, unknown>)[k];
  }
  void win.happyDOM.close();
});

describe("Windows 桌面端 UI 回归保护", () => {
  test("desktopPlatform=win32 时三处快捷键格式化器均强制输出 Ctrl 而非 ⌘", () => {
    document.documentElement.dataset.desktopPlatform = "win32";
    expect(formatL2dShortcut("Ctrl+S")).toBe("Ctrl+S");
    expect(formatL2dShortcut("Ctrl+/")).toBe("Ctrl+/");
    expect(formatSpineShortcut("Ctrl+E")).toBe("Ctrl+E");
    expect(formatSpineShortcut("Ctrl+Shift+Z")).toBe("Ctrl+Shift+Z");
    expect(formatPsKey("Ctrl+Z")).toBe("Ctrl+Z");
    expect(formatPsKey("Ctrl+Shift+,")).toBe("Ctrl+Shift+,");

    document.documentElement.dataset.desktopPlatform = "darwin";
    expect(formatL2dShortcut("Ctrl+S")).toBe("⌘S");
    expect(formatSpineShortcut("Ctrl+E")).toBe("⌘E");
    expect(formatPsKey("Ctrl+Z")).toBe("⌘Z");
  });

  test("ProjectContextMenu 在 Portal 下具备无 UA 边框、主题作用域、字体栈与 no-drag 防护", () => {
    document.documentElement.dataset.desktopPlatform = "win32";
    const view = render(
      <ProjectContextMenu
        project={{
          id: "p-win",
          name: "测试角色",
          engine: "live2d-editor",
          psdName: "hero.psd",
          psdBytes: 1024,
          createdAt: "2026-01-01T00:00:00Z",
          lastOpenedAt: "2026-01-01T00:00:00Z",
          savedAt: "2026-01-01T00:00:00Z",
          lastExportAt: null,
          thumbnail: false,
          running: false,
        }}
        trashed={false}
        x={120}
        y={140}
        isDesktop
        onClose={() => {}}
        onOpen={() => {}}
        onOpenNewWindow={() => {}}
        onViewExports={() => {}}
        onCopy={() => {}}
        onRename={() => {}}
        onTrash={() => {}}
        onRestore={() => {}}
      />,
    );

    const menu = document.body.querySelector('[data-testid="project-context-menu"]') as HTMLElement | null;
    expect(menu).not.toBeNull();
    expect(menu!.getAttribute("data-portal-ui")).toBe("true");
    expect(menu!.getAttribute("data-theme-scope")).toBe("dashboard");
    expect(menu!.getAttribute("data-no-drag")).toBe("true");
    expect(menu!.className).toContain("box-border");
    expect(menu!.className).toContain("font-sans");
    expect(menu!.className).toContain("bg-background/95");
    expect(menu!.className).not.toContain("bg-white");

    const item = menu!.querySelector('button[role="menuitem"]') as HTMLButtonElement | null;
    expect(item).not.toBeNull();
    expect(item!.className).toContain("appearance-none");
    expect(item!.className).toContain("border-0");
    expect(item!.className).toContain("font-sans");
    view.unmount();
  });

  test("LayerPsShortcutsModal 在 150% DPI 矮屏下具备最大高度限制与内部滚动", () => {
    document.documentElement.dataset.desktopPlatform = "win32";
    const view = render(<LayerPsShortcutsModal onClose={() => {}} />);
    const modal = view.getByTestId("ps-shortcuts-modal");
    expect(modal.className).toContain("max-h-[calc(100dvh-32px)]");
    expect(modal.className).toContain("flex-col");
    // 弹窗内文案在 win32 下绝不出现 ⌘ 符号
    expect(modal.textContent).not.toContain("⌘");
    expect(modal.textContent).toContain("Ctrl+Z");
    view.unmount();
  });

  test("全局样式表严格隔离 darwin 拖拽区、显式约束 select/option 色彩，并保护 setup.css 矮屏滚动", () => {
    const root = resolve(import.meta.dir, "../../..");
    const stylesCss = readFileSync(resolve(root, "web/app/styles.css"), "utf8");
    const setupCss = readFileSync(resolve(root, "desktop/renderer/setup.css"), "utf8");

    // 拖拽区仅允许挂在 darwin 平台选择器下
    expect(stylesCss).toContain(':root[data-desktop-platform="darwin"] .desktop-titlebar-drag');
    expect(stylesCss).toContain("select option, select optgroup");
    expect(stylesCss).toContain("background-color:var(--panel); color:var(--text);");
    expect(stylesCss).toContain('body > [data-theme-scope="dashboard"]');
    expect(stylesCss).toContain('body > :where([role="menu"], [data-portal-ui])');

    // setup.css 仅 darwin 启用 titlebar-drag，且支持矮屏滚动与 Windows 等宽字体回退
    expect(setupCss).toContain('html[data-desktop-platform="darwin"] .titlebar-drag');
    expect(setupCss).toContain("overflow-y: auto;");
    expect(setupCss).toContain("@media (max-height: 680px)");
    expect(setupCss).toContain("Consolas");
  });
});

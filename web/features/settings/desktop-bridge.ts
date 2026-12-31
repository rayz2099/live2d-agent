/**
 * Electron 桌面端 Preload 桥接契约与安全降级工具。
 * 统一约束 `window.live2dDesktop` 的方法签名，确保普通浏览器访问时零报错降级。
 */

export interface EnvPackInstallOptions {
  mirrorUrl?: string;
  localZipPath?: string;
  force?: boolean;
}

export interface EnvInstallProgress {
  stage: "idle" | "checking" | "downloading" | "extracting" | "verifying" | "done" | "error";
  percent?: number;
  transferredBytes?: number;
  totalBytes?: number;
  message?: string;
}

export interface DesktopEnvItemState {
  installed?: boolean;
  available?: boolean;
  path?: string | null;
  version?: string | null;
  source?: string | null;
  optional?: boolean;
}

export interface DesktopEnvState {
  ready: boolean;
  runtimeEnvRef: string;
  runtimeDir?: string;
  dataDir?: string;
  logDir?: string;
  missing?: string[];
  items?: Record<string, DesktopEnvItemState>;
}

export interface DesktopUpdateResult {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string | null;
  downloadUrl?: string | null;
  assetName?: string | null;
  notes: string | null;
  checkedAt?: string;
  repo?: string | null;
  error?: string;
}

export interface DesktopUpdateProgress {
  stage: "idle" | "downloading" | "extracting" | "installing" | "restarting" | "error";
  percent?: number;
  transferredBytes?: number;
  totalBytes?: number;
  message?: string;
}

export interface DesktopUpdateInstallOptions {
  downloadUrl: string;
  version?: string;
}

export interface DesktopActionResult {
  ok?: boolean;
  error?: string;
}

/** 原生桌面菜单派发给前端的统一业务命令负载。 */
export type DesktopMenuCommand =
  | { type: "open-settings"; tab?: "providers" | "mcp" | "keybindings" | "performance" | "environment" | "about" }
  | { type: "navigate-home" }
  | { type: "quick-switch" }
  | { type: "check-update" }
  | { type: "new-project" }
  | { type: "import-files" }
  | { type: "import-folder" }
  | { type: "open-local-folder" };

export interface Live2dDesktopBridge {
  isDesktop: boolean;
  platform: string;
  arch: string;
  appVersion: string;
  runtimeEnvRef: string;
  getEnvState(): Promise<DesktopEnvState>;
  installEnvPack(opts?: EnvPackInstallOptions): Promise<DesktopActionResult & { state?: DesktopEnvState }>;
  onEnvInstallProgress(cb: (progress: EnvInstallProgress) => void): () => void;
  onCommand?: (cb: (cmd: DesktopMenuCommand) => void) => () => void;
  openPath(target: "data" | "runtime" | "logs" | string): Promise<DesktopActionResult | void>;
  openExternal(url: string): Promise<DesktopActionResult | void>;
  restartBackend(): Promise<DesktopActionResult | void>;
  checkUpdate(): Promise<DesktopUpdateResult>;
  installUpdate?: (opts: DesktopUpdateInstallOptions) => Promise<DesktopActionResult>;
  onUpdateProgress?: (cb: (progress: DesktopUpdateProgress) => void) => () => void;
  copyText(text: string): Promise<boolean | void>;
}

declare global {
  interface Window {
    live2dDesktop?: Live2dDesktopBridge;
  }
}

/** 读取已注入的 Electron Preload 桥；普通浏览器环境返回 null。 */
export function getDesktopBridge(): Live2dDesktopBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = window.live2dDesktop;
  return bridge && bridge.isDesktop ? bridge : null;
}

/** 读取当前桌面端操作系统平台（darwin / win32 / linux）；非桌面模式返回 null。 */
export function getDesktopPlatform(): string | null {
  const bridge = getDesktopBridge();
  return bridge?.platform ?? null;
}

/**
 * 将当前桌面平台标记同步到 `<html data-desktop-platform="...">`，
 * 使全局 CSS 变量（如 macOS 78px 交通灯留白）在首帧渲染前即准确按平台生效并严格隔离 Windows。
 */
export function syncDesktopPlatformAttribute(): string | null {
  const platform = getDesktopPlatform();
  if (typeof document !== "undefined" && document.documentElement) {
    if (platform) {
      document.documentElement.dataset.desktopPlatform = platform;
    } else {
      delete document.documentElement.dataset.desktopPlatform;
    }
  }
  return platform;
}

/** 判断当前是否运行在 macOS Electron 桌面端，用于启用 hiddenInset 沉浸式标题栏融合。 */
export function isMacDesktop(): boolean {
  const platform = syncDesktopPlatformAttribute();
  return platform === "darwin";
}

// 模块加载时立即同步平台属性，避免首屏挂载前出现标题栏留白闪烁。
syncDesktopPlatformAttribute();

/** 跨桌面端与浏览器复制文本，优先走 Electron 原生剪贴板以规避非 HTTPS 限制。 */
export async function copyTextSafe(text: string): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (bridge && typeof bridge.copyText === "function") {
    try {
      const ok = await bridge.copyText(text);
      if (ok !== false) return true;
    } catch {
      // 桥接异常时继续尝试浏览器剪贴板 API。
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 部分内网 HTTP 页面禁用 clipboard API，改用临时 textarea 兜底。
    }
  }
  if (typeof document !== "undefined") {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand?.("copy") ?? false;
      ta.remove();
      return Boolean(copied);
    } catch {
      return false;
    }
  }
  return false;
}

/** 在系统默认浏览器中打开外链；Web 模式下以新标签页打开。 */
export async function openExternalSafe(url: string): Promise<void> {
  const bridge = getDesktopBridge();
  if (bridge && typeof bridge.openExternal === "function") {
    await bridge.openExternal(url);
    return;
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

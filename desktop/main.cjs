"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  Notification,
  session,
  shell,
} = require("electron");
const { APP_ID, applyHighPerfGpuFlags, RUNTIME_ENV_REF } = require("./constants.cjs");
const { detectEnvState, installEnvPack } = require("./env-manager.cjs");
const { BackendManager } = require("./backend-manager.cjs");
const { installDesktopTokenInjector: attachDesktopTokenInjector } = require("./token-injector.cjs");
const { checkUpdate, downloadAndApplyUpdate, resolveMacAppBundlePath } = require("./updater.cjs");
const { createAppTray } = require("./tray.cjs");
const { createAppMenu } = require("./menu.cjs");

// 必须在 app.whenReady() 之前注入高性能 GPU 与独显启动参数
applyHighPerfGpuFlags(app);
// 尽早设置应用名称，确保 macOS 顶部菜单栏与系统对话框展示产品名而非 Electron
app.setName("SekiLive");
// Windows 下显式注册与 electron-builder.yml 一致的 AppUserModelID，规范通知归属与任务栏分组
if (process.platform === "win32") {
  app.setAppUserModelId(APP_ID);
}

// 保持单实例运行，防止多个桌面壳争抢同一份本地会话目录
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  console.info("[desktop] 检测到已有运行中的实例，已通知主实例聚焦窗口并立即退出。");
  app.quit();
  app.exit(0);
}

const backendRoot = app.isPackaged
  ? path.join(process.resourcesPath, "app-backend")
  : path.resolve(__dirname, "..");

let mainWindow = null;
const projectWindows = new Set();
let appTray = null;
let backendManager = null;
let appInitialized = false;
let isQuitting = false;
let allowFinalQuit = false;
let tokenFilterInstalled = false;
let devReloadRl = null;
let devRestartInFlight = false;
let devRestartPending = false;
let updateInstallInFlight = false;

/** 解析当前环境状态，封装公共上下文参数。 */
function getCurrentEnvState() {
  return detectEnvState({
    userDataDir: app.getPath("userData"),
    repoRoot: backendRoot,
    isPackaged: app.isPackaged,
    backendUrl: backendManager ? backendManager.getBaseUrl() : null,
    mcpUrl: backendManager ? backendManager.getMcpUrl() : null,
  });
}

/**
 * 仅对本机回环后端端口自动注入 X-Desktop-Token（同时覆盖 http:// 与 ws://，包含重启窗口期），
 * 既避免渲染层暴露敏感令牌，又防止本地其他网页跨站调用写接口。
 */
function installDesktopTokenInjector() {
  if (tokenFilterInstalled) return;
  tokenFilterInstalled = true;
  attachDesktopTokenInjector(session.defaultSession, () => ({
    token: backendManager ? backendManager.getToken() : "",
    ports: backendManager ? backendManager.getTokenPorts() : [],
  }));
}

/** 创建主窗口；首次打开先加载跟随系统明暗主题的轻量引导页，避免冷启动底色闪烁。 */
function createMainWindow() {
  // macOS 启用 hiddenInset 沉浸式标题栏（y=14 兼顾 38px 侧栏拖拽区与 40-44px 编辑器顶栏居中）；
  // Windows 保持原生菜单栏常驻（autoHideMenuBar: false），确保桌面端「文件」菜单中的新建/导入入口随时可见且不遮挡页面内容。
  const platformOpts =
    process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 14 } }
      : process.platform === "win32"
        ? { autoHideMenuBar: false }
        : {};

  const winIconPath = path.join(
    __dirname,
    "assets",
    process.platform === "win32" ? "icon.ico" : "icon.png",
  );

  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    // 跟随系统明暗主题设置窗口原生底色，消除浅色系统冷启动瞬间的深色闪烁
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#151b25" : "#f6f7f9",
    title: `SekiLive v${app.getVersion()}`,
    ...(fs.existsSync(winIconPath) ? { icon: winIconPath } : {}),
    ...platformOpts,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      additionalArguments: [`--l2d-app-version=${app.getVersion()}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.once("ready-to-show", () => {
    win.show();
  });

  /** 判断目标 URL 是否指向本机后端的工作台项目页，允许桌面端多窗口并行打开。 */
  const isLocalProjectUrl = (rawUrl) => {
    const base = backendManager ? backendManager.getBaseUrl() : null;
    if (!base || typeof rawUrl !== "string") return false;
    try {
      const target = new URL(rawUrl);
      const origin = new URL(base);
      return target.origin === origin.origin && /^\/(?:projects|s)\/[\w-]+\/?$/.test(target.pathname);
    } catch {
      return false;
    }
  };

  /** 为桌面端打开独立项目子窗口，共享 session 令牌注入以支持多项目并行编辑与 AI 运行。 */
  const openProjectWindow = (targetUrl) => {
    const child = new BrowserWindow({
      width: 1440,
      height: 920,
      minWidth: 1024,
      minHeight: 680,
      show: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#151b25" : "#f6f7f9",
      title: `SekiLive v${app.getVersion()}`,
      ...(fs.existsSync(winIconPath) ? { icon: winIconPath } : {}),
      ...platformOpts,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        additionalArguments: [`--l2d-app-version=${app.getVersion()}`],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    projectWindows.add(child);
    child.once("ready-to-show", () => child.show());
    child.webContents.setWindowOpenHandler(({ url }) => {
      if (isLocalProjectUrl(url)) {
        openProjectWindow(url);
        return { action: "deny" };
      }
      if (/^https?:\/\//i.test(url)) {
        shell.openExternal(url).catch(() => {});
      }
      return { action: "deny" };
    });
    child.on("closed", () => {
      projectWindows.delete(child);
    });
    child.loadURL(targetUrl).catch(() => {});
  };

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isLocalProjectUrl(url)) {
      openProjectWindow(url);
      return { action: "deny" };
    }
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: "deny" };
  });

  win.on("close", (event) => {
    // 非真正退出时关闭窗口仅隐藏到托盘（macOS/Windows 均保持后端常驻以便本地 Codex 持续连 /mcp）
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  mainWindow = win;
  return win;
}

/** 唤醒或重建主窗口并定位到工作台，确保最小化/隐藏到托盘状态下都能立刻恢复并置顶聚焦。 */
function showWorkbenchWindow() {
  if (!app.isReady() || !appInitialized || isQuitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    const base = backendManager ? backendManager.getBaseUrl() : null;
    if (base) {
      mainWindow.loadURL(base).catch(() => {});
    } else {
      mainWindow.loadFile(path.join(__dirname, "renderer", "setup.html")).catch(() => {});
    }
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (process.platform === "darwin") {
    // macOS 下从其他应用或托盘唤醒时需显式抢占焦点，否则窗口可能停留在后方
    app.focus({ steal: true });
  }
  if (typeof mainWindow.moveTop === "function") {
    mainWindow.moveTop();
  }
  mainWindow.focus();
}

/**
 * 向渲染层派发桌面菜单命令；全局壳层命令优先发送到当前聚焦窗口（兼容多项目子窗口），
 * 其余命令唤醒主窗口并在页面尚未就绪时延后到加载完成再发送，避免窗口重建时丢失命令。
 */
function dispatchDesktopCommand(cmd) {
  const focused = BrowserWindow.getFocusedWindow();
  const isAppWin =
    focused && !focused.isDestroyed() && (focused === mainWindow || projectWindows.has(focused));
  const preferFocused =
    isAppWin &&
    cmd &&
    (cmd.type === "quick-switch" ||
      cmd.type === "open-settings" ||
      cmd.type === "check-update" ||
      cmd.type === "navigate-home");
  let win = preferFocused ? focused : mainWindow;
  if (!preferFocused) {
    showWorkbenchWindow();
    win = mainWindow;
  }
  if (!win || win.isDestroyed()) return;
  const sendCmd = () => {
    if (!win.isDestroyed()) {
      win.webContents.send("l2d:desktop-command", cmd);
    }
  };
  if (win.webContents.isLoading()) {
    win.webContents.once("did-finish-load", sendCmd);
  } else {
    sendCmd();
  }
}

/** 复制本地 /mcp 地址并弹出系统通知，便于画师直接粘贴到外部 Agent 客户端。 */
function copyMcpUrlWithNotice() {
  const url = (backendManager && backendManager.getMcpUrl()) || "http://127.0.0.1:10800/mcp";
  clipboard.writeText(url);
  if (Notification.isSupported()) {
    new Notification({ title: "SekiLive", body: `已复制本地 MCP 地址：${url}` }).show();
  }
}

/** 确保目录存在后在系统文件管理器中打开，供托盘与应用菜单复用。 */
function openDirectoryTarget(target) {
  const dir = resolveOpenTarget(target);
  fs.mkdirSync(dir, { recursive: true });
  shell.openPath(dir).catch(() => {});
}

/** 重启本地后端并刷新工作台页面，供托盘、应用菜单与开发态热重载复用。 */
async function restartBackendAndReload() {
  const envState = getCurrentEnvState();
  if (!envState.ready) {
    showWorkbenchWindow();
    return;
  }
  const prevBase = backendManager ? backendManager.getBaseUrl() : null;
  const prevUrl =
    mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL() : "";
  await backendManager.restart(envState).catch(() => {});
  if (appTray) appTray.refresh();
  const nextBase = backendManager ? backendManager.getBaseUrl() : null;
  if (mainWindow && !mainWindow.isDestroyed() && nextBase) {
    // 尽量保留当前工作台路由与查询参数，避免后端重启后把画师踢回首页
    const targetUrl =
      prevBase && prevUrl.startsWith(prevBase)
        ? `${nextBase}${prevUrl.slice(prevBase.length)}`
        : nextBase;
    if (targetUrl === prevUrl) {
      mainWindow.webContents.reloadIgnoringCache();
    } else {
      mainWindow.loadURL(targetUrl).catch(() => {});
    }
  }
}

/** 串行化开发态后端重启请求，避免连续改文件时并发调用 stop/start 产生竞态。 */
async function triggerDevBackendRestart() {
  if (devRestartInFlight) {
    devRestartPending = true;
    return;
  }
  devRestartInFlight = true;
  try {
    await restartBackendAndReload();
  } finally {
    devRestartInFlight = false;
    if (devRestartPending && !isQuitting) {
      devRestartPending = false;
      void triggerDevBackendRestart();
    }
  }
}

/**
 * 开发态热重载控制通道：由 scripts/desktop-dev.ts 通过 stdin 按行下发控制指令，
 * 使主进程在不暴露额外本地网络端口的前提下安全响应前端刷新与后端重启。
 */
function installDevReloadListener() {
  if (app.isPackaged || process.env.LIVE2D_DESKTOP_DEV_RELOAD !== "1" || devReloadRl) {
    return;
  }
  process.stdin.on("error", () => {});
  devReloadRl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  devReloadRl.on("error", () => {});
  devReloadRl.on("line", (rawLine) => {
    if (isQuitting) return;
    const cmd = rawLine.trim();
    if (!cmd) return;
    if (cmd === "reload-web") {
      const base = backendManager ? backendManager.getBaseUrl() : null;
      if (mainWindow && !mainWindow.isDestroyed() && base) {
        const curUrl = mainWindow.webContents.getURL();
        if (curUrl.startsWith(base)) {
          mainWindow.webContents.reloadIgnoringCache();
        }
      }
      return;
    }
    if (cmd === "restart-backend") {
      void triggerDevBackendRestart();
      return;
    }
    if (cmd === "quit") {
      void gracefulQuit();
    }
  });
}

/** 清理开发态 stdin 监听，防止退出阶段句柄残留。 */
function cleanupDevReloadListener() {
  if (!devReloadRl) return;
  try {
    devReloadRl.close();
  } catch {
    // 忽略已关闭流的异常
  }
  devReloadRl = null;
}

/** 广播 Env Pack 安装进度给渲染层。 */
function broadcastInstallProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("desktop:env-install-progress", payload);
  }
}

/** 广播应用内覆盖更新进度给所有已打开的桌面窗口，确保子窗口打开设置也能同步进度。 */
function broadcastUpdateProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("desktop:update-progress", payload);
  }
  for (const child of projectWindows) {
    if (!child.isDestroyed()) {
      child.webContents.send("desktop:update-progress", payload);
    }
  }
}

/** 启动后端并让主窗口无缝切换至工作台。 */
async function startBackendAndLoadWorkbench() {
  if (!backendManager) {
    return { ok: false, error: "后端管理器尚未初始化" };
  }
  const envState = getCurrentEnvState();
  if (!envState.ready) {
    return { ok: false, error: "缺少必要运行时组件（Bun 或 FFmpeg）" };
  }
  const result = await backendManager.start(envState);
  if (appTray) appTray.refresh();
  if (mainWindow && !mainWindow.isDestroyed() && result.url) {
    await mainWindow.loadURL(result.url);
  }
  return result;
}

/** 解析 openPath 目标别名（data / runtime / logs）或绝对路径。 */
function resolveOpenTarget(target) {
  const userData = app.getPath("userData");
  if (target === "data") return path.join(userData, "data");
  if (target === "runtime") return path.join(userData, "runtime", RUNTIME_ENV_REF);
  if (target === "logs") return path.join(userData, "logs");
  return String(target || userData);
}

/** 注册所有供 preload 桥接调用的 IPC 通道。 */
function registerIpcHandlers() {
  ipcMain.handle("desktop:get-env-state", () => getCurrentEnvState());

  ipcMain.handle("desktop:install-env-pack", async (_event, opts = {}) => {
    const nextOpts = { ...opts };
    if (nextOpts.pickLocalFile && !nextOpts.localZipPath) {
      const picked = await dialog.showOpenDialog(mainWindow || undefined, {
        title: `选择离线 Env Pack (${RUNTIME_ENV_REF})`,
        properties: ["openFile"],
        filters: [{ name: "Env Pack ZIP", extensions: ["zip"] }],
      });
      if (picked.canceled || !picked.filePaths[0]) {
        return { ok: false, error: "已取消选择本地 Env Pack" };
      }
      nextOpts.localZipPath = picked.filePaths[0];
    }

    const res = await installEnvPack({
      userDataDir: app.getPath("userData"),
      repoRoot: backendRoot,
      isPackaged: app.isPackaged,
      opts: nextOpts,
      onProgress: broadcastInstallProgress,
    });

    if (res.ok && res.envState && res.envState.ready && backendManager && !backendManager.isRunning()) {
      try {
        await startBackendAndLoadWorkbench();
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          envState: getCurrentEnvState(),
        };
      }
    }
    const nextState = getCurrentEnvState();
    return { ...res, state: nextState, envState: nextState };
  });

  ipcMain.handle("desktop:open-path", async (_event, target) => {
    const dir = resolveOpenTarget(target);
    fs.mkdirSync(dir, { recursive: true });
    const errStr = await shell.openPath(dir);
    return errStr ? { ok: false, path: dir, error: errStr } : { ok: true, path: dir };
  });

  ipcMain.handle("desktop:open-external", async (_event, url) => {
    if (!/^https?:\/\//i.test(String(url || ""))) {
      return { ok: false, error: "仅允许打开 http/https 外部链接" };
    }
    await shell.openExternal(String(url));
    return { ok: true };
  });

  ipcMain.handle("desktop:restart-backend", async () => {
    try {
      if (!backendManager) {
        return { ok: false, error: "后端管理器尚未初始化" };
      }
      const envState = getCurrentEnvState();
      if (!envState.ready) {
        return { ok: false, error: "运行时环境尚未就绪" };
      }
      const res = await backendManager.restart(envState);
      if (appTray) appTray.refresh();
      if (mainWindow && !mainWindow.isDestroyed() && res.url) {
        await mainWindow.loadURL(res.url);
      }
      return { ok: true, url: res.url };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("desktop:check-update", () => checkUpdate(app.getVersion()));

  ipcMain.handle("desktop:install-update", async (_event, opts = {}) => {
    if (!app.isPackaged) {
      return { ok: false, error: "开发模式不支持原地覆盖，请前往 Release 下载" };
    }
    if (updateInstallInFlight) {
      return { ok: false, error: "已有更新任务正在进行中" };
    }
    const downloadUrl = typeof opts.downloadUrl === "string" ? opts.downloadUrl.trim() : "";
    if (!downloadUrl) {
      return { ok: false, error: "缺少安装包下载地址" };
    }
    const currentAppPath =
      process.platform === "darwin" ? resolveMacAppBundlePath(process.execPath) : process.execPath;
    if (process.platform === "darwin" && !currentAppPath) {
      return { ok: false, error: "无法定位当前 .app 安装路径，请前往 Release 下载" };
    }

    updateInstallInFlight = true;
    try {
      const res = await downloadAndApplyUpdate({
        downloadUrl,
        version: typeof opts.version === "string" ? opts.version : undefined,
        currentAppPath,
        pid: process.pid,
        onProgress: broadcastUpdateProgress,
      });
      if (res.ok && res.shouldQuit) {
        // 留出极短窗口让 IPC 响应与最终 restarting 进度刷新到渲染层后再退出
        setTimeout(() => {
          void gracefulQuit();
        }, 250);
      } else {
        updateInstallInFlight = false;
      }
      return res;
    } catch (err) {
      updateInstallInFlight = false;
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("desktop:copy-text", (_event, text) => {
    clipboard.writeText(String(text || ""));
    return true;
  });
}

/** 执行完整退出流程：先销毁主窗口断开长连接，再优雅停掉 Bun 后端，最后放行 Electron 退出。 */
async function gracefulQuit() {
  if (isQuitting) return;
  isQuitting = true;
  cleanupDevReloadListener();
  for (const child of projectWindows) {
    if (!child.isDestroyed()) child.destroy();
  }
  projectWindows.clear();
  if (mainWindow && !mainWindow.isDestroyed()) {
    // 先释放渲染层 keep-alive / WS 长连接，避免拖慢后端 /internal/shutdown 停机
    mainWindow.destroy();
    mainWindow = null;
  }
  if (backendManager) {
    await backendManager.stop().catch(() => {});
  }
  allowFinalQuit = true;
  app.quit();
}

// 兜底捕获 SIGTERM/SIGINT，确保终端 Ctrl+C 或 dev watcher 发信号时仍能先回收本地 Bun 后端
process.on("SIGTERM", () => {
  void gracefulQuit();
});
process.on("SIGINT", () => {
  void gracefulQuit();
});

// 阻止销毁最后窗口时触发 Electron 默认立即退出，确保退出流程完全受控于 gracefulQuit()
app.on("window-all-closed", () => {});

app.on("second-instance", () => {
  if (isQuitting) return;
  console.info("[desktop] 收到第二个实例启动请求，正在恢复并聚焦已有主窗口。");
  if (!app.isReady()) {
    // 冷启动尚未 ready 时延后至主窗口创建完成再聚焦，避免提前创建 BrowserWindow 抛错
    app.whenReady().then(() => showWorkbenchWindow());
    return;
  }
  showWorkbenchWindow();
});

app.on("activate", () => {
  showWorkbenchWindow();
});

app.on("before-quit", (event) => {
  if (!allowFinalQuit && backendManager && backendManager.isRunning()) {
    event.preventDefault();
    void gracefulQuit();
  }
});

app.on("will-quit", () => {
  cleanupDevReloadListener();
});

/**
 * 品牌更名（Live2D Agent -> SekiLive）后，默认 userData 目录路径随之变化；
 * 在 BackendManager 启动前自动将旧目录的 data/ 与 runtime/ 平滑迁移至新目录，防止用户工程与模型配置丢失。
 * 若用户通过 --user-data-dir 指定了自定义目录，则跳过迁移以保证隔离调试干净。
 */
function migrateLegacyUserData(userDataDir) {
  const appDataDir = app.getPath("appData");
  const expectedDir = path.resolve(appDataDir, "SekiLive");
  if (path.resolve(userDataDir) !== expectedDir) return;

  const legacyDir = path.join(appDataDir, "Live2D Agent");
  if (!fs.existsSync(legacyDir)) return;

  const nextDataDir = path.join(userDataDir, "data");
  if (fs.existsSync(nextDataDir)) return;

  fs.mkdirSync(userDataDir, { recursive: true });
  for (const sub of ["data", "runtime"]) {
    const src = path.join(legacyDir, sub);
    const dst = path.join(userDataDir, sub);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    try {
      fs.renameSync(src, dst);
      console.info(`[desktop] 已将旧版 ${sub}/ 从 ${src} 平滑迁移至 ${dst}`);
    } catch (err) {
      console.error(
        `[desktop] 迁移旧版 ${sub}/ 失败 (${src} -> ${dst}):`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

app.whenReady().then(async () => {
  // 优先完成 IPC 注册与核心运行时对象初始化，避免任何非致命异常或提前触发的 activate 事件导致渲染层 IPC 找不到处理器
  const userDataDir = app.getPath("userData");
  registerIpcHandlers();

  try {
    migrateLegacyUserData(userDataDir);
  } catch (err) {
    console.error(
      "[desktop] 迁移旧版 userData 目录失败（已跳过，不影响启动）:",
      err instanceof Error ? err.message : String(err),
    );
  }

  backendManager = new BackendManager({ backendRoot, userDataDir });
  installDesktopTokenInjector();
  installDevReloadListener();

  // 仅在 macOS 非打包开发态显式设置 Dock 品牌图标，打包态直接使用 Info.plist 中的 .icns，避免坏图或非致命错误阻塞启动
  if (process.platform === "darwin" && !app.isPackaged && app.dock) {
    try {
      const dockIconPath = path.join(__dirname, "assets", "icon.png");
      if (fs.existsSync(dockIconPath)) {
        const dockImg = nativeImage.createFromPath(dockIconPath);
        if (!dockImg.isEmpty()) {
          app.dock.setIcon(dockImg);
        } else {
          console.warn(`[desktop] Dock 图标无效或无法解码，已忽略: ${dockIconPath}`);
        }
      }
    } catch (err) {
      console.error(
        "[desktop] 设置 macOS Dock 图标失败（已忽略）:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  try {
    appTray = createAppTray({
      getMcpUrl: () => (backendManager ? backendManager.getMcpUrl() : null),
      openWorkbench: () => showWorkbenchWindow(),
      copyMcpUrl: copyMcpUrlWithNotice,
      openDataDir: () => openDirectoryTarget("data"),
      openLogDir: () => openDirectoryTarget("logs"),
      checkUpdate: async () => {
        const res = await checkUpdate(app.getVersion());
        if (res.hasUpdate && res.latestVersion) {
          const picked = await dialog.showMessageBox(mainWindow || undefined, {
            type: "info",
            title: "发现新版本",
            message: `SekiLive v${res.latestVersion} 已发布（当前 v${res.currentVersion}）`,
            buttons: ["前往下载", "稍后"],
            defaultId: 0,
          });
          if (picked.response === 0) {
            const targetUrl = res.downloadUrl || res.releaseUrl;
            if (targetUrl) shell.openExternal(targetUrl).catch(() => {});
          }
        } else {
          await dialog.showMessageBox(mainWindow || undefined, {
            type: "info",
            title: "检查更新",
            message: res.error ? `检查更新失败：${res.error}` : `当前已是最新版本 (v${res.currentVersion})`,
          });
        }
      },
      restartBackend: () => void restartBackendAndReload(),
      quitApp: () => void gracefulQuit(),
    });
  } catch (err) {
    appTray = null;
    console.error(
      "[desktop] 创建系统托盘失败（已忽略，不影响主窗口启动）:",
      err instanceof Error ? err.message : String(err),
    );
  }

  try {
    createAppMenu({
      dispatchCommand: dispatchDesktopCommand,
      copyMcpUrl: copyMcpUrlWithNotice,
      openDataDir: () => openDirectoryTarget("data"),
      openLogDir: () => openDirectoryTarget("logs"),
      openRuntimeDir: () => openDirectoryTarget("runtime"),
      restartBackend: () => void restartBackendAndReload(),
      quitApp: () => void gracefulQuit(),
    });
  } catch (err) {
    console.error(
      "[desktop] 创建原生应用菜单失败（已忽略，不影响主窗口启动）:",
      err instanceof Error ? err.message : String(err),
    );
  }

  appInitialized = true;
  const win = createMainWindow();
  await win.loadFile(path.join(__dirname, "renderer", "setup.html"));

  // 如果本机环境已完备（Env Pack 已安装或本机已具备 Bun>=1.4 + FFmpeg），自动拉起后端并秒进工作台
  const envState = getCurrentEnvState();
  if (envState.ready) {
    try {
      await startBackendAndLoadWorkbench();
    } catch (err) {
      broadcastInstallProgress({
        stage: "error",
        percent: 0,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
});

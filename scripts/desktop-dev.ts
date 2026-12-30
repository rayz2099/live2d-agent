import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { resolve } from "node:path";
import { acquireInstanceLock, type InstanceLockHandle } from "../src/desktop/instance-lock";

const root = resolve(import.meta.dir, "..");
const debounceMs = 200;
const rawArgs = Bun.argv.slice(2);
const skipBuild = rawArgs.includes("--skip-build") || rawArgs.includes("--no-build");
// 透传除本脚本开关外的其余参数（如 --user-data-dir=...）给 Electron，便于隔离目录调试与验收
const electronArgs = rawArgs.filter(
  (arg) => arg !== "--skip-build" && arg !== "--no-build" && arg !== "--",
);

const watchers: FSWatcher[] = [];
const timers = new Map<string, ReturnType<typeof setTimeout>>();

let electronProc: ChildProcess | null = null;
let devLock: InstanceLockHandle | null = null;
let isShuttingDown = false;
let isRestartingElectron = false;
let electronRestartQueued = false;
let webBuildRunning = false;
let webBuildQueued = false;

/** 统一带前缀日志，便于在终端区分热重载协调器与 Electron/后端输出。 */
function logInfo(msg: string): void {
  console.info(`[desktop-dev] ${msg}`);
}

/** 统一带前缀错误日志，确保构建失败等异常清晰可见且不中断开发循环。 */
function logError(msg: string): void {
  console.error(`[desktop-dev] ${msg}`);
}

/** 解析本地 Electron 可执行文件路径，避免依赖全局 PATH 中的 electron。 */
function resolveElectronBin(): string {
  const binName = process.platform === "win32" ? "electron.cmd" : "electron";
  const localBin = resolve(root, "node_modules", ".bin", binName);
  return existsSync(localBin) ? localBin : binName;
}

/** 运行 Bun 仓内脚本，用于初始化构建与前端增量重建。 */
async function runBunScript(scriptName: string): Promise<boolean> {
  const proc = Bun.spawn([process.execPath, "run", scriptName], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  return code === 0;
}

/** 向运行中的 Electron 主进程 stdin 写入单行控制指令，忽略管道断开异常。 */
function sendElectronCommand(cmd: "reload-web" | "restart-backend" | "quit"): boolean {
  if (!electronProc || electronProc.exitCode !== null || !electronProc.stdin || electronProc.stdin.destroyed) {
    return false;
  }
  try {
    electronProc.stdin.write(`${cmd}\n`);
    return true;
  } catch {
    return false;
  }
}

/** 优雅关闭当前 Electron 子进程，先通过控制指令和 SIGTERM 触发后端停机，超时再强杀防僵尸进程。 */
async function stopElectron(): Promise<void> {
  const proc = electronProc;
  if (!proc) return;
  electronProc = null;

  if (proc.exitCode !== null) return;

  const exitDone = new Promise<void>((resolveExit) => {
    proc.once("exit", () => resolveExit());
  });

  if (proc.stdin && !proc.stdin.destroyed) {
    try {
      proc.stdin.write("quit\n");
      proc.stdin.end();
    } catch {
      // 管道已关闭时继续走信号终止流程
    }
  }

  // 预留超过 BackendManager.stop() 最长停机窗口（4.5s + 1.5s）的等待时间，避免提前杀死 Electron 留下孤儿后端
  const exitedAfterQuit = await Promise.race([
    exitDone.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 8000)),
  ]);
  if (exitedAfterQuit || proc.exitCode !== null) return;

  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }

  const exitedAfterTerm = await Promise.race([
    exitDone.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 4000)),
  ]);
  if (exitedAfterTerm || proc.exitCode !== null) return;

  try {
    proc.kill("SIGKILL");
  } catch {
    // 进程已退出
  }
  await exitDone;
}

/**
 * macOS 开发态下通过 plutil 修正本地 Electron.app 的 Bundle 名称，
 * 避免系统顶部菜单栏首位显示默认的 "Electron" 而非 "SekiLive"。
 */
function ensureMacElectronBundleName(): void {
  if (process.platform !== "darwin") return;
  const plistPath = resolve(root, "node_modules/electron/dist/Electron.app/Contents/Info.plist");
  if (!existsSync(plistPath)) return;
  const targetName = "SekiLive";
  const keys = ["CFBundleName", "CFBundleDisplayName"] as const;
  let updated = false;
  for (const key of keys) {
    const cur = spawnSync("plutil", ["-extract", key, "raw", "-o", "-", plistPath], { encoding: "utf8" });
    if (cur.status === 0 && cur.stdout.trim() === targetName) continue;
    const rep = spawnSync("plutil", ["-replace", key, "-string", targetName, plistPath], { encoding: "utf8" });
    if (rep.status === 0) updated = true;
    else logError(`更新 Electron Info.plist ${key} 失败：${rep.stderr?.trim() || `exit ${rep.status}`}`);
  }
  if (updated) {
    logInfo(`已同步 macOS 开发态菜单栏名称为 "${targetName}"。`);
  }
}

/** 拉起带热重载钩子的 Electron 开发实例；若用户主动退出则同步结束协调脚本。 */
function startElectron(): void {
  if (isShuttingDown) return;
  ensureMacElectronBundleName();
  const bin = resolveElectronBin();
  logInfo("启动 Electron 桌面开发壳…");
  const child = spawn(bin, ["desktop", ...electronArgs], {
    cwd: root,
    env: {
      ...process.env,
      LIVE2D_DESKTOP_DEV_RELOAD: "1",
    },
    stdio: ["pipe", "inherit", "inherit"],
    shell: process.platform === "win32",
  });

  child.stdin?.on("error", () => {});
  child.on("error", (err) => {
    logError(`启动 Electron 失败：${err.message}`);
  });
  child.on("exit", (code, signal) => {
    if (electronProc === child) {
      electronProc = null;
    }
    if (isShuttingDown || isRestartingElectron) return;
    logInfo(`Electron 已退出 (code=${code ?? "null"}, signal=${signal ?? "null"})，结束热重载监听。`);
    void shutdown(code ?? 0);
  });

  electronProc = child;
}

/** 串行重建前端并在成功后通知 Electron 强刷页面，避免并发 build:web 争抢 web/build 目录。 */
async function rebuildWebAndReload(): Promise<void> {
  if (isShuttingDown) return;
  if (webBuildRunning) {
    webBuildQueued = true;
    return;
  }
  webBuildRunning = true;
  try {
    logInfo("检测到 web/ 变更，正在重建前端…");
    const ok = await runBunScript("build:web");
    if (!ok) {
      logError("前端构建失败，已保持开发进程运行，修复代码后将自动重试。");
      return;
    }
    if (sendElectronCommand("reload-web")) {
      logInfo("前端构建完成，已通知主窗口刷新。");
    }
  } finally {
    webBuildRunning = false;
    if (webBuildQueued && !isShuttingDown) {
      webBuildQueued = false;
      void rebuildWebAndReload();
    }
  }
}

/** 串行重启 Electron 主进程，确保 desktop/ 修改后旧壳体与本地后端先完全退出。 */
async function restartElectronShell(): Promise<void> {
  if (isShuttingDown) return;
  if (isRestartingElectron) {
    electronRestartQueued = true;
    return;
  }
  isRestartingElectron = true;
  try {
    logInfo("检测到 desktop/ 变更，正在重启 Electron 主进程…");
    await stopElectron();
    if (!isShuttingDown) {
      startElectron();
    }
  } finally {
    isRestartingElectron = false;
    if (electronRestartQueued && !isShuttingDown) {
      electronRestartQueued = false;
      void restartElectronShell();
    }
  }
}

/** 对高频文件事件按域做防抖合并，避免一次保存触发多次构建或重启。 */
function scheduleDebounced(key: string, fn: () => void): void {
  const prev = timers.get(key);
  if (prev) clearTimeout(prev);
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      if (!isShuttingDown) fn();
    }, debounceMs),
  );
}

/** 规范化相对路径并过滤编辑器临时文件与系统元数据。 */
function normalizeWatchPath(raw: string | Buffer | null): string | null {
  if (!raw) return null;
  const rel = String(raw).replaceAll("\\", "/").replace(/^\.\//, "");
  if (!rel) return null;
  const base = rel.split("/").pop() ?? "";
  if (
    base === ".DS_Store" ||
    base.endsWith(".swp") ||
    base.endsWith(".swo") ||
    base.endsWith(".tmp") ||
    base.endsWith("~")
  ) {
    return null;
  }
  return rel;
}

/** 注册单个目录的递归监听，并在退出时统一回收句柄。 */
function watchDir(
  relDir: string,
  shouldHandle: (relPath: string) => boolean,
  onTrigger: () => void,
): void {
  const absDir = resolve(root, relDir);
  if (!existsSync(absDir)) return;
  const watcher = watch(absDir, { recursive: true }, (_eventType, filename) => {
    const rel = normalizeWatchPath(filename);
    if (!rel || !shouldHandle(rel)) return;
    onTrigger();
  });
  watcher.on("error", (err) => {
    logError(`监听 ${relDir}/ 失败：${err.message}`);
  });
  watchers.push(watcher);
}

/** 挂载 web / src / packages / desktop 四个开发态监听域。 */
function startWatchers(): void {
  // 严格排除 web/build 与 web/vendor，防止 build:web 产物再次触发自身形成死循环
  watchDir(
    "web",
    (rel) =>
      rel !== "build" &&
      !rel.startsWith("build/") &&
      rel !== "vendor" &&
      !rel.startsWith("vendor/") &&
      !rel.startsWith("node_modules/"),
    () => scheduleDebounced("web", () => void rebuildWebAndReload()),
  );

  // 排除测试与构建产物，避免跑单测或编译输出误触发后端重启
  const isBackendSource = (rel: string): boolean => {
    if (/(^|\/)(test|tests|__tests__|dist|build|out|node_modules|\.cache)(\/|$)/.test(rel)) {
      return false;
    }
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(rel)) return false;
    return true;
  };
  const onBackendChange = (): void => {
    scheduleDebounced("backend", () => {
      if (isRestartingElectron) return;
      if (sendElectronCommand("restart-backend")) {
        logInfo("检测到后端代码变更，已通知 Electron 重启本地后端。");
      }
    });
  };
  watchDir("src", isBackendSource, onBackendChange);
  watchDir("packages", isBackendSource, onBackendChange);

  // 排除 desktop/node_modules 与打包产物目录
  watchDir(
    "desktop",
    (rel) =>
      rel !== "node_modules" &&
      !rel.startsWith("node_modules/") &&
      !rel.startsWith("dist/") &&
      !rel.startsWith("release/"),
    () => scheduleDebounced("desktop", () => void restartElectronShell()),
  );
}

/** 释放所有 watcher、计时器与 Electron 子进程，确保退出后零残留进程。 */
async function shutdown(exitCode: number): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  for (const timer of timers.values()) {
    clearTimeout(timer);
  }
  timers.clear();

  for (const watcher of watchers) {
    try {
      watcher.close();
    } catch {
      // 忽略已关闭的 watcher
    }
  }
  watchers.length = 0;

  await stopElectron();
  devLock?.release();
  devLock = null;
  process.exit(exitCode);
}

process.on("SIGINT", () => {
  logInfo("收到 SIGINT，正在关闭桌面开发环境…");
  void shutdown(0);
});
process.on("SIGTERM", () => {
  logInfo("收到 SIGTERM，正在关闭桌面开发环境…");
  void shutdown(0);
});
process.on("SIGHUP", () => {
  logInfo("收到 SIGHUP，正在关闭桌面开发环境…");
  void shutdown(0);
});

async function main(): Promise<void> {
  // 在执行前端构建与拉起 Electron 前先抢占 dev 互斥锁，杜绝并行启动两套 Electron + 后端
  const lockRes = acquireInstanceLock(resolve(root, "data"), {
    lockFileName: "desktop-dev.lock",
    kind: "desktop-dev",
  });
  if (!lockRes.ok) {
    logError(
      `检测到已有 desktop-dev 实例正在运行 (pid=${lockRes.existing.pid}, startedAt=${lockRes.existing.startedAt}, lock=${lockRes.lockPath})，请勿重复启动。`,
    );
    process.exit(1);
  }
  devLock = lockRes.handle;
  if (lockRes.recoveredStalePid !== undefined) {
    logInfo(`已自动清理失效的 desktop-dev 残留锁 (stale pid=${lockRes.recoveredStalePid ?? "invalid"})。`);
  }

  if (!skipBuild) {
    logInfo("执行启动前构建（build:players + build:web）…");
    const playersOk = await runBunScript("build:players");
    if (!playersOk) {
      logError("build:players 失败，已中止启动。");
      devLock.release();
      process.exit(1);
    }
    const webOk = await runBunScript("build:web");
    if (!webOk) {
      logError("build:web 失败，已中止启动。");
      devLock.release();
      process.exit(1);
    }
  } else {
    logInfo("已跳过启动前构建（--skip-build）。");
  }

  startWatchers();
  startElectron();
}

void main();

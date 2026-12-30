import { mkdir } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { createModelHandle } from "./agent/model";
import { migrateLegacyOwnership } from "./auth/migration";
import {
  createDesktopDefaultConfig,
  DEFAULT_DESKTOP_PORT,
  DEFAULT_USER_NAME,
  loadConfig,
  type AppConfig,
} from "./config";
import { configureSharpPerformance } from "./decompose/fast-image";
import { parseMainCliArgs, readDesktopPrefs } from "./desktop/cli";
import { acquireInstanceLock, type InstanceLockHandle } from "./desktop/instance-lock";
import { Logger } from "./log";
import { startServer } from "./server";
import { SessionService } from "./session/service";
import { SessionStore } from "./session/store";
import { SettingsStore } from "./settings/store";
import { APP_VERSION, resolveAppGitHash } from "./version";

/** 画师从局域网访问，需要打印本机所有对外 IPv4 地址而不是 localhost。 */
function lanUrls(port: number): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((n) => n && n.family === "IPv4" && !n.internal)
    .map((n) => `http://${n!.address}:${port}`);
}

/** 判断 Bun.serve 抛出的异常是否属于端口被占用，用于桌面模式自动顺延端口。 */
function isAddrInUseError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "EADDRINUSE") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /EADDRINUSE|address already in use|port.*in use/i.test(msg);
}

const root = join(import.meta.dir, "..");
const argv = Bun.argv.slice(2);
const cli = parseMainCliArgs(argv, process.env);

// 桌面模式与显式高性能环境变量默认放开 sharp 内存缓存与多线程并发。
if (cli.desktop || process.env.LIVE2D_HIGH_PERF === "1") {
  process.env.LIVE2D_HIGH_PERF = "1";
  configureSharpPerformance({ highPerformance: true });
}
if (cli.runtimeDir) {
  process.env.LIVE2D_RUNTIME_DIR = cli.runtimeDir;
}

const explicitCfgFile = cli.configFile ?? (process.env.LIVE2D_CONFIG?.trim() || undefined);
let cfg: AppConfig;
let configSource: string;

if (cli.desktop) {
  const defaultDataDir = cli.dataDir ?? join(root, "data");
  const prefs = readDesktopPrefs(defaultDataDir);
  const defaultHost = prefs.lanShare ? "0.0.0.0" : "127.0.0.1";
  const defaultPort = cli.port ?? DEFAULT_DESKTOP_PORT;

  // 桌面模式彻底解耦仓库根 config.yaml：仅当显式传入 --config 或 LIVE2D_CONFIG 时才加载外部 YAML，
  // 否则直接使用干净的内存默认配置，确保桌面端零系统预设污染，模型与网关全部由用户设置管理。
  if (explicitCfgFile) {
    cfg = await loadConfig(explicitCfgFile);
    cfg.users = undefined;
    cfg.server.host = cli.host ?? defaultHost;
    if (cli.port !== undefined) cfg.server.port = cli.port;
    configSource = explicitCfgFile;
  } else {
    cfg = createDesktopDefaultConfig({
      dataDir: defaultDataDir,
      host: cli.host ?? defaultHost,
      port: defaultPort,
    });
    configSource = "desktop-default";
  }
} else {
  const cfgFile = explicitCfgFile ?? "config.yaml";
  cfg = await loadConfig(cfgFile);
  if (cli.host !== undefined) cfg.server.host = cli.host;
  if (cli.port !== undefined) cfg.server.port = cli.port;
  configSource = cfgFile;
}

if (cli.dataDir !== undefined) {
  cfg.dataDir = cli.dataDir;
  cfg.logging.dir = join(cli.dataDir, "logs");
}

let instanceLock: InstanceLockHandle | null = null;
let recoveredStalePid: number | null | undefined;
if (cli.desktop) {
  // 同 dataDir 严格单实例互斥：已有存活后端进程时直接拒绝重复启动，避免双进程争抢本地数据目录。
  const lockRes = acquireInstanceLock(cfg.dataDir, {
    kind: "desktop-backend",
    host: cfg.server.host,
    port: cfg.server.port,
  });
  if (!lockRes.ok) {
    const existing = lockRes.existing;
    const portHint = existing.port !== undefined ? `, port=${existing.port}` : "";
    console.error(
      `[live2d-agent] 同一数据目录 (${cfg.dataDir}) 已有存活的桌面后端实例 (pid=${existing.pid}${portHint}, lock=${lockRes.lockPath})，拒绝重复启动。`,
    );
    process.exit(1);
  }
  instanceLock = lockRes.handle;
  recoveredStalePid = lockRes.recoveredStalePid;
}

const sessionsDir = join(cfg.dataDir, "sessions");
/** pi 的 agentDir 放在数据目录内，与用户自己的 ~/.pi 配置、凭据完全隔离。 */
const agentDir = join(cfg.dataDir, "pi-agent");
await mkdir(sessionsDir, { recursive: true });
await mkdir(agentDir, { recursive: true });

const log = new Logger(cfg.logging.dir, cfg.logging.level);
if (recoveredStalePid !== undefined) {
  log.warn("已自动回收失效的桌面实例锁", {
    stalePid: recoveredStalePid,
    lockPath: instanceLock?.lockPath ?? null,
  });
}
const migration = await migrateLegacyOwnership(cfg.dataDir, DEFAULT_USER_NAME);
if (
  migration.activeSessionsMigrated > 0 ||
  migration.trashedSessionsMigrated > 0 ||
  migration.libraryAssetsMigrated > 0
) {
  log.info("已完成存量数据归属迁移", { ...migration, defaultOwner: DEFAULT_USER_NAME });
}
const model = cfg.provider ? await createModelHandle(cfg.provider, agentDir) : undefined;
const store = new SessionStore(sessionsDir);
const settingsStore = new SettingsStore(cfg.dataDir, cfg);
const agLog = log.child("agent");
const skillsDir = join(root, "config", "skills");
const agDeps = { cfg, model, agentDir, systemTpl: "", log: agLog, skillsDir };
const sesLog = log.child("session");
const sessions = new SessionService(store, agDeps, sesLog, cfg.dataDir, settingsStore);
const httpLog = log.child("http");
const webDir = join(root, "web");

let server!: ReturnType<typeof startServer>;
let shuttingDown = false;

/** 退出前回收全部活跃会话并停止 HTTP 服务，避免后台子进程或端口残留（幂等以兼容信号与 HTTP 停机）。 */
async function shutdown(sig: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info("收到退出信号，正在关闭会话", { sig });
  await sessions.shutdown();
  server?.stop(true);
  instanceLock?.release();
  log.info("已退出");
  await log.close();
  process.exit(0);
}

const desktopOpts = cli.desktop
  ? {
      mode: "desktop" as const,
      runtimeEnvRef: cli.envRef,
      runtimeDir: cli.runtimeDir ?? null,
      desktopToken: cli.desktopToken ?? null,
      lanShare: readDesktopPrefs(cfg.dataDir).lanShare || cfg.server.host === "0.0.0.0",
      highPerformance: true,
    }
  : {
      mode: "server" as const,
      runtimeEnvRef: cli.envRef,
      runtimeDir: cli.runtimeDir ?? null,
      desktopToken: cli.desktopToken ?? null,
    };

// 已持有 dataDir 单实例锁，因此此处 EADDRINUSE 仅可能由其他无关程序占端口引起，自动向后顺延最多 50 个空闲端口。
const maxPortAttempts = cli.desktop ? 50 : 1;
const basePort = cfg.server.port;
for (let offset = 0; offset < maxPortAttempts; offset++) {
  cfg.server.port = basePort + offset;
  try {
    server = startServer({
      cfg,
      sessions,
      log: httpLog,
      webDir,
      skillsDir,
      settingsStore,
      desktop: desktopOpts,
      onShutdown: shutdown,
    });
    break;
  } catch (err) {
    if (cli.desktop && isAddrInUseError(err) && offset + 1 < maxPortAttempts) {
      log.warn("端口已被其他程序占用，自动尝试下一个端口", { port: cfg.server.port });
      continue;
    }
    instanceLock?.release();
    throw err;
  }
}

const listenPort = server.port ?? cfg.server.port;
instanceLock?.update({ port: listenPort, host: cfg.server.host });
const localHost = cfg.server.host === "127.0.0.1" ? "127.0.0.1" : "localhost";
const local = `http://${localHost}:${listenPort}`;
const mcpUrl = `http://127.0.0.1:${listenPort}/mcp`;
const lan = cfg.server.host === "127.0.0.1" ? [] : lanUrls(listenPort);
const gitHash = resolveAppGitHash();

log.info("live2d-agent 已启动", {
  version: APP_VERSION,
  gitHash,
  mode: desktopOpts.mode,
  runtimeEnvRef: cli.envRef,
  config: configSource,
  local,
  mcpUrl,
  lan,
  provider: cfg.provider ? (cfg.providerName ?? "inline") : "disabled",
  model: cfg.provider?.model ?? null,
  mcpAuth: cfg.mcp?.token ? "bearer" : "none",
  logDir: cfg.logging.dir,
});

if (cli.desktop) {
  // 输出单行结构化就绪信号，供 Electron 桌面壳无歧义解析实际监听端口与 URL。
  console.log(
    `LIVE2D_DESKTOP_READY ${JSON.stringify({
      url: local,
      port: listenPort,
      host: cfg.server.host,
      mcpUrl,
      mode: "desktop",
      runtimeEnvRef: cli.envRef,
      configSource,
    })}`,
  );
}

if (cli.open) {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const openerArgs = process.platform === "win32" ? ["/c", "start", "", local] : [local];
  if (Bun.which(opener)) {
    Bun.spawn([opener, ...openerArgs], { stdout: "ignore", stderr: "ignore" });
  } else {
    log.warn("未找到可用的浏览器启动命令，跳过自动打开", { opener, local });
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
// 终端标签关闭时触发 SIGHUP，释放资源与端口，避免产生孤儿监听进程
process.on("SIGHUP", () => void shutdown("SIGHUP"));

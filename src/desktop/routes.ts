/**
 * 桌面模式运行时上下文、X-Desktop-Token 防 CSRF 守卫与桌面专用 HTTP 路由。
 *
 * 为何集中收口在 src/desktop/routes.ts：
 * 1. 保持 src/server.ts 精简（< 1000 行），桌面状态/更新/局域网切换/优雅退出的演化不污染核心路由编排；
 * 2. 清晰隔离桌面与服务端鉴权边界：桌面模式免登录，仅在配置了 desktopToken 且未开启局域网共享时校验 X-Desktop-Token，
 *    同时 `/mcp` 与 `/api/health` 始终对本机免鉴权开放，保证本地 Codex Agent 直连可用。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { join, resolve } from "node:path";
import { wrapRouteEntry, type RouteEntry } from "../auth/routes";
import { RUNTIME_ENV_REF, type AppConfig, type AppMode } from "../config";
import { getSharpPerformanceStats } from "../decompose/fast-image";
import type { Logger } from "../log";
import { APP_VERSION } from "../version";
import { readDesktopPrefs, writeDesktopPrefs } from "./cli";
import { probeHardwareEncoders } from "./hw-encoders";
import { probeRuntimeEnv, probeWindowsSandbox, resolveCubismCorePath } from "./runtime-env";
import { checkDesktopUpdate, resolveGithubRepo } from "./update-check";

export interface DesktopServerOptions {
  mode?: AppMode;
  runtimeEnvRef?: string;
  runtimeDir?: string | null;
  desktopToken?: string | null;
  lanShare?: boolean;
  highPerformance?: boolean;
  githubRepo?: string;
}

export interface DesktopRuntimeContext {
  mode: AppMode;
  runtimeEnvRef: string;
  dataDir: string;
  runtimeDir: string | null;
  desktopToken: string | null;
  lanShare: boolean;
  highPerformance: boolean;
  webDir: string;
  repoRoot: string;
  githubRepo?: string;
  getListenPort: () => number;
  getListenHost: () => string;
  onShutdown?: (reason: string) => Promise<void> | void;
}

/** 构造桌面/服务端统一的运行时上下文；未显式传入 desktop 选项时默认为 server 模式。 */
export function createDesktopContext(opts: {
  cfg: AppConfig;
  webDir: string;
  desktop?: DesktopServerOptions;
  getListenPort: () => number;
  onShutdown?: (reason: string) => Promise<void> | void;
}): DesktopRuntimeContext {
  const mode: AppMode = opts.desktop?.mode ?? "server";
  const runtimeDir = (opts.desktop?.runtimeDir ?? process.env.LIVE2D_RUNTIME_DIR)?.trim() || null;
  const desktopToken = opts.desktop?.desktopToken?.trim() || null;
  const runtimeEnvRef = opts.desktop?.runtimeEnvRef?.trim() || process.env.LIVE2D_ENV_REF?.trim() || RUNTIME_ENV_REF;
  const persistedLan = mode === "desktop" ? readDesktopPrefs(opts.cfg.dataDir).lanShare : false;
  const lanShare =
    opts.desktop?.lanShare ??
    (mode === "desktop" ? persistedLan || opts.cfg.server.host === "0.0.0.0" : opts.cfg.server.host !== "127.0.0.1");
  const sharpStats = getSharpPerformanceStats();
  const highPerformance = opts.desktop?.highPerformance ?? (mode === "desktop" || sharpStats.highPerformance);

  return {
    mode,
    runtimeEnvRef,
    dataDir: opts.cfg.dataDir,
    runtimeDir,
    desktopToken,
    lanShare,
    highPerformance,
    webDir: opts.webDir,
    repoRoot: resolve(opts.webDir, ".."),
    githubRepo: opts.desktop?.githubRepo,
    getListenPort: opts.getListenPort,
    getListenHost: () => opts.cfg.server.host,
    onShutdown: opts.onShutdown,
  };
}

/** 返回本机回环 /mcp 地址，供 Codex / Claude Code 本地直连。 */
export function buildMcpUrl(ctx: DesktopRuntimeContext): string {
  return `http://127.0.0.1:${ctx.getListenPort()}/mcp`;
}

/** 使用 SHA-256 摘要做常量时间比对，校验 `X-Desktop-Token` 请求头。 */
export function verifyDesktopToken(req: Request, expectedToken: string | null): boolean {
  if (!expectedToken) return false;
  const actual = req.headers.get("x-desktop-token") ?? "";
  if (!actual) return false;
  const a = createHash("sha256").update(actual, "utf8").digest();
  const b = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * 桌面模式 `/api/*` 与 `/ws/*` CSRF 守卫：
 * - 仅在 `mode === "desktop"`、已设置 `desktopToken` 且未开启局域网共享时生效；
 * - 拦截未携带有效 `X-Desktop-Token` 的 API 与 WebSocket 握手请求，防止本机其他网页跨站操控编辑器；
 * - `/api/health`、`/mcp` 与 `/api/auth/me` 显式豁免，保证本机健康探活与 Codex MCP 直连无阻。
 */
export function guardDesktopTokenRoutes(
  ctx: DesktopRuntimeContext,
  routes: Record<string, RouteEntry>,
  exemptPaths: ReadonlySet<string>,
): Record<string, RouteEntry> {
  if (ctx.mode !== "desktop" || !ctx.desktopToken || ctx.lanShare) {
    return routes;
  }
  const guarded: Record<string, RouteEntry> = {};
  for (const [path, entry] of Object.entries(routes)) {
    if ((!path.startsWith("/api/") && !path.startsWith("/ws/")) || exemptPaths.has(path)) {
      guarded[path] = entry;
      continue;
    }
    guarded[path] = wrapRouteEntry(entry, (req) => {
      if (verifyDesktopToken(req, ctx.desktopToken)) return null;
      return Response.json({ error: "缺少或无效的 X-Desktop-Token" }, { status: 401 });
    });
  }
  return guarded;
}

/**
 * 优先从 `--runtime-dir` 提供 `/vendor/live2dcubismcore.min.js`，实现 Lite App 与 Cubism Core Env Pack 解耦。
 */
export function cubismCoreRoute(ctx: DesktopRuntimeContext) {
  return async () => {
    const resolved = resolveCubismCorePath(ctx.runtimeDir, ctx.webDir);
    if (!resolved) {
      return new Response("Not Found", { status: 404 });
    }
    const file = Bun.file(resolved.path);
    if (!(await file.exists())) {
      return new Response("Not Found", { status: 404 });
    }
    return new Response(file, {
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Cubism-Core-Source": resolved.source,
      },
    });
  };
}

/** 构造桌面专用 API 路由（状态探测、GitHub 更新检查、局域网共享切换与受保护的优雅退出端点）。 */
export function desktopRoutes(ctx: DesktopRuntimeContext, log: Logger): Record<string, RouteEntry> {
  return {
    "/api/desktop/status": {
      GET: async (req) => {
        const refresh = new URL(req.url).searchParams.get("refresh") === "1";
        const [env, hardwareEncoders] = await Promise.all([
          Promise.resolve(
            probeRuntimeEnv({
              runtimeDir: ctx.runtimeDir,
              webDir: ctx.webDir,
              repoRoot: ctx.repoRoot,
            }),
          ),
          probeHardwareEncoders({ runtimeDir: ctx.runtimeDir, forceRefresh: refresh }),
        ]);
        const sharpStats = getSharpPerformanceStats();
        const windowsSandbox = probeWindowsSandbox(ctx.runtimeDir);
        return Response.json({
          mode: ctx.mode,
          version: APP_VERSION,
          runtimeEnvRef: ctx.runtimeEnvRef,
          dataDir: ctx.dataDir,
          runtimeDir: ctx.runtimeDir,
          logDir: join(ctx.dataDir, "logs"),
          mcpUrl: buildMcpUrl(ctx),
          lanShare: ctx.lanShare,
          highPerformance: ctx.highPerformance,
          env,
          hardwareEncoders,
          sharp: {
            cacheMemoryMb: sharpStats.cacheMemoryMb,
            cacheItems: sharpStats.cacheItems,
            concurrency: sharpStats.concurrency,
          },
          windowsSandbox,
        });
      },
    },
    "/api/desktop/update-check": {
      GET: async (req) => {
        const url = new URL(req.url);
        const queryRepo = url.searchParams.get("repo") ?? undefined;
        const repo = queryRepo ?? resolveGithubRepo({ configuredRepo: ctx.githubRepo });
        const result = await checkDesktopUpdate({ currentVersion: APP_VERSION, repo });
        return Response.json(result);
      },
    },
    "/api/desktop/lan-share": {
      POST: async (req) => {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return Response.json({ error: "请求体必须是合法 JSON" }, { status: 400 });
        }
        if (!body || typeof body !== "object" || Array.isArray(body) || typeof (body as { enabled?: unknown }).enabled !== "boolean") {
          return Response.json({ error: "请求体必须包含布尔值字段 enabled" }, { status: 400 });
        }
        const enabled = (body as { enabled: boolean }).enabled;
        await writeDesktopPrefs(ctx.dataDir, { lanShare: enabled });
        ctx.lanShare = enabled;
        log.info("已更新局域网共享设置（需重启生效）", { enabled });
        return Response.json({
          ok: true,
          enabled,
          lanShare: enabled,
          restartRequired: true,
          message: enabled
            ? "已开启局域网共享，重启应用后生效（将监听 0.0.0.0）"
            : "已关闭局域网共享，重启应用后生效（将仅监听 127.0.0.1）",
        });
      },
    },
    "/internal/shutdown": {
      POST: async (req) => {
        if (!ctx.desktopToken || !verifyDesktopToken(req, ctx.desktopToken)) {
          return Response.json({ error: "无效或缺失 X-Desktop-Token" }, { status: 403 });
        }
        log.info("收到受信任的 /internal/shutdown 停机请求");
        if (ctx.onShutdown) {
          // 延迟 30ms 执行停机回调，确保 Electron 主进程完整收到 HTTP 200 响应后再断连。
          setTimeout(() => {
            void ctx.onShutdown?.("http:/internal/shutdown");
          }, 30);
        }
        return Response.json({ ok: true, shuttingDown: true });
      },
    },
  };
}

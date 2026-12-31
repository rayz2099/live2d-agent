import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDesktopDefaultConfig, RUNTIME_ENV_REF } from "../src/config";
import { configureSharpPerformance, getSharpPerformanceStats } from "../src/decompose/fast-image";
import { parseMainCliArgs, readDesktopPrefs } from "../src/desktop/cli";
import { probeHardwareEncoders, resetHardwareEncoderProbeCache } from "../src/desktop/hw-encoders";
import {
  checkDesktopUpdate,
  compareSemver,
  DEFAULT_GITHUB_REPO,
  normalizeGithubRepo,
  pickReleaseAsset,
  resolveGithubRepo,
  selectLatestAppRelease,
} from "../src/desktop/update-check";
import { locateMediaBinary } from "../src/export-delivery";
import type { Logger } from "../src/log";
import { startServer } from "../src/server";
import type { SessionService } from "../src/session/service";
import { SessionStore } from "../src/session/store";

const noopLog = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
  async close() {},
} as unknown as Logger;

describe("桌面 CLI 解析与零配置默认配置", () => {
  test("兼容 --flag=val 与 --flag val，不将参数值误判为 configFile", () => {
    const parsed = parseMainCliArgs(
      [
        "--desktop",
        "--port",
        "10888",
        "--data-dir",
        "/tmp/l2d-data",
        "--runtime-dir=/tmp/l2d-runtime",
        "--desktop-token",
        "secret-tok",
        "--env-ref",
        "env-v2",
      ],
      {},
    );
    expect(parsed.desktop).toBe(true);
    expect(parsed.port).toBe(10888);
    expect(parsed.dataDir).toBe("/tmp/l2d-data");
    expect(parsed.runtimeDir).toBe("/tmp/l2d-runtime");
    expect(parsed.desktopToken).toBe("secret-tok");
    expect(parsed.envRef).toBe("env-v2");
    expect(parsed.configFile).toBeUndefined();
  });

  test("未传 --env-ref 时回退默认常量 env-v1，支持 --config 传参，相对路径 --data-dir 抛错", () => {
    const parsed = parseMainCliArgs(["--desktop"], {});
    expect(parsed.envRef).toBe(RUNTIME_ENV_REF);
    expect(parsed.configFile).toBeUndefined();
    expect(parseMainCliArgs(["--desktop", "--config", "/tmp/custom.yaml"], {}).configFile).toBe("/tmp/custom.yaml");
    expect(parseMainCliArgs(["--desktop", "--config=/tmp/eq.yaml"], {}).configFile).toBe("/tmp/eq.yaml");
    expect(() => parseMainCliArgs(["--data-dir", "relative/path"], {})).toThrow("绝对路径");
  });

  test("createDesktopDefaultConfig 构造免登录零配置内存配置", () => {
    const cfg = createDesktopDefaultConfig({ dataDir: "/tmp/l2d-zero" });
    expect(cfg.users).toBeUndefined();
    expect(cfg.provider).toBeUndefined();
    expect(cfg.server.host).toBe("127.0.0.1");
    expect(cfg.server.port).toBe(10800);
    expect(cfg.logging.dir).toBe("/tmp/l2d-zero/logs");
  });
});

describe("高性能模式与媒体二进制/硬编探测", () => {
  test("configureSharpPerformance 正确切换高性能与默认档位", () => {
    const prev = getSharpPerformanceStats();
    try {
      const hi = configureSharpPerformance({ highPerformance: true });
      expect(hi.highPerformance).toBe(true);
      expect(hi.cacheMemoryMb).toBe(256);
      expect(hi.cacheItems).toBe(64);
      expect(hi.concurrency).toBeGreaterThanOrEqual(1);
      expect(hi.concurrency).toBeLessThanOrEqual(8);

      const lo = configureSharpPerformance({ highPerformance: false });
      expect(lo.highPerformance).toBe(false);
      expect(lo.cacheMemoryMb).toBe(32);
    } finally {
      configureSharpPerformance({ highPerformance: prev.highPerformance });
    }
  });

  test("locateMediaBinary 优先命中 runtimeDir 并补全 Windows .exe 后缀", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2d-bin-lookup-"));
    try {
      await mkdir(join(root, "bin"), { recursive: true });
      const fakeWinFfmpeg = join(root, "bin", "ffmpeg.exe");
      await writeFile(fakeWinFfmpeg, "stub");
      const winRes = locateMediaBinary("ffmpeg", [], { runtimeDir: root, platform: "win32" });
      expect(winRes.available).toBe(true);
      expect(winRes.source).toBe("runtime");
      expect(winRes.path).toBe(fakeWinFfmpeg);

      const fakePosixFfmpeg = join(root, "bin", "ffmpeg");
      await writeFile(fakePosixFfmpeg, "stub");
      const posixRes = locateMediaBinary("ffmpeg", [], { runtimeDir: root, platform: "darwin" });
      expect(posixRes.available).toBe(true);
      expect(posixRes.source).toBe("runtime");
      expect(posixRes.path).toBe(fakePosixFfmpeg);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("probeHardwareEncoders 返回显式结构化结果且不静默伪造硬件加速", async () => {
    resetHardwareEncoderProbeCache();
    const res = await probeHardwareEncoders({ forceRefresh: true });
    expect(typeof res.h264.hardware).toBe("boolean");
    expect(typeof res.h264.encoder).toBe("string");
    expect(typeof res.h264.label).toBe("string");
    expect(typeof res.prores.hardware).toBe("boolean");
    expect(typeof res.vp9.hardware).toBe("boolean");
    expect(res.vp9.hardware).toBe(false);
  });
});

describe("GitHub Releases 更新检查与版本对比", () => {
  const req = createRequire(import.meta.url);
  const desktopUpdater = req("../desktop/updater.cjs") as {
    isNewerVersion: (latest: string, current: string) => boolean;
    selectLatestAppRelease: (releases: unknown[]) => { release: { tag_name: string }; version: string } | null;
    pickReleaseAsset: (assets: unknown[], platform?: string, arch?: string) => { name: string; url: string } | null;
  };
  const desktopConstants = req("../desktop/constants.cjs") as {
    DEFAULT_GITHUB_REPO: string;
    RUNTIME_ENV_REF: string;
    buildDefaultEnvPackUrl: (repo: string | undefined, platform: string, arch: string, envRef?: string) => string;
  };

  const sampleV009Assets = [
    { name: "latest-mac.yml", browser_download_url: "https://github.com/rayz2099/sekilive/releases/download/v0.0.9/latest-mac.yml" },
    { name: "latest.yml", browser_download_url: "https://github.com/rayz2099/sekilive/releases/download/v0.0.9/latest.yml" },
    { name: "SekiLive-0.0.9-mac-arm64.zip", browser_download_url: "https://github.com/rayz2099/sekilive/releases/download/v0.0.9/SekiLive-0.0.9-mac-arm64.zip" },
    { name: "SekiLive-0.0.9-mac-arm64.zip.blockmap", browser_download_url: "https://github.com/rayz2099/sekilive/releases/download/v0.0.9/SekiLive-0.0.9-mac-arm64.zip.blockmap" },
    { name: "SekiLive-0.0.9-win-x64.zip", browser_download_url: "https://github.com/rayz2099/sekilive/releases/download/v0.0.9/SekiLive-0.0.9-win-x64.zip" },
    { name: "SekiLive-Setup-0.0.9-win-x64.exe", browser_download_url: "https://github.com/rayz2099/sekilive/releases/download/v0.0.9/SekiLive-Setup-0.0.9-win-x64.exe" },
    { name: "SekiLive-Setup-0.0.9-win-x64.exe.blockmap", browser_download_url: "https://github.com/rayz2099/sekilive/releases/download/v0.0.9/SekiLive-Setup-0.0.9-win-x64.exe.blockmap" },
    { name: "SHA256SUMS.txt", browser_download_url: "https://github.com/rayz2099/sekilive/releases/download/v0.0.9/SHA256SUMS.txt" },
  ];

  const sampleReleases = [
    {
      tag_name: "env-v2",
      draft: false,
      prerelease: false,
      html_url: "https://github.com/rayz2099/sekilive/releases/tag/env-v2",
      body: "env pack",
      assets: [{ name: "sekilive-env-darwin-arm64-env-v2.zip", browser_download_url: "https://example.com/env-v2.zip" }],
    },
    {
      tag_name: "v0.1.0-beta.1",
      draft: false,
      prerelease: true,
      html_url: "https://github.com/rayz2099/sekilive/releases/tag/v0.1.0-beta.1",
      body: "beta",
      assets: [],
    },
    {
      tag_name: "v0.1.0",
      draft: true,
      prerelease: false,
      html_url: "https://github.com/rayz2099/sekilive/releases/tag/v0.1.0",
      body: "draft",
      assets: [],
    },
    {
      tag_name: "v0.0.9",
      draft: false,
      prerelease: false,
      html_url: "https://github.com/rayz2099/sekilive/releases/tag/v0.0.9",
      body: "## 更新内容\n- 支持桌面端一键启动",
      assets: sampleV009Assets,
    },
    {
      tag_name: "env-v1",
      draft: false,
      prerelease: false,
      html_url: "https://github.com/rayz2099/sekilive/releases/tag/env-v1",
      body: "env-v1",
      assets: [],
    },
  ];

  test("compareSemver 与 normalizeGithubRepo", () => {
    expect(compareSemver("0.0.9", "0.0.8")).toBeGreaterThan(0);
    expect(compareSemver("v0.1.0", "0.0.8")).toBeGreaterThan(0);
    expect(compareSemver("0.0.8", "0.0.8")).toBe(0);
    expect(compareSemver("0.0.7", "0.0.8")).toBeLessThan(0);
    expect(normalizeGithubRepo("https://github.com/acme/sekilive.git")).toBe("acme/sekilive");
    expect(normalizeGithubRepo("acme/sekilive")).toBe("acme/sekilive");
  });

  test("无环境变量与 repository 字段时默认解析到 rayz2099/sekilive，Env Pack URL 精确命中 env-v1", () => {
    expect(resolveGithubRepo({ env: {}, pkgPath: "/nonexistent/package.json" })).toBe(DEFAULT_GITHUB_REPO);
    expect(DEFAULT_GITHUB_REPO).toBe("rayz2099/sekilive");
    expect(desktopConstants.DEFAULT_GITHUB_REPO).toBe("rayz2099/sekilive");
    expect(desktopConstants.buildDefaultEnvPackUrl(undefined, "darwin", "arm64")).toBe(
      `https://github.com/rayz2099/sekilive/releases/download/${desktopConstants.RUNTIME_ENV_REF}/sekilive-env-darwin-arm64-${desktopConstants.RUNTIME_ENV_REF}.zip`,
    );
    expect(desktopConstants.buildDefaultEnvPackUrl(undefined, "win32", "x64")).toBe(
      `https://github.com/rayz2099/sekilive/releases/download/${desktopConstants.RUNTIME_ENV_REF}/sekilive-env-win32-x64-${desktopConstants.RUNTIME_ENV_REF}.zip`,
    );
  });

  test("自动忽略 env-v*、draft 与 prerelease，并按平台精准匹配安装包资产", () => {
    const pickedTs = selectLatestAppRelease(sampleReleases);
    expect(pickedTs?.version).toBe("0.0.9");
    const pickedCjs = desktopUpdater.selectLatestAppRelease(sampleReleases);
    expect(pickedCjs?.version).toBe("0.0.9");
    expect(desktopUpdater.isNewerVersion("0.0.9", "0.0.8")).toBe(true);
    expect(desktopUpdater.isNewerVersion("0.0.9", "0.0.9")).toBe(false);

    const macTs = pickReleaseAsset(sampleV009Assets, "darwin", "arm64");
    const macCjs = desktopUpdater.pickReleaseAsset(sampleV009Assets, "darwin", "arm64");
    expect(macTs?.name).toBe("SekiLive-0.0.9-mac-arm64.zip");
    expect(macCjs?.name).toBe("SekiLive-0.0.9-mac-arm64.zip");

    const winTs = pickReleaseAsset(sampleV009Assets, "win32", "x64");
    const winCjs = desktopUpdater.pickReleaseAsset(sampleV009Assets, "win32", "x64");
    expect(winTs?.name).toBe("SekiLive-Setup-0.0.9-win-x64.exe");
    expect(winCjs?.name).toBe("SekiLive-Setup-0.0.9-win-x64.exe");

    // macOS 同时存在 .dmg 与 .zip 时，desktop updater 优先选 .zip 支撑 ditto -xk 原地免信任更新
    const bothMacAssets = [
      { name: "SekiLive-0.0.10-mac-arm64.dmg", browser_download_url: "https://example.com/SekiLive-0.0.10-mac-arm64.dmg" },
      { name: "SekiLive-0.0.10-mac-arm64.zip", browser_download_url: "https://example.com/SekiLive-0.0.10-mac-arm64.zip" },
    ];
    expect(desktopUpdater.pickReleaseAsset(bothMacAssets, "darwin", "arm64")?.name).toBe("SekiLive-0.0.10-mac-arm64.zip");
  });

  test("updater 原地覆盖更新：macOS 替换脚本生成、路径解析与 macOS/Windows 流式下载应用流程", async () => {
    const updater = req("../desktop/updater.cjs") as {
      resolveMacAppBundlePath: (execPath: string) => string | null;
      buildMacReplaceScript: (opts: {
        pid: number;
        stagedAppPath: string;
        targetAppPath: string;
        workDir: string;
      }) => string;
      downloadAndApplyUpdate: (opts: {
        downloadUrl: string;
        version?: string;
        currentAppPath?: string;
        pid?: number;
        platform?: string;
        onProgress?: (p: { stage: string; percent?: number; message?: string }) => void;
        fetchImpl?: typeof fetch;
        execFileImpl?: (
          cmd: string,
          args: string[],
          opts: unknown,
          cb: (err: Error | null, stdout?: string, stderr?: string) => void,
        ) => void;
        spawnImpl?: (cmd: string, args: string[], opts: unknown) => { unref: () => void };
      }) => Promise<{ ok: boolean; shouldQuit?: boolean; scriptPath?: string; workDir?: string; error?: string }>;
    };

    expect(updater.resolveMacAppBundlePath("/Applications/SekiLive.app/Contents/MacOS/SekiLive")).toBe(
      "/Applications/SekiLive.app",
    );
    expect(updater.resolveMacAppBundlePath("/usr/local/bin/electron")).toBeNull();

    const script = updater.buildMacReplaceScript({
      pid: 4242,
      stagedAppPath: "/tmp/upd/SekiLive.app",
      targetAppPath: "/Applications/My Seki's/SekiLive.app",
      workDir: "/tmp/upd",
    });
    expect(script).toContain("PID=4242");
    expect(script).toContain('while kill -0 "$PID" 2>/dev/null; do');
    expect(script).toContain("TARGET_APP='/Applications/My Seki'\\''s/SekiLive.app'");
    expect(script).toContain('mv "$TARGET_APP" "$BACKUP"');
    expect(script).toContain('open -n "$TARGET_APP"');
    expect(script).toContain('rm -rf "$WORK_DIR"');

    // 1) macOS 端到端模拟：fetch -> ditto -> xattr -> codesign -> detached sh
    const macStages: string[] = [];
    const execCalls: Array<{ cmd: string; args: string[] }> = [];
    const spawnCalls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    const fakeZipBytes = new TextEncoder().encode("PK-fake-zip-payload");
    const fakeFetch = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(fakeZipBytes);
            controller.close();
          },
        }),
        { status: 200, headers: { "content-length": String(fakeZipBytes.byteLength) } },
      )) as unknown as typeof fetch;

    const macRes = await updater.downloadAndApplyUpdate({
      downloadUrl: "https://github.com/rayz2099/sekilive/releases/download/v0.0.10/SekiLive-0.0.10-mac-arm64.zip",
      version: "0.0.10",
      currentAppPath: "/Applications/SekiLive.app",
      pid: 9876,
      platform: "darwin",
      onProgress: (p) => macStages.push(p.stage),
      fetchImpl: fakeFetch,
      execFileImpl: (cmd, args, _opts, cb) => {
        execCalls.push({ cmd, args });
        if (cmd === "ditto") {
          const extractDir = args[2]!;
          mkdir(join(extractDir, "SekiLive.app"), { recursive: true })
            .then(() => cb(null, "", ""))
            .catch((e) => cb(e as Error));
          return;
        }
        cb(null, "", "");
      },
      spawnImpl: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts: opts as Record<string, unknown> });
        return { unref() {} };
      },
    });

    try {
      expect(macRes.ok).toBe(true);
      expect(macRes.shouldQuit).toBe(true);
      expect(macStages).toContain("downloading");
      expect(macStages).toContain("extracting");
      expect(macStages).toContain("installing");
      expect(macStages).toContain("restarting");
      expect(execCalls.map((c) => c.cmd)).toEqual(["ditto", "xattr", "codesign"]);
      expect(execCalls[1]?.args[0]).toBe("-cr");
      expect(execCalls[2]?.args.slice(0, 4)).toEqual(["--force", "--deep", "--sign", "-"]);
      expect(spawnCalls[0]?.cmd).toBe("/bin/sh");
      expect(spawnCalls[0]?.opts.detached).toBe(true);
      const writtenScript = await readFile(macRes.scriptPath!, "utf8");
      expect(writtenScript).toContain("PID=9876");
    } finally {
      if (macRes.workDir) await rm(macRes.workDir, { recursive: true, force: true });
    }

    // 2) Windows 端到端模拟：fetch .exe -> detached spawn
    const winStages: string[] = [];
    const winSpawns: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    const winRes = await updater.downloadAndApplyUpdate({
      downloadUrl: "https://github.com/rayz2099/sekilive/releases/download/v0.0.10/SekiLive-Setup-0.0.10-win-x64.exe",
      version: "0.0.10",
      currentAppPath: "C:\\Program Files\\SekiLive\\SekiLive.exe",
      platform: "win32",
      onProgress: (p) => winStages.push(p.stage),
      fetchImpl: fakeFetch,
      spawnImpl: (cmd, args, opts) => {
        winSpawns.push({ cmd, args, opts: opts as Record<string, unknown> });
        return { unref() {} };
      },
    });
    try {
      expect(winRes.ok).toBe(true);
      expect(winRes.shouldQuit).toBe(true);
      expect(winStages).toContain("downloading");
      expect(winStages).toContain("installing");
      expect(winStages).toContain("restarting");
      expect(winSpawns[0]?.cmd.endsWith("SekiLive-Setup-0.0.10-win-x64.exe")).toBe(true);
      expect(winSpawns[0]?.opts.detached).toBe(true);
    } finally {
      if (winRes.workDir) await rm(winRes.workDir, { recursive: true, force: true });
    }
  });

  test("checkDesktopUpdate 解析 /releases 列表并区分有更新/已是最新", async () => {
    const seenUrls: string[] = [];
    const fakeFetch = (async (input: string | URL) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify(sampleReleases), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const upgrade = await checkDesktopUpdate({
      currentVersion: "0.0.8",
      repo: "rayz2099/sekilive",
      platform: "darwin",
      arch: "arm64",
      fetchImpl: fakeFetch,
    });
    expect(seenUrls[0]).toBe("https://api.github.com/repos/rayz2099/sekilive/releases?per_page=20");
    expect(upgrade.hasUpdate).toBe(true);
    expect(upgrade.latestVersion).toBe("0.0.9");
    expect(upgrade.releaseUrl).toBe("https://github.com/rayz2099/sekilive/releases/tag/v0.0.9");
    expect(upgrade.assetName).toBe("SekiLive-0.0.9-mac-arm64.zip");
    expect(upgrade.downloadUrl).toBe(
      "https://github.com/rayz2099/sekilive/releases/download/v0.0.9/SekiLive-0.0.9-mac-arm64.zip",
    );
    expect(upgrade.notes).toContain("支持桌面端一键启动");
    expect(upgrade.checkedAt).toBeTruthy();

    const same = await checkDesktopUpdate({
      currentVersion: "0.0.9",
      repo: "rayz2099/sekilive",
      platform: "win32",
      arch: "x64",
      fetchImpl: fakeFetch,
    });
    expect(same.hasUpdate).toBe(false);
    expect(same.latestVersion).toBe("0.0.9");
    expect(same.assetName).toBe("SekiLive-Setup-0.0.9-win-x64.exe");
  });
});

describe("桌面模式 HTTP 路由、鉴权边界与 Cubism Core runtimeDir 优先", () => {
  test("X-Desktop-Token 保护 /api/* 与 /internal/shutdown，/api/health 与 /mcp 免鉴权开放", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2d-desktop-http-"));
    const webDir = join(root, "web");
    const dataDir = join(root, "data");
    const runtimeDir = join(root, "runtime");
    await mkdir(join(webDir, "vendor"), { recursive: true });
    await mkdir(join(runtimeDir, "vendor"), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(webDir, "dashboard.html"), "<h1>ok</h1>");
    await writeFile(join(webDir, "index.html"), "<h1>ok</h1>");
    await writeFile(join(webDir, "vendor", "live2dcubismcore.min.js"), "// web-core");
    await writeFile(join(runtimeDir, "vendor", "live2dcubismcore.min.js"), "// runtime-core");

    const cfg = createDesktopDefaultConfig({ dataDir, host: "127.0.0.1", port: 0 });
    const store = new SessionStore(join(dataDir, "sessions"));
    const sessions = {
      store,
      hasBuiltInModel: false,
      isActive: () => false,
      isExternalBusy: () => false,
      getRunState: () => ({ busy: false, phase: "空闲", startedAt: null }),
      async shutdown() {},
    } as unknown as SessionService;

    const shutdownReasons: string[] = [];
    const srv = startServer({
      cfg,
      sessions,
      log: noopLog,
      webDir,
      desktop: {
        mode: "desktop",
        runtimeEnvRef: RUNTIME_ENV_REF,
        runtimeDir,
        desktopToken: "tok-secret-42",
        lanShare: false,
        highPerformance: true,
      },
      onShutdown: (reason) => {
        shutdownReasons.push(reason);
      },
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;

      // 1. /api/health 免鉴权开放并包含桌面契约字段
      const healthRes = await fetch(`${base}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as Record<string, unknown>;
      expect(health.mode).toBe("desktop");
      expect(health.runtimeEnvRef).toBe("env-v1");
      expect(health.mcpUrl).toBe(`${base}/mcp`);
      expect(health.lanShare).toBe(false);

      // 2. /mcp 对本机免鉴权开放，Codex 可直接 initialize
      const mcpRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(mcpRes.status).toBe(200);
      const mcpBody = (await mcpRes.json()) as { result?: { serverInfo?: { name?: string } } };
      expect(mcpBody.result?.serverInfo?.name).toBe("sekilive-mcp");

      // 3. /api/desktop/status 与 /api/sessions 缺少或错误 Token 返回 401，带正确 Token 返回 200
      const unauthStatus = await fetch(`${base}/api/desktop/status`);
      expect(unauthStatus.status).toBe(401);
      expect(((await unauthStatus.json()) as { error?: string }).error).toBe("缺少或无效的 X-Desktop-Token");

      const wrongTokSessions = await fetch(`${base}/api/sessions`, {
        headers: { "X-Desktop-Token": "wrong-token" },
      });
      expect(wrongTokSessions.status).toBe(401);
      expect(((await wrongTokSessions.json()) as { error?: string }).error).toBe("缺少或无效的 X-Desktop-Token");

      const okSessions = await fetch(`${base}/api/sessions`, {
        headers: { "X-Desktop-Token": "tok-secret-42" },
      });
      expect(okSessions.status).toBe(200);

      // 3.5 /ws/sessions/:id 同样受 X-Desktop-Token 守卫保护，阻止本地跨站 WS 操控
      const unauthWs = await fetch(`${base}/ws/sessions/demo-session`);
      expect(unauthWs.status).toBe(401);
      expect(((await unauthWs.json()) as { error?: string }).error).toBe("缺少或无效的 X-Desktop-Token");

      const wrongTokWs = await fetch(`${base}/ws/sessions/demo-session`, {
        headers: { "X-Desktop-Token": "wrong-token" },
      });
      expect(wrongTokWs.status).toBe(401);

      const authWs = await fetch(`${base}/ws/sessions/demo-session`, {
        headers: { "X-Desktop-Token": "tok-secret-42" },
      });
      expect(authWs.status).not.toBe(401);

      const authStatus = await fetch(`${base}/api/desktop/status`, {
        headers: { "X-Desktop-Token": "tok-secret-42" },
      });
      expect(authStatus.status).toBe(200);
      const status = (await authStatus.json()) as {
        mode: string;
        runtimeEnvRef: string;
        highPerformance: boolean;
        env: { cubismCore: { available: boolean; source: string } };
        hardwareEncoders: { h264: unknown; prores: unknown; vp9: unknown };
        sharp: { cacheMemoryMb: number; concurrency: number };
        windowsSandbox: { supported: boolean; provisioned: boolean; needsAdminHint: boolean };
      };
      expect(status.mode).toBe("desktop");
      expect(status.runtimeEnvRef).toBe("env-v1");
      expect(status.highPerformance).toBe(true);
      expect(status.env.cubismCore.available).toBe(true);
      expect(status.env.cubismCore.source).toBe("runtime");
      expect(status.hardwareEncoders.h264).toBeDefined();
      expect(status.sharp.cacheMemoryMb).toBeGreaterThan(0);
      expect(typeof status.windowsSandbox.supported).toBe("boolean");

      // 4. /vendor/live2dcubismcore.min.js 优先从 runtimeDir 提供
      const coreRes = await fetch(`${base}/vendor/live2dcubismcore.min.js`);
      expect(coreRes.status).toBe(200);
      expect(coreRes.headers.get("x-cubism-core-source")).toBe("runtime");
      expect(await coreRes.text()).toBe("// runtime-core");

      // 5. POST /api/desktop/lan-share 持久化切换
      const lanRes = await fetch(`${base}/api/desktop/lan-share`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Desktop-Token": "tok-secret-42",
        },
        body: JSON.stringify({ enabled: true }),
      });
      expect(lanRes.status).toBe(200);
      const lanJson = (await lanRes.json()) as { ok: boolean; lanShare: boolean; restartRequired: boolean };
      expect(lanJson.ok).toBe(true);
      expect(lanJson.lanShare).toBe(true);
      expect(lanJson.restartRequired).toBe(true);
      expect(readDesktopPrefs(dataDir).lanShare).toBe(true);

      // 6. POST /internal/shutdown 必须校验 X-Desktop-Token（即使 lanShare 已切换为 true）
      const badShut = await fetch(`${base}/internal/shutdown`, { method: "POST" });
      expect(badShut.status).toBe(403);
      const okShut = await fetch(`${base}/internal/shutdown`, {
        method: "POST",
        headers: { "X-Desktop-Token": "tok-secret-42" },
      });
      expect(okShut.status).toBe(200);
      await Bun.sleep(60);
      expect(shutdownReasons).toEqual(["http:/internal/shutdown"]);
    } finally {
      srv.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("CLI --desktop 端到端进程启动、端口自动顺延与优雅退出", () => {
  test("端口被占时自动顺延空闲端口，并支持 /internal/shutdown 优雅退出", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2d-cli-e2e-"));
    // 先占用一个空闲端口模拟端口冲突
    const blocker = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("occupied");
      },
    });
    const blockedPort = blocker.port!;
    const token = "e2e-desktop-token";
    const repoRoot = join(import.meta.dir, "..");

    const proc = Bun.spawn(
      [
        process.execPath,
        "run",
        join(repoRoot, "src", "main.ts"),
        "--desktop",
        "--port",
        String(blockedPort),
        "--data-dir",
        dataDir,
        "--desktop-token",
        token,
        "--env-ref",
        "env-v1",
      ],
      {
        cwd: dataDir, // 刻意在无 config.yaml 的空目录启动，验证零配置冷启动不抛 ConfigError
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    try {
      // 从 stdout 读取 LIVE2D_DESKTOP_READY 行
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let readyPayload: { url: string; port: number; mcpUrl: string; mode: string } | null = null;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && !readyPayload) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (const line of buf.split(/\r?\n/)) {
          if (line.startsWith("LIVE2D_DESKTOP_READY ")) {
            readyPayload = JSON.parse(line.slice("LIVE2D_DESKTOP_READY ".length)) as {
              url: string;
              port: number;
              mcpUrl: string;
              mode: string;
            };
            break;
          }
        }
      }
      reader.releaseLock();

      expect(readyPayload).not.toBeNull();
      expect(readyPayload!.mode).toBe("desktop");
      expect(readyPayload!.port).toBeGreaterThan(blockedPort);
      expect(readyPayload!.mcpUrl).toBe(`http://127.0.0.1:${readyPayload!.port}/mcp`);

      // 验证 /api/health
      const health = (await (await fetch(`${readyPayload!.url}/api/health`)).json()) as {
        ok: boolean;
        mode: string;
        runtimeEnvRef: string;
      };
      expect(health.ok).toBe(true);
      expect(health.mode).toBe("desktop");
      expect(health.runtimeEnvRef).toBe("env-v1");

      // 触发 /internal/shutdown 优雅退出
      const shutRes = await fetch(`${readyPayload!.url}/internal/shutdown`, {
        method: "POST",
        headers: { "X-Desktop-Token": token },
      });
      expect(shutRes.status).toBe(200);
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
    } finally {
      try {
        proc.kill();
      } catch {
        /* 已退出 */
      }
      blocker.stop(true);
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("--desktop 在工作目录存在 config.yaml 时默认不加载，显式 --config 时才加载", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "l2d-desktop-cfg-"));
    const dataDirDefault = join(workDir, "data-default");
    const dataDirExplicit = join(workDir, "data-explicit");
    await mkdir(dataDirDefault, { recursive: true });
    await mkdir(dataDirExplicit, { recursive: true });

    const sampleYaml = [
      "server:",
      "  host: 127.0.0.1",
      "  port: 10800",
      "logging:",
      "  dir: ./logs",
      "  level: info",
      "dataDir: ./data",
      "provider: work",
      "providers:",
      "  work:",
      "    api: openai-completions",
      "    baseUrl: http://127.0.0.1:9999/v1",
      "    apiKey: sk-test-only",
      "    model: gpt-6.2-astra",
      "    reasoning: medium",
      "    contextWindow: 128000",
      "    maxTokens: 16384",
      "    image:",
      "      api: openai-images",
      "      model: gpt-image-1",
      "",
    ].join("\n");
    const cwdConfigPath = join(workDir, "config.yaml");
    await writeFile(cwdConfigPath, sampleYaml, "utf8");

    const repoRoot = join(import.meta.dir, "..");
    const cleanEnv = { ...process.env };
    delete cleanEnv.LIVE2D_CONFIG;

    async function bootDesktop(extraArgs: string[], dataDir: string, token: string, port: number) {
      const proc = Bun.spawn(
        [
          process.execPath,
          "run",
          join(repoRoot, "src", "main.ts"),
          "--desktop",
          "--port",
          String(port),
          "--data-dir",
          dataDir,
          "--desktop-token",
          token,
          "--env-ref",
          "env-v1",
          ...extraArgs,
        ],
        {
          cwd: workDir,
          env: cleanEnv,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let readyPayload: { url: string; port: number; mode: string; configSource?: string } | null = null;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && !readyPayload) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (const line of buf.split(/\r?\n/)) {
          if (line.startsWith("LIVE2D_DESKTOP_READY ")) {
            readyPayload = JSON.parse(line.slice("LIVE2D_DESKTOP_READY ".length)) as {
              url: string;
              port: number;
              mode: string;
              configSource?: string;
            };
            break;
          }
        }
      }
      reader.releaseLock();
      const stderrText = readyPayload ? "" : await new Response(proc.stderr).text();
      return { proc, readyPayload, stderrText };
    }

    async function stopDesktop(
      proc: ReturnType<typeof Bun.spawn>,
      readyPayload: { url: string } | null,
      token: string,
    ) {
      if (readyPayload) {
        await fetch(`${readyPayload.url}/internal/shutdown`, {
          method: "POST",
          headers: { "X-Desktop-Token": token },
        }).catch(() => undefined);
        await proc.exited;
      } else {
        try {
          proc.kill();
        } catch {
          /* 已退出 */
        }
      }
    }

    try {
      // 1. 不传 --config 且无 LIVE2D_CONFIG：即使 cwd 存在 config.yaml 也不加载，无系统预设污染
      const tok1 = "tok-default-cfg";
      const run1 = await bootDesktop([], dataDirDefault, tok1, 19810);
      try {
        expect(run1.readyPayload).not.toBeNull();
        expect(run1.readyPayload!.mode).toBe("desktop");
        expect(run1.readyPayload!.configSource).toBe("desktop-default");
        const settingsRes = await fetch(`${run1.readyPayload!.url}/api/settings`, {
          headers: { "X-Desktop-Token": tok1 },
        });
        expect(settingsRes.status).toBe(200);
        const settingsJson = (await settingsRes.json()) as {
          effective: {
            providers: Record<string, unknown>;
            availableModels: unknown[];
          };
        };
        expect(Object.keys(settingsJson.effective.providers)).toEqual([]);
        expect(settingsJson.effective.availableModels).toEqual([]);
      } finally {
        await stopDesktop(run1.proc, run1.readyPayload, tok1);
      }

      // 2. 显式传入 --config <file>：按用户指定加载外部 YAML
      const tok2 = "tok-explicit-cfg";
      const run2 = await bootDesktop(["--config", cwdConfigPath], dataDirExplicit, tok2, 19820);
      try {
        if (!run2.readyPayload) throw new Error(`run2 未就绪: ${run2.stderrText}`);
        expect(run2.readyPayload).not.toBeNull();
        expect(run2.readyPayload!.mode).toBe("desktop");
        expect(run2.readyPayload!.configSource).toBe(cwdConfigPath);
        const settingsRes = await fetch(`${run2.readyPayload!.url}/api/settings`, {
          headers: { "X-Desktop-Token": tok2 },
        });
        expect(settingsRes.status).toBe(200);
        const settingsJson = (await settingsRes.json()) as {
          effective: {
            providers: Record<string, { source: string }>;
          };
        };
        expect(settingsJson.effective.providers.work?.source).toBe("system");
      } finally {
        await stopDesktop(run2.proc, run2.readyPayload, tok2);
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

interface TokenInjectorModule {
  DESKTOP_TOKEN_URL_FILTERS: string[];
  shouldInjectDesktopToken: (urlStr: string, allowedPorts: number[] | Set<number>) => boolean;
  applyDesktopTokenHeader: (headers: Record<string, string>, token: string) => Record<string, string>;
  installDesktopTokenInjector: (
    targetSession: {
      webRequest: {
        onBeforeSendHeaders: (
          filter: { urls: string[] },
          listener: (
            details: { url: string; requestHeaders: Record<string, string> },
            cb: (res: { requestHeaders: Record<string, string> }) => void,
          ) => void,
        ) => void;
      };
    },
    getContext: () => { token: string; ports: number[] },
  ) => { urls: string[] };
}

interface BackendManagerInstance {
  getToken(): string;
  getBaseUrl(): string | null;
  getTokenPorts(): number[];
  start(envState: {
    runtimeDir: string;
    components: {
      bun: { path: string };
      ffmpeg: { path: string | null };
      ffprobe: { path: string | null };
    };
  }): Promise<{ ok: boolean; url: string; mcpUrl: string }>;
  restart(envState: {
    runtimeDir: string;
    components: {
      bun: { path: string };
      ffmpeg: { path: string | null };
      ffprobe: { path: string | null };
    };
  }): Promise<{ ok: boolean; url: string; mcpUrl: string }>;
  stop(): Promise<void>;
}

interface BackendManagerModule {
  BackendManager: new (opts: { backendRoot: string; userDataDir: string }) => BackendManagerInstance;
}

describe("桌面壳 X-Desktop-Token 注入器与后端重启令牌一致性", () => {
  const req = createRequire(import.meta.url);
  const tokenInjector = req("../desktop/token-injector.cjs") as TokenInjectorModule;
  const { BackendManager } = req("../desktop/backend-manager.cjs") as BackendManagerModule;

  test("精准匹配 http:// 与 ws:// 回环后端端口，拒绝非同端口及外部主机", () => {
    expect(tokenInjector.DESKTOP_TOKEN_URL_FILTERS).toEqual([
      "http://127.0.0.1:*/*",
      "http://localhost:*/*",
      "ws://127.0.0.1:*/*",
      "ws://localhost:*/*",
    ]);

    // http/ws + 127.0.0.1/localhost 均命中（覆盖 fetch/XHR/EventSource/img/video/WebSocket）
    expect(tokenInjector.shouldInjectDesktopToken("http://127.0.0.1:10800/api/sessions", [10800])).toBe(true);
    expect(tokenInjector.shouldInjectDesktopToken("http://localhost:10800/api/desktop/status?refresh=1", [10800])).toBe(
      true,
    );
    expect(tokenInjector.shouldInjectDesktopToken("http://127.0.0.1:10800/api/sessions/abc/psd/download", [10800])).toBe(
      true,
    );
    expect(tokenInjector.shouldInjectDesktopToken("ws://127.0.0.1:10800/ws/sessions/abc", [10800])).toBe(true);
    expect(tokenInjector.shouldInjectDesktopToken("ws://localhost:10800/ws/sessions/abc?history=full", [10800])).toBe(
      true,
    );

    // 端口前缀不误判、非目标端口/非回环主机/非 http|ws 协议均拒绝
    expect(tokenInjector.shouldInjectDesktopToken("http://127.0.0.1:1080/api/sessions", [10800])).toBe(false);
    expect(tokenInjector.shouldInjectDesktopToken("http://127.0.0.1:10801/api/sessions", [10800])).toBe(false);
    expect(tokenInjector.shouldInjectDesktopToken("http://192.168.1.5:10800/api/sessions", [10800])).toBe(false);
    expect(tokenInjector.shouldInjectDesktopToken("https://127.0.0.1:10800/api/sessions", [10800])).toBe(false);
    expect(tokenInjector.shouldInjectDesktopToken("http://127.0.0.1:10800/api/sessions", [])).toBe(false);
  });

  test("onBeforeSendHeaders 同时覆盖 http:// 与 ws://，去重大小写头且不泄漏给无关端口", () => {
    let registeredUrls: string[] = [];
    let handler:
      | ((
          details: { url: string; requestHeaders: Record<string, string> },
          cb: (res: { requestHeaders: Record<string, string> }) => void,
        ) => void)
      | null = null;

    const fakeSession = {
      webRequest: {
        onBeforeSendHeaders(
          filter: { urls: string[] },
          listener: (
            details: { url: string; requestHeaders: Record<string, string> },
            cb: (res: { requestHeaders: Record<string, string> }) => void,
          ) => void,
        ) {
          registeredUrls = filter.urls;
          handler = listener;
        },
      },
    };

    tokenInjector.installDesktopTokenInjector(fakeSession, () => ({
      token: "tok-live-999",
      ports: [10800],
    }));

    expect(registeredUrls).toContain("ws://127.0.0.1:*/*");
    expect(registeredUrls).toContain("ws://localhost:*/*");
    expect(handler).not.toBeNull();

    const invoke = (url: string, headers: Record<string, string> = {}) => {
      let out: Record<string, string> = {};
      handler!({ url, requestHeaders: headers }, (res) => {
        out = res.requestHeaders;
      });
      return out;
    };

    // HTTP 请求注入并覆盖旧的小写同名头
    const httpHeaders = invoke("http://127.0.0.1:10800/api/projects/p1/thumbnail", {
      Accept: "image/png",
      "x-desktop-token": "stale-token",
    });
    expect(httpHeaders["X-Desktop-Token"]).toBe("tok-live-999");
    expect("x-desktop-token" in httpHeaders).toBe(false);

    // WebSocket 握手请求同样注入
    const wsHeaders = invoke("ws://localhost:10800/ws/sessions/s1", { Upgrade: "websocket" });
    expect(wsHeaders["X-Desktop-Token"]).toBe("tok-live-999");

    // 其他本机端口不注入
    const otherHeaders = invoke("http://127.0.0.1:19999/api/sessions", { Accept: "application/json" });
    expect(otherHeaders["X-Desktop-Token"]).toBeUndefined();
  });

  test("BackendManager 重启前后 desktopToken 保持一致且重启窗口期内端口不置空", async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), "l2d-bm-restart-"));
    const runtimeDir = join(userDataDir, "runtime");
    await mkdir(runtimeDir, { recursive: true });

    const repoRoot = join(import.meta.dir, "..");
    const manager = new BackendManager({ backendRoot: repoRoot, userDataDir });
    const envState = {
      runtimeDir,
      components: {
        bun: { path: process.execPath },
        ffmpeg: { path: null },
        ffprobe: { path: null },
      },
    };

    try {
      const tokenBefore = manager.getToken();
      expect(tokenBefore.length).toBeGreaterThan(16);

      const first = await manager.start(envState);
      expect(first.ok).toBe(true);
      const firstPort = Number(new URL(first.url).port);
      expect(manager.getTokenPorts()).toContain(firstPort);

      // 重启前请求带令牌成功
      const status1 = await fetch(`${first.url}/api/desktop/status`, {
        headers: { "X-Desktop-Token": tokenBefore },
      });
      expect(status1.status).toBe(200);

      // 停机瞬间 baseUrl 为 null，但 getTokenPorts() 仍保留原端口，消除重启竞态漏注
      await manager.stop();
      expect(manager.getBaseUrl()).toBeNull();
      expect(manager.getTokenPorts()).toContain(firstPort);

      // 重启后 token 保持不变且新后端立即可用
      const second = await manager.restart(envState);
      expect(second.ok).toBe(true);
      expect(manager.getToken()).toBe(tokenBefore);

      const status2 = await fetch(`${second.url}/api/desktop/status`, {
        headers: { "X-Desktop-Token": manager.getToken() },
      });
      expect(status2.status).toBe(200);
    } finally {
      await manager.stop();
      await rm(userDataDir, { recursive: true, force: true });
    }
  });
});

"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const {
  RUNTIME_ENV_REF,
  DEFAULT_GITHUB_REPO,
  MIN_BUN_VERSION,
  buildDefaultEnvPackUrl,
} = require("./constants.cjs");

/** 比较语义化版本号，确认本机探测到的 Bun 满足后端最低版本要求。 */
function isVersionAtLeast(verStr, minTuple) {
  if (!verStr) return false;
  const m = String(verStr).trim().match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  const cur = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i += 1) {
    if (cur[i] > minTuple[i]) return true;
    if (cur[i] < minTuple[i]) return false;
  }
  return true;
}

/** 同步读取可执行文件的版本号，避免异步探测在冷启动阶段引入竞态。 */
function probeBunVersion(binPath) {
  try {
    const out = execFileSync(binPath, ["--version"], {
      timeout: 3000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** 判断文件存在且可读（POSIX 下尽量要求可执行）。 */
function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/** 在常见安装目录与 PATH 中查找可执行文件，兼容 macOS GUI 进程 PATH 精简问题。 */
function findSystemBinary(name, extraDirs = []) {
  const isWin = process.platform === "win32";
  const exe = isWin && !name.endsWith(".exe") ? `${name}.exe` : name;
  const envPath = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  const defaults = isWin
    ? [
        path.join(home, ".bun", "bin"),
        path.join(home, "scoop", "shims"),
        "C:\\ProgramData\\chocolatey\\bin",
      ]
    : [
        path.join(home, ".bun", "bin"),
        path.join(home, ".local", "share", "mise", "shims"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
      ];
  const dirs = [...extraDirs, ...envPath, ...defaults];
  const seen = new Set();
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, exe);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * 探测运行时环境完整度：
 * 1) 优先使用 userData/runtime/env-v1/ 中的独立 Env Pack；
 * 2) 若缺失则智能回退探测本机 Bun (>=1.4) 与 FFmpeg，让开发机和已装环境的机器秒开。
 */
function detectEnvState({ userDataDir, repoRoot, isPackaged, backendUrl = null, mcpUrl = null }) {
  const isWin = process.platform === "win32";
  const runtimeDir = path.join(userDataDir, "runtime", RUNTIME_ENV_REF);
  const dataDir = path.join(userDataDir, "data");
  const logDir = path.join(userDataDir, "logs");

  // 1. Bun 探测
  let bunInfo = { ready: false, path: null, version: null, source: "missing" };
  const envBun = path.join(runtimeDir, isWin ? "bun.exe" : "bun");
  if (isExecutableFile(envBun)) {
    const ver = probeBunVersion(envBun);
    if (isVersionAtLeast(ver, MIN_BUN_VERSION)) {
      bunInfo = { ready: true, path: envBun, version: ver, source: "env-pack" };
    }
  }
  if (!bunInfo.ready) {
    const sysBun = findSystemBinary("bun");
    if (sysBun) {
      const ver = probeBunVersion(sysBun);
      if (isVersionAtLeast(ver, MIN_BUN_VERSION)) {
        bunInfo = { ready: true, path: sysBun, version: ver, source: "system" };
      }
    }
  }

  // 2. FFmpeg / FFprobe 探测
  const probeMediaBin = (tool) => {
    const exe = isWin ? `${tool}.exe` : tool;
    const envCandidates = [
      path.join(runtimeDir, "bin", exe),
      path.join(runtimeDir, exe),
    ];
    for (const p of envCandidates) {
      if (isExecutableFile(p)) return { ready: true, path: p, source: "env-pack" };
    }
    if (!isPackaged && repoRoot) {
      const repoBin = path.join(repoRoot, "bin", exe);
      if (isExecutableFile(repoBin)) return { ready: true, path: repoBin, source: "repo" };
    }
    const sysBin = findSystemBinary(tool);
    if (sysBin) return { ready: true, path: sysBin, source: "system" };
    return { ready: false, path: null, source: "missing" };
  };
  const ffmpegInfo = probeMediaBin("ffmpeg");
  const ffprobeInfo = probeMediaBin("ffprobe");

  // 3. Cubism Core 探测（Env Pack 优先，开发态兼容 web/vendor/）
  let cubismInfo = { ready: false, path: null, source: "missing" };
  const cubismCandidates = [
    { p: path.join(runtimeDir, "vendor", "live2dcubismcore.min.js"), src: "env-pack" },
    { p: path.join(runtimeDir, "live2dcubismcore.min.js"), src: "env-pack" },
  ];
  if (!isPackaged && repoRoot) {
    cubismCandidates.push({
      p: path.join(repoRoot, "web", "vendor", "live2dcubismcore.min.js"),
      src: "repo",
    });
  }
  for (const item of cubismCandidates) {
    if (fs.existsSync(item.p)) {
      cubismInfo = { ready: true, path: item.p, source: item.src };
      break;
    }
  }

  const missing = [];
  if (!bunInfo.ready) missing.push("bun");
  if (!ffmpegInfo.ready) missing.push("ffmpeg");
  if (!ffprobeInfo.ready) missing.push("ffprobe");
  if (!cubismInfo.ready) missing.push("cubismCore");

  // 必要运行时为 Bun + FFmpeg + FFprobe；Cubism Core 缺失时允许用户决定安装或继续使用 Spine/稍后补齐。
  const requiredReady = bunInfo.ready && ffmpegInfo.ready && ffprobeInfo.ready;
  const defaultDownloadUrl = buildDefaultEnvPackUrl(
    DEFAULT_GITHUB_REPO,
    process.platform,
    process.arch,
    RUNTIME_ENV_REF,
  );

  const items = {
    bun: {
      installed: bunInfo.ready,
      available: bunInfo.ready,
      path: bunInfo.path,
      version: bunInfo.version,
      source: bunInfo.source,
    },
    ffmpeg: {
      installed: ffmpegInfo.ready,
      available: ffmpegInfo.ready,
      path: ffmpegInfo.path,
      source: ffmpegInfo.source,
    },
    ffprobe: {
      installed: ffprobeInfo.ready,
      available: ffprobeInfo.ready,
      path: ffprobeInfo.path,
      source: ffprobeInfo.source,
    },
    cubismCore: {
      installed: cubismInfo.ready,
      available: cubismInfo.ready,
      path: cubismInfo.path,
      source: cubismInfo.source,
      optional: true,
    },
  };

  return {
    envRef: RUNTIME_ENV_REF,
    runtimeEnvRef: RUNTIME_ENV_REF,
    runtimeDir,
    dataDir,
    logDir,
    ready: requiredReady,
    allReady: missing.length === 0,
    missing,
    items,
    components: {
      bun: bunInfo,
      ffmpeg: ffmpegInfo,
      ffprobe: ffprobeInfo,
      cubismCore: cubismInfo,
    },
    defaultDownloadUrl,
    backendUrl,
    mcpUrl,
  };
}

/** 支持直填完整 zip URL 或镜像前缀（例如 https://ghfast.top/），避免国内网络直连 GitHub 失败。 */
function resolveDownloadUrl(defaultUrl, opts = {}) {
  const custom = (opts.url || opts.mirrorUrl || "").trim();
  if (!custom) return defaultUrl;
  if (/\.zip(\?.*)?$/i.test(custom)) return custom;
  const base = custom.endsWith("/") ? custom : `${custom}/`;
  return `${base}${defaultUrl}`;
}

/** 流式下载文件并跟随重定向，实时回调进度百分比。 */
function downloadWithProgress(url, destFile, onProgress, redirectsLeft = 6) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === "http:" ? http : https;
    const req = client.get(
      url,
      {
        headers: {
          "User-Agent": "live2d-agent-desktop",
          Accept: "application/octet-stream, */*",
        },
        timeout: 30000,
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error("下载重定向次数过多"));
            return;
          }
          const nextUrl = new URL(res.headers.location, url).toString();
          downloadWithProgress(nextUrl, destFile, onProgress, redirectsLeft - 1)
            .then(resolve)
            .catch(reject);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`下载失败，HTTP ${status} (${url})`));
          return;
        }
        const total = Number(res.headers["content-length"] || 0);
        let received = 0;
        const out = fs.createWriteStream(destFile);
        res.on("data", (chunk) => {
          received += chunk.length;
          const pct = total > 0 ? Math.min(85, Math.round((received / total) * 85)) : 20;
          onProgress({
            stage: "downloading",
            percent: pct,
            transferredBytes: received,
            totalBytes: total,
            bytesReceived: received,
            bytesTotal: total,
            message:
              total > 0
                ? `正在下载 Env Pack (${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)`
                : `正在下载 Env Pack (${(received / 1048576).toFixed(1)} MB)`,
          });
        });
        res.pipe(out);
        out.on("finish", () => {
          out.close(() => resolve());
        });
        out.on("error", (err) => {
          out.close(() => reject(err));
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("下载超时，请尝试填写加速镜像或使用离线 Env Pack 导入"));
    });
    req.on("error", reject);
  });
}

/** 使用系统自带解压工具（macOS unzip / Windows tar）零依赖快速解压大型二进制包。 */
function extractZip(zipPath, targetDir) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === "win32";
    const cmd = isWin ? "tar.exe" : "unzip";
    const args = isWin ? ["-xf", zipPath, "-C", targetDir] : ["-oq", zipPath, "-d", targetDir];
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => reject(new Error(`解压工具 ${cmd} 启动失败: ${err.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`解压 Env Pack 失败 (exit ${code}): ${stderr.trim()}`));
    });
  });
}

/** 为解压后的 POSIX 二进制恢复可执行权限，避免跨平台 zip 丢失执行位。 */
async function ensureExecPermissions(runtimeDir) {
  if (process.platform === "win32") return;
  const targets = [
    path.join(runtimeDir, "bun"),
    path.join(runtimeDir, "bin", "ffmpeg"),
    path.join(runtimeDir, "bin", "ffprobe"),
    path.join(runtimeDir, "ffmpeg"),
    path.join(runtimeDir, "ffprobe"),
  ];
  for (const p of targets) {
    if (fs.existsSync(p)) {
      await fsp.chmod(p, 0o755).catch(() => {});
    }
  }
}

/**
 * 安装 Env Pack（支持在线下载、镜像加速、或本地离线 zip 导入）。
 * 使用临时目录原子替换目标目录，防止中途断网导致运行时半残。
 */
async function installEnvPack({ userDataDir, repoRoot, isPackaged, opts = {}, onProgress = () => {} }) {
  const runtimeRoot = path.join(userDataDir, "runtime");
  const targetDir = path.join(runtimeRoot, RUNTIME_ENV_REF);
  const stageDir = path.join(runtimeRoot, `${RUNTIME_ENV_REF}.staging-${Date.now()}`);
  const tempZip = path.join(runtimeRoot, `download-${Date.now()}.zip`);
  await fsp.mkdir(runtimeRoot, { recursive: true });

  let zipToExtract = opts.localZipPath ? String(opts.localZipPath).trim() : "";
  let shouldDeleteZip = false;

  try {
    if (zipToExtract) {
      if (!fs.existsSync(zipToExtract)) {
        throw new Error(`找不到本地 Env Pack 文件: ${zipToExtract}`);
      }
      onProgress({ stage: "checking", percent: 25, message: "正在校验本地 Env Pack 压缩包..." });
    } else {
      const defaultUrl = buildDefaultEnvPackUrl(
        DEFAULT_GITHUB_REPO,
        process.platform,
        process.arch,
        RUNTIME_ENV_REF,
      );
      const url = resolveDownloadUrl(defaultUrl, opts);
      onProgress({ stage: "downloading", percent: 2, message: `正在连接 ${url}` });
      await downloadWithProgress(url, tempZip, onProgress);
      zipToExtract = tempZip;
      shouldDeleteZip = true;
    }

    onProgress({ stage: "extracting", percent: 88, message: "正在解压运行时组件..." });
    await fsp.mkdir(stageDir, { recursive: true });
    await extractZip(zipToExtract, stageDir);

    // 兼容外层可能多包一层根目录的情况
    const entries = await fsp.readdir(stageDir);
    let contentRoot = stageDir;
    if (entries.length === 1) {
      const single = path.join(stageDir, entries[0]);
      const st = await fsp.stat(single);
      if (st.isDirectory() && fs.existsSync(path.join(single, "manifest.json"))) {
        contentRoot = single;
      }
    }

    await ensureExecPermissions(contentRoot);
    onProgress({ stage: "verifying", percent: 96, message: "正在校验并写入运行时目录..." });
    await fsp.rm(targetDir, { recursive: true, force: true });
    await fsp.rename(contentRoot, targetDir);
    if (contentRoot !== stageDir) {
      await fsp.rm(stageDir, { recursive: true, force: true });
    }

    const envState = detectEnvState({ userDataDir, repoRoot, isPackaged });
    onProgress({ stage: "done", percent: 100, message: "运行时环境安装完成" });
    return { ok: true, envState };
  } catch (err) {
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    const msg = err instanceof Error ? err.message : String(err);
    onProgress({ stage: "error", percent: 0, message: msg });
    return { ok: false, error: msg };
  } finally {
    if (shouldDeleteZip) {
      await fsp.rm(tempZip, { force: true }).catch(() => {});
    }
  }
}

module.exports = {
  detectEnvState,
  installEnvPack,
  resolveDownloadUrl,
};

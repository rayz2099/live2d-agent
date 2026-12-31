"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { DEFAULT_GITHUB_REPO } = require("./constants.cjs");

/** 仅接受正式三段语义化版本 tag（如 v0.0.9 / 0.0.9），彻底隔离 env-v1 等运行时环境包 Release。 */
const APP_RELEASE_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)$/i;

/** 排除校验和、增量索引与更新元数据等非安装包资产。 */
const IGNORED_ASSET_RE = /\.(?:blockmap|yml|yaml|sha256|sig|asc)$|^sha256sums\.txt$/i;

/** 比较两个语义化版本号，a > b 返回正数，相等返回 0，a < b 返回负数。 */
function compareSemver(a, b) {
  const parse = (v) =>
    String(v || "")
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/** 比较两个语义化版本号，判断 latest 是否严格高于 current。 */
function isNewerVersion(latest, current) {
  return compareSemver(latest, current) > 0;
}

/**
 * 从 GitHub Releases 列表中选出最新的正式 App Release。
 * 为什么不直接调用 /releases/latest：仓库同时托管 env-v* 环境包与 v* 应用包，
 * 直接查 /releases/latest 容易被新发布的 env-v* 抢占导致误判。
 */
function selectLatestAppRelease(releases) {
  if (!Array.isArray(releases)) return null;
  let best = null;
  let bestVer = null;
  for (const rel of releases) {
    if (!rel || typeof rel !== "object") continue;
    if (rel.draft || rel.prerelease) continue;
    const tag = typeof rel.tag_name === "string" ? rel.tag_name.trim() : "";
    const match = APP_RELEASE_TAG_RE.exec(tag);
    if (!match) continue;
    const ver = `${match[1]}.${match[2]}.${match[3]}`;
    if (!bestVer || compareSemver(ver, bestVer) > 0) {
      best = rel;
      bestVer = ver;
    }
  }
  return best ? { release: best, version: bestVer } : null;
}

/**
 * 按当前操作系统与 CPU 架构从 Release assets 中挑选最匹配的安装包下载链接。
 * 优先返回安装程序（macOS .dmg/.zip、Windows Setup .exe > .zip、Linux .AppImage/.deb），
 * 自动过滤 .blockmap、latest*.yml 与 SHA256SUMS.txt。
 */
function pickReleaseAsset(assets, platform = process.platform, arch = process.arch) {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const candidates = assets
    .filter((a) => a && typeof a.name === "string" && typeof a.browser_download_url === "string")
    .map((a) => ({
      name: a.name.trim(),
      url: a.browser_download_url.trim(),
      lower: a.name.trim().toLowerCase(),
    }))
    .filter((a) => a.name && a.url && !IGNORED_ASSET_RE.test(a.name));

  if (candidates.length === 0) return null;

  const archAliases =
    arch === "arm64"
      ? ["arm64", "aarch64"]
      : arch === "x64"
        ? ["x64", "amd64", "x86_64"]
        : [String(arch || "").toLowerCase()];

  const hasArch = (name) => archAliases.some((k) => k && name.includes(k));

  let best = null;
  let bestScore = 0;

  for (const item of candidates) {
    const n = item.lower;
    let score = 0;

    if (platform === "darwin") {
      const isMac = n.includes("mac") || n.includes("darwin") || n.includes("osx");
      if (!isMac) continue;
      // macOS 应用内免信任覆盖更新依赖 .zip（ditto -xk 原地解压），因此 .zip 优先于 .dmg
      if (n.endsWith(".zip")) score = 100;
      else if (n.endsWith(".dmg")) score = 90;
      else continue;
      if (hasArch(n)) score += 30;
      else if (n.includes("universal")) score += 20;
    } else if (platform === "win32") {
      const isWin = n.includes("win") || n.endsWith(".exe") || n.endsWith(".msi");
      if (!isWin) continue;
      if (n.endsWith(".exe")) score = n.includes("setup") ? 110 : 100;
      else if (n.endsWith(".msi")) score = 95;
      else if (n.endsWith(".zip")) score = 70;
      else continue;
      if (hasArch(n)) score += 30;
    } else if (platform === "linux") {
      if (n.endsWith(".appimage")) score = 100;
      else if (n.endsWith(".deb")) score = 90;
      else if (n.endsWith(".tar.gz")) score = 80;
      else continue;
      if (hasArch(n)) score += 30;
    }

    if (score > bestScore) {
      bestScore = score;
      best = { name: item.name, url: item.url };
    }
  }

  return best;
}

/**
 * 查询 GitHub Releases 最新正式应用版本，返回与后端 /api/desktop/update-check 完全一致的结构。
 * Lite App 不内嵌重量级自动更新框架，通过轻量 API 提示并一键跳转直连安装包或 Release 页。
 */
function checkUpdate(currentVersion, repo = DEFAULT_GITHUB_REPO, opts = {}) {
  const cleanRepo = (repo || DEFAULT_GITHUB_REPO)
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "");
  const fallbackReleaseUrl = `https://github.com/${cleanRepo}/releases`;
  const checkedAt = new Date().toISOString();
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const headers = {
    "User-Agent": `SekiLive/${currentVersion}`,
    Accept: "application/vnd.github+json",
  };
  if (opts.token) {
    headers.Authorization = `Bearer ${opts.token}`;
  }

  return new Promise((resolve) => {
    const req = https.get(
      `https://api.github.com/repos/${cleanRepo}/releases?per_page=20`,
      {
        headers,
        timeout: opts.timeoutMs || 8000,
      },
      (res) => {
        let raw = "";
        res.on("data", (d) => {
          raw += d.toString();
        });
        res.on("end", () => {
          if ((res.statusCode || 0) !== 200) {
            resolve({
              currentVersion,
              latestVersion: null,
              hasUpdate: false,
              releaseUrl: fallbackReleaseUrl,
              downloadUrl: null,
              assetName: null,
              notes: "",
              checkedAt,
              repo: cleanRepo,
              error: `GitHub API 返回 HTTP ${res.statusCode}`,
            });
            return;
          }
          try {
            const list = JSON.parse(raw);
            const picked = selectLatestAppRelease(list);
            if (!picked) {
              resolve({
                currentVersion,
                latestVersion: null,
                hasUpdate: false,
                releaseUrl: fallbackReleaseUrl,
                downloadUrl: null,
                assetName: null,
                notes: "",
                checkedAt,
                repo: cleanRepo,
                error: "未找到正式应用版本 Release",
              });
              return;
            }
            const { release, version } = picked;
            const asset = pickReleaseAsset(release.assets, platform, arch);
            resolve({
              currentVersion,
              latestVersion: version,
              hasUpdate: isNewerVersion(version, currentVersion),
              releaseUrl: release.html_url || fallbackReleaseUrl,
              downloadUrl: asset ? asset.url : null,
              assetName: asset ? asset.name : null,
              notes: typeof release.body === "string" ? release.body : "",
              checkedAt,
              repo: cleanRepo,
            });
          } catch (err) {
            resolve({
              currentVersion,
              latestVersion: null,
              hasUpdate: false,
              releaseUrl: fallbackReleaseUrl,
              downloadUrl: null,
              assetName: null,
              notes: "",
              checkedAt,
              repo: cleanRepo,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({
        currentVersion,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: fallbackReleaseUrl,
        downloadUrl: null,
        assetName: null,
        notes: "",
        checkedAt,
        repo: cleanRepo,
        error: "检查更新超时",
      });
    });
    req.on("error", (err) => {
      resolve({
        currentVersion,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: fallbackReleaseUrl,
        downloadUrl: null,
        assetName: null,
        notes: "",
        checkedAt,
        repo: cleanRepo,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });
}

/** 使用单引号安全转义 POSIX shell 参数，防止路径包含空格或特殊字符时破坏替换脚本。 */
function shellQuote(val) {
  return `'${String(val).replace(/'/g, "'\\''")}'`;
}

/** 从 Electron 可执行路径反推 macOS .app 包根目录（如 /Applications/SekiLive.app）。 */
function resolveMacAppBundlePath(execPath) {
  if (!execPath || typeof execPath !== "string") return null;
  let cur = path.resolve(execPath);
  while (true) {
    if (cur.toLowerCase().endsWith(".app")) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * 生成 macOS 脱离主进程运行的原子替换脚本：
 * 等待旧进程退出 -> 备份旧 .app 并原子移入新 .app（失败回滚）-> open -n 拉起新版 -> 清理临时目录。
 */
function buildMacReplaceScript({ pid, stagedAppPath, targetAppPath, workDir }) {
  const safePid = Number.isInteger(pid) && pid > 0 ? pid : 0;
  return [
    "#!/bin/sh",
    "set -eu",
    `PID=${safePid}`,
    `STAGED_APP=${shellQuote(stagedAppPath)}`,
    `TARGET_APP=${shellQuote(targetAppPath)}`,
    `WORK_DIR=${shellQuote(workDir)}`,
    'BACKUP="${TARGET_APP}.bak-$$"',
    "",
    "# 等待当前 Electron 主进程彻底退出，避免文件句柄占用导致替换失败",
    'if [ "$PID" -gt 0 ]; then',
    "  TRIES=0",
    '  while kill -0 "$PID" 2>/dev/null; do',
    "    TRIES=$((TRIES + 1))",
    '    if [ "$TRIES" -ge 120 ]; then',
    "      break",
    "    fi",
    "    sleep 0.25",
    "  done",
    "fi",
    "",
    'rm -rf "$BACKUP"',
    'if [ -e "$TARGET_APP" ]; then',
    '  mv "$TARGET_APP" "$BACKUP"',
    "fi",
    'if mv "$STAGED_APP" "$TARGET_APP"; then',
    '  rm -rf "$BACKUP"',
    "else",
    '  if [ -e "$BACKUP" ]; then',
    '    mv "$BACKUP" "$TARGET_APP"',
    "  fi",
    "  exit 1",
    "fi",
    "",
    'open -n "$TARGET_APP" >/dev/null 2>&1 || true',
    'rm -rf "$WORK_DIR"',
    "",
  ].join("\n");
}

/** 将 execFile 包装为 Promise，便于按阶段串行执行 ditto / xattr / codesign。 */
function runExecFile(execFileImpl, cmd, args) {
  return new Promise((resolve, reject) => {
    execFileImpl(cmd, args, { maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message || "").trim();
        reject(new Error(`${cmd} 执行失败: ${detail}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/** 从解压目录中定位新版 .app 包（优先匹配 SekiLive.app，兼容多一层包装目录的压缩包）。 */
function findAppBundleInDir(rootDir) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const directApps = entries.filter((e) => e.isDirectory() && e.name.toLowerCase().endsWith(".app"));
  const exact = directApps.find((e) => e.name.toLowerCase() === "sekilive.app");
  if (exact) return path.join(rootDir, exact.name);
  if (directApps[0]) return path.join(rootDir, directApps[0].name);

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "__MACOSX") continue;
    const subDir = path.join(rootDir, entry.name);
    const subEntries = fs.readdirSync(subDir, { withFileTypes: true });
    const subApp = subEntries.find((e) => e.isDirectory() && e.name.toLowerCase().endsWith(".app"));
    if (subApp) return path.join(subDir, subApp.name);
  }
  return null;
}

/**
 * 使用 Node fetch 流式下载安装包到临时文件，绕开浏览器避免 macOS 写入 com.apple.quarantine。
 */
async function downloadFileWithProgress({ url, destPath, version, onProgress, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== "function") {
    throw new Error("当前运行时不支持 fetch 下载");
  }
  const emit = typeof onProgress === "function" ? onProgress : () => {};
  emit({
    stage: "downloading",
    percent: 0,
    transferredBytes: 0,
    totalBytes: 0,
    message: version ? `正在下载 SekiLive v${version}…` : "正在下载新版本安装包…",
  });

  const res = await fetchImpl(url, {
    headers: {
      "User-Agent": `SekiLive-Updater/${version || "0.0.0"}`,
      Accept: "application/octet-stream, */*",
    },
    redirect: "follow",
  });
  if (!res.ok) {
    throw new Error(`下载安装包失败（HTTP ${res.status}）`);
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    throw new Error("下载响应缺少可读流");
  }

  const totalBytes = Number.parseInt(res.headers.get("content-length") || "0", 10) || 0;
  let transferredBytes = 0;
  let lastPercent = -1;
  let lastEmitAt = 0;

  const out = fs.createWriteStream(destPath);
  const reader = res.body.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      transferredBytes += chunk.length;
      if (!out.write(chunk)) {
        await new Promise((resolve) => out.once("drain", resolve));
      }
      const now = Date.now();
      const percent = totalBytes > 0 ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100)) : 0;
      if (percent !== lastPercent && (percent === 100 || now - lastEmitAt >= 120)) {
        lastPercent = percent;
        lastEmitAt = now;
        emit({
          stage: "downloading",
          percent,
          transferredBytes,
          totalBytes,
          message: totalBytes > 0 ? `正在下载安装包… ${percent}%` : "正在下载安装包…",
        });
      }
    }
    await new Promise((resolve, reject) => {
      out.end((err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    out.destroy();
    await fsp.rm(destPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }

  emit({
    stage: "downloading",
    percent: 100,
    transferredBytes,
    totalBytes: totalBytes || transferredBytes,
    message: "安装包下载完成",
  });
}

/**
 * 下载并应用应用内免信任覆盖更新：
 * - macOS：fetch 下载 .zip -> ditto -xk 解压 -> xattr -cr + ad-hoc codesign -> detached 脚本等待旧进程退出后原子替换并拉起新版；
 * - Windows：fetch 下载 .exe -> detached 启动安装程序 -> 主进程优雅退出交由安装器覆盖。
 */
async function downloadAndApplyUpdate({
  downloadUrl,
  version,
  currentAppPath,
  pid = process.pid,
  onProgress,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  execFileImpl = execFile,
  spawnImpl = spawn,
} = {}) {
  const emit = typeof onProgress === "function" ? onProgress : () => {};
  const urlStr = typeof downloadUrl === "string" ? downloadUrl.trim() : "";
  if (!/^https?:\/\//i.test(urlStr)) {
    return { ok: false, error: "无效的安装包下载地址" };
  }

  const parsedUrl = new URL(urlStr);
  const rawName = path.basename(parsedUrl.pathname) || (platform === "win32" ? "SekiLive-Setup.exe" : "SekiLive-mac.zip");
  const lowerName = rawName.toLowerCase();

  if (platform === "darwin") {
    if (!currentAppPath || !String(currentAppPath).toLowerCase().endsWith(".app")) {
      return { ok: false, error: "无法定位当前 .app 安装路径，请前往 Release 页面手动下载" };
    }
    if (!lowerName.endsWith(".zip")) {
      return { ok: false, error: "macOS 应用内覆盖更新仅支持 .zip 安装包，请前往 Release 手动下载" };
    }
  } else if (platform === "win32") {
    if (!lowerName.endsWith(".exe")) {
      return { ok: false, error: "Windows 应用内更新仅支持 .exe 安装程序，请前往 Release 手动下载" };
    }
  } else {
    return { ok: false, error: "当前平台暂不支持应用内覆盖更新，请前往 Release 手动下载" };
  }

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "sekilive-update-"));
  const archivePath = path.join(workDir, rawName);

  try {
    await downloadFileWithProgress({
      url: urlStr,
      destPath: archivePath,
      version,
      onProgress: emit,
      fetchImpl,
    });

    if (platform === "darwin") {
      const extractDir = path.join(workDir, "extracted");
      await fsp.mkdir(extractDir, { recursive: true });
      emit({ stage: "extracting", percent: 25, message: "正在解压新版本安装包…" });
      await runExecFile(execFileImpl, "ditto", ["-xk", archivePath, extractDir]);

      const stagedAppPath = findAppBundleInDir(extractDir);
      if (!stagedAppPath) {
        throw new Error("安装包内未找到 SekiLive.app");
      }

      emit({ stage: "installing", percent: 60, message: "正在移除隔离属性并完成本地签名…" });
      await runExecFile(execFileImpl, "xattr", ["-cr", stagedAppPath]);
      await runExecFile(execFileImpl, "codesign", ["--force", "--deep", "--sign", "-", stagedAppPath]);

      const scriptPath = path.join(workDir, "apply-update.sh");
      const scriptContent = buildMacReplaceScript({
        pid,
        stagedAppPath,
        targetAppPath: currentAppPath,
        workDir,
      });
      await fsp.writeFile(scriptPath, scriptContent, { mode: 0o755 });

      emit({ stage: "restarting", percent: 100, message: "即将重启并应用新版本…" });
      const child = spawnImpl("/bin/sh", [scriptPath], {
        detached: true,
        stdio: "ignore",
      });
      if (child && typeof child.unref === "function") child.unref();

      return { ok: true, shouldQuit: true, scriptPath, workDir };
    }

    // Windows: 启动 NSIS 安装程序并退出当前实例，释放可执行文件锁
    emit({ stage: "installing", percent: 85, message: "正在启动安装程序…" });
    const child = spawnImpl(archivePath, [], {
      detached: true,
      stdio: "ignore",
    });
    if (child && typeof child.unref === "function") child.unref();

    emit({ stage: "restarting", percent: 100, message: "安装程序已启动，应用即将退出…" });
    return { ok: true, shouldQuit: true, installerPath: archivePath, workDir };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    emit({ stage: "error", percent: 0, message: errMsg });
    return { ok: false, error: errMsg };
  }
}

module.exports = {
  checkUpdate,
  compareSemver,
  isNewerVersion,
  selectLatestAppRelease,
  pickReleaseAsset,
  resolveMacAppBundlePath,
  buildMacReplaceScript,
  downloadAndApplyUpdate,
};

"use strict";

const https = require("node:https");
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
      if (n.endsWith(".dmg")) score = 100;
      else if (n.endsWith(".zip")) score = 90;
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

module.exports = {
  checkUpdate,
  compareSemver,
  isNewerVersion,
  selectLatestAppRelease,
  pickReleaseAsset,
};

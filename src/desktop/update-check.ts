/**
 * GitHub Releases 版本更新检查模块。
 *
 * 优先从环境变量 `LIVE2D_GITHUB_REPO` 或显式配置读取 `owner/repo`，其次读取 `package.json` 的 repository 字段，
 * 最终回落到内置默认仓库 `rayz2099/live2d-agent`，确保打包后无 `.git` 目录也能正常检查更新；
 * 仅做轻量只读 API 对比，不自动下载或覆盖二进制。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_VERSION } from "../version";

/** 独立打包后无 .git 目录时的默认 GitHub Releases 仓库坐标。 */
export const DEFAULT_GITHUB_REPO = "rayz2099/live2d-agent";

export interface ReleaseAssetInfo {
  name: string;
  url: string;
}

export interface GithubReleaseAssetPayload {
  name?: unknown;
  browser_download_url?: unknown;
}

export interface GithubReleasePayload {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  html_url?: unknown;
  body?: unknown;
  assets?: unknown;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string | null;
  downloadUrl: string | null;
  assetName: string | null;
  notes: string | null;
  checkedAt: string;
  repo: string | null;
  error?: string;
}

const GITHUB_REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_URL_RE = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;

/** 仅接受正式三段语义化版本 tag（如 v0.0.9），避免 env-v1 等环境包 Release 干扰更新判断。 */
const APP_RELEASE_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)$/i;

/** 排除校验和、增量索引与更新元数据等非安装包资产。 */
const IGNORED_ASSET_RE = /\.(?:blockmap|yml|yaml|sha256|sig|asc)$|^sha256sums\.txt$/i;

/** 将 `owner/repo` 或完整 GitHub URL 规范化为 `owner/repo` 标识。 */
export function normalizeGithubRepo(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (GITHUB_REPO_SLUG_RE.test(trimmed)) return trimmed;
  const m = GITHUB_URL_RE.exec(trimmed);
  return m?.[1] ?? null;
}

/** 按优先级解析更新检查使用的 GitHub 仓库标识，未显式配置时默认指向官方主仓库。 */
export function resolveGithubRepo(opts?: {
  configuredRepo?: string;
  pkgPath?: string;
  env?: Record<string, string | undefined>;
}): string {
  const env = opts?.env ?? process.env;
  const fromEnv = normalizeGithubRepo(env.LIVE2D_GITHUB_REPO);
  if (fromEnv) return fromEnv;
  const fromCfg = normalizeGithubRepo(opts?.configuredRepo);
  if (fromCfg) return fromCfg;
  const pkgFile = opts?.pkgPath ?? join(import.meta.dir, "..", "..", "package.json");
  try {
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as {
      repository?: string | { url?: string };
    };
    const rawRepo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    const fromPkg = normalizeGithubRepo(rawRepo);
    if (fromPkg) return fromPkg;
  } catch {
    // 打包态或无 repository 字段时继续使用内置默认仓库
  }
  return DEFAULT_GITHUB_REPO;
}

/** 比较两个语义化版本号（忽略前导 `v` 与构建元数据），`a > b` 返回正数。 */
export function compareSemver(a: string, b: string): number {
  const parse = (ver: string) => {
    const cleaned = ver.trim().replace(/^v/i, "").split("+")[0] ?? "";
    const [core = "", pre = ""] = cleaned.split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, pre };
  };
  const va = parse(a);
  const vb = parse(b);
  if (va.major !== vb.major) return va.major - vb.major;
  if (va.minor !== vb.minor) return va.minor - vb.minor;
  if (va.patch !== vb.patch) return va.patch - vb.patch;
  if (va.pre === vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  return va.pre.localeCompare(vb.pre);
}

/**
 * 从 Releases 列表中筛选出版本号最高的正式 App Release。
 * 避免仓库同源发布的 env-v* 环境包或草稿/预发布版本污染更新检测结果。
 */
export function selectLatestAppRelease(
  releases: unknown,
): { release: GithubReleasePayload; version: string } | null {
  if (!Array.isArray(releases)) return null;
  let best: GithubReleasePayload | null = null;
  let bestVer: string | null = null;
  for (const item of releases) {
    if (!item || typeof item !== "object") continue;
    const rel = item as GithubReleasePayload;
    if (rel.draft || rel.prerelease) continue;
    const rawTag = typeof rel.tag_name === "string" ? rel.tag_name.trim() : "";
    const m = APP_RELEASE_TAG_RE.exec(rawTag);
    if (!m) continue;
    const ver = `${m[1]}.${m[2]}.${m[3]}`;
    if (!bestVer || compareSemver(ver, bestVer) > 0) {
      best = rel;
      bestVer = ver;
    }
  }
  return best && bestVer ? { release: best, version: bestVer } : null;
}

/**
 * 按当前操作系统与 CPU 架构从 Release 资产列表中精准匹配直连安装包。
 * 优先匹配安装器（macOS .dmg/.zip、Windows Setup .exe > .zip、Linux .AppImage/.deb），忽略校验与元数据文件。
 */
export function pickReleaseAsset(
  assets: unknown,
  platform: string = process.platform,
  arch: string = process.arch,
): ReleaseAssetInfo | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const candidates = assets
    .filter((a): a is GithubReleaseAssetPayload => Boolean(a && typeof a === "object"))
    .map((a) => ({
      name: typeof a.name === "string" ? a.name.trim() : "",
      url: typeof a.browser_download_url === "string" ? a.browser_download_url.trim() : "",
    }))
    .filter((a) => a.name && a.url && !IGNORED_ASSET_RE.test(a.name));

  if (candidates.length === 0) return null;

  const archAliases =
    arch === "arm64"
      ? ["arm64", "aarch64"]
      : arch === "x64"
        ? ["x64", "amd64", "x86_64"]
        : [arch.toLowerCase()];

  const hasArch = (lower: string) => archAliases.some((k) => k && lower.includes(k));

  let best: ReleaseAssetInfo | null = null;
  let bestScore = 0;

  for (const item of candidates) {
    const n = item.name.toLowerCase();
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

/** 请求 GitHub Releases API 对比最新正式应用版本，返回前端「关于与更新」面板所需的完整结构。 */
export async function checkDesktopUpdate(opts?: {
  currentVersion?: string;
  repo?: string | null;
  platform?: string;
  arch?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<UpdateCheckResult> {
  const currentVersion = opts?.currentVersion ?? APP_VERSION;
  const checkedAt = new Date().toISOString();
  const repo = opts?.repo !== undefined ? normalizeGithubRepo(opts.repo) : resolveGithubRepo();

  if (!repo) {
    return {
      currentVersion,
      latestVersion: null,
      hasUpdate: false,
      releaseUrl: null,
      downloadUrl: null,
      assetName: null,
      notes: null,
      checkedAt,
      repo: null,
      error: "未配置 GitHub 仓库（可设置 LIVE2D_GITHUB_REPO=owner/repo）",
    };
  }

  const fetchFn = opts?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 8000);
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": `SekiLive/${currentVersion}`,
  };
  if (opts?.token) {
    headers.Authorization = `Bearer ${opts.token}`;
  }

  try {
    const res = await fetchFn(`https://api.github.com/repos/${repo}/releases?per_page=20`, {
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        currentVersion,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: `https://github.com/${repo}/releases`,
        downloadUrl: null,
        assetName: null,
        notes: null,
        checkedAt,
        repo,
        error: `GitHub Releases API 返回 HTTP ${res.status}`,
      };
    }
    const payload = (await res.json()) as unknown;
    const picked = selectLatestAppRelease(payload);
    if (!picked) {
      return {
        currentVersion,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: `https://github.com/${repo}/releases`,
        downloadUrl: null,
        assetName: null,
        notes: null,
        checkedAt,
        repo,
        error: "未找到正式应用版本 Release",
      };
    }
    const { release, version: latestVersion } = picked;
    const releaseUrl =
      typeof release.html_url === "string" && release.html_url.trim()
        ? release.html_url.trim()
        : `https://github.com/${repo}/releases`;
    const asset = pickReleaseAsset(release.assets, opts?.platform, opts?.arch);
    const notes = typeof release.body === "string" ? release.body : null;
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
    return {
      currentVersion,
      latestVersion,
      hasUpdate,
      releaseUrl,
      downloadUrl: asset?.url ?? null,
      assetName: asset?.name ?? null,
      notes,
      checkedAt,
      repo,
    };
  } catch (err) {
    return {
      currentVersion,
      latestVersion: null,
      hasUpdate: false,
      releaseUrl: `https://github.com/${repo}/releases`,
      downloadUrl: null,
      assetName: null,
      notes: null,
      checkedAt,
      repo,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

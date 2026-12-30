import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 单一事实源读取 package.json 的语义化版本号，避免前后端、MCP 与健康检查各自硬编码漂移。 */
function readPackageVersion(): string {
  try {
    const pkgPath = join(import.meta.dir, "..", "package.json");
    const raw = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof raw.version === "string" && raw.version.trim()) {
      return raw.version.trim();
    }
  } catch {
    // 若运行包结构异常则显式抛错，禁止静默伪造版本号。
  }
  throw new Error("package.json 缺少有效的 version 字段");
}

export const APP_VERSION: string = readPackageVersion();

let cachedGitHash: string | null | undefined;

/** 解析当前构建/运行的短 Git 提交哈希；优先读取部署时注入的环境变量，其次查询本地 git。 */
export function resolveAppGitHash(): string | null {
  if (cachedGitHash !== undefined) return cachedGitHash;
  const envHash = process.env.LIVE2D_GIT_HASH?.trim() || process.env.GIT_HASH?.trim();
  if (envHash) {
    cachedGitHash = envHash.slice(0, 12);
    return cachedGitHash;
  }
  try {
    const res = Bun.spawnSync(["git", "rev-parse", "--short=7", "HEAD"], {
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "ignore",
    });
    if (res.exitCode === 0) {
      const hash = new TextDecoder().decode(res.stdout).trim();
      if (hash) {
        cachedGitHash = hash;
        return cachedGitHash;
      }
    }
  } catch {
    // rsync 部署目录不含 .git 且未注入 env 时返回 null。
  }
  cachedGitHash = null;
  return cachedGitHash;
}

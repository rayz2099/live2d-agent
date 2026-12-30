import { mkdir, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_USER_NAME } from "../config";
import type { RecordAsset } from "../library/inspect";
import type { SessionMeta } from "../session/store";

const SESSION_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

export interface MigrationReport {
  activeSessionsMigrated: number;
  trashedSessionsMigrated: number;
  libraryAssetsMigrated: number;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** 为指定会话根目录（活跃或回收站）内缺失 owner 的 session.yaml 补写默认归属人。 */
async function migrateSessionsDir(dir: string, defaultOwner: string): Promise<number> {
  if (!(await exists(dir))) return 0;
  const entries = await readdir(dir);
  let migrated = 0;
  for (const name of entries) {
    if (!SESSION_ID_RE.test(name)) continue;
    const metaPath = join(dir, name, "session.yaml");
    const file = Bun.file(metaPath);
    if (!(await file.exists())) continue;
    const parsed = Bun.YAML.parse(await file.text()) as SessionMeta | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    if (typeof parsed.owner === "string" && parsed.owner.trim().length > 0) continue;
    const updated: SessionMeta = { ...parsed, owner: defaultOwner };
    await Bun.write(metaPath, Bun.YAML.stringify(updated, null, 2));
    migrated += 1;
  }
  return migrated;
}

/** 为资源库 catalog.json 中所有非内置示例且缺失 owner 的记录补写默认归属人。 */
async function migrateLibraryCatalog(catalogPath: string, defaultOwner: string): Promise<number> {
  const file = Bun.file(catalogPath);
  if (!(await file.exists())) return 0;
  const rawText = await file.text();
  if (!rawText.trim()) return 0;
  const catalog = JSON.parse(rawText) as { version?: number; assets?: RecordAsset[] };
  if (!catalog || !Array.isArray(catalog.assets)) return 0;
  let migrated = 0;
  for (const rec of catalog.assets) {
    if (!rec?.asset || rec.asset.example) continue;
    if (typeof rec.asset.owner === "string" && rec.asset.owner.trim().length > 0) continue;
    rec.asset.owner = defaultOwner;
    migrated += 1;
  }
  if (migrated > 0) {
    const tmp = `${catalogPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(catalog, null, 2), "utf8");
    await rename(tmp, catalogPath);
  }
  return migrated;
}

/**
 * 幂等迁移存量单用户数据：
 * 在上线多用户隔离后，显式将历史上无 owner 标记的会话、回收站项目和上传资源归属给默认用户（ray），
 * 从而保持业务查询层严格校验 owner === currentUser，无需任何隐式无 owner fallback。
 */
export async function migrateLegacyOwnership(
  dataDir: string,
  defaultOwner = DEFAULT_USER_NAME,
): Promise<MigrationReport> {
  const sessionsDir = join(dataDir, "sessions");
  const trashDir = join(sessionsDir, ".trash");
  const libraryDir = join(dataDir, "library");
  await mkdir(sessionsDir, { recursive: true });
  const activeSessionsMigrated = await migrateSessionsDir(sessionsDir, defaultOwner);
  const trashedSessionsMigrated = await migrateSessionsDir(trashDir, defaultOwner);
  const libraryAssetsMigrated = await migrateLibraryCatalog(join(libraryDir, "catalog.json"), defaultOwner);
  return {
    activeSessionsMigrated,
    trashedSessionsMigrated,
    libraryAssetsMigrated,
  };
}

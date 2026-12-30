/**
 * 基于数据目录的桌面单实例进程互斥锁。
 *
 * 为何使用原子锁文件 + PID 存活校验：
 * 1. 通过 `O_CREAT | O_EXCL`（`wx`）保证多进程并发启动时只有一个进程能胜出，避免两个后端同时读写同一 `dataDir`；
 * 2. 结合 `process.kill(pid, 0)` 识别异常崩溃遗留的 stale lock 并自动回收，避免用户需要手动删锁文件；
 * 3. 通过唯一 `token` 校验归属，防止进程退出清理时误删其他新实例持有的锁文件。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_INSTANCE_LOCK_FILE = "desktop-instance.lock";

export interface InstanceLockInfo {
  pid: number;
  kind: string;
  startedAt: string;
  token: string;
  host?: string;
  port?: number;
}

export interface AcquireInstanceLockOptions {
  /** 锁文件名，默认 `desktop-instance.lock`，dev 协调器可传入独立文件名。 */
  lockFileName?: string;
  /** 实例类型标识，便于冲突提示与排障区分后端进程和 dev 协调器。 */
  kind?: string;
  host?: string;
  port?: number;
  /** 是否在进程 `exit` 事件自动清理锁文件，默认 true。 */
  autoReleaseOnExit?: boolean;
  /** 允许测试注入自定义的进程存活判定函数。 */
  isProcessAlive?: (pid: number) => boolean;
}

export interface InstanceLockHandle {
  readonly lockPath: string;
  readonly info: InstanceLockInfo;
  /** 实际端口确定后原子更新锁文件中的监听信息，方便外部提示与排障。 */
  update(patch: { host?: string; port?: number }): void;
  /** 幂等释放锁文件并移除进程退出钩子。 */
  release(): void;
}

export type AcquireInstanceLockResult =
  | {
      ok: true;
      handle: InstanceLockHandle;
      /** 若本次加锁前回收了失效锁，记录被清理的旧进程 PID（损坏文件则为 null）。 */
      recoveredStalePid?: number | null;
    }
  | {
      ok: false;
      lockPath: string;
      existing: InstanceLockInfo;
    };

/** 使用信号 0 探测目标 PID 是否仍存活；EPERM 表示进程存在但无权发信号，同样视为存活。 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

/** 读取并解析锁文件内容；文件缺失或结构损坏时返回 null。 */
export function readInstanceLock(lockPath: string): InstanceLockInfo | null {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<InstanceLockInfo> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (!Number.isInteger(parsed.pid) || (parsed.pid as number) <= 0) return null;
    return {
      pid: parsed.pid as number,
      kind: typeof parsed.kind === "string" && parsed.kind ? parsed.kind : "unknown",
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      token: typeof parsed.token === "string" ? parsed.token : "",
      ...(typeof parsed.host === "string" ? { host: parsed.host } : {}),
      ...(typeof parsed.port === "number" ? { port: parsed.port } : {}),
    };
  } catch {
    return null;
  }
}

/** 仅当磁盘锁文件仍属于当前句柄时才执行删除，避免并发边界下误删新实例锁。 */
function removeOwnedLockFile(lockPath: string, expectedPid: number, expectedToken: string): void {
  const current = readInstanceLock(lockPath);
  if (!current) return;
  if (current.pid !== expectedPid || current.token !== expectedToken) return;
  try {
    unlinkSync(lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") throw err;
  }
}

/** 构造带退出自动回收能力的锁句柄。 */
function createLockHandle(
  lockPath: string,
  info: InstanceLockInfo,
  autoReleaseOnExit: boolean,
): InstanceLockHandle {
  let released = false;

  const onExit = () => {
    if (released) return;
    released = true;
    try {
      removeOwnedLockFile(lockPath, info.pid, info.token);
    } catch {
      // 退出钩子内忽略清理异常，避免覆盖原有退出码
    }
  };

  if (autoReleaseOnExit) {
    process.once("exit", onExit);
  }

  return {
    lockPath,
    info,
    update(patch) {
      if (released) return;
      const current = readInstanceLock(lockPath);
      if (!current || current.pid !== info.pid || current.token !== info.token) return;
      if (patch.host !== undefined) info.host = patch.host;
      if (patch.port !== undefined) info.port = patch.port;
      // 使用同目录临时文件 + rename 原子替换，避免读取方看到半截 JSON
      const tmpPath = `${lockPath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(info, null, 2), "utf8");
      renameSync(tmpPath, lockPath);
    },
    release() {
      if (released) return;
      released = true;
      if (autoReleaseOnExit) {
        process.off("exit", onExit);
      }
      removeOwnedLockFile(lockPath, info.pid, info.token);
    },
  };
}

/**
 * 为指定数据目录原子获取单实例进程锁。
 * 若锁已存在且对应 PID 仍存活，立即返回冲突结果；若对应 PID 已死亡，则自动回收旧锁后重试。
 */
export function acquireInstanceLock(
  dataDir: string,
  opts: AcquireInstanceLockOptions = {},
): AcquireInstanceLockResult {
  const lockFile = opts.lockFileName ?? DEFAULT_INSTANCE_LOCK_FILE;
  const lockPath = join(dataDir, lockFile);
  const checkAlive = opts.isProcessAlive ?? isPidAlive;
  const autoRelease = opts.autoReleaseOnExit ?? true;

  mkdirSync(dirname(lockPath), { recursive: true });

  const info: InstanceLockInfo = {
    pid: process.pid,
    kind: opts.kind ?? "desktop-backend",
    startedAt: new Date().toISOString(),
    token: randomUUID(),
    ...(opts.host !== undefined ? { host: opts.host } : {}),
    ...(opts.port !== undefined ? { port: opts.port } : {}),
  };

  let recoveredStalePid: number | null | undefined;
  const maxAttempts = 4;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      // wx = O_CREAT | O_EXCL，由内核保证同一时刻至多一个进程成功创建
      writeFileSync(lockPath, JSON.stringify(info, null, 2), { flag: "wx", encoding: "utf8" });
      const handle = createLockHandle(lockPath, info, autoRelease);
      return {
        ok: true,
        handle,
        ...(recoveredStalePid !== undefined ? { recoveredStalePid } : {}),
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") throw err;
    }

    const existing = readInstanceLock(lockPath);
    if (existing && checkAlive(existing.pid)) {
      return { ok: false, lockPath, existing };
    }

    // 锁文件已失效（原进程已退出或文件损坏），清理后重试原子建锁
    recoveredStalePid = existing ? existing.pid : null;
    try {
      unlinkSync(lockPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") throw err;
    }
  }

  const finalExisting = readInstanceLock(lockPath);
  if (finalExisting) {
    return { ok: false, lockPath, existing: finalExisting };
  }
  throw new Error(`无法获取实例锁：${lockPath}`);
}

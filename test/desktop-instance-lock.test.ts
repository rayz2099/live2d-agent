import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireInstanceLock,
  DEFAULT_INSTANCE_LOCK_FILE,
  isPidAlive,
  readInstanceLock,
} from "../src/desktop/instance-lock";

/** 启动一个立刻退出的短命子进程，以获取真实操作系统下已死亡的 PID。 */
async function obtainDeadPid(): Promise<number> {
  const proc = Bun.spawn([process.execPath, "-e", "process.exit(0)"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  const pid = proc.pid;
  await proc.exited;
  return pid;
}

describe("桌面单实例进程互斥锁（instance-lock）", () => {
  test("正常加锁、更新端口与幂等释放", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2d-lock-basic-"));
    try {
      const res = acquireInstanceLock(dir, {
        kind: "desktop-backend",
        host: "127.0.0.1",
        port: 10800,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      const lockPath = join(dir, DEFAULT_INSTANCE_LOCK_FILE);
      expect(res.handle.lockPath).toBe(lockPath);
      expect(existsSync(lockPath)).toBe(true);

      const diskBefore = readInstanceLock(lockPath);
      expect(diskBefore?.pid).toBe(process.pid);
      expect(diskBefore?.port).toBe(10800);
      expect(diskBefore?.kind).toBe("desktop-backend");

      // 端口顺延后可原子更新锁文件中的真实端口
      res.handle.update({ port: 10805, host: "0.0.0.0" });
      const diskAfter = readInstanceLock(lockPath);
      expect(diskAfter?.port).toBe(10805);
      expect(diskAfter?.host).toBe("0.0.0.0");

      // 释放锁后文件被清理，重复调用 release 保持幂等
      res.handle.release();
      expect(existsSync(lockPath)).toBe(false);
      res.handle.release();

      // 释放后允许重新加锁
      const again = acquireInstanceLock(dir);
      expect(again.ok).toBe(true);
      if (again.ok) again.handle.release();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("已有存活实例持锁时，重复加锁被拒绝且不破坏原锁", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2d-lock-dup-"));
    try {
      const first = acquireInstanceLock(dir, {
        kind: "desktop-backend",
        port: 10801,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      const second = acquireInstanceLock(dir, {
        kind: "desktop-backend",
        port: 10802,
      });
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.existing.pid).toBe(process.pid);
        expect(second.existing.port).toBe(10801);
        expect(second.lockPath).toBe(first.handle.lockPath);
      }

      // 原锁文件完好无损
      const current = readInstanceLock(first.handle.lockPath);
      expect(current?.token).toBe(first.handle.info.token);
      expect(current?.port).toBe(10801);

      first.handle.release();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("死进程遗留的 stale lock 与损坏锁文件会被自动回收", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2d-lock-stale-"));
    try {
      const deadPid = await obtainDeadPid();
      expect(isPidAlive(deadPid)).toBe(false);

      const lockPath = join(dir, DEFAULT_INSTANCE_LOCK_FILE);
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: deadPid,
          kind: "desktop-backend",
          port: 10800,
          startedAt: "2026-01-01T00:00:00.000Z",
          token: "stale-tok",
        }),
        "utf8",
      );

      const recovered = acquireInstanceLock(dir, { port: 10810 });
      expect(recovered.ok).toBe(true);
      if (!recovered.ok) return;
      expect(recovered.recoveredStalePid).toBe(deadPid);
      expect(readInstanceLock(lockPath)?.pid).toBe(process.pid);
      expect(readInstanceLock(lockPath)?.port).toBe(10810);
      recovered.handle.release();

      // 模拟异常断电留下的半截损坏锁文件
      await writeFile(lockPath, "{broken-json", "utf8");
      const fromCorrupt = acquireInstanceLock(dir, { lockFileName: DEFAULT_INSTANCE_LOCK_FILE });
      expect(fromCorrupt.ok).toBe(true);
      if (!fromCorrupt.ok) return;
      expect(fromCorrupt.recoveredStalePid).toBeNull();
      expect(readInstanceLock(lockPath)?.pid).toBe(process.pid);
      fromCorrupt.handle.release();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI --desktop 同 dataDir 单实例互斥端到端验证", () => {
  test("同 dataDir 重复启动第二个 --desktop 后端会被拒绝，首个退出后自动释放锁", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2d-cli-mutex-"));
    const token = "mutex-e2e-token";
    const repoRoot = join(import.meta.dir, "..");
    const entry = join(repoRoot, "src", "main.ts");

    const firstProc = Bun.spawn(
      [
        process.execPath,
        "run",
        entry,
        "--desktop",
        "--port",
        "10930",
        "--data-dir",
        dataDir,
        "--desktop-token",
        token,
      ],
      {
        cwd: dataDir,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    try {
      // 等待首个实例输出 LIVE2D_DESKTOP_READY
      const reader = firstProc.stdout.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let readyPayload: { url: string; port: number } | null = null;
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
            };
            break;
          }
        }
      }
      reader.releaseLock();

      expect(readyPayload).not.toBeNull();
      const lockPath = join(dataDir, DEFAULT_INSTANCE_LOCK_FILE);
      const diskLock = readInstanceLock(lockPath);
      expect(diskLock?.pid).toBe(firstProc.pid);
      expect(diskLock?.port).toBe(readyPayload!.port);

      // 使用相同 dataDir 启动第二个 --desktop 实例：即使端口不同也必须被互斥锁拒绝
      const secondProc = Bun.spawn(
        [
          process.execPath,
          "run",
          entry,
          "--desktop",
          "--port",
          String(readyPayload!.port + 1),
          "--data-dir",
          dataDir,
          "--desktop-token",
          token,
        ],
        {
          cwd: dataDir,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const secondExit = await secondProc.exited;
      const secondStderr = await new Response(secondProc.stderr).text();

      expect(secondExit).not.toBe(0);
      expect(secondStderr).toContain("拒绝重复启动");
      expect(secondStderr).toContain(`pid=${firstProc.pid}`);

      // 优雅关闭首个实例并验证锁文件已自动清理
      const shutRes = await fetch(`${readyPayload!.url}/internal/shutdown`, {
        method: "POST",
        headers: { "X-Desktop-Token": token },
      });
      expect(shutRes.status).toBe(200);
      expect(await firstProc.exited).toBe(0);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      try {
        firstProc.kill();
      } catch {
        // 已退出
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

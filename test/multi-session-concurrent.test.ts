import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDeps, AgentHost } from "../src/agent/host";
import type { AppConfig } from "../src/config";
import { globalDecomposeAccelJobs } from "../src/decompose/accel-jobs";
import { globalDecomposePipelineJobs } from "../src/decompose/dag-pipeline";
import type { Logger } from "../src/log";
import { startServer } from "../src/server";
import { SessionService } from "../src/session/service";
import { SessionStore } from "../src/session/store";

const dirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const silentLog = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLog;
  },
} as unknown as Logger;

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function createSessionService(root: string): { store: SessionStore; sessions: SessionService; cfg: AppConfig } {
  const store = new SessionStore(join(root, "sessions"));
  const cfg = {
    server: { host: "127.0.0.1", port: 0 },
    dataDir: root,
  } as AppConfig;
  const deps: AgentDeps = {
    cfg,
    agentDir: join(root, "agent"),
    log: silentLog,
  };
  const sessions = new SessionService(store, deps, silentLog, root);
  return { store, sessions, cfg };
}

describe("多项目并发运行与运行态汇总", () => {
  test("不同 session 可同时并发执行写任务互不阻塞，且 /api/projects 同时返回 2 个 running 项目", async () => {
    const root = await makeTempDir("multi-run-concurrent-");
    const { store, sessions, cfg } = createSessionService(root);
    const projA = await store.create("momose-stress-test", new Blob(["a"]), "a.psd");
    const projB = await store.create("luofei-banan3", new Blob(["b"]), "b.psd");
    const projIdle = await store.create("idle-proj", new Blob(["c"]), "c.psd");

    const server = startServer({ cfg, sessions, log: silentLog, webDir: root });

    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });
    let enteredA = false;
    let enteredB = false;

    const runA = sessions.runExternalTool(projA.id, "l2d_deformer_ops", true, async () => {
      enteredA = true;
      await gateA;
      return "A-ok";
    });
    const runB = sessions.runExternalTool(projB.id, "decompose_pipeline", true, async () => {
      enteredB = true;
      await gateB;
      return "B-ok";
    });

    try {
      // 等待两个不同 session 均进入执行体（证明跨项目写锁互不阻塞）
      await Bun.sleep(20);
      expect(enteredA).toBe(true);
      expect(enteredB).toBe(true);
      expect(sessions.getRunState(projA.id).busy).toBe(true);
      expect(sessions.getRunState(projB.id).busy).toBe(true);
      expect(sessions.getRunState(projIdle.id).busy).toBe(false);

      const res = await fetch(`http://127.0.0.1:${server.port}/api/projects`);
      expect(res.status).toBe(200);
      const list = (await res.json()) as Array<{
        id: string;
        running?: boolean;
        runPhase?: string;
        runElapsedMs?: number;
      }>;
      const runningIds = list.filter((p) => p.running).map((p) => p.id);
      expect(runningIds).toContain(projA.id);
      expect(runningIds).toContain(projB.id);
      expect(runningIds).not.toContain(projIdle.id);
      expect(runningIds).toHaveLength(2);
    } finally {
      releaseA();
      releaseB();
      await Promise.all([runA, runB]);
      await server.stop(true);
    }
  });

  test("项目存在空闲缓存 AgentHost 时，后台 DAG 拆图/加速任务仍被 getRunState 与 /api/projects 准确识别为并发 running", async () => {
    const root = await makeTempDir("multi-run-decompose-");
    const { store, sessions, cfg } = createSessionService(root);
    const projA = await store.create("momose-stress-test", new Blob(["a"]), "a.psd");
    const projB = await store.create("luofei-banan3", new Blob(["b"]), "b.psd");
    const projC = await store.create("accel-proj", new Blob(["c"]), "c.psd");

    // 模拟项目 A 的 AgentHost 正在运行、项目 B 曾打开过存在空闲缓存 AgentHost
    const hostMap = (sessions as unknown as { live2dEditorHosts: Map<string, AgentHost> }).live2dEditorHosts;
    hostMap.set(projA.id, {
      busy: true,
      getRunState: () => ({ busy: true, phase: "执行 l2d_deformer_ops", startedAt: Date.now() - 8000 }),
      dispose() {},
    } as unknown as AgentHost);
    hostMap.set(projB.id, {
      busy: false,
      getRunState: () => ({ busy: false, phase: "空闲", startedAt: null }),
      dispose() {},
    } as unknown as AgentHost);

    const { job: pipeJob } = globalDecomposePipelineJobs.create({
      sessionId: projB.id,
      tier: "standard",
      backend: "auto",
    });
    globalDecomposePipelineJobs.update(pipeJob.jobId, { status: "running", phase: "p2_p3_head" });

    const { job: accelJob } = globalDecomposeAccelJobs.create({
      sessionId: projC.id,
      acceleratorName: "ming-local",
      engine: "ming-image",
    });
    globalDecomposeAccelJobs.update(accelJob.jobId, { status: "running", phase: "running" });

    const server = startServer({ cfg, sessions, log: silentLog, webDir: root });
    try {
      const stateA = sessions.getRunState(projA.id);
      const stateB = sessions.getRunState(projB.id);
      const stateC = sessions.getRunState(projC.id);
      expect(stateA.busy).toBe(true);
      expect(stateB.busy).toBe(true);
      expect(stateB.phase).toContain("P2 脸部");
      expect(stateC.busy).toBe(true);
      expect(stateC.phase).toContain("ming-image");

      const res = await fetch(`http://127.0.0.1:${server.port}/api/projects`);
      expect(res.status).toBe(200);
      const list = (await res.json()) as Array<{ id: string; running?: boolean; runPhase?: string }>;
      const byId = new Map(list.map((p) => [p.id, p]));
      expect(byId.get(projA.id)?.running).toBe(true);
      expect(byId.get(projB.id)?.running).toBe(true);
      expect(byId.get(projB.id)?.runPhase).toContain("拆图");
      expect(byId.get(projC.id)?.running).toBe(true);
      expect(byId.get(projC.id)?.runPhase).toContain("拆图加速");
    } finally {
      globalDecomposePipelineJobs.cancel(projB.id, pipeJob.jobId);
      globalDecomposeAccelJobs.cancel(projC.id, accelJob.jobId);
      await server.stop(true);
    }
  });

  test("离开项目 A 断开 WS 不中断其后台任务，且同时打开项目 B 不驱逐项目 A", async () => {
    const root = await makeTempDir("multi-run-ws-");
    const { store, sessions, cfg } = createSessionService(root);
    const projA = await store.create("momose-stress-test", new Blob(["a"]), "a.psd");
    const projB = await store.create("luofei-banan3", new Blob(["b"]), "b.psd");

    const server = startServer({ cfg, sessions, log: silentLog, webDir: root });
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const runA = sessions.runExternalTool(projA.id, "decompose_auto", true, async () => {
      await gateA;
      return "done";
    });

    try {
      // 模拟用户先打开项目 A，随后离开页面关闭 WS 再打开项目 B
      const wsA = new WebSocket(`ws://127.0.0.1:${server.port}/ws/sessions/${projA.id}`);
      await new Promise<void>((resolve, reject) => {
        wsA.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as { type?: string };
          if (msg.type === "hello") resolve();
        };
        wsA.onerror = () => reject(new Error("wsA failed"));
      });
      wsA.close();
      await Bun.sleep(30);

      // 打开项目 B
      const wsB = new WebSocket(`ws://127.0.0.1:${server.port}/ws/sessions/${projB.id}`);
      await new Promise<void>((resolve, reject) => {
        wsB.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as { type?: string };
          if (msg.type === "hello") resolve();
        };
        wsB.onerror = () => reject(new Error("wsB failed"));
      });
      wsB.close();

      // 项目 A 仍应稳定处于后台运行态，不被 WS 断开或切到项目 B 误杀
      expect(sessions.getRunState(projA.id).busy).toBe(true);
      expect(sessions.isActive(projA.id)).toBe(true);
      expect(sessions.isActive(projB.id)).toBe(true);
    } finally {
      releaseA();
      await runA;
      await server.stop(true);
    }
  });
});

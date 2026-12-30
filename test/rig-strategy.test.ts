import { createCanvas } from "@napi-rs/canvas";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../src/config";
import { DecomposeService, decomposeRoutes, rgbaBufferToPng, runArtworkPreflight, type RgbaBuffer } from "../src/decompose";
import type { Logger } from "../src/log";
import {
  RIG_STRATEGIES,
  RIG_STRATEGY_IDS,
  buildStrategyPromptBlock,
  buildUniversalIndustryGuardrailsBlock,
  checkStrategyMotionCompatibility,
  getRigStrategy,
  isRigStrategyId,
  listRigStrategies,
  parseOptionalRigStrategy,
} from "../src/rig-strategy";
import { startServer } from "../src/server";
import { ProjectBusyError, SessionService } from "../src/session/service";
import { Live2dEditorStore } from "../src/live2d-editor/store";
import { SpineEditorStore } from "../src/spine-editor/store";
import { SessionStore } from "../src/session/store";

const SILENT_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
} as unknown as Logger;

function makeSolidPngFile(w: number, h: number, name: string): File {
  const cvs = createCanvas(w, h);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = "#60a5fa";
  ctx.fillRect(Math.floor(w * 0.2), Math.floor(h * 0.2), Math.floor(w * 0.6), Math.floor(h * 0.6));
  return new File([new Uint8Array(cvs.toBuffer("image/png"))], name, { type: "image/png" });
}

/** 构造具有 3/4 非对称轮廓（对称度约 0.40~0.50）的 RGBA 测试立绘，验证策略自适应阈值。 */
function makeAsymmetricThreeQuarterArtwork(size = 800): RgbaBuffer {
  const cvs = createCanvas(size, size);
  const ctx = cvs.getContext("2d");
  ctx.clearRect(0, 0, size, size);

  // 主体偏向左侧（x: 160..390），右侧伸出单臂/尾羽，构造真实 3/4 非对称轮廓（IoU ≈ 0.42）
  ctx.fillStyle = "#3b82f6";
  ctx.fillRect(180, 140, 210, 420);
  // 头身左偏
  ctx.fillStyle = "#93c5fd";
  ctx.fillRect(190, 90, 170, 120);
  // 右侧伸出较窄的远侧臂与尾巴，保持整体 IoU 处于 0.40~0.50 区间
  ctx.fillStyle = "#2563eb";
  ctx.fillRect(390, 270, 75, 75);
  ctx.fillStyle = "#1d4ed8";
  ctx.fillRect(210, 560, 65, 130);
  ctx.fillRect(320, 560, 65, 130);

  const img = ctx.getImageData(0, 0, size, size);
  return { width: size, height: size, data: new Uint8ClampedArray(img.data) };
}

let tmpRoot: string;
let store: SessionStore;

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "rig-strategy-test-"));
  store = new SessionStore(join(tmpRoot, "sessions"));
});

afterEach(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

describe("rig-strategy catalog & helpers", () => {
  test("策略目录完整定义 4 种行业策略并严格拒绝未知 ID/引擎", () => {
    expect(RIG_STRATEGY_IDS).toEqual([
      "front-25d",
      "three-quarter-sd",
      "multi-view-turnaround",
      "hybrid-pose-swap",
    ]);
    expect(isRigStrategyId("front-25d")).toBe(true);
    expect(isRigStrategyId("three-quarter-sd")).toBe(true);
    expect(isRigStrategyId("unknown-mode")).toBe(false);
    expect(isRigStrategyId(null)).toBe(false);

    expect(getRigStrategy("front-25d").preflightSymmetry).toMatchObject({ passMin: 0.72, warnMin: 0.55 });
    expect(getRigStrategy("three-quarter-sd").preflightSymmetry).toMatchObject({ passMin: 0.38, warnMin: 0.25 });
    expect(getRigStrategy("multi-view-turnaround").preflightSymmetry).toMatchObject({ passMin: 0.35, warnMin: 0.2 });
    expect(getRigStrategy("hybrid-pose-swap").preflightSymmetry).toMatchObject({ passMin: 0.45, warnMin: 0.28 });

    expect(() => getRigStrategy("magic-auto")).toThrow("未知建模策略");
    expect(listRigStrategies()).toHaveLength(4);
    expect(listRigStrategies("live2d-editor").map((s) => s.id)).toEqual([...RIG_STRATEGY_IDS]);
    expect(listRigStrategies("spine-editor").map((s) => s.id)).toEqual([...RIG_STRATEGY_IDS]);
    expect(() => listRigStrategies("unity" as never)).toThrow("未知建模引擎");

    expect(parseOptionalRigStrategy(null)).toBeUndefined();
    expect(parseOptionalRigStrategy("   ")).toBeUndefined();
    expect(parseOptionalRigStrategy("three-quarter-sd")).toBe("three-quarter-sd");
    expect(() => parseOptionalRigStrategy("bad-strategy")).toThrow("未知建模策略");
    expect(() => parseOptionalRigStrategy(123)).toThrow("必须是字符串");

    for (const id of RIG_STRATEGY_IDS) {
      const spec = RIG_STRATEGIES[id];
      expect(spec.quickStarterPrompt["live2d-editor"].length).toBeGreaterThan(10);
      expect(spec.quickStarterPrompt["spine-editor"].length).toBeGreaterThan(10);
    }
  });

  test("checkStrategyMotionCompatibility 拦截正面策略跑动/行走/转身并避免单词误伤", () => {
    for (const badName of ["run", "walk", "sprint", "fastRun", "奔跑循环", "行走", "跑动", "冲刺", "转身"]) {
      const res = checkStrategyMotionCompatibility("front-25d", badName);
      expect(res.compatible).toBe(false);
      expect(res.warnings.length).toBeGreaterThan(0);
      expect(res.recommendedStrategies).toEqual(["three-quarter-sd", "multi-view-turnaround"]);
    }

    expect(checkStrategyMotionCompatibility("front-25d", "idle").compatible).toBe(true);
    expect(checkStrategyMotionCompatibility("front-25d", "curious").compatible).toBe(true);
    expect(checkStrategyMotionCompatibility("front-25d", "trunk_sway").compatible).toBe(true);
    expect(checkStrategyMotionCompatibility("three-quarter-sd", "run").compatible).toBe(true);
    expect(checkStrategyMotionCompatibility("multi-view-turnaround", "walk").compatible).toBe(true);
  });

  test("行业通用铁律与策略提示词构建", () => {
    const spineGuard = buildUniversalIndustryGuardrailsBlock("spine-editor");
    const l2dGuard = buildUniversalIndustryGuardrailsBlock("live2d-editor");
    expect(spineGuard).toContain("刚性颅骨 + 独立耳层");
    expect(spineGuard).toContain("按材质力学处理形变与拆层");
    expect(l2dGuard).toContain("刚性颅骨 + 独立耳层");

    const promptBlock = buildStrategyPromptBlock("three-quarter-sd", "spine-editor");
    expect(promptBlock).toContain("3/4 微侧通用 · Q 版首选");
    expect(() => buildStrategyPromptBlock("nope" as never, "spine-editor")).toThrow("未知建模策略");
    expect(() => buildStrategyPromptBlock("front-25d", "unreal" as never)).toThrow("未知建模引擎");
  });
});

describe("code-enforced industry guardrails", () => {
  test("runArtworkPreflight 按策略自适应对称度阈值：3/4 非对称构图在正面策略报错、在 three-quarter-sd 放行", () => {
    const threeQuarter = makeAsymmetricThreeQuarterArtwork(800);

    const frontReport = runArtworkPreflight(threeQuarter, { targetEngine: "spine", rigStrategy: "front-25d" });
    expect(frontReport.rigStrategy).toBe("front-25d");
    expect(frontReport.symmetryScore).toBeGreaterThanOrEqual(0.38);
    expect(frontReport.symmetryScore).toBeLessThan(0.55);
    expect(frontReport.checks.find((c) => c.id === "symmetry")?.status).toBe("fail");

    const sdReport = runArtworkPreflight(threeQuarter, { targetEngine: "spine", rigStrategy: "three-quarter-sd" });
    expect(sdReport.rigStrategy).toBe("three-quarter-sd");
    expect(sdReport.checks.find((c) => c.id === "symmetry")?.status).toBe("pass");
    expect(sdReport.recommendations.some((r) => r.includes("3/4 微侧"))).toBe(true);

    expect(() =>
      runArtworkPreflight(threeQuarter, { targetEngine: "spine", rigStrategy: "invalid-id" as never }),
    ).toThrow("未知建模策略");
  });
});

describe("SessionStore persistence & HTTP API", () => {
  test("SessionStore.create 与 setRigStrategy 持久化、覆盖与清除 session.yaml 字段", async () => {
    const created = await store.create("策略持久化", new Blob(["psd"]), "hero.psd", "psd", "front-25d");
    expect(created.rigStrategy).toBe("front-25d");
    expect((await store.get(created.id)).rigStrategy).toBe("front-25d");

    const updated = await store.setRigStrategy(created.id, "hybrid-pose-swap");
    expect(updated.rigStrategy).toBe("hybrid-pose-swap");
    expect((await store.get(created.id)).rigStrategy).toBe("hybrid-pose-swap");

    const cleared = await store.setRigStrategy(created.id, null);
    expect(cleared.rigStrategy).toBeUndefined();
    expect((await store.get(created.id)).rigStrategy).toBeUndefined();

    await expect(store.setRigStrategy(created.id, "nope" as never)).rejects.toThrow("未知建模策略");
    await expect(store.create("坏策略", new Blob(["psd"]), "bad.psd", "psd", "nope" as never)).rejects.toThrow("未知建模策略");
  });

  test("HTTP 路由校验 GET /api/rig-strategies、PATCH rig-strategy（含 400/409）、FormData 建项与 preflight", async () => {
    let fakeBusy = false;
    const fakeHost = {
      get busy() {
        return fakeBusy;
      },
      history: () => [],
      subscribe: () => () => {},
      send() {},
    };

    const sessions = {
      store,
      live2dEditorStore: new Live2dEditorStore(store),
      spineEditorStore: new SpineEditorStore(store),
      create: store.create.bind(store),
      isActive: () => false,
      activateHost: async () => fakeHost,
      async setRigStrategy(id: string, strategy: Parameters<SessionService["setRigStrategy"]>[1]) {
        if (fakeBusy) throw new ProjectBusyError("AI 正在执行修改，请停止后再切换建模策略");
        return store.setRigStrategy(id, strategy);
      },
      async getDecomposeService(id: string) {
        const meta = await store.get(id);
        return new DecomposeService({
          sessionId: id,
          sessionDir: store.paths(id).root,
          engine: meta.engine === "spine-editor" ? "spine-editor" : "live2d",
          getRigStrategy: async () => (await store.get(id)).rigStrategy,
          log: SILENT_LOG,
        });
      },
    } as unknown as SessionService;

    const cfg = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir: tmpRoot,
      provider: { model: "test-model" },
    } as AppConfig;
    const server = startServer({ cfg, sessions, log: SILENT_LOG, webDir: tmpRoot });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // 1. GET /api/rig-strategies
      const allRes = await fetch(`${base}/api/rig-strategies`);
      expect(allRes.status).toBe(200);
      const allJson = (await allRes.json()) as { strategies: Array<{ id: string }> };
      expect(allJson.strategies.map((s) => s.id)).toEqual([...RIG_STRATEGY_IDS]);

      const spineRes = await fetch(`${base}/api/rig-strategies?engine=spine-editor`);
      expect(spineRes.status).toBe(200);
      expect(((await spineRes.json()) as { strategies: unknown[] }).strategies).toHaveLength(4);

      const badEngine = await fetch(`${base}/api/rig-strategies?engine=godot`);
      expect(badEngine.status).toBe(400);

      // 2. POST /api/sessions with valid, empty, and invalid rigStrategy
      const okForm = new FormData();
      okForm.append("name", "L2D-策略项目");
      okForm.append("rigStrategy", "three-quarter-sd");
      okForm.append("psd", makeSolidPngFile(64, 64, "char.png"));
      const createOk = await fetch(`${base}/api/sessions`, { method: "POST", body: okForm });
      expect(createOk.status).toBe(201);
      const createdMeta = (await createOk.json()) as { id: string; rigStrategy?: string };
      expect(createdMeta.rigStrategy).toBe("three-quarter-sd");

      const emptyForm = new FormData();
      emptyForm.append("name", "空策略项目");
      emptyForm.append("rigStrategy", "   ");
      emptyForm.append("psd", makeSolidPngFile(64, 64, "empty.png"));
      const createEmpty = await fetch(`${base}/api/sessions`, { method: "POST", body: emptyForm });
      expect(createEmpty.status).toBe(201);
      expect(((await createEmpty.json()) as { rigStrategy?: string }).rigStrategy).toBeUndefined();

      const badForm = new FormData();
      badForm.append("name", "坏策略");
      badForm.append("rigStrategy", "not-exist");
      badForm.append("psd", makeSolidPngFile(64, 64, "bad.png"));
      const createBad = await fetch(`${base}/api/sessions`, { method: "POST", body: badForm });
      expect(createBad.status).toBe(400);

      // 3. POST /api/sessions with engine=spine-editor and valid / invalid rigStrategy
      const spEditorOk = new FormData();
      spEditorOk.append("name", "SpineEditor策略项目");
      spEditorOk.append("engine", "spine-editor");
      spEditorOk.append("rigStrategy", "multi-view-turnaround");
      spEditorOk.append("files", makeSolidPngFile(64, 64, "body.png"));
      const spEditorRes = await fetch(`${base}/api/sessions`, { method: "POST", body: spEditorOk });
      expect(spEditorRes.status).toBe(201);
      expect(((await spEditorRes.json()) as { rigStrategy?: string }).rigStrategy).toBe("multi-view-turnaround");

      const spEditorBad = new FormData();
      spEditorBad.append("engine", "spine-editor");
      spEditorBad.append("rigStrategy", "bad-strat");
      spEditorBad.append("files", makeSolidPngFile(64, 64, "body.png"));
      expect((await fetch(`${base}/api/sessions`, { method: "POST", body: spEditorBad })).status).toBe(400);

      // 4. PATCH /api/sessions/:id/rig-strategy
      const patchBad = await fetch(`${base}/api/sessions/${createdMeta.id}/rig-strategy`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rigStrategy: "bogus" }),
      });
      expect(patchBad.status).toBe(400);

      fakeBusy = true;
      const patchBusy = await fetch(`${base}/api/sessions/${createdMeta.id}/rig-strategy`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rigStrategy: "front-25d" }),
      });
      expect(patchBusy.status).toBe(409);
      fakeBusy = false;

      const patchOk = await fetch(`${base}/api/sessions/${createdMeta.id}/rig-strategy`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rigStrategy: "hybrid-pose-swap" }),
      });
      expect(patchOk.status).toBe(200);
      expect(((await patchOk.json()) as { rigStrategy?: string }).rigStrategy).toBe("hybrid-pose-swap");

      const patchClear = await fetch(`${base}/api/sessions/${createdMeta.id}/rig-strategy`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rigStrategy: null }),
      });
      expect(patchClear.status).toBe(200);
      expect(((await patchClear.json()) as { rigStrategy?: string }).rigStrategy).toBeUndefined();

      // 5. POST /api/sessions/:id/decompose/preflight (继承会话策略 / 显式覆盖 / 非法 400)
      await fetch(`${base}/api/sessions/${createdMeta.id}/rig-strategy`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rigStrategy: "three-quarter-sd" }),
      });
      const asymPng = rgbaBufferToPng(makeAsymmetricThreeQuarterArtwork(256));
      await Bun.write(join(store.paths(createdMeta.id).root, "decompose", "original.png"), asymPng);

      const pfDefault = await fetch(`${base}/api/sessions/${createdMeta.id}/decompose/preflight`, {
        method: "POST",
      });
      expect(pfDefault.status).toBe(200);
      const pfDefaultJson = (await pfDefault.json()) as { preflight: { rigStrategy?: string } };
      expect(pfDefaultJson.preflight.rigStrategy).toBe("three-quarter-sd");

      const pfBad = await fetch(`${base}/api/sessions/${createdMeta.id}/decompose/preflight`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rigStrategy: "bad-strat" }),
      });
      expect(pfBad.status).toBe(400);

      // 6. WebSocket 中途切换建模策略后，下一次 prompt 仅前置注入一次变更通知
      const receivedPrompts: string[] = [];
      let applied: string | undefined = "three-quarter-sd";
      const wsHost = {
        busy: false,
        history: () => [],
        subscribe: () => () => {},
        consumeStrategySwitchNote(current?: string) {
          if (current === applied) return null;
          applied = current;
          return `[系统策略变更通知] 切换为 ${current ?? "none"}`;
        },
        send(text: string) {
          receivedPrompts.push(text);
        },
      };
      // 复用当前 server 上的 fakeHost 无法直接改写，改为验证独立带 consumeStrategySwitchNote 的 WS 会话
      const wsSessions = {
        store,
        activateHost: async () => wsHost,
      } as unknown as SessionService;
      const wsServer = startServer({ cfg, sessions: wsSessions, log: SILENT_LOG, webDir: tmpRoot });
      try {
        await store.setRigStrategy(createdMeta.id, "hybrid-pose-swap");
        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${wsServer.port}/ws/sessions/${createdMeta.id}?history=none`);
          const timer = setTimeout(() => { ws.close(); reject(new Error("WS 测试超时")); }, 3000);
          let sentCount = 0;
          ws.onmessage = (ev) => {
            const msg = JSON.parse(String(ev.data)) as { type: string };
            if (msg.type === "hello") {
              ws.send(JSON.stringify({ type: "prompt", text: "第一轮指令", images: [] }));
              sentCount = 1;
              setTimeout(() => {
                ws.send(JSON.stringify({ type: "prompt", text: "第二轮指令", images: [] }));
                sentCount = 2;
                setTimeout(() => ws.close(), 50);
              }, 30);
            }
          };
          ws.onerror = () => { clearTimeout(timer); reject(new Error("WS 连接失败")); };
          ws.onclose = () => {
            clearTimeout(timer);
            if (sentCount !== 2) reject(new Error("WS 未发送两轮消息"));
            else resolve();
          };
        });
        expect(receivedPrompts).toHaveLength(2);
        expect(receivedPrompts[0]).toContain("[系统策略变更通知] 切换为 hybrid-pose-swap");
        expect(receivedPrompts[0]).toContain("第一轮指令");
        expect(receivedPrompts[1]).toBe("第二轮指令");
      } finally {
        await wsServer.stop(true);
      }
    } finally {
      await server.stop(true);
    }
  });
});

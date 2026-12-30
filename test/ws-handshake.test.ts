import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server";
import { SessionStore } from "../src/session/store";
import type { SessionService } from "../src/session/service";
import type { AppConfig } from "../src/config";
import type { Logger } from "../src/log";

/** 验证真实WS协议边界；history=none只影响传输，不清除会话历史，也不能丢控制帧。 */
test("显式无历史握手保留hello/status，完整历史仍可读取", async () => {
  const root = await mkdtemp(join(tmpdir(), "spine-ws-"));
  const store = new SessionStore(join(root, "sessions"));
  const meta = await store.create("ws", new Blob(["test"]), "test.psd");
  const previous = [{ role: "user", text: "此前对话保留", images: [] }];
  let historyReads = 0;
  const listeners = new Set<(event: unknown) => void>();
  const host = { busy: false, history() { historyReads++; return previous; },
    subscribe(fn: (event: unknown) => void) { listeners.add(fn); return () => listeners.delete(fn); },
    send() { for (const fn of listeners) { fn({ type: "status", busy: true }); fn({ type: "status", busy: false }); } },
  };
  const sessions = { store, activateHost: async () => host } as unknown as SessionService;
  const cfg = { server: { host: "127.0.0.1", port: 0 }, dataDir: root, provider: { model: "no-model" } } as AppConfig;
  const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
  const server = startServer({ cfg, sessions, log, webDir: root });
  type Event = { type: string; history?: unknown[]; busy?: boolean };
  const connect = (mode: string) => new Promise<Event[]>((done, fail) => {
    const events: Event[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/sessions/${meta.id}?history=${mode}`);
    const timer = setTimeout(() => { ws.close(); fail(new Error("WS协议测试超时")); }, 3000);
    ws.onmessage = e => { const event = JSON.parse(String(e.data)) as Event; events.push(event);
      if (event.type === "hello") ws.send(JSON.stringify({ type: "prompt", text: "test", images: [] }));
      if (event.type === "status" && !event.busy) ws.close();
    };
    ws.onerror = () => { clearTimeout(timer); fail(new Error("WS协议连接失败")); };
    ws.onclose = () => { clearTimeout(timer); done(events); };
  });
  try {
    const none = await connect("none");
    expect(none.map(e => e.type)).toEqual(["activating", "hello", "status", "status"]);
    expect(none.find(e => e.type === "hello")?.history).toEqual([]);
    expect(none.find(e => e.type === "hello")?.busy).toBe(false);
    expect(historyReads).toBe(0);
    const full = await connect("full");
    expect(full.find(e => e.type === "hello")?.history).toEqual(previous);
    expect(historyReads).toBe(1);
    expect(previous[0]!.text).toBe("此前对话保留");
    const bad = await fetch(`http://127.0.0.1:${server.port}/ws/sessions/${meta.id}?history=invalid`);
    expect(bad.status).toBe(400);
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }); }
});

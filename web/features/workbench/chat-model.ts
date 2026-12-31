import type { ClientEvent, HistoryItem, ImageOut } from "../../../src/agent/events";
import type { BusyNotice } from "./project-helpers";
export type Event =
  | ClientEvent
  | { type: "activating" }
  | {
      type: "hello";
      history: HistoryItem[];
      busy: boolean;
      phase?: string;
      startedAt?: number | null;
      serverNow?: number;
      externalBusy?: boolean;
    }
  | { type: "external_busy"; busy: boolean; phase: string; startedAt: number | null }
  | { type: "project_updated"; reason: string; tool?: string; at: number }
  | { type: "fatal"; error: string };
export interface Message {
  id: number; role: "user" | "assistant" | "tool"; text: string; images: ImageOut[];
  kind?: "thinking" | "error" | "note" | "hint"; op?: string; toolId?: string; toolInput?: string; state?: "run" | "ok" | "err"; t0?: number; ms?: number;
}
export interface ChatState {
  messages: Message[];
  connected: boolean;
  busy: boolean;
  externalBusy: boolean;
  stopping: boolean;
  phase: string;
  queue: number;
  t0: number;
  connection: string;
}
const initial = (): ChatState => ({
  messages: [],
  connected: false,
  busy: false,
  externalBusy: false,
  stopping: false,
  phase: "思考中",
  queue: 0,
  t0: 0,
  connection: "连接中…",
});

/**
 * 将服务端下发的任务开始时间戳换算为当前页面单调时钟基准 `t0`，
 * 解决刷新页面后 `performance.now()` 重置导致的“思考中”计时归零问题。
 */
function resolveServerT0(startedAt?: number | null, serverNow?: number): number | undefined {
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return undefined;
  const refNow = typeof serverNow === "number" && Number.isFinite(serverNow) ? serverNow : Date.now();
  const elapsedMs = Math.max(0, refNow - startedAt);
  return performance.now() - elapsedMs;
}

const TOOL_INPUT_MAX = 4000;

/** 序列化工具入参供前端查看与复制；空对象或缺失值返回 undefined 避免冗余区块。 */
function formatToolArgs(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  if (typeof args === "object" && !Array.isArray(args) && Object.keys(args as Record<string, unknown>).length === 0) {
    return undefined;
  }
  const raw = typeof args === "string" ? args : JSON.stringify(args, null, 2);
  if (!raw || raw === "{}") return undefined;
  return raw.length > TOOL_INPUT_MAX ? `${raw.slice(0, TOOL_INPUT_MAX)}…` : raw;
}

function formatTokenCount(n: number): string {
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export interface ChatWsBridge {
  onOpen?: (ws: WebSocket) => void;
  onMessage?: (msg: Record<string, unknown>) => boolean | void;
  onClose?: () => void;
}

/** 连接、消息和执行状态属于当前项目，不从 DOM class 或全局总线反推。 */
export class ChatController {
  private state = initial();
  private listeners = new Set<() => void>();
  private ws: WebSocket | null = null;
  private wsBridge: ChatWsBridge | null = null;
  private canvasContextProvider: (() => unknown) | null = null;
  private onRewind: ((rewoundText: string) => void) | null = null;
  private seq = 0;
  private bubble: number | null = null;
  private thinking: number | null = null;
  private raf = 0;
  private deltas: ClientEvent[] = [];
  private internalBusy = false;
  private extBusy = false;
  getSnapshot = () => this.state;
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  constructor(
    private changed: () => void,
    private onBusy: (busy: boolean, info?: BusyNotice) => void,
    private engine: "live2d-editor" | "spine-editor" = "live2d-editor",
  ) {}
  setWsBridge(bridge: ChatWsBridge | null) {
    this.wsBridge = bridge;
    if (bridge && this.ws?.readyState === WebSocket.OPEN) bridge.onOpen?.(this.ws);
  }
  setCanvasContextProvider(provider: (() => unknown) | null) {
    this.canvasContextProvider = provider;
  }
  setOnRewind(handler: ((rewoundText: string) => void) | null) {
    this.onRewind = handler;
  }
  /** 将历史条目转换为界面消息列表，供 hello 握手与 rewind 广播复用。 */
  private mapHistory(history: readonly HistoryItem[]): Message[] {
    return history.map(h => ({
      id: ++this.seq,
      role: h.role,
      text: h.text,
      images: h.images,
      ...(h.toolInput ? { toolInput: h.toolInput } : {}),
      ...(h.tool ? { op: h.tool.name, state: h.tool.isError ? "err" as const : "ok" as const } : {}),
    }));
  }
  sendRaw(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }
  private update(patch: Partial<ChatState>) { this.state = { ...this.state, ...patch }; this.listeners.forEach(fn => fn()); }
  private add(message: Omit<Message, "id">) {
    const item = { ...message, id: ++this.seq };
    this.update({ messages: [...this.state.messages, item] }); return item.id;
  }
  private append(id: number, delta: string) {
    this.update({ messages: this.state.messages.map(m => m.id === id ? { ...m, text: m.text + delta } : m) });
  }
  /** 合并内置对话与外部 MCP 忙碌态，避免两类任务状态互相覆盖。 */
  private syncBusy(t0Override?: number, nextPhase?: string) {
    const combined = this.internalBusy || this.extBusy;
    const t0 = combined
      ? (t0Override !== undefined ? t0Override : (!this.state.busy ? performance.now() : this.state.t0))
      : this.state.t0;
    const phase = nextPhase !== undefined ? nextPhase : this.state.phase;
    const stopping = this.internalBusy ? this.state.stopping : false;
    this.update({ busy: combined, externalBusy: this.extBusy, t0, phase, stopping });
    const notice: BusyNotice = { external: this.extBusy, phase: combined ? phase : "" };
    this.onBusy(combined, notice);
  }
  private setInternalBusy(value: boolean, t0Override?: number, nextPhase?: string) {
    this.internalBusy = value;
    this.syncBusy(t0Override, nextPhase);
  }
  private phase(phase: string) { if (!this.state.stopping && !this.extBusy) this.update({ phase }); }
  /** 所有迟到事件先验证连接身份；清理时取消流式 RAF，不做隐式重连。 */
  connect(id: string) {
    this.disconnect(); this.state = initial(); this.update({});
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws/sessions/${id}`); this.ws = ws;
    ws.onopen = () => {
      if (this.ws === ws) this.wsBridge?.onOpen?.(ws);
    };
    ws.onmessage = event => {
      if (this.ws !== ws) return;
      const raw = JSON.parse(event.data) as Record<string, unknown>;
      if (this.wsBridge?.onMessage?.(raw) === true) return;
      const msg = raw as unknown as Event;
      if (msg.type === "text" || msg.type === "thinking") {
        this.deltas.push(msg);
        if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.flush(); });
      } else { this.flush(); this.receive(msg); }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.flush();
      this.wsBridge?.onClose?.();
      this.internalBusy = false;
      this.extBusy = false;
      this.syncBusy(undefined, "思考中");
      this.update({ connected: false, connection: "已断开" });
    };
  }
  disconnect() {
    const ws = this.ws; this.ws = null;
    if (ws) { ws.onopen = null; ws.onmessage = null; ws.onclose = null; ws.close(); }
    this.wsBridge?.onClose?.();
    cancelAnimationFrame(this.raf); this.raf = 0; this.deltas = [];
    this.bubble = null; this.thinking = null;
    this.internalBusy = false;
    this.extBusy = false;
    this.update({ connected: false, busy: false, externalBusy: false, stopping: false });
  }
  private flush() {
    cancelAnimationFrame(this.raf); this.raf = 0;
    const events = this.deltas; this.deltas = [];
    for (const event of events) this.receive(event);
  }
  /** 保持后端事件顺序：工具边界和 assistant_end 必须先冲刷之前的文字。 */
  receive(event: Event) {
    switch (event.type) {
      case "activating": this.update({ connection: "连接中…" }); break;
      case "hello": {
        const messages = this.mapHistory(event.history);
        const isExt = Boolean(event.externalBusy || (event.busy && typeof event.phase === "string" && event.phase.startsWith("外部 Agent")));
        const restoredPhase = event.busy && event.phase ? event.phase : "思考中";
        this.extBusy = isExt;
        this.internalBusy = Boolean(event.busy && !isExt);
        this.update({ messages, connected: true, connection: "空闲", phase: restoredPhase });
        if (!messages.length) {
          const hintText = this.engine === "spine-editor"
            ? "骨骼编辑器工程已打开。可在左侧切换拆图/补图或直接编辑骨骼、约束、网格与动画，或在下方描述需求让 AI 协同操作。"
            : "Live2D 交互式编辑器已打开（Cubism 5.3）。可在左侧切「拆图」或直接编辑部件/变形器/参数/关键形，或在下方让 AI 协同建模与 3×3 九宫格自检。";
          this.add({ role: "assistant", kind: "hint", text: hintText, images: [] });
        }
        const t0 = resolveServerT0(event.startedAt, event.serverNow);
        this.syncBusy(t0, restoredPhase);
        break;
      }
      case "external_busy": {
        this.extBusy = event.busy;
        if (event.busy) {
          const t0 = resolveServerT0(event.startedAt);
          this.syncBusy(t0, event.phase);
        } else {
          const idlePhase = this.internalBusy ? this.state.phase : event.phase;
          this.syncBusy(undefined, idlePhase);
        }
        break;
      }
      case "project_updated":
      case "psd_doc_changed":
        // 外部 Agent 或后台拆图修订落盘后静默触发视图刷新，不向对话记录写入冗余气泡。
        this.changed();
        break;
      case "fatal":
        this.add({ role: "assistant", text: `项目启动失败：${event.error}`, kind: "error", images: [] });
        this.internalBusy = false;
        this.extBusy = false;
        this.syncBusy(undefined, "思考中");
        this.update({ connected: false, connection: "已断开" });
        break;
      case "status": {
        const nextPhase = event.busy ? (event.phase || (!this.internalBusy ? "思考中" : this.state.phase)) : "思考中";
        if (event.busy && !this.internalBusy) this.update({ queue: 0 });
        const appliedPhase = this.extBusy ? this.state.phase : (event.busy && this.state.stopping ? this.state.phase : nextPhase);
        const t0 = event.busy ? resolveServerT0(event.startedAt) : undefined;
        this.setInternalBusy(event.busy, t0, appliedPhase);
        break;
      }
      case "note":
        this.add({ role: "assistant", kind: "note", text: event.text, images: [] }); break;
      case "session_cleared":
        this.bubble = null;
        this.thinking = null;
        this.update({
          messages: [{ id: ++this.seq, role: "assistant", kind: "note", text: event.note, images: [] }],
          queue: 0,
        });
        break;
      case "history_rewound":
        this.bubble = null;
        this.thinking = null;
        this.update({ messages: this.mapHistory(event.history), queue: 0 });
        this.onRewind?.(event.rewoundText);
        break;
      case "queue": this.update({ queue: event.steering.length + event.followUp.length }); break;
      case "thinking":
        this.phase("思考中");
        if (this.thinking === null) this.thinking = this.add({ role: "assistant", kind: "thinking", text: "", images: [] });
        this.append(this.thinking, event.delta); break;
      case "text":
        this.thinking = null; this.phase("正在回复");
        if (this.bubble === null) this.bubble = this.add({ role: "assistant", text: "", images: [] });
        this.append(this.bubble, event.delta); break;
      case "tool_start": {
        this.bubble = this.thinking = null; this.phase(`执行 ${event.name}`);
        const toolInput = formatToolArgs(event.args);
        this.add({
          role: "tool",
          text: "",
          images: [],
          toolId: event.id,
          op: event.name,
          ...(toolInput ? { toolInput } : {}),
          state: "run",
          t0: performance.now(),
        });
        break;
      }
      case "tool_end": {
        const old = this.state.messages.find(m => m.toolId === event.id);
        const next: Message = {
          id: old?.id ?? ++this.seq,
          role: "tool",
          toolId: event.id,
          op: old?.op ?? event.name,
          ...(old?.toolInput ? { toolInput: old.toolInput } : {}),
          state: event.isError ? "err" : "ok",
          text: event.summary,
          images: event.images,
          ms: event.ms,
        };
        this.update({ messages: old ? this.state.messages.map(m => m.id === old.id ? next : m) : [...this.state.messages, next] });
        if (!event.isError && !/^(view|workspace|job|read_skill|inpaint_list_history|workbench_run_one|video_analyze|spine_video_analyze|spine_inspect|spine_rig_guide|spine_motion_guide|spine_render_|l2d_get_context|l2d_inspect|l2d_render_|l2d_ghost_preview|editor_get_context|editor_inspect|editor_validate|editor_render_)/.test(next.op!)) this.changed();
        if (!this.state.messages.some(m => m.state === "run")) this.phase("思考中"); break;
      }
      case "assistant_end":
        this.bubble = this.thinking = null;
        if (event.stopReason === "error") this.add({ role: "assistant", text: `出错：${event.error ?? "未知错误"}`, kind: "error", images: [] }); break;
      case "settled":
        if (event.aborted) this.add({ role: "assistant", kind: "note", text: `已停止本轮执行（用时 ${((performance.now() - this.state.t0) / 1000).toFixed(1)} 秒）`, images: [] });
        this.update({ messages: this.state.messages.map(m => m.state === "run" ? { ...m, state: "err", text: "已取消" } : m) });
        this.setInternalBusy(false); break;
      case "compaction_start":
        this.bubble = this.thinking = null;
        this.setInternalBusy(true, undefined, "正在压缩上下文…"); break;
      case "compaction_end": {
        let noteText: string;
        if (event.error) {
          noteText = `上下文压缩未执行：${event.error}`;
        } else if (event.aborted) {
          noteText = "已取消上下文压缩";
        } else if (event.tokensBefore !== undefined && event.tokensAfter !== undefined) {
          noteText = `已压缩上下文：${formatTokenCount(event.tokensBefore)} → ${formatTokenCount(event.tokensAfter)} tokens`;
        } else if (event.tokensBefore !== undefined) {
          noteText = `已压缩上下文（原 ${formatTokenCount(event.tokensBefore)} tokens）`;
        } else {
          noteText = "已完成上下文压缩";
        }
        this.add({ role: "assistant", kind: "note", text: noteText, images: [] });
        if (event.reason === "manual") this.setInternalBusy(false);
        else this.phase("思考中");
        break;
      }
    }
  }
  send(text: string, images: ImageOut[]) {
    if (!this.state.connected || this.extBusy || !this.ws || this.ws.readyState !== WebSocket.OPEN || (!text && !images.length)) return false;
    const canvasContext = this.canvasContextProvider?.();
    const payload: Record<string, unknown> = { type: "prompt", text, images };
    if (canvasContext !== undefined) payload.canvasContext = canvasContext;
    this.ws.send(JSON.stringify(payload));
    this.update({ messages: this.state.messages.filter(m => m.kind !== "hint") });
    this.add({ role: "user", text, images }); this.bubble = null; return true;
  }
  /** 请求服务端将上下文回退到第 userIndex 条（0-based）用户消息之前；运行态直接拒绝发送。 */
  rewind(userIndex: number): boolean {
    if (!this.state.connected || this.state.busy || this.extBusy || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify({ type: "rewind", userIndex }));
    return true;
  }
  abort = () => {
    if (!this.internalBusy || this.state.stopping || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "abort" }));
    this.update({ stopping: true, phase: "等待当前步骤结束" });
  };
}

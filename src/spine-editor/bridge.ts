import {
  SpineEditorError,
  type EditorCanvasContext,
  type EditorLeaseEvent,
  type EditorRpcAbortMessage,
  type EditorRpcImage,
  type EditorRpcInvokeOptions,
  type EditorRpcRequestMessage,
  type EditorRpcResponseMessage,
  type EditorRpcResult,
  type SpineEditorLeaseInfo,
} from "./types";

const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const WS_OPEN_READY_STATE = 1;

/** 与 Bun ServerWebSocket 及测试桩兼容的最小通信接口。 */
export interface BridgeSocket {
  send(data: string): unknown;
  readyState?: number;
}

interface PendingRpc {
  callId: string;
  op: string;
  timer: ReturnType<typeof setTimeout>;
  abortCleanup?: () => void;
  resolve: (value: EditorRpcResult) => void;
  reject: (err: Error) => void;
}

interface ProjectBridgeState {
  activeLeaseId: string | null;
  holderClientId: string | null;
  grantedAt: string | null;
  holderWs: BridgeSocket | null;
  canvasContext: EditorCanvasContext | null;
  attached: Map<BridgeSocket, string>;
  pendingRpcs: Map<string, PendingRpc>;
}

export interface SpineEditorBridgeOptions {
  emitEvent?: (projectId: string, event: EditorLeaseEvent) => void;
  defaultTimeoutMs?: number;
}

function isSocketOpen(ws: BridgeSocket | null | undefined): ws is BridgeSocket {
  if (!ws) return false;
  return ws.readyState === undefined || ws.readyState === WS_OPEN_READY_STATE;
}

function sanitizeCanvasContext(raw: unknown): EditorCanvasContext {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SpineEditorError("canvasContext 必须是 JSON 对象", 400, "INVALID_CANVAS_CONTEXT");
  }
  return { ...(raw as Record<string, unknown>) } as EditorCanvasContext;
}

/**
 * 骨骼编辑器单写租约（tabLease）+ WS-RPC 桥接中心：
 * 1) 每工程至多一个持有写租约的浏览器标签页，防多标签静默互踩；
 * 2) 维护浏览器实时上报的画布上下文（选区/模式/动画/播放头）；
 * 3) 将服务端 pi Agent / MCP 工具调用转发为 WS-RPC 并支持 AbortSignal 中止与断线熔断。
 */
export class SpineEditorBridge {
  private readonly projects = new Map<string, ProjectBridgeState>();
  private readonly socketIndex = new WeakMap<BridgeSocket, { projectId: string; clientId: string }>();
  private readonly emitEvent?: (projectId: string, event: EditorLeaseEvent) => void;
  private readonly defaultTimeoutMs: number;

  constructor(opts: SpineEditorBridgeOptions = {}) {
    this.emitEvent = opts.emitEvent;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  }

  private getOrCreateState(projectId: string): ProjectBridgeState {
    let st = this.projects.get(projectId);
    if (!st) {
      st = {
        activeLeaseId: null,
        holderClientId: null,
        grantedAt: null,
        holderWs: null,
        canvasContext: null,
        attached: new Map(),
        pendingRpcs: new Map(),
      };
      this.projects.set(projectId, st);
    }
    return st;
  }

  private broadcastLease(projectId: string, state: ProjectBridgeState, reason?: string): void {
    const evt: EditorLeaseEvent = {
      type: "editor_lease",
      holderClientId: state.holderClientId,
      leaseId: state.activeLeaseId,
      activeLeaseId: state.activeLeaseId,
      ...(reason ? { reason } : {}),
    };
    if (this.emitEvent) {
      this.emitEvent(projectId, evt);
      return;
    }
    const serialized = JSON.stringify(evt);
    for (const ws of state.attached.keys()) {
      if (isSocketOpen(ws)) {
        try {
          ws.send(serialized);
        } catch {
          // 忽略已失效连接发送异常，由 close 钩子统一清理
        }
      }
    }
  }

  private rejectAllPending(state: ProjectBridgeState, err: SpineEditorError): void {
    for (const [callId, pending] of state.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.abortCleanup?.();
      state.pendingRpcs.delete(callId);
      pending.reject(err);
    }
  }

  private dropStaleLeaseIfDisconnected(projectId: string, state: ProjectBridgeState): void {
    if (state.holderWs && !isSocketOpen(state.holderWs)) {
      state.activeLeaseId = null;
      state.holderClientId = null;
      state.grantedAt = null;
      state.holderWs = null;
      this.rejectAllPending(
        state,
        new SpineEditorError("持租约的浏览器标签页连接已断开，操作已中止", 409, "EDITOR_DISCONNECTED"),
      );
      this.broadcastLease(projectId, state, "disconnected");
    }
  }

  private findAttachedSocketByClient(state: ProjectBridgeState, clientId: string): BridgeSocket | null {
    let found: BridgeSocket | null = null;
    for (const [ws, cid] of state.attached.entries()) {
      if (cid === clientId && isSocketOpen(ws)) {
        found = ws;
      }
    }
    return found;
  }

  /** 返回当前工程的写租约摘要。 */
  getLeaseInfo(projectId: string): SpineEditorLeaseInfo {
    const state = this.projects.get(projectId);
    if (!state) {
      return {
        projectId,
        activeLeaseId: null,
        holderClientId: null,
        grantedAt: null,
      };
    }
    this.dropStaleLeaseIfDisconnected(projectId, state);
    return {
      projectId,
      activeLeaseId: state.activeLeaseId,
      holderClientId: state.holderClientId,
      grantedAt: state.grantedAt,
    };
  }

  /**
   * 处理 WS `editor_attach` 握手：
   * - 无租约、同 clientId 重连或 forceLease=true 时授予/延续租约；
   * - 已被其他标签页持有时保持只读，向当前连接回传现有租约持有人状态。
   */
  handleAttach(
    projectId: string,
    ws: BridgeSocket,
    rawClientId: string,
    forceLease = false,
  ): { granted: boolean; leaseId: string | null; holderClientId: string | null } {
    const clientId = rawClientId.trim();
    if (!clientId) {
      throw new SpineEditorError("editor_attach 缺少非空 clientId", 400, "INVALID_CLIENT_ID");
    }
    const state = this.getOrCreateState(projectId);
    this.dropStaleLeaseIfDisconnected(projectId, state);

    state.attached.set(ws, clientId);
    this.socketIndex.set(ws, { projectId, clientId });

    const canGrant =
      state.activeLeaseId === null || state.holderClientId === clientId || forceLease === true;

    if (!canGrant) {
      const evt: EditorLeaseEvent = {
        type: "editor_lease",
        holderClientId: state.holderClientId,
        leaseId: state.activeLeaseId,
        activeLeaseId: state.activeLeaseId,
        reason: "already_held",
      };
      if (isSocketOpen(ws)) {
        ws.send(JSON.stringify(evt));
      }
      return {
        granted: false,
        leaseId: null,
        holderClientId: state.holderClientId,
      };
    }

    const wasPreempted = state.activeLeaseId !== null && state.holderClientId !== clientId;
    if (wasPreempted) {
      this.rejectAllPending(
        state,
        new SpineEditorError("编辑写租约已被其他标签页强制接管，挂起操作已中止", 409, "LEASE_PREEMPTED"),
      );
    }

    const reuseExisting = state.holderClientId === clientId && state.activeLeaseId !== null;
    if (!reuseExisting) {
      state.activeLeaseId = crypto.randomUUID();
      state.grantedAt = new Date().toISOString();
    }
    state.holderClientId = clientId;
    state.holderWs = ws;

    const reason = wasPreempted ? "taken_over" : reuseExisting ? "reattached" : "attached";
    this.broadcastLease(projectId, state, reason);
    return {
      granted: true,
      leaseId: state.activeLeaseId,
      holderClientId: state.holderClientId,
    };
  }

  /** 处理 HTTP `POST /api/spine-editor/projects/:id/lease` 租约申请或接管。 */
  acquireLease(
    projectId: string,
    rawClientId: string,
    force = false,
  ): { leaseId: string | null; holderClientId: string | null; granted: boolean } {
    const clientId = rawClientId.trim();
    if (!clientId) {
      throw new SpineEditorError("申请租约缺少非空 clientId", 400, "INVALID_CLIENT_ID");
    }
    const state = this.getOrCreateState(projectId);
    this.dropStaleLeaseIfDisconnected(projectId, state);

    const canGrant = state.activeLeaseId === null || state.holderClientId === clientId || force;
    if (!canGrant) {
      return {
        leaseId: null,
        holderClientId: state.holderClientId,
        granted: false,
      };
    }

    const wasPreempted = state.activeLeaseId !== null && state.holderClientId !== clientId;
    if (wasPreempted) {
      this.rejectAllPending(
        state,
        new SpineEditorError("编辑写租约已被新请求接管，挂起操作已中止", 409, "LEASE_PREEMPTED"),
      );
    }

    const reuseExisting = state.holderClientId === clientId && state.activeLeaseId !== null;
    if (!reuseExisting) {
      state.activeLeaseId = crypto.randomUUID();
      state.grantedAt = new Date().toISOString();
    }
    state.holderClientId = clientId;
    const matchedWs = this.findAttachedSocketByClient(state, clientId);
    if (matchedWs) {
      state.holderWs = matchedWs;
    } else if (wasPreempted) {
      state.holderWs = null;
    }

    const reason = wasPreempted ? "taken_over" : reuseExisting ? "renewed" : "granted";
    this.broadcastLease(projectId, state, reason);
    return {
      leaseId: state.activeLeaseId,
      holderClientId: state.holderClientId,
      granted: true,
    };
  }

  /** 校验 PUT /snapshot 提交的写租约，防多标签或陈旧页签覆写最新工程。 */
  validateWriteLease(projectId: string, leaseId: unknown): void {
    if (typeof leaseId !== "string" || !leaseId.trim()) {
      throw new SpineEditorError("保存工程快照需要有效的写租约 leaseId", 409, "LEASE_REQUIRED");
    }
    const state = this.projects.get(projectId);
    if (state) {
      this.dropStaleLeaseIfDisconnected(projectId, state);
    }
    if (!state || !state.activeLeaseId) {
      throw new SpineEditorError("当前没有活跃的编辑写租约，请先连接或重新获取编辑权", 409, "NO_ACTIVE_LEASE");
    }
    if (state.activeLeaseId !== leaseId.trim()) {
      throw new SpineEditorError("写租约已失效或已被其他标签页接管（当前页签处于只读状态）", 409, "LEASE_MISMATCH");
    }
  }

  /** 浏览器断线时清理附着连接，若为持租约页签则自动释放租约并拒绝所有挂起 RPC。 */
  handleDisconnect(ws: BridgeSocket): void {
    const info = this.socketIndex.get(ws);
    if (!info) return;
    this.socketIndex.delete(ws);

    const state = this.projects.get(info.projectId);
    if (!state) return;
    state.attached.delete(ws);

    if (state.holderWs === ws) {
      state.activeLeaseId = null;
      state.holderClientId = null;
      state.grantedAt = null;
      state.holderWs = null;
      this.rejectAllPending(
        state,
        new SpineEditorError("浏览器编辑器标签页已断开连接，挂起 RPC 已全部中止", 409, "EDITOR_DISCONNECTED"),
      );
      this.broadcastLease(info.projectId, state, "disconnected");
    }
  }

  /** 更新当前工程最新画布上下文；若由非持租约的旁观标签页发送则忽略。 */
  setCanvasContext(projectId: string, rawContext: unknown, fromWs?: BridgeSocket): EditorCanvasContext | null {
    const state = this.getOrCreateState(projectId);
    if (fromWs && state.holderWs && state.holderWs !== fromWs) {
      return state.canvasContext;
    }
    const ctx = sanitizeCanvasContext(rawContext);
    ctx.updatedAt = typeof ctx.updatedAt === "string" ? ctx.updatedAt : new Date().toISOString();
    state.canvasContext = ctx;
    return ctx;
  }

  /** 读取当前工程最新画布上下文快照。 */
  getCanvasContext(projectId: string): EditorCanvasContext | null {
    return this.projects.get(projectId)?.canvasContext ?? null;
  }

  /** 处理浏览器回传的 `editor_rpc_res` 帧并唤醒等待中的 invoke Promise。 */
  handleRpcResponse(ws: BridgeSocket, msg: EditorRpcResponseMessage, fallbackProjectId?: string): boolean {
    const idx = this.socketIndex.get(ws);
    const projectId = idx?.projectId ?? fallbackProjectId;
    if (!projectId) return false;
    const state = this.projects.get(projectId);
    if (!state) return false;
    if (state.holderWs && state.holderWs !== ws) {
      return false;
    }
    const pending = state.pendingRpcs.get(msg.callId);
    if (!pending) return false;

    clearTimeout(pending.timer);
    pending.abortCleanup?.();
    state.pendingRpcs.delete(msg.callId);

    if (msg.ok) {
      const images: EditorRpcImage[] = Array.isArray(msg.images)
        ? msg.images.filter(
            (img): img is EditorRpcImage =>
              Boolean(img) && typeof img.data === "string" && img.data.length > 0 && typeof img.mimeType === "string",
          )
        : [];
      pending.resolve({ result: msg.result ?? null, images });
    } else {
      const detail = typeof msg.error === "string" && msg.error.trim() ? msg.error.trim() : `操作 ${pending.op} 执行失败`;
      pending.reject(new SpineEditorError(detail, 400, "EDITOR_RPC_FAILED"));
    }
    return true;
  }

  /**
   * 向持有写租约的浏览器页签发起 WS-RPC 调用并等待响应：
   * - 无活跃浏览器租约时明确报错提示画师打开项目页签；
   * - 收到 AbortSignal 时向浏览器下发 `editor_rpc_abort` 并立即拒绝。
   */
  invoke(
    projectId: string,
    op: string,
    args: Record<string, unknown>,
    opts: EditorRpcInvokeOptions = {},
  ): Promise<EditorRpcResult> {
    const state = this.projects.get(projectId);
    if (state) {
      this.dropStaleLeaseIfDisconnected(projectId, state);
    }
    if (!state || !state.activeLeaseId || !isSocketOpen(state.holderWs)) {
      return Promise.reject(
        new SpineEditorError(
          "当前骨骼编辑器未连接活跃浏览器标签页（无编辑写租约）。请在浏览器工作台打开该项目标签页并获取编辑权后重试。",
          409,
          "NO_ACTIVE_EDITOR_LEASE",
        ),
      );
    }

    if (opts.signal?.aborted) {
      return Promise.reject(new SpineEditorError("操作已取消（AbortSignal）", 499, "ABORTED"));
    }

    const holderWs = state.holderWs;
    const callId = `rpc-${crypto.randomUUID()}`;
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const reqMsg: EditorRpcRequestMessage = {
      type: "editor_rpc_req",
      callId,
      op,
      args,
      ...(opts.label ? { label: opts.label } : {}),
      lock: Boolean(opts.lock),
    };

    return new Promise<EditorRpcResult>((resolve, reject) => {
      const sendAbortToBrowser = () => {
        if (!isSocketOpen(holderWs)) return;
        const abortMsg: EditorRpcAbortMessage = { type: "editor_rpc_abort", callId };
        try {
          holderWs.send(JSON.stringify(abortMsg));
        } catch {
          // 忽略发送中止帧时的断开异常
        }
      };

      const onAbort = () => {
        const entry = state.pendingRpcs.get(callId);
        if (!entry) return;
        clearTimeout(entry.timer);
        entry.abortCleanup?.();
        state.pendingRpcs.delete(callId);
        sendAbortToBrowser();
        reject(new SpineEditorError(`工具调用 ${op} 已中止`, 499, "ABORTED"));
      };

      const timer = setTimeout(() => {
        const entry = state.pendingRpcs.get(callId);
        if (!entry) return;
        entry.abortCleanup?.();
        state.pendingRpcs.delete(callId);
        sendAbortToBrowser();
        reject(new SpineEditorError(`编辑器操作 ${op} 执行超时（>${timeoutMs}ms）`, 504, "EDITOR_RPC_TIMEOUT"));
      }, timeoutMs);

      let abortCleanup: (() => void) | undefined;
      if (opts.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
        abortCleanup = () => opts.signal?.removeEventListener("abort", onAbort);
      }

      state.pendingRpcs.set(callId, {
        callId,
        op,
        timer,
        abortCleanup,
        resolve,
        reject,
      });

      try {
        holderWs.send(JSON.stringify(reqMsg));
      } catch (err) {
        const entry = state.pendingRpcs.get(callId);
        if (entry) {
          clearTimeout(entry.timer);
          entry.abortCleanup?.();
          state.pendingRpcs.delete(callId);
        }
        const detail = err instanceof Error ? err.message : String(err);
        reject(new SpineEditorError(`向浏览器发送 RPC 请求失败: ${detail}`, 409, "EDITOR_SEND_FAILED"));
      }
    });
  }

  /** 清理项目所有挂起 RPC 与租约状态（在会话停用或服务关闭时调用）。 */
  clearProject(projectId: string): void {
    const state = this.projects.get(projectId);
    if (!state) return;
    this.rejectAllPending(
      state,
      new SpineEditorError("会话运行时已关闭，挂起操作已取消", 409, "SESSION_CLOSED"),
    );
    state.activeLeaseId = null;
    state.holderClientId = null;
    state.grantedAt = null;
    state.holderWs = null;
    state.canvasContext = null;
    for (const ws of state.attached.keys()) {
      this.socketIndex.delete(ws);
    }
    state.attached.clear();
    this.projects.delete(projectId);
  }
}

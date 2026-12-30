import {
  Live2dEditorError,
  type L2dCanvasContext,
  type L2dLeaseEvent,
  type L2dLeaseInfo,
  type L2dRpcAbortMessage,
  type L2dRpcImage,
  type L2dRpcInvokeOptions,
  type L2dRpcRequestMessage,
  type L2dRpcResponseMessage,
  type L2dRpcResult,
} from "./types";

const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const WS_OPEN_READY_STATE = 1;

/** 与 Bun ServerWebSocket 及测试桩兼容的最小通信接口。 */
export interface L2dBridgeSocket {
  send(data: string): unknown;
  readyState?: number;
}

interface PendingRpc {
  callId: string;
  op: string;
  timer: ReturnType<typeof setTimeout>;
  abortCleanup?: () => void;
  resolve: (value: L2dRpcResult) => void;
  reject: (err: Error) => void;
}

interface ProjectBridgeState {
  activeLeaseId: string | null;
  holderClientId: string | null;
  grantedAt: string | null;
  holderWs: L2dBridgeSocket | null;
  canvasContext: L2dCanvasContext | null;
  attached: Map<L2dBridgeSocket, string>;
  pendingRpcs: Map<string, PendingRpc>;
}

export interface Live2dEditorBridgeOptions {
  emitEvent?: (projectId: string, event: L2dLeaseEvent) => void;
  defaultTimeoutMs?: number;
}

function isSocketOpen(ws: L2dBridgeSocket | null | undefined): ws is L2dBridgeSocket {
  if (!ws) return false;
  return ws.readyState === undefined || ws.readyState === WS_OPEN_READY_STATE;
}

function sanitizeCanvasContext(raw: unknown): L2dCanvasContext {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Live2dEditorError("canvasContext 必须是 JSON 对象", 400, "INVALID_CANVAS_CONTEXT");
  }
  const cloned = { ...(raw as Record<string, unknown>) } as L2dCanvasContext;
  return cloned;
}

/**
 * Live2D 编辑器单写租约（tabLease）+ WS-RPC 桥接中心：
 * 1) 每工程至多一个持有写租约的浏览器标签页，防止多页签静默互踩工程文件；
 * 2) 维护浏览器实时上报的画布上下文（选区、模式、参数快照与播放头）；
 * 3) 将服务端 pi Agent / MCP 工具调用转发为 WS-RPC 并支持 AbortSignal 中止与断线熔断。
 */
export class Live2dEditorBridge {
  private readonly projects = new Map<string, ProjectBridgeState>();
  private readonly socketIndex = new WeakMap<L2dBridgeSocket, { projectId: string; clientId: string }>();
  private readonly emitEvent?: (projectId: string, event: L2dLeaseEvent) => void;
  private readonly defaultTimeoutMs: number;

  constructor(opts: Live2dEditorBridgeOptions = {}) {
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
    const evt: L2dLeaseEvent = {
      type: "l2d_lease",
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
      if (!isSocketOpen(ws)) continue;
      try {
        ws.send(serialized);
      } catch {
        // 失效连接的清理由 close 回调统一接管
      }
    }
  }

  private rejectAllPending(state: ProjectBridgeState, err: Live2dEditorError): void {
    for (const [callId, pending] of state.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.abortCleanup?.();
      state.pendingRpcs.delete(callId);
      pending.reject(err);
    }
  }

  private dropStaleLeaseIfDisconnected(projectId: string, state: ProjectBridgeState): void {
    if (!state.holderWs || isSocketOpen(state.holderWs)) return;
    state.activeLeaseId = null;
    state.holderClientId = null;
    state.grantedAt = null;
    state.holderWs = null;
    const err = new Live2dEditorError("持租约的浏览器标签页连接已断开，操作已中止", 409, "EDITOR_DISCONNECTED");
    this.rejectAllPending(state, err);
    this.broadcastLease(projectId, state, "disconnected");
  }

  private findAttachedSocketByClient(state: ProjectBridgeState, clientId: string): L2dBridgeSocket | null {
    let found: L2dBridgeSocket | null = null;
    for (const [ws, cid] of state.attached.entries()) {
      if (cid === clientId && isSocketOpen(ws)) {
        found = ws;
      }
    }
    return found;
  }

  /** 返回当前工程的写租约状态摘要。 */
  getLeaseInfo(projectId: string): L2dLeaseInfo {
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

  /** 判断指定 callId 是否为当前工程仍在挂起执行中的 Agent RPC，用于服务端忙态写保护精准放行。 */
  hasPendingRpc(projectId: string, callId: string | null | undefined): boolean {
    if (!callId) return false;
    const trimmed = callId.trim();
    if (!trimmed) return false;
    return Boolean(this.projects.get(projectId)?.pendingRpcs.has(trimmed));
  }

  /**
   * 处理 WS `l2d_attach` 握手：
   * - 无租约、同 clientId 重连或 forceLease=true 时授予/延续写租约；
   * - 已被其他标签页持有时保持只读，向当前连接回传现有持有人信息。
   */
  handleAttach(
    projectId: string,
    ws: L2dBridgeSocket,
    rawClientId: string,
    forceLease = false,
  ): { granted: boolean; leaseId: string | null; holderClientId: string | null } {
    const clientId = rawClientId.trim();
    if (!clientId) {
      throw new Live2dEditorError("l2d_attach 缺少非空 clientId", 400, "INVALID_CLIENT_ID");
    }
    const state = this.getOrCreateState(projectId);
    this.dropStaleLeaseIfDisconnected(projectId, state);

    state.attached.set(ws, clientId);
    this.socketIndex.set(ws, { projectId, clientId });

    const canGrant = state.activeLeaseId === null || state.holderClientId === clientId || forceLease === true;
    if (!canGrant) {
      const evt: L2dLeaseEvent = {
        type: "l2d_lease",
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
      const err = new Live2dEditorError("编辑写租约已被其他标签页强制接管，挂起操作已中止", 409, "LEASE_PREEMPTED");
      this.rejectAllPending(state, err);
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

  /** 处理 HTTP `POST /api/live2d-editor/projects/:id/lease` 写租约申请或接管。 */
  acquireLease(
    projectId: string,
    rawClientId: string,
    force = false,
  ): { leaseId: string | null; holderClientId: string | null; granted: boolean } {
    const clientId = rawClientId.trim();
    if (!clientId) {
      throw new Live2dEditorError("申请租约缺少非空 clientId", 400, "INVALID_CLIENT_ID");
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
      const err = new Live2dEditorError("编辑写租约已被新请求接管，挂起操作已中止", 409, "LEASE_PREEMPTED");
      this.rejectAllPending(state, err);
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

  /** 校验 PUT /snapshot 提交的写租约，阻止陈旧或只读页签覆写最新工程。 */
  validateWriteLease(projectId: string, leaseId: unknown): void {
    if (typeof leaseId !== "string" || !leaseId.trim()) {
      throw new Live2dEditorError("保存工程快照需要有效的写租约 leaseId", 409, "LEASE_REQUIRED");
    }
    const state = this.projects.get(projectId);
    if (state) {
      this.dropStaleLeaseIfDisconnected(projectId, state);
    }
    if (!state || !state.activeLeaseId) {
      throw new Live2dEditorError("当前没有活跃的编辑写租约，请先连接或重新获取编辑权", 409, "NO_ACTIVE_LEASE");
    }
    if (state.activeLeaseId !== leaseId.trim()) {
      throw new Live2dEditorError("写租约已失效或已被其他标签页接管（当前页签处于只读状态）", 409, "LEASE_MISMATCH");
    }
  }

  /** 浏览器断线时清理连接；若为持租约页签则自动释放写租约并中止所有挂起 RPC。 */
  handleDisconnect(ws: L2dBridgeSocket): void {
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
      const err = new Live2dEditorError("浏览器编辑器标签页已断开连接，挂起 RPC 已全部中止", 409, "EDITOR_DISCONNECTED");
      this.rejectAllPending(state, err);
      this.broadcastLease(info.projectId, state, "disconnected");
    }
  }

  /** 更新当前工程最新画布上下文；非持租约旁观标签页发来的上报直接忽略。 */
  setCanvasContext(projectId: string, rawContext: unknown, fromWs?: L2dBridgeSocket): L2dCanvasContext | null {
    const state = this.getOrCreateState(projectId);
    if (fromWs && state.holderWs && state.holderWs !== fromWs) {
      return state.canvasContext;
    }
    const ctx = sanitizeCanvasContext(rawContext);
    ctx.updatedAt = typeof ctx.updatedAt === "string" ? ctx.updatedAt : new Date().toISOString();
    state.canvasContext = ctx;
    return ctx;
  }

  /** 读取当前工程最新画布上下文。 */
  getCanvasContext(projectId: string): L2dCanvasContext | null {
    return this.projects.get(projectId)?.canvasContext ?? null;
  }

  /** 处理浏览器回传的 `l2d_rpc_res` 帧并唤醒等待中的 invoke Promise。 */
  handleRpcResponse(ws: L2dBridgeSocket, msg: L2dRpcResponseMessage, fallbackProjectId?: string): boolean {
    const idx = this.socketIndex.get(ws);
    const projectId = idx?.projectId ?? fallbackProjectId;
    if (!projectId) return false;
    const state = this.projects.get(projectId);
    if (!state) return false;
    if (state.holderWs && state.holderWs !== ws) return false;

    const pending = state.pendingRpcs.get(msg.callId);
    if (!pending) return false;

    clearTimeout(pending.timer);
    pending.abortCleanup?.();
    state.pendingRpcs.delete(msg.callId);

    if (msg.ok) {
      const rawImgs = Array.isArray(msg.images) ? msg.images : [];
      const images: L2dRpcImage[] = rawImgs.filter(
        (img): img is L2dRpcImage =>
          Boolean(img) && typeof img.data === "string" && img.data.length > 0 && typeof img.mimeType === "string",
      );
      pending.resolve({ result: msg.result ?? null, images });
    } else {
      const rawErr = typeof msg.error === "string" ? msg.error.trim() : "";
      const detail = rawErr || `操作 ${pending.op} 执行失败`;
      pending.reject(new Live2dEditorError(detail, 400, "EDITOR_RPC_FAILED"));
    }
    return true;
  }

  /**
   * 向持有写租约的浏览器页签发起 WS-RPC 调用并等待响应：
   * - 无活跃写租约时明确报错提示画师打开项目页签；
   * - 收到 AbortSignal 或超时时向浏览器下发 `l2d_rpc_abort` 并立即拒绝。
   */
  invoke(
    projectId: string,
    op: string,
    args: Record<string, unknown>,
    opts: L2dRpcInvokeOptions = {},
  ): Promise<L2dRpcResult> {
    const state = this.projects.get(projectId);
    if (state) {
      this.dropStaleLeaseIfDisconnected(projectId, state);
    }
    if (!state || !state.activeLeaseId || !isSocketOpen(state.holderWs)) {
      const err = new Live2dEditorError(
        "当前 Live2D 编辑器未连接活跃浏览器标签页（无编辑写租约）。请在浏览器工作台打开该项目标签页并获取编辑权后重试。",
        409,
        "NO_ACTIVE_EDITOR_LEASE",
      );
      return Promise.reject(err);
    }
    if (opts.signal?.aborted) {
      return Promise.reject(new Live2dEditorError("操作已取消（AbortSignal）", 499, "ABORTED"));
    }

    const holderWs = state.holderWs;
    const callId = `l2d-rpc-${crypto.randomUUID()}`;
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const reqMsg: L2dRpcRequestMessage = {
      type: "l2d_rpc_req",
      callId,
      op,
      args,
      ...(opts.label ? { label: opts.label } : {}),
      lock: Boolean(opts.lock),
    };

    return new Promise<L2dRpcResult>((resolve, reject) => {
      const sendAbort = () => {
        if (!isSocketOpen(holderWs)) return;
        const abortMsg: L2dRpcAbortMessage = { type: "l2d_rpc_abort", callId };
        try {
          holderWs.send(JSON.stringify(abortMsg));
        } catch {
          // 连接断开时的发送异常可安全忽略
        }
      };

      const onAbort = () => {
        const entry = state.pendingRpcs.get(callId);
        if (!entry) return;
        clearTimeout(entry.timer);
        entry.abortCleanup?.();
        state.pendingRpcs.delete(callId);
        sendAbort();
        reject(new Live2dEditorError(`工具调用 ${op} 已中止`, 499, "ABORTED"));
      };

      const timer = setTimeout(() => {
        const entry = state.pendingRpcs.get(callId);
        if (!entry) return;
        entry.abortCleanup?.();
        state.pendingRpcs.delete(callId);
        sendAbort();
        reject(new Live2dEditorError(`编辑器操作 ${op} 执行超时（>${timeoutMs}ms）`, 504, "EDITOR_RPC_TIMEOUT"));
      }, timeoutMs);

      let abortCleanup: (() => void) | undefined;
      if (opts.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
        abortCleanup = () => opts.signal?.removeEventListener("abort", onAbort);
      }

      state.pendingRpcs.set(callId, { callId, op, timer, abortCleanup, resolve, reject });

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
        reject(new Live2dEditorError(`向浏览器发送 RPC 请求失败: ${detail}`, 409, "EDITOR_SEND_FAILED"));
      }
    });
  }

  /** 清理项目所有挂起 RPC 与写租约（在会话停用或服务关闭时调用）。 */
  clearProject(projectId: string): void {
    const state = this.projects.get(projectId);
    if (!state) return;
    const err = new Live2dEditorError("会话运行时已关闭，挂起操作已取消", 409, "SESSION_CLOSED");
    this.rejectAllPending(state, err);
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

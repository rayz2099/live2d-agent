import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { compactSkillPromptForHistory } from "./skills";

/** 推给浏览器的事件；只暴露界面需要的最小字段，避免把 pi 内部结构耦合进前端。 */
export type ClientEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool_start"; id: string; name: string; args: unknown }
  | { type: "tool_end"; id: string; name: string; isError: boolean; ms?: number; summary: string; images: ImageOut[] }
  | { type: "assistant_end"; stopReason: string; error?: string }
  | { type: "queue"; steering: readonly string[]; followUp: readonly string[] }
  | { type: "settled"; aborted: boolean }
  | { type: "status"; busy: boolean; phase?: string; startedAt?: number | null }
  | { type: "note"; text: string }
  | { type: "session_cleared"; resetMemory: boolean; memoryUpdated: boolean; note: string }
  | { type: "history_rewound"; history: HistoryItem[]; rewoundText: string; userIndex: number }
  | { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
  | {
      type: "compaction_end";
      reason: "manual" | "threshold" | "overflow";
      tokensBefore?: number;
      tokensAfter?: number;
      aborted: boolean;
      error?: string;
    }
  | { type: "external_busy"; busy: boolean; phase: string; startedAt: number | null }
  | { type: "project_updated"; reason: string; tool?: string; at: number }
  | {
      type: "psd_doc_changed";
      revId: string;
      prevRevId: string | null;
      summary: string;
      canvas: { width: number; height: number };
      changedLyids: number[];
      addedLyids: number[];
      removedLyids: number[];
      layers: Array<{
        lyid: number;
        name: string;
        blobHash: string;
        imageUrl: string;
        left: number;
        top: number;
        width: number;
        height: number;
        opacity: number;
        visible: boolean;
        blendMode: string;
        groupPath: string[];
        orderIndex: number;
      }>;
    }
  | {
      type: "l2d_lease";
      holderClientId: string | null;
      leaseId?: string | null;
      activeLeaseId?: string | null;
      reason?: string;
    }
  | {
      type: "editor_lease";
      holderClientId: string | null;
      leaseId?: string | null;
      activeLeaseId?: string | null;
      reason?: string;
    };

export interface ImageOut {
  mimeType: string;
  data: string;
}

/** 历史回放的消息形态；刷新页面时据此重建对话。 */
export interface HistoryItem {
  role: "user" | "assistant" | "tool";
  text: string;
  images: ImageOut[];
  tool?: { name: string; isError: boolean };
  toolInput?: string;
}

const SUMMARY_MAX = 800;
const TOOL_INPUT_MAX = 4000;
const IMAGE_MAX = 4;
const CANVAS_CTX_PREFIX_RE = /^\[画布上下文\] \{[^\n]*\}\n\n/;

/** 剥离服务端注入的实时画布上下文 JSON 前缀，确保刷新后展示与复制的都是画师原始 Prompt。 */
export function stripCanvasContextPrefix(text: string): string {
  return CANVAS_CTX_PREFIX_RE.test(text) ? text.replace(CANVAS_CTX_PREFIX_RE, "") : text;
}

function formatToolInput(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  if (typeof args === "object" && !Array.isArray(args) && Object.keys(args as Record<string, unknown>).length === 0) {
    return undefined;
  }
  const raw = typeof args === "string" ? args : JSON.stringify(args, null, 2);
  if (!raw || raw === "{}") return undefined;
  return raw.length > TOOL_INPUT_MAX ? `${raw.slice(0, TOOL_INPUT_MAX)}…` : raw;
}

/** MCP 前缀只对模型有意义，界面显示原始操作名更易读。 */
export function displayToolName(name: string): string {
  return name.replace(/^mcp__psd2live__/, "");
}

/**
 * 还原真正的操作名：workspace_call 放在 operation，族工具（view 等）放在 op 且需拼族名，
 * 如 view + render_layer → view_render_layer；前端据此判断是否只读、是否刷新预览。
 */
export function displayOp(name: string, args: unknown): string {
  const base = displayToolName(name);
  const a = args as { operation?: unknown; op?: unknown } | undefined;
  if (typeof a?.operation === "string") return a.operation;
  if (typeof a?.op === "string") return `${base}_${a.op}`;
  return base;
}

type Part = { type: string; text?: string; data?: string; mimeType?: string };

function parts(content: unknown): Part[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as Part[]) : [];
}

function textOf(content: unknown): string {
  return parts(content)
    .filter((p) => p.type === "text" && p.text)
    .map((p) => p.text)
    .join("\n");
}

function imagesOf(content: unknown): ImageOut[] {
  return parts(content)
    .filter((p) => p.type === "image" && p.data && p.mimeType)
    .slice(0, IMAGE_MAX)
    .map((p) => ({ mimeType: p.mimeType!, data: p.data! }));
}

function truncate(s: string): string {
  return s.length > SUMMARY_MAX ? `${s.slice(0, SUMMARY_MAX)}…` : s;
}

/** 把 pi 事件映射为界面事件；不关心的事件返回 null。 */
export function toClientEvent(e: AgentSessionEvent): ClientEvent | null {
  switch (e.type) {
    case "message_update": {
      const a = e.assistantMessageEvent;
      if (a.type === "text_delta") return { type: "text", delta: a.delta };
      if (a.type === "thinking_delta") return { type: "thinking", delta: a.delta };
      return null;
    }
    case "tool_execution_start":
      return { type: "tool_start", id: e.toolCallId, name: displayOp(e.toolName, e.args), args: e.args };
    case "tool_execution_end": {
      const content = (e.result as { content?: unknown } | undefined)?.content;
      return {
        type: "tool_end",
        id: e.toolCallId,
        name: displayToolName(e.toolName),
        isError: e.isError,
        ms: e.durationMs,
        summary: truncate(textOf(content)),
        images: imagesOf(content),
      };
    }
    case "message_end": {
      const m = e.message as { role?: string; stopReason?: string; errorMessage?: string };
      if (m.role !== "assistant") return null;
      return { type: "assistant_end", stopReason: m.stopReason ?? "unknown", error: m.errorMessage };
    }
    case "queue_update":
      return { type: "queue", steering: e.steering, followUp: e.followUp };
    case "agent_settled":
      return { type: "settled", aborted: e.aborted };
    case "compaction_start":
      return { type: "compaction_start", reason: e.reason };
    case "compaction_end":
      return {
        type: "compaction_end",
        reason: e.reason,
        tokensBefore: e.result?.tokensBefore,
        tokensAfter: e.result?.estimatedTokensAfter,
        aborted: e.aborted,
        ...(e.errorMessage ? { error: e.errorMessage } : {}),
      };
    default:
      return null;
  }
}

/** 把 pi 会话消息转为界面历史；工具调用保留入参与结果摘要、图片，并清理内部上下文前缀。 */
export function toHistory(messages: readonly unknown[]): HistoryItem[] {
  const out: HistoryItem[] = [];
  const ops = new Map<string, string>();
  const toolInputs = new Map<string, string>();
  for (const raw of messages) {
    const m = raw as { role?: string; content?: unknown; toolName?: string; toolCallId?: string; isError?: boolean };
    if (m.role === "assistant") {
      for (const p of parts(m.content) as (Part & { id?: string; name?: string; arguments?: unknown })[]) {
        if (p.type === "toolCall" && p.id && p.name) {
          ops.set(p.id, displayOp(p.name, p.arguments));
          const formatted = formatToolInput(p.arguments);
          if (formatted) toolInputs.set(p.id, formatted);
        }
      }
    }
    if (m.role === "user" || m.role === "assistant") {
      const rawText = textOf(m.content);
      const text = m.role === "user" ? compactSkillPromptForHistory(stripCanvasContextPrefix(rawText)) : rawText;
      const images = imagesOf(m.content);
      if (text || images.length) out.push({ role: m.role, text, images });
    } else if (m.role === "toolResult") {
      const callId = m.toolCallId ?? "";
      const toolInput = toolInputs.get(callId);
      out.push({
        role: "tool",
        text: truncate(textOf(m.content)),
        images: imagesOf(m.content),
        tool: { name: ops.get(callId) ?? displayToolName(m.toolName ?? ""), isError: Boolean(m.isError) },
        ...(toolInput ? { toolInput } : {}),
      });
    }
  }
  return out;
}

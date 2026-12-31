import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";
import { mkdir, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { type HistoryItem, stripCanvasContextPrefix, toHistory } from "./events";
import { compactSkillPromptForHistory } from "./skills";

/** 对话上下文回退失败异常，携带明确的 HTTP 状态码供路由层透传。 */
export class RewindError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export interface RewindResult {
  history: HistoryItem[];
  rewoundText: string;
  userIndex: number;
  removedCount: number;
}

type MsgPart = { type?: string; text?: string; data?: string; mimeType?: string };

function extractParts(content: unknown): MsgPart[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as MsgPart[]) : [];
}

function extractUserDisplayText(content: unknown): string {
  const raw = extractParts(content)
    .filter((p) => p.type === "text" && typeof p.text === "string" && p.text.length > 0)
    .map((p) => p.text!)
    .join("\n");
  return compactSkillPromptForHistory(stripCanvasContextPrefix(raw));
}

function hasImages(content: unknown): boolean {
  return extractParts(content).some((p) => p.type === "image" && Boolean(p.data) && Boolean(p.mimeType));
}

/**
 * 确保新落盘的会话文件 mtime 严格晚于同目录其他历史归档，
 * 避免同一毫秒内完成回退时 SessionManager.continueRecent 误选旧 jsonl 导致被撤销消息复活。
 */
async function bumpFileMtimeNewest(sessionDir: string, targetFile: string): Promise<void> {
  const resolvedTarget = resolve(targetFile);
  let maxOtherMs = 0;
  try {
    const names = await readdir(sessionDir);
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const full = resolve(join(sessionDir, name));
      if (full === resolvedTarget) continue;
      const st = await stat(full).catch(() => null);
      if (st && st.mtimeMs > maxOtherMs) maxOtherMs = st.mtimeMs;
    }
  } catch {
    return;
  }
  const nowMs = Date.now();
  const nextMs = Math.max(nowMs, Math.ceil(maxOtherMs) + 20);
  const ts = new Date(nextMs);
  await utimes(resolvedTarget, ts, ts).catch(() => undefined);
}

/**
 * 将 pi-coding-agent 的内存上下文与磁盘 jsonl 持久化精确回退到第 userMessageIndex 条用户消息之前：
 * - 彻底移除目标用户消息及其之后全部 assistant / tool_call / tool_result；
 * - 即使回退到第 0 条（空对话），也显式落盘新的空 session 头并删除原文件，防止刷新或重启复活旧上下文。
 */
export async function rewindSessionToUserMessage(
  session: AgentSession,
  userMessageIndex: number,
): Promise<RewindResult> {
  if (!Number.isInteger(userMessageIndex) || userMessageIndex < 0) {
    throw new RewindError("无效的用户消息索引", 400);
  }

  const sm = session.sessionManager;
  const contextEntries = sm.buildContextEntries();
  const visibleUsers: Array<{ entry: SessionEntry; displayText: string }> = [];
  for (const entry of contextEntries) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const displayText = extractUserDisplayText(entry.message.content);
    if (displayText || hasImages(entry.message.content)) {
      visibleUsers.push({ entry, displayText });
    }
  }

  if (userMessageIndex >= visibleUsers.length) {
    throw new RewindError(`未找到第 ${userMessageIndex + 1} 条用户消息`, 400);
  }

  const target = visibleUsers[userMessageIndex]!;
  const beforeCount = toHistory(session.messages).length;
  const prevFile = sm.getSessionFile();
  const branch = sm.getBranch();
  const targetPos = branch.findIndex((e) => e.id === target.entry.id);
  if (targetPos < 0) {
    throw new RewindError("目标消息不在当前活跃分支上，无法回退", 409);
  }

  const keptEntries = branch.slice(0, targetPos);
  const parentId = targetPos > 0 ? branch[targetPos - 1]!.id : null;
  const hasKeptConversation = keptEntries.some(
    (e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"),
  );

  if (parentId !== null && hasKeptConversation) {
    const nextFile = sm.createBranchedSession(parentId);
    if (sm.isPersisted() && nextFile) {
      if (prevFile && resolve(prevFile) !== resolve(nextFile)) {
        await rm(prevFile, { force: true }).catch(() => undefined);
      }
      await bumpFileMtimeNewest(sm.getSessionDir(), nextFile);
    }
  } else {
    const nextFile = sm.newSession();
    if (sm.isPersisted() && nextFile) {
      const header = sm.getHeader();
      if (header) {
        await mkdir(dirname(nextFile), { recursive: true });
        await writeFile(nextFile, `${JSON.stringify(header)}\n`, "utf8");
        sm.setSessionFile(nextFile);
      }
      if (prevFile && resolve(prevFile) !== resolve(nextFile)) {
        await rm(prevFile, { force: true }).catch(() => undefined);
      }
      await bumpFileMtimeNewest(sm.getSessionDir(), nextFile);
    }
  }

  session.clearQueue();
  session.refreshContext();
  const history = toHistory(session.messages);

  return {
    history,
    rewoundText: target.displayText,
    userIndex: userMessageIndex,
    removedCount: Math.max(0, beforeCount - history.length),
  };
}

/** 处理 REST POST /api/projects/:id/rewind 请求的独立路由工厂，控制 server.ts 体积。 */
export function createRewindRouteHandler(
  rewind: (sessionId: string, userIndex: number) => Promise<RewindResult>,
) {
  return async (req: Bun.BunRequest) => {
    const sessionId = req.params.id!;
    let body: { userIndex?: unknown };
    try {
      body = (await req.json()) as { userIndex?: unknown };
    } catch {
      throw new RewindError("请求体必须是合法 JSON", 400);
    }
    if (typeof body?.userIndex !== "number" || !Number.isInteger(body.userIndex) || body.userIndex < 0) {
      throw new RewindError("userIndex 必须是非负整数", 400);
    }
    const result = await rewind(sessionId, body.userIndex);
    return Response.json({ ok: true, ...result });
  };
}

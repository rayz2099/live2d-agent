import type { Api, Model } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { Type } from "typebox";
import type { Logger } from "../log";
import { compactSkillPromptForHistory } from "./skills";

/** 单项目长期记忆最大字符数，防止膨胀为第二个长上下文拖累推理与缓存。 */
export const MAX_PROJECT_MEMORY_CHARS = 6000;
const MAX_TRANSCRIPT_CHARS = 24_000;
const CLEAR_CMD_RE = /^\/clear$/i;
const RESET_CMD_RE = /^\/reset$/i;
const MEMORY_CMD_RE = /^\/memory$/i;

/** 识别聊天区输入的 `/clear` 指令（清空当前上下文但保留项目记忆）。 */
export function parseClearSlashCommand(text: string): boolean {
  return CLEAR_CMD_RE.test(text.trim());
}

/** 识别聊天区输入的 `/reset` 指令（清空当前上下文并重置项目记忆）。 */
export function parseResetSlashCommand(text: string): boolean {
  return RESET_CMD_RE.test(text.trim());
}

/** 识别聊天区输入的 `/memory` 指令（查看当前项目记忆内容）。 */
export function parseMemorySlashCommand(text: string): boolean {
  return MEMORY_CMD_RE.test(text.trim());
}

/**
 * 项目级长期记忆仓储（`data/sessions/<id>/memory.md`）。
 * 采用原子写盘防止并发/中断产生半截文件，并限制总长度以维持高信噪比。
 */
export class ProjectMemoryStore {
  constructor(readonly filePath: string) {}

  async read(): Promise<string> {
    const file = Bun.file(this.filePath);
    if (!(await file.exists())) return "";
    return (await file.text()).trim();
  }

  async write(rawContent: string): Promise<string> {
    const normalized = rawContent.trim();
    if (!normalized) {
      await this.clear();
      return "";
    }
    const clipped =
      normalized.length > MAX_PROJECT_MEMORY_CHARS
        ? `${normalized.slice(0, MAX_PROJECT_MEMORY_CHARS).trimEnd()}\n`
        : `${normalized}\n`;
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${crypto.randomUUID().slice(0, 8)}`;
    try {
      await Bun.write(tmpPath, clipped);
      await rename(tmpPath, this.filePath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
    return clipped.trim();
  }

  async clear(): Promise<void> {
    await rm(this.filePath, { force: true });
  }
}

/**
 * 构造系统提示中的项目记忆区块：
 * 1) 约定自动学习纪律，促使 Agent 在画师纠偏、敲定目标或踩坑时主动沉淀；
 * 2) 注入当前项目记忆，防止 `/clear` 清空上下文后后续建模发生目标漂移。
 */
export function buildMemoryPromptBlock(engine: "live2d" | "spine" | "spine-editor", currentMemory: string): string {
  const engineLabel = engine === "spine" || engine === "spine-editor" ? "Spine 4.2" : "Live2D";
  const lines = [
    "## 项目长期记忆与自动学习（Project Memory）",
    `本项目拥有独立持久化的长期记忆，在画师执行 \`/clear\` 清空上下文后仍会保留，用于防止 ${engineLabel} 建模过程发生目标漂移。`,
    "### 自动学习纪律（Auto-Learn）",
    "遇到以下 4 类高信噪比信息时，请**主动且静默地**调用 `project_memory_save` 工具将精炼结论合并写入项目记忆（无需询问画师是否需要记录）：",
    "1. **核心目标与风格锚点**：角色设定、画师明确要求的动作/表情/物理风格、对齐后的建模方向。",
    "2. **已确认的决策与约束**：已敲定的拆层/绑定/动作方案、关键命名或层级约束。",
    "3. **画师纠偏与避坑记录**：画师明确否定过的做法、当前 PSD/工程特有的结构坑与修法。",
    "4. **关键素材与参考索引**：后续仍需复用的参考图 `image_id`、参考视频 `video_id` 或关键修订说明。",
    "禁止写入临时中间坐标、已解决的一次性报错或大段结构 JSON；每次保存请输出合并整理后的完整精炼 Markdown（总字数控制在 2000 字以内）。",
  ];

  const trimmed = currentMemory.trim();
  if (trimmed) {
    lines.push(
      "",
      "### 当前项目记忆（最高优先级目标锚点）",
      "<project_memory>",
      trimmed,
      "</project_memory>",
      "请严格遵守上述项目记忆中的既定目标、风格锚点与避坑约束，除非画师在本轮明确推翻或要求变更。",
    );
  } else {
    lines.push("", "当前项目尚未沉淀记忆；一旦与画师对齐核心目标或收到关键纠偏，请及时调用 `project_memory_save` 记录。");
  }
  return lines.join("\n");
}

interface MessagePart {
  type?: string;
  text?: string;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return (content as MessagePart[])
    .filter((p) => p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0)
    .map((p) => p.text!.trim())
    .join("\n");
}

/**
 * 将当前会话消息压缩为纯文本对话摘录，剔除图片 base64 与超长工具输出，
 * 供 `/clear` 前的轻量记忆提炼模型快速提取尚未落盘的关键目标与纠偏。
 */
export function formatMessagesForMemoryExtraction(messages: readonly unknown[]): string {
  const chunks: string[] = [];
  for (const raw of messages) {
    const m = raw as { role?: string; content?: unknown; toolName?: string; isError?: boolean };
    if (m.role === "user") {
      const text = compactSkillPromptForHistory(extractTextFromContent(m.content));
      if (text) chunks.push(`[画师]\n${text}`);
    } else if (m.role === "assistant") {
      const text = extractTextFromContent(m.content);
      if (text) chunks.push(`[助手]\n${text}`);
    } else if (m.role === "toolResult" && m.isError) {
      const text = extractTextFromContent(m.content);
      if (text) {
        const clipped = text.length > 300 ? `${text.slice(0, 300)}…` : text;
        chunks.push(`[工具报错:${m.toolName ?? "unknown"}]\n${clipped}`);
      }
    }
  }
  const joined = chunks.join("\n\n");
  if (joined.length <= MAX_TRANSCRIPT_CHARS) return joined;
  // 同时保留开头（初始目标对齐）与末尾（最新纠偏与进展），避免丢掉最初确立的目标。
  const headLen = Math.floor(MAX_TRANSCRIPT_CHARS * 0.45);
  const tailLen = MAX_TRANSCRIPT_CHARS - headLen - 64;
  return `${joined.slice(0, headLen)}\n\n…（中间过长对话已省略）…\n\n${joined.slice(-tailLen)}`;
}

export interface MemoryExtractionDeps {
  engine: "live2d" | "spine" | "spine-editor";
  model: Model<Api>;
  apiKey: string;
  headers: Record<string, string>;
  log: Logger;
  sessionId: string;
}

export interface MemoryExtractionResult {
  updated: boolean;
  content: string;
}

/**
 * 在 `/clear` 清空上下文前执行一次轻量记忆提炼，把尚未落盘的目标、约束与画师纠偏
 * 合并进已有项目记忆，确保清空脏上下文后不丢最初确立的目标。
 */
export async function extractMemoryBeforeClear(
  deps: MemoryExtractionDeps,
  existingMemory: string,
  messages: readonly unknown[],
): Promise<MemoryExtractionResult> {
  const transcript = formatMessagesForMemoryExtraction(messages);
  if (!transcript.trim()) {
    return { updated: false, content: existingMemory };
  }

  const engineLabel =
    deps.engine === "spine"
      ? "Spine 4.2 骨骼动画"
      : deps.engine === "spine-editor"
        ? "Spine 4.2 骨骼编辑器"
        : "Live2D Cubism 建模";
  const systemPrompt = [
    `你是「${engineLabel}」项目的长期记忆提炼器。`,
    "任务：阅读当前项目已有记忆与即将被 /clear 清空的对话记录，把对话中**尚未写入记忆**的高价值长期知识合并进已有记忆，输出更新后的完整中文 Markdown。",
    "必须按以下 4 节组织（无内容的节可省略）：",
    "- `## 核心目标与风格锚点`",
    "- `## 已确认的决策与约束`",
    "- `## 画师纠偏与避坑记录`",
    "- `## 关键素材与参考索引`",
    "严格规则：",
    "1. 保留已有记忆中仍然有效的条目，绝不丢失最初对齐的核心目标；若新对话推翻了旧决定，以最新决定覆盖。",
    "2. 禁止记录临时坐标、中间调试噪音或冗长工具 JSON，总字数控制在 2000 字以内。",
    "3. 如果本段对话没有任何需要新增或更新的长期信息，请只回复 `NO_CHANGE`（不要附加其他文字）。",
    "4. 否则直接输出最终 Markdown 正文，不要包裹代码块围栏。",
  ].join("\n");

  const userContent = [
    "### 已有项目记忆",
    existingMemory.trim() ? existingMemory.trim() : "（空）",
    "",
    "### 即将清空的对话记录",
    transcript,
  ].join("\n");

  deps.log.info("开始 /clear 前项目记忆提炼", {
    sessionId: deps.sessionId,
    engine: deps.engine,
    transcriptChars: transcript.length,
    existingChars: existingMemory.length,
  });

  const resp = await completeSimple(
    deps.model,
    {
      systemPrompt,
      messages: [{ role: "user", content: userContent, timestamp: Date.now() }],
    },
    {
      apiKey: deps.apiKey,
      headers: deps.headers,
      maxTokens: 2048,
    },
  );

  if (resp.stopReason === "error") {
    throw new Error(resp.errorMessage ?? "项目记忆提炼模型调用失败");
  }

  const text = contentText(resp.content).trim();
  if (!text || text === "NO_CHANGE") {
    return { updated: false, content: existingMemory };
  }
  return { updated: true, content: text };
}

export interface MemoryExtDeps {
  store: ProjectMemoryStore;
  engine: "live2d" | "spine" | "spine-editor";
  onMemorySaved: (note: string, content: string) => void;
}

/**
 * 为双引擎 Agent 装配项目长期记忆能力：
 * - `before_agent_start` 每次推理前读取最新 `memory.md` 注入系统提示；
 * - `project_memory_save` 供 Agent 自动沉淀画师目标、约束与纠偏。
 */
export function createMemoryExtension(deps: MemoryExtDeps): ExtensionFactory {
  const { store, engine, onMemorySaved } = deps;

  const saveTool = defineTool({
    name: "project_memory_save",
    label: "更新项目长期记忆",
    description:
      "将当前项目的核心目标、风格锚点、已确认决策、画师纠偏避坑记录与关键素材索引合并写入持久化项目记忆（跨 /clear 保留）。请传入整理后的完整精炼 Markdown 内容，不要只传增量片段。",
    parameters: Type.Object({
      content: Type.String({
        description:
          "整理后的完整项目记忆 Markdown，建议分节：核心目标与风格锚点、已确认的决策与约束、画师纠偏与避坑记录、关键素材与参考索引。",
      }),
      note: Type.String({
        description: "用 1 句简短中文概括本次记住或更新了什么，用于在聊天区提示画师。",
      }),
    }),
    async execute(_id, params) {
      const saved = await store.write(params.content);
      const summary = params.note.trim() || "已更新项目记忆";
      onMemorySaved(summary, saved);
      return {
        content: [{ type: "text", text: `已保存项目长期记忆（${saved.length} 字）：${summary}` }],
        details: { chars: saved.length, note: summary },
      };
    },
  });

  return (pi) => {
    pi.registerTool(saveTool);
    pi.on("before_agent_start", async (event) => {
      const current = await store.read();
      const block = buildMemoryPromptBlock(engine, current);
      const nextPrompt = event.systemPrompt ? `${event.systemPrompt}\n\n${block}` : block;
      return { systemPrompt: nextPrompt };
    });
  };
}

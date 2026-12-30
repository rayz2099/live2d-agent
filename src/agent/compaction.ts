import type { Api, Model } from "@earendil-works/pi-ai";
import { compact, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { CompactionConfig } from "../config";
import type { Logger } from "../log";

/**
 * 1M 上下文模型的默认压缩甜蜜点：
 * 在 128k 触发自动压缩以避开长上下文 Context Rot 与高 prefill 延迟，
 * 压缩后保留最近 28k 原文（约 3~5 轮完整工具调用），其余轮次连同旧渲染图一并折叠进摘要。
 */
export const DEFAULT_COMPACTION_TRIGGER_TOKENS = 240_000;
export const DEFAULT_COMPACTION_KEEP_RECENT_TOKENS = 48_000;
export const DEFAULT_MAX_KEEP_TOOL_IMAGES = 20;
export const DEFAULT_TOOL_IMAGE_PRUNE_STEP = 12;
const MIN_RESERVE_TOKENS = 16_384;
const COMPACT_CMD_RE = /^\/compact(?:\s+([\s\S]*))?$/i;
const FOLDED_IMAGE_PLACEHOLDER = "[历史预览图已折叠以节省上下文，量化指标已保留；如需重看请重新调用渲染工具]";

/**
 * 分批高水位折叠历史工具图片：保留最近 maxKeepImages 张 toolResult 内联图，
 * 越过上限后按 pruneStep 整批折叠最旧图片，保持 append-only 前缀稳定以保护 KV Prefix Cache；
 * pruneStep 默认 1 以兼容单步滑动窗口语义；绝不触碰 user 上传的参考图，也不改写磁盘 .jsonl。
 */
export function pruneHistoricalToolImages<T extends { role?: string; content?: unknown }>(
  messages: readonly T[],
  maxKeepImages = DEFAULT_MAX_KEEP_TOOL_IMAGES,
  pruneStep = 1,
): T[] {
  const keepLimit = Math.max(0, Math.floor(maxKeepImages));
  let totalToolImages = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role !== "toolResult" || !Array.isArray(msg.content)) continue;
    for (let j = 0; j < msg.content.length; j++) {
      const part = msg.content[j] as { type?: string } | null;
      if (part && part.type === "image") totalToolImages++;
    }
  }
  if (totalToolImages <= keepLimit) return messages as T[];

  const foldCount =
    keepLimit === 0
      ? totalToolImages
      : Math.min(
          totalToolImages,
          Math.ceil((totalToolImages - keepLimit) / Math.max(1, Math.min(keepLimit, Math.floor(pruneStep)))) *
            Math.max(1, Math.min(keepLimit, Math.floor(pruneStep))),
        );

  let folded = 0;
  const out = new Array<T>(messages.length);
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (folded >= foldCount || msg.role !== "toolResult" || !Array.isArray(msg.content)) {
      out[i] = msg;
      continue;
    }
    let msgChanged = false;
    const nextContent = new Array<unknown>(msg.content.length);
    for (let j = 0; j < msg.content.length; j++) {
      const part = msg.content[j] as { type?: string } | null;
      if (folded < foldCount && part && part.type === "image") {
        folded++;
        msgChanged = true;
        nextContent[j] = { type: "text", text: FOLDED_IMAGE_PLACEHOLDER };
      } else {
        nextContent[j] = part;
      }
    }
    out[i] = msgChanged ? { ...msg, content: nextContent } : msg;
  }
  return out;
}

export interface ResolvedCompactionSettings {
  enabled: true;
  triggerTokens: number;
  reserveTokens: number;
  keepRecentTokens: number;
}

/**
 * 将「触发上限 triggerTokens」换算为 pi 所需的 `reserveTokens = contextWindow - triggerTokens`。
 * 未在 config.yaml 显式配置时，按 128k/28k 甜蜜点并适配小窗口测试模型。
 */
export function resolveCompactionSettings(
  contextWindow: number,
  cfg?: CompactionConfig,
): ResolvedCompactionSettings {
  if (cfg) {
    const reserveTokens = Math.max(1, contextWindow - cfg.triggerTokens);
    return {
      enabled: true,
      triggerTokens: cfg.triggerTokens,
      reserveTokens,
      keepRecentTokens: cfg.keepRecentTokens,
    };
  }
  const maxTrigger = Math.max(MIN_RESERVE_TOKENS, contextWindow - MIN_RESERVE_TOKENS);
  const triggerTokens = Math.min(DEFAULT_COMPACTION_TRIGGER_TOKENS, maxTrigger);
  const keepRecentTokens = Math.min(DEFAULT_COMPACTION_KEEP_RECENT_TOKENS, Math.floor(triggerTokens / 3));
  const reserveTokens = Math.max(MIN_RESERVE_TOKENS, contextWindow - triggerTokens);
  return {
    enabled: true,
    triggerTokens,
    reserveTokens,
    keepRecentTokens,
  };
}

/** 解析聊天区输入的 `/compact [可选保留重点]` 手动压缩指令。 */
export function parseCompactSlashCommand(text: string): { focus?: string } | null {
  const match = COMPACT_CMD_RE.exec(text.trim());
  if (!match) return null;
  const focus = (match[1] ?? "").trim();
  return focus ? { focus } : {};
}

/**
 * 构造 2D 建模（Live2D / Spine 4.2）专用压缩摘要指令，
 * 替代通用代码摘要偏重文件列表的默认取向，确保跨轮制作状态与参考索引不丢失。
 */
export function buildModelingCompactionInstructions(
  engine: "live2d" | "spine" | "spine-editor",
  userFocus?: string,
): string {
  const engineLabel =
    engine === "spine"
      ? "Spine 4.2 骨骼动画"
      : engine === "spine-editor"
        ? "Spine 4.2 交互式骨骼编辑器"
        : "Live2D Cubism 建模";
  const engineArtifacts =
    engine === "spine"
      ? "拆层材质状态、已完成与待做的骨骼/IK/权重/皮肤/动作名称、以及最新 Spine revision 或导出记录"
      : engine === "spine-editor"
        ? "拆层材质状态、已完成与待做的骨骼/插槽/网格/IK/约束/权重/皮肤/动作名称、以及最新检查点或导出记录"
        : "PSD 拆层与补图状态、已完成与待做的网格/变形器/参数/物理/动作名称、以及最新历史节点 ID 或导出记录";

  const lines = [
    `当前会话属于「${engineLabel}」工作台，请用简洁中文生成高密度结构化摘要，务必保留以下 6 类关键信息：`,
    "1. **活跃工作流与只读锁状态（最高优先级）**：若当前正处于 `/grill-me` 深度访谈阶段且尚未收到画师对完整方案的最终开工确认，必须在摘要最顶部显式标注 `【活跃状态：/grill-me 访谈进行中，只读锁定，严禁修改工程】`，并列出已确认题项与剩余未决问题。",
    "2. **画师目标与对齐结论**：画师明确要求的动作/表情/物理风格、当前选定的建模策略，以及 `/grill-me` 访谈中已敲定的设计决策。",
    "3. **参考素材与补图索引**：仍需引用的参考图 `image_id`、参考视频 `video_id`、以及已确认采用的拆层/补图（inpaint）结论。",
    `4. **工程制作进度**：${engineArtifacts}。`,
    "5. **未解决的视觉缺陷与下一步**：RSI 自检/预览中已发现但尚未修复的问题、明确被画师否决过的方案（避免重复踩坑），以及下一步具体行动。",
    "6. **状态一致性纪律**：旧轮次的渲染截图与大段结构 JSON 已被本次压缩折叠；后续如需精确图层坐标、骨骼/变形器/参数 ID，必须重新调用只读检查工具读取最新工程状态，禁止凭摘要记忆猜测数值。",
  ];
  const extra = userFocus?.trim();
  if (extra) {
    lines.push("", `画师本次手动压缩额外要求重点保留：${extra}`);
  }
  return lines.join("\n");
}

export interface CompactionExtDeps {
  engine: "live2d" | "spine" | "spine-editor";
  model: Model<Api>;
  apiKey: string;
  headers: Record<string, string>;
  log: Logger;
  sessionId: string;
}

/**
 * 拦截 pi 的 `session_before_compact` 生命周期（覆盖自动阈值、溢出恢复与手动 `/compact`），
 * 使用 2D 建模专用摘要指令生成压缩检查点，不改写正常轮次的 Prompt Prefix Cache。
 */
export function createCompactionExtension(deps: CompactionExtDeps): ExtensionFactory {
  const { engine, model, apiKey, headers, log, sessionId } = deps;
  return (pi) => {
    pi.on("context", (event) => {
      const pruned = pruneHistoricalToolImages(
        event.messages,
        DEFAULT_MAX_KEEP_TOOL_IMAGES,
        DEFAULT_TOOL_IMAGE_PRUNE_STEP,
      );
      if (pruned === event.messages) return undefined;
      return { messages: pruned };
    });
    pi.on("session_before_compact", async (event) => {
      const instructions = buildModelingCompactionInstructions(engine, event.customInstructions);
      log.info("开始生成 2D 建模上下文摘要", {
        sessionId,
        engine,
        reason: event.reason,
        tokensBefore: event.preparation.tokensBefore,
        keepRecentTokens: event.preparation.settings.keepRecentTokens,
      });
      const result = await compact(
        event.preparation,
        model,
        apiKey,
        headers,
        instructions,
        event.signal,
      );
      return { compaction: result };
    });
  };
}

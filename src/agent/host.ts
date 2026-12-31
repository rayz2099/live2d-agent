import {
  type AgentSession,
  type ExtensionFactory,
  createAgentSession,
  createMcpExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { SessionImageStore } from "../attachments/image-store";
import type { AppConfig, ProviderConfig } from "../config";
import type { Logger } from "../log";
import {
  buildStrategyPromptBlock,
  getRigStrategy,
  type RigStrategyId,
} from "../rig-strategy";
import type { ProjectEngine, SessionMeta, SessionPaths } from "../session/store";
import type { UserAgentMcpServer } from "../settings/types";
import type { EditorCanvasContext } from "../spine-editor/types";
import { createCompactionExtension, resolveCompactionSettings } from "./compaction";
import { type ClientEvent, type HistoryItem, type ImageOut, displayOp, toClientEvent, toHistory } from "./events";
import { createGrillMeGuardExtension, GrillMeGuard } from "./grill-me-guard";
import {
  createMemoryExtension,
  extractMemoryBeforeClear,
  ProjectMemoryStore,
  type MemoryExtractionDeps,
} from "./memory";
import { RewindError, rewindSessionToUserMessage, type RewindResult } from "./rewind";
import type { ModelHandle } from "./model";
import {
  createSkillsExtension,
  defaultSkillsDir,
  formatSkillsPromptBlock,
  loadGlobalSkills,
} from "./skills";

/** 创建 agent 所需的进程级依赖；模型运行时全局共享，省略 provider 时 model 可为空以仅运行外部 MCP 模式。 */
export interface AgentDeps {
  cfg: AppConfig;
  model?: ModelHandle;
  agentDir: string;
  systemTpl?: string;
  log: Logger;
  /** 可选全局技能目录，默认指向仓库 config/skills，便于测试隔离。 */
  skillsDir?: string;
}

const MCP_TIMEOUT_S = 300;

/** 会话级模型与自定义 MCP 覆写；用于项目绑定模型切换与用户 Settings 自定义 MCP 注入。 */
export interface AgentRuntimeOverrides {
  provider?: ProviderConfig;
  model?: ModelHandle;
  extraMcpServers?: UserAgentMcpServer[];
}

function toMcpServerSpec(s: UserAgentMcpServer) {
  return {
    name: s.name,
    source: "user-settings" as const,
    scope: "extension" as const,
    config: {
      type: "http" as const,
      url: s.url,
      ...(s.headers && Object.keys(s.headers).length > 0 ? { headers: s.headers } : {}),
      exposure: "direct" as const,
      timeout: s.timeoutSec ?? MCP_TIMEOUT_S,
      ...(s.description ? { description: s.description } : {}),
    },
  };
}

function extFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  return "png";
}

/**
 * 将对话消息附带的参考图落盘到会话附件仓储，并在文本前注入结构化 image_id 与尺寸标注，
 * 让下游拆图、补底与变体工具能够按 image_id 精确裁剪引用而无需重复传输原图。
 */
export async function persistChatImagesAndAnnotate(
  sessionDir: string,
  text: string,
  images: ImageOut[],
): Promise<string> {
  if (images.length === 0) return text;
  const imgStore = new SessionImageStore(sessionDir);
  const notes: string[] = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i]!;
    const raw = img.data.trim();
    const comma = raw.indexOf(",");
    const b64 = comma >= 0 ? raw.slice(comma + 1).trim() : raw;
    const buf = Buffer.from(b64, "base64");
    const ext = extFromMime(img.mimeType);
    const filename = `chat-ref-${i + 1}.${ext}`;
    const meta = await imgStore.saveImage(buf, filename, img.mimeType);
    notes.push(`[参考图已落盘 image_id="${meta.id}" size=${meta.width}x${meta.height}]`);
  }
  const prefix = notes.join("\n");
  return text.length > 0 ? `${prefix}\n${text}` : prefix;
}

/** 将骨骼编辑器当前画布上下文格式化为高信噪比 `[画布上下文]` 前置块注入提示词。 */
export function formatCanvasContextBlock(ctx: EditorCanvasContext): string {
  const parts: string[] = [];
  if (typeof ctx.stageMode === "string" && ctx.stageMode) parts.push(`stage=${ctx.stageMode}`);
  if (typeof ctx.mode === "string" && ctx.mode) parts.push(`mode=${ctx.mode}`);
  const skelObj = ctx.skeleton as { id?: string; name?: string } | undefined;
  const skelLabel = skelObj?.name ?? ctx.skeletonName ?? skelObj?.id ?? ctx.skeletonId;
  if (skelLabel) parts.push(`skeleton=${skelLabel}`);
  if (ctx.skinName || ctx.skinId) parts.push(`skin=${ctx.skinName ?? ctx.skinId}`);

  const animObj = ctx.animation as { id?: string | null; name?: string | null; time?: number } | undefined;
  const animName = animObj?.name ?? animObj?.id ?? ctx.animationName ?? ctx.animationId;
  const animTime = typeof animObj?.time === "number" ? animObj.time : typeof ctx.time === "number" ? ctx.time : undefined;
  if (animName) {
    parts.push(`animation=${animName}${animTime !== undefined ? `@${animTime.toFixed(3)}s` : ""}`);
  } else if (animTime !== undefined) {
    parts.push(`time=${animTime.toFixed(3)}s`);
  }

  const selObj = ctx.selection as
    | {
        bones?: Array<{ id?: string; name?: string }>;
        slot?: { id?: string; name?: string } | null;
        attachment?: string | null;
        constraint?: { id?: string; name?: string; type?: string } | null;
      }
    | undefined;
  const boneLabels = selObj?.bones?.length
    ? selObj.bones.map((b) => b.name || b.id || "").filter(Boolean)
    : ctx.selectedBoneNames?.length
      ? ctx.selectedBoneNames
      : ctx.selectedBoneIds;
  if (boneLabels?.length) parts.push(`selectedBones=[${boneLabels.join(", ")}]`);

  const slotLabels = selObj?.slot
    ? [selObj.slot.name || selObj.slot.id || ""].filter(Boolean)
    : ctx.selectedSlotNames?.length
      ? ctx.selectedSlotNames
      : ctx.selectedSlotIds;
  if (slotLabels?.length) parts.push(`selectedSlots=[${slotLabels.join(", ")}]`);

  const attLabel = typeof selObj?.attachment === "string" ? selObj.attachment : ctx.selectedAttachment?.name;
  if (attLabel) parts.push(`selectedAttachment=${attLabel}`);

  const constraintLabels = selObj?.constraint
    ? [selObj.constraint.name || selObj.constraint.id || ""].filter(Boolean)
    : ctx.selectedConstraintNames?.length
      ? ctx.selectedConstraintNames
      : ctx.selectedConstraintIds;
  if (constraintLabels?.length) parts.push(`selectedConstraints=[${constraintLabels.join(", ")}]`);

  const tool = typeof ctx.tool === "string" && ctx.tool ? ctx.tool : ctx.activeTool;
  if (tool) parts.push(`tool=${tool}`);
  const summary = parts.length > 0 ? parts.join(" | ") : "idle";
  return `[画布上下文]\n${summary}\n${JSON.stringify(ctx)}`;
}

/** 实时运行态快照，用于刷新页面还原计时与阶段，以及项目列表页并行运行态展示。 */
export interface AgentRunState {
  busy: boolean;
  phase: string;
  startedAt: number | null;
}

/**
 * 单个编辑器会话对应的 pi agent：
 * 禁用内置 bash/read/write，仅挂载对应编辑器工作区工具、可选自定义 MCP 与受控全局技能目录。
 */
export class AgentHost {
  private readonly listeners = new Set<(e: ClientEvent) => void>();
  private appliedStrategy: RigStrategyId | undefined;
  private running = false;
  private clearing = false;
  private compacting = false;
  private runPhase = "思考中";
  private runStartedAt: number | null = null;
  private readonly activeTools = new Set<string>();
  private lastMemorySavedMsgCount = 0;

  private constructor(
    readonly sessionId: string,
    private readonly session: AgentSession,
    private readonly log: Logger,
    private readonly engine: ProjectEngine,
    initialStrategy: RigStrategyId | undefined,
    private readonly memoryStore: ProjectMemoryStore,
    private readonly memoryExtractDeps: MemoryExtractionDeps,
    private readonly grillMeGuard: GrillMeGuard,
  ) {
    this.appliedStrategy = initialStrategy;
    session.subscribe((e) => {
      if (e.type === "tool_execution_start") {
        this.activeTools.add(e.toolCallId);
        this.runPhase = `执行 ${displayOp(e.toolName, e.args)}`;
      } else if (e.type === "tool_execution_end") {
        this.activeTools.delete(e.toolCallId);
        if (this.activeTools.size === 0 && this.busy && !this.compacting && !this.clearing) {
          this.runPhase = "思考中";
        }
      } else if (e.type === "message_update") {
        if (e.assistantMessageEvent.type === "text_delta") this.runPhase = "正在回复";
        else if (e.assistantMessageEvent.type === "thinking_delta") this.runPhase = "思考中";
      } else if (e.type === "compaction_start") {
        this.compacting = true;
        if (this.runStartedAt === null) this.runStartedAt = Date.now();
        this.runPhase = "正在压缩上下文…";
      } else if (e.type === "compaction_end") {
        this.compacting = false;
        if (!this.session.isStreaming && !this.running && !this.clearing) {
          this.runStartedAt = null;
          this.runPhase = "思考中";
        } else {
          this.runPhase = "思考中";
        }
      } else if (e.type === "agent_settled") {
        this.activeTools.clear();
      }
      const ce = toClientEvent(e);
      if (ce) this.emit(ce);
      if (e.type === "tool_execution_end") {
        this.log.info("工具调用", { sessionId, tool: e.toolName, isError: e.isError, ms: e.durationMs });
      }
      if (e.type === "message_end" && (e.message as { role?: string }).role === "assistant") {
        const m = e.message as { usage?: unknown; stopReason?: string; errorMessage?: string };
        this.log.info("模型回复", { sessionId, stopReason: m.stopReason, error: m.errorMessage, usage: m.usage });
      }
      if (e.type === "compaction_start") {
        this.log.info("上下文压缩开始", { sessionId, reason: e.reason });
      }
      if (e.type === "compaction_end") {
        this.log.info("上下文压缩完成", {
          sessionId,
          reason: e.reason,
          aborted: e.aborted,
          tokensBefore: e.result?.tokensBefore,
          tokensAfter: e.result?.estimatedTokensAfter,
          error: e.errorMessage,
        });
      }
    });
  }

  /** 按编辑器引擎装配对应的工具集、系统提示词、全局技能与聊天持久化。 */
  static async openEngine(
    deps: AgentDeps,
    meta: SessionMeta,
    paths: SessionPaths,
    extensions: ExtensionFactory[],
    prompt: string,
    runtimeOverrides?: AgentRuntimeOverrides,
  ): Promise<AgentHost> {
    const { cfg, agentDir } = deps;
    const prov = runtimeOverrides?.provider ?? cfg.provider;
    const model = runtimeOverrides?.model ?? deps.model;
    if (!prov || !model) {
      throw new Error("当前服务或用户 Settings 未配置内置模型，无法启动内置 Agent");
    }
    const extraServers = (runtimeOverrides?.extraMcpServers ?? []).filter((s) => s.enabled).map(toMcpServerSpec);
    const extraMcpExts =
      extraServers.length > 0
        ? [
            createMcpExtension({
              loadConfig: () => ({ servers: extraServers, errors: [], autoEnableCodemode: false }),
              logPath: join(paths.root, "mcp-custom.log"),
              startupWaitMs: 15_000,
            }),
          ]
        : [];
    const cwd = paths.root;
    const engine: ProjectEngine = meta.engine === "spine-editor" ? "spine-editor" : "live2d-editor";
    const memoryEngine = engine === "spine-editor" ? "spine-editor" : "live2d";
    const skillsDir = deps.skillsDir ?? defaultSkillsDir();
    const globalSkills = await loadGlobalSkills(skillsDir);
    const skillsBlock = formatSkillsPromptBlock(globalSkills);
    const fullPrompt = skillsBlock ? (prompt ? `${prompt}\n\n${skillsBlock}` : skillsBlock) : prompt;
    const compSettings = resolveCompactionSettings(prov.contextWindow, cfg.compaction);
    const compExt = createCompactionExtension({
      engine: memoryEngine,
      model: model.model,
      apiKey: prov.apiKey,
      headers: prov.headers,
      log: deps.log,
      sessionId: meta.id,
    });
    const memoryStore = new ProjectMemoryStore(paths.memory);
    let hostRef: AgentHost | null = null;
    const memoryExt = createMemoryExtension({
      store: memoryStore,
      engine: memoryEngine,
      onMemorySaved: (note) => {
        hostRef?.notifyMemorySaved(note);
      },
    });
    const grillMeGuard = new GrillMeGuard();
    const grillMeExt = createGrillMeGuardExtension(grillMeGuard);
    const allExtensions = [
      ...extensions,
      ...extraMcpExts,
      compExt,
      memoryExt,
      grillMeExt,
      ...(globalSkills.length > 0 ? [createSkillsExtension(skillsDir)] : []),
    ];
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: allExtensions,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      systemPrompt: fullPrompt,
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      model: model.model,
      thinkingLevel: prov.reasoning,
      modelRuntime: model.runtime,
      resourceLoader: loader,
      noTools: "builtin",
      sessionManager: SessionManager.continueRecent(cwd, paths.pi),
      settingsManager: SettingsManager.inMemory({
        compaction: {
          enabled: compSettings.enabled,
          reserveTokens: compSettings.reserveTokens,
          keepRecentTokens: compSettings.keepRecentTokens,
        },
      }),
    });
    await session.bindExtensions({});
    const extractDeps: MemoryExtractionDeps = {
      engine: memoryEngine,
      model: model.model,
      apiKey: prov.apiKey,
      headers: prov.headers,
      log: deps.log,
      sessionId: meta.id,
    };
    const host = new AgentHost(
      meta.id,
      session,
      deps.log,
      engine,
      meta.rigStrategy,
      memoryStore,
      extractDeps,
      grillMeGuard,
    );
    hostRef = host;
    deps.log.info("agent 已就绪", {
      sessionId: meta.id,
      engine,
      modelId: model.model.id,
      thinkingLevel: session.thinkingLevel,
      file: session.sessionFile,
      compaction: {
        triggerTokens: compSettings.triggerTokens,
        keepRecentTokens: compSettings.keepRecentTokens,
      },
    });
    return host;
  }

  /** 消费会话建模策略的跨轮次变更通知，使已连接的 WebSocket 会话无需重建即可应用新策略。 */
  consumeStrategySwitchNote(current?: RigStrategyId): string | null {
    if (current === this.appliedStrategy) return null;
    this.appliedStrategy = current;
    if (!current) {
      return "[系统策略变更通知] 画师已清除当前会话的指定建模策略。请继续严格遵守行业通用底层铁律，并在必要时与画师确认目标视角与动作范围。";
    }
    const spec = getRigStrategy(current);
    return `[系统策略变更通知] 画师已将建模策略切换为「${spec.name}」（${spec.id}），请从本轮起严格按新策略执行：\n\n${buildStrategyPromptBlock(current, this.engine)}`;
  }

  get busy(): boolean {
    return this.session.isStreaming || this.running || this.clearing || this.compacting;
  }

  /** 返回服务端权威运行态，避免前端刷新后计时归零或阶段滞后。 */
  getRunState(): AgentRunState {
    const isBusy = this.busy;
    return {
      busy: isBusy,
      phase: isBusy ? this.runPhase : "空闲",
      startedAt: isBusy ? this.runStartedAt : null,
    };
  }

  private notifyMemorySaved(note: string): void {
    this.lastMemorySavedMsgCount = this.session.messages.length;
    this.log.info("项目记忆已自动沉淀", { sessionId: this.sessionId, note });
    this.emit({ type: "note", text: `已记住：${note}` });
  }

  readMemory(): Promise<string> {
    return this.memoryStore.read();
  }

  get grillMeActive(): boolean {
    return this.grillMeGuard.isActive;
  }

  enterGrillMe(): void {
    this.grillMeGuard.enter();
    this.log.info("进入 /grill-me 只读访谈护栏", { sessionId: this.sessionId });
  }

  private lastNonEmptyAssistantText(): string | undefined {
    const msgs = this.session.messages;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i];
      if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
      let text = "";
      for (const part of msg.content) {
        if (part && part.type === "text" && typeof part.text === "string") {
          text += part.text;
        }
      }
      const trimmed = text.trim();
      if (trimmed) return trimmed;
    }
    return undefined;
  }

  prepareGrillMeTurn(rawUserText: string): void {
    const lastAssistant = this.lastNonEmptyAssistantText();
    const res = this.grillMeGuard.handleUserTurn(rawUserText, lastAssistant);
    if (res.exited) {
      this.log.info("退出 /grill-me 只读访谈护栏，允许执行建模", { sessionId: this.sessionId });
      this.emit({ type: "note", text: "已确认方案，退出 /grill-me 只读访谈模式，开始执行建模。" });
    }
  }

  history(): HistoryItem[] {
    return toHistory(this.session.messages);
  }

  subscribe(fn: (e: ClientEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 发送画师消息；运行中到达的消息走 steer，确保在当前工具批次后立即纠偏。 */
  send(
    text: string,
    images: ImageOut[],
    options?: { canvasContext?: EditorCanvasContext },
  ): void {
    const promptText = options?.canvasContext
      ? `${formatCanvasContextBlock(options.canvasContext)}\n\n${text}`
      : text;
    const imgs = images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType }));
    const opts = this.session.isStreaming ? { images: imgs, streamingBehavior: "steer" as const } : { images: imgs };
    if (!this.busy || this.runStartedAt === null) {
      this.runStartedAt = Date.now();
      this.runPhase = "思考中";
    }
    this.running = true;
    this.emit({ type: "status", busy: true, phase: this.runPhase, startedAt: this.runStartedAt });
    this.session
      .prompt(promptText, opts)
      .catch((err: unknown) => {
        this.log.error("prompt 失败", { sessionId: this.sessionId, err });
        this.emit({ type: "assistant_end", stopReason: "error", error: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        this.running = false;
        this.activeTools.clear();
        const stillBusy = this.busy;
        if (!stillBusy) {
          this.runStartedAt = null;
          this.runPhase = "思考中";
        }
        this.emit({ type: "status", busy: stillBusy, phase: this.runPhase, startedAt: stillBusy ? this.runStartedAt : null });
      });
  }

  async clearContext(opts?: { resetMemory?: boolean }): Promise<{ resetMemory: boolean; memoryUpdated: boolean; note: string }> {
    const resetMemory = Boolean(opts?.resetMemory);
    if (this.busy) {
      throw new Error(resetMemory ? "AI 正在执行任务，请先停止后再重置上下文与记忆" : "AI 正在执行任务，请先停止后再清空上下文");
    }
    this.clearing = true;
    this.runStartedAt = Date.now();
    this.runPhase = resetMemory ? "正在重置上下文与记忆…" : "正在提炼项目记忆…";
    this.emit({ type: "status", busy: true, phase: this.runPhase, startedAt: this.runStartedAt });
    try {
      let memoryUpdated = false;
      if (resetMemory) {
        await this.memoryStore.clear();
      } else {
        const msgs = this.session.messages;
        if (msgs.length > this.lastMemorySavedMsgCount) {
          const existing = await this.memoryStore.read();
          const extracted = await extractMemoryBeforeClear(this.memoryExtractDeps, existing, msgs);
          if (extracted.updated) {
            await this.memoryStore.write(extracted.content);
            memoryUpdated = true;
          }
        }
      }
      this.session.clearQueue();
      this.session.sessionManager.newSession();
      this.session.refreshContext();
      this.grillMeGuard.exit();
      this.lastMemorySavedMsgCount = 0;

      const note = resetMemory
        ? "已清空当前对话上下文，并重置项目长期记忆。"
        : memoryUpdated
          ? "已提炼关键目标与经验至项目记忆，并清空当前对话上下文（输入 /memory 可查看）。"
          : "已清空当前对话上下文，项目长期记忆已保留（输入 /memory 可查看）。";
      this.log.info(resetMemory ? "已重置上下文与项目记忆" : "已清空上下文并保留项目记忆", {
        sessionId: this.sessionId,
        memoryUpdated,
        file: this.session.sessionFile,
      });
      this.emit({ type: "session_cleared", resetMemory, memoryUpdated, note });
      return { resetMemory, memoryUpdated, note };
    } finally {
      this.clearing = false;
      this.runStartedAt = null;
      this.runPhase = "思考中";
      this.emit({ type: "status", busy: false, phase: "空闲", startedAt: null });
    }
  }

  /**
   * 撤销第 userMessageIndex 条（0-based）用户消息及其之后全部上下文，
   * 同步截断内存状态与磁盘 jsonl 并向所有已连接客户端广播最新历史。
   */
  async rewindToUserMessage(userMessageIndex: number): Promise<RewindResult> {
    if (this.busy) {
      throw new RewindError("请先停止当前生成后再回退", 409);
    }
    const res = await rewindSessionToUserMessage(this.session, userMessageIndex);
    this.grillMeGuard.exit();
    this.lastMemorySavedMsgCount = Math.min(this.lastMemorySavedMsgCount, this.session.messages.length);
    this.log.info("已回退对话上下文", {
      sessionId: this.sessionId,
      userIndex: res.userIndex,
      removedCount: res.removedCount,
      file: this.session.sessionFile,
    });
    this.emit({
      type: "history_rewound",
      history: res.history,
      rewoundText: res.rewoundText,
      userIndex: res.userIndex,
    });
    return res;
  }

  async compact(customInstructions?: string): Promise<void> {
    this.compacting = true;
    if (this.runStartedAt === null) this.runStartedAt = Date.now();
    this.runPhase = "正在压缩上下文…";
    this.emit({ type: "status", busy: true, phase: this.runPhase, startedAt: this.runStartedAt });
    try {
      await this.session.compact(customInstructions);
    } catch (err) {
      this.log.warn("手动上下文压缩未完成", { sessionId: this.sessionId, err });
    } finally {
      this.compacting = false;
      const stillBusy = this.busy;
      if (!stillBusy) {
        this.runStartedAt = null;
        this.runPhase = "思考中";
      }
      this.emit({ type: "status", busy: stillBusy, phase: this.runPhase, startedAt: stillBusy ? this.runStartedAt : null });
    }
  }

  abort(): Promise<void> {
    return this.session.abort();
  }

  dispose(): void {
    this.listeners.clear();
    this.session.dispose();
  }

  private emit(e: ClientEvent) {
    for (const fn of this.listeners) fn(e);
  }
}

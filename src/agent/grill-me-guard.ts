import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { displayOp } from "./events";

/**
 * `/grill-me` 深度访谈阶段每轮允许的最大只读检查次数。
 * 防止模型在提问前遍历数十个 ArtMesh 或反复渲染试姿图，既拖慢回复又撑爆上下文触发压缩。
 */
export const MAX_GRILL_ME_READ_CALLS_PER_TURN = 6;

const EXPLICIT_EXIT_RE =
  /(开始制作|开始执行|直接开始|直接动手|按你建议直接来|按你的建议直接来|结束访谈|退出访谈|开始干活|开始绑定|确认开工|开始吧|开始建模|按此执行|按这个开始|开工吧|直接开工)/i;

const STANDALONE_START_RE = /^(?:开始|开工|go)(?:[\s,，。！!；;、]+|$)/i;

const PLAN_SUMMARY_HINT_RE =
  /(建模执行清单|绑定清单|执行清单|方案清单|开工清单|回复\s*[“"'「【]?\s*(?:开始|确认|开工)\s*[”"'」】]?|确认整套方案|以上方案确认无误|完整清单确认后|确认后.*(?:开工|执行|写入|开始)|是否按此方案开始)/;

const AFFIRMATION_WORDS =
  "开始|确认|按推荐|按你推荐|按你的推荐|同意|可以|可以了|行|好|好的|没问题|就这么办|就按这个|go|ok|yes|1\\.?\\s*（?推荐）?";

const AFFIRMATION_RE = new RegExp(`^(${AFFIRMATION_WORDS})[！!。.~～\\s]*$`, "i");

/** 匹配以确认词开头、后接逗号/空格等补充执行要求的回复（如 `go , 注意你要一次性完成`）。 */
const AFFIRMATION_PREFIX_RE = new RegExp(`^(${AFFIRMATION_WORDS})(?:[\\s,，。！!；;、]+|$)`, "i");

/** 若确认词后紧跟显式暂缓或修改方案指令，则继续保持访谈只读锁。 */
const REVISION_HOLD_RE = /(先别|不要开始|暂缓|暂停|改一下|修改一下|重来|重新讨论|等一下|等等|还没定)/;

/** 剥离行内 Markdown 修饰符，防止加粗/代码格式隔断「回复 **“开始”**」等关键短语匹配。 */
function stripMarkdown(text: string): string {
  return text.replace(/(\*\*|__|~~|`|\*|_)/g, "");
}

/**
 * 判断某次工具调用在 `/grill-me` 只读访谈阶段是否允许放行。
 * 采用白名单而非黑名单，确保任何新增的工程写操作默认都被硬拦截。
 */
export function isReadOnlyToolForGrillMe(toolName: string, input: unknown): boolean {
  const op = displayOp(toolName, input);
  if (op === "read_skill" || op === "project_memory_save") return true;
  if (
    op === "workspace_overview" ||
    op === "workspace_inspect" ||
    op === "workspace_list_operations" ||
    op === "workspace_get_operation" ||
    op === "workspace_history" ||
    op === "workspace_diff" ||
    op === "modifier_stack" ||
    op === "job_status" ||
    op === "job_wait" ||
    op === "inpaint_list_history" ||
    op === "video_analyze" ||
    op === "video_measure_motion" ||
    op === "session_images_list" ||
    op === "l2d_get_context" ||
    op === "l2d_inspect" ||
    op === "l2d_tool_schema" ||
    op === "l2d_render_frame" ||
    op === "l2d_render_region" ||
    op === "l2d_analyze_motion" ||
    op === "editor_get_context" ||
    op === "editor_inspect" ||
    op === "editor_validate" ||
    op === "editor_render_frame" ||
    op === "editor_render_motion_sheet" ||
    op === "psd_inspect" ||
    op === "psd_diff" ||
    op === "decompose_accelerators_health" ||
    op === "decompose_audit_l2d" ||
    op === "decompose_inspect_layer" ||
    op === "decompose_verify_rsi" ||
    op === "decompose_pose_stress_rsi"
  ) {
    return true;
  }
  if (op.startsWith("view_")) return true;
  if (
    op === "spine_inspect" ||
    op === "spine_rig_guide" ||
    op === "spine_motion_guide" ||
    op === "spine_history" ||
    op === "spine_reference_inspect" ||
    op === "spine_video_analyze" ||
    op === "spine_render_stress_check" ||
    op === "spine_render_motion_rsi" ||
    op === "spine_compare_reference_sheet" ||
    op === "spine_audit_motion_frames" ||
    op === "spine_diagnose_frame"
  ) {
    return true;
  }
  return false;
}

/** 构造在 `/grill-me` 活跃期间每次推理强注入的系统提示，防止上下文压缩后模型失忆越权修改工程。 */
export function buildGrillMeGuardPromptBlock(): string {
  return [
    "<active_workflow mode=\"grill-me-readonly\">",
    "【硬性工作流锁定：/grill-me 深度访谈只读阶段】",
    "1. 当前尚未收到画师对完整方案的最终开工确认，**严禁调用任何修改工程、补图、绑定、参数、动作或导出类写工具**（底层已开启只读硬拦截）。",
    `2. 本轮只读检查最多调用 ${MAX_GRILL_ME_READ_CALLS_PER_TURN} 次概览类工具，禁止逐个遍历大量 ArtMesh 或连续渲染试姿图。`,
    "3. 请基于已掌握的信息**立即向画师提出当前最关键的 1 个未决问题**（附 2~4 个编号选项并在第 1 位标注推荐项）；若所有分支已收敛，输出简洁的「建模执行清单」并请画师回复“开始”确认。",
    "</active_workflow>",
  ].join("\n");
}

/**
 * `/grill-me` 会话级只读护栏状态机：
 * - 进入：画师输入 `/grill-me` 或模型调用 `read_skill({ name: "grill-me" })`；
 * - 守护：拦截一切写工具 + 限制单轮只读探索次数 + 每次推理注入防压缩失忆提示；
 * - 退出：画师明确指令开工、在方案清单后确认、或执行 `/clear` / `/reset`。
 */
export class GrillMeGuard {
  private active = false;
  private readCallsInTurn = 0;

  get isActive(): boolean {
    return this.active;
  }

  enter(): void {
    this.active = true;
    this.readCallsInTurn = 0;
  }

  exit(): void {
    this.active = false;
    this.readCallsInTurn = 0;
  }

  /**
   * 在新一轮画师消息送入模型前评估状态：
   * - 重置本轮只读探索计数；
   * - 仅当画师显式要求开工，或在助手已输出方案清单后给出肯定确认时解锁只读锁。
   */
  handleUserTurn(userText: string, lastAssistantText?: string): { exited: boolean } {
    if (!this.active) return { exited: false };
    this.readCallsInTurn = 0;
    const trimmed = userText.trim();
    if (!trimmed) return { exited: false };

    const held = REVISION_HOLD_RE.test(trimmed);
    if (!held && (EXPLICIT_EXIT_RE.test(trimmed) || STANDALONE_START_RE.test(trimmed))) {
      this.exit();
      return { exited: true };
    }
    const cleanAssistantText = lastAssistantText ? stripMarkdown(lastAssistantText) : "";
    if (
      cleanAssistantText &&
      PLAN_SUMMARY_HINT_RE.test(cleanAssistantText) &&
      (AFFIRMATION_RE.test(trimmed) || (AFFIRMATION_PREFIX_RE.test(trimmed) && !held))
    ) {
      this.exit();
      return { exited: true };
    }
    return { exited: false };
  }

  /** 校验单次工具调用，返回拦截原因（放行时返回 null）。 */
  evaluateToolCall(toolName: string, input: unknown): string | null {
    const op = displayOp(toolName, input);
    if (op === "read_skill") {
      const name = typeof (input as { name?: unknown } | undefined)?.name === "string"
        ? (input as { name: string }).name.trim().toLowerCase()
        : "";
      if (name === "grill-me") {
        this.enter();
      }
      return null;
    }
    if (!this.active) return null;
    if (op === "project_memory_save") return null;

    if (!isReadOnlyToolForGrillMe(toolName, input)) {
      return `当前处于 /grill-me 深度访谈只读阶段，已拦截写操作「${op}」。在画师明确确认最终建模方案前严禁修改工程，请立即向画师提出当前最关键的 1 个问题（附编号推荐选项）或输出「建模执行清单」请求确认。`;
    }

    this.readCallsInTurn += 1;
    if (this.readCallsInTurn > MAX_GRILL_ME_READ_CALLS_PER_TURN) {
      return `当前处于 /grill-me 深度访谈阶段，本轮只读检查已达上限（${MAX_GRILL_ME_READ_CALLS_PER_TURN} 次）。请停止继续遍历细节，立即基于已掌握的工程概览向画师提出 1 个最关键的问题（附编号推荐选项）。`;
    }
    return null;
  }
}

/** 将 GrillMeGuard 装配为 pi 扩展：拦截写工具、限制探索预算，并在每次推理前强制注入只读状态。 */
export function createGrillMeGuardExtension(guard: GrillMeGuard): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", async (event) => {
      if (!guard.isActive) return;
      const block = buildGrillMeGuardPromptBlock();
      const nextPrompt = event.systemPrompt ? `${event.systemPrompt}\n\n${block}` : block;
      return { systemPrompt: nextPrompt };
    });

    pi.on("tool_call", async (event) => {
      const reason = guard.evaluateToolCall(event.toolName, event.input);
      if (reason) {
        return { block: true, reason };
      }
      return undefined;
    });
  };
}

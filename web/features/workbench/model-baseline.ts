import type { Reasoning } from "../../../src/config";
import type { AvailableModelOption } from "../../../src/settings/types";
import type { ModelRef } from "../settings/api";

/** 允许传入网关扩展的 "off" 思考档位，避免与后端 Reasoning 联合类型收窄冲突。 */
export type BaselineReasoning = Reasoning | "off";

export interface ModelBaselineAssessment {
  recommended: boolean;
  reason?: string;
}

export interface ActiveModelInfo {
  providerId?: string;
  modelId?: string;
  reasoning?: BaselineReasoning;
}

const BASELINE_RECOMMENDATION =
  "推荐使用旗舰推理模型（如 GPT-6.3+ 或同级模型）+ Medium 及以上思考强度，商业级拆图与建模效果更稳定；低档位易出现拆层不全或网格畸变。";

// 按词边界/分隔符匹配轻量档位，避免误伤包含同类字母片段的常规模型名。
const LIGHTWEIGHT_MODEL_RE = /(?:^|[^a-z0-9])(mini|nano|flash|lite|haiku|small)(?:$|[^a-z0-9])/i;

// 仅标记较旧 GPT 代际，放行 gpt-6.3 及以上与非 GPT 同级模型（如 claude/gemini 旗舰）。
const LEGACY_GPT_RE = /(?:^|[^a-z0-9])gpt-(?:3\.5|4(?:\.\d+)?o?|5(?:\.\d+)?|6\.[0-2])(?:$|[^a-z0-9])/i;

const LOW_REASONING_LEVELS = new Set<string>(["off", "minimal", "low"]);

/**
 * 构建二次确认缓存键：按网关、模型与思考强度组合隔离，切换任一维度后重新提示一次。
 */
export function buildBaselineAckKey(
  providerId?: string,
  modelId?: string,
  reasoning?: BaselineReasoning,
): string {
  return `${providerId?.trim() || ""}:${modelId?.trim() || ""}:${reasoning?.trim() || ""}`;
}

/**
 * 从会话覆写、默认模型与可用模型清单中解析当前实际生效的模型与思考强度。
 * 会话显式切换模型但未传 reasoning 时，优先回退到该模型条目自身默认档位。
 */
export function resolveActiveModelInfo(
  modelRef: ModelRef | null | undefined,
  defaultModel: ModelRef | null | undefined,
  availableModels: readonly AvailableModelOption[] = [],
): ActiveModelInfo {
  const effectiveRef = modelRef ?? defaultModel ?? null;
  const matched = effectiveRef
    ? availableModels.find((m) => m.providerId === effectiveRef.providerId && m.modelId === effectiveRef.modelId)
    : undefined;
  const providerId = effectiveRef?.providerId ?? matched?.providerId;
  const modelId = effectiveRef?.modelId ?? matched?.modelId;
  const reasoning =
    modelRef?.reasoning ??
    (effectiveRef && effectiveRef === defaultModel ? defaultModel.reasoning : undefined) ??
    matched?.reasoning;
  return { providerId, modelId, reasoning };
}

/**
 * 评估当前模型与思考强度是否达到推荐基线（纯软提示，永不硬封死）。
 */
export function assessModelBaseline(
  modelId?: string,
  reasoning?: BaselineReasoning,
): ModelBaselineAssessment {
  const normReasoning = reasoning?.trim().toLowerCase();
  if (normReasoning && LOW_REASONING_LEVELS.has(normReasoning)) {
    return {
      recommended: false,
      reason: `当前思考强度为「${reasoning}」（低于 Medium）。${BASELINE_RECOMMENDATION}`,
    };
  }

  const rawId = modelId?.trim();
  if (!rawId) {
    return { recommended: true };
  }

  if (LIGHTWEIGHT_MODEL_RE.test(rawId)) {
    return {
      recommended: false,
      reason: `当前模型「${rawId}」属于轻量档位。${BASELINE_RECOMMENDATION}`,
    };
  }

  if (LEGACY_GPT_RE.test(rawId)) {
    return {
      recommended: false,
      reason: `当前模型「${rawId}」属于较旧代际。${BASELINE_RECOMMENDATION}`,
    };
  }

  return { recommended: true };
}

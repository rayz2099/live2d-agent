import type { Reasoning } from "../../../src/config";
import type { AvailableModelOption } from "../../../src/settings/types";
import { useAuthSettings } from "../auth/login-gate";
import type { ModelRef } from "./api";

const SEP = "\u0000";
const REASONING_LEVELS: readonly Reasoning[] = ["minimal", "low", "medium", "high", "xhigh"];

function encodeRef(ref: ModelRef | null | undefined): string {
  return ref ? `${ref.providerId}${SEP}${ref.modelId}` : "";
}

function decodeRef(val: string): ModelRef | null {
  const idx = val.indexOf(SEP);
  if (idx <= 0) return null;
  return { providerId: val.slice(0, idx), modelId: val.slice(idx + 1) };
}

/** 通用模型选择器：按 Provider 分组展示已选模型，并附带当前会话推理强度覆写入口。 */
export function ModelPicker({
  value,
  onChange,
  disabled = false,
  compact = false,
  ariaLabel = "选择对话模型",
  models: propModels,
}: {
  value: ModelRef | null | undefined;
  onChange(next: ModelRef | null): void;
  disabled?: boolean;
  compact?: boolean;
  ariaLabel?: string;
  models?: AvailableModelOption[];
}) {
  const ctx = useAuthSettings();
  const available = propModels ?? ctx?.settingsView?.effective.availableModels ?? [];
  if (available.length === 0) return null;

  const groups = new Map<string, { label: string; items: AvailableModelOption[] }>();
  for (const item of available) {
    let g = groups.get(item.providerId);
    if (!g) {
      g = { label: item.providerLabel || item.providerId, items: [] };
      groups.set(item.providerId, g);
    }
    g.items.push(item);
  }

  const fallbackDefault = ctx?.settingsView?.effective.defaultModel ?? null;
  const effectiveValue = value ?? fallbackDefault;
  const encoded = encodeRef(effectiveValue);
  const selectedOpt =
    available.find((m) => encodeRef({ providerId: m.providerId, modelId: m.modelId }) === encoded) ?? available[0]!;
  const effectiveReasoning: Reasoning = value?.reasoning ?? selectedOpt.reasoning;
  const hasMatch = available.some((m) => encodeRef({ providerId: m.providerId, modelId: m.modelId }) === encoded);
  const selectCls = compact
    ? "h-6 min-w-0 flex-1 max-w-[150px] truncate rounded border border-border-strong bg-surface px-1.5 font-mono text-[11px] text-foreground disabled:opacity-50"
    : "h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 font-mono text-xs text-foreground disabled:opacity-50";

  return (
    <div className={compact ? "flex min-w-0 flex-1 items-center justify-end gap-1" : "flex flex-col gap-1.5"}>
      <select
        aria-label={ariaLabel}
        disabled={disabled}
        value={hasMatch ? encoded : encodeRef({ providerId: selectedOpt.providerId, modelId: selectedOpt.modelId })}
        onChange={(e) => {
          const next = decodeRef(e.target.value);
          if (!next) return;
          // 切模型时不隐式携带旧模型的 reasoning 覆写，尊重目标模型自身默认档位。
          onChange(next);
        }}
        className={selectCls}
      >
        {[...groups.entries()].map(([pid, group]) => (
          <optgroup key={pid} label={group.label}>
            {group.items.map((item) => {
              const key = encodeRef({ providerId: item.providerId, modelId: item.modelId });
              const label = item.modelName === item.modelId ? item.modelId : `${item.modelName} (${item.modelId})`;
              return (
                <option key={key} value={key}>
                  {label} [{item.reasoning}]
                </option>
              );
            })}
          </optgroup>
        ))}
      </select>
      <select
        aria-label="切换推理强度"
        title="当前会话推理强度（high / xhigh 适合复杂一次成片拆层与绑骨）"
        disabled={disabled}
        value={effectiveReasoning}
        onChange={(e) => {
          const nextReasoning = e.target.value as Reasoning;
          const base = hasMatch && effectiveValue
            ? { providerId: effectiveValue.providerId, modelId: effectiveValue.modelId }
            : { providerId: selectedOpt.providerId, modelId: selectedOpt.modelId };
          onChange({ ...base, reasoning: nextReasoning });
        }}
        className={
          compact
            ? "h-6 shrink-0 rounded border border-border-strong bg-surface px-1 font-mono text-[10px] text-foreground disabled:opacity-50"
            : "h-8 w-full rounded-md border border-border-strong bg-surface px-2 font-mono text-xs text-foreground disabled:opacity-50"
        }
      >
        {REASONING_LEVELS.map((lvl) => (
          <option key={lvl} value={lvl}>
            {lvl}
          </option>
        ))}
      </select>
    </div>
  );
}

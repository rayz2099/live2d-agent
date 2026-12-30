import { useState } from "react";
import {
  isRigStrategyId,
  listRigStrategies,
  RIG_STRATEGIES,
  type RigEngine,
  type RigStrategyId,
  type RigStrategySpec,
} from "../../../src/rig-strategy/catalog";
import { Button } from "../../shared/ui/button";
import type { Attachment } from "./chat";
import type { ProjectSummary } from "../../../src/session/store";

export interface RigStrategyPickerProps {
  engine: RigEngine;
  value: RigStrategyId | "";
  onChange(next: RigStrategyId | ""): void;
  disabled?: boolean;
}

export interface RigStrategyBarProps {
  sessionId: string;
  engine: RigEngine;
  value?: RigStrategyId;
  onChanged(next?: RigStrategyId): void;
  attach?(value: Attachment): void;
  compact?: boolean;
}

/**
 * 持久化更新会话的建模策略；
 * 严格校验输入策略并解析后端 JSON 错误（含 409 运行冲突），禁止静默吞错或回退。
 */
export async function updateSessionRigStrategy(
  sessionId: string,
  rigStrategy: RigStrategyId | null,
): Promise<ProjectSummary> {
  const trimmedId = sessionId.trim();
  if (!trimmedId) {
    throw new Error("会话 ID 不能为空");
  }
  if (rigStrategy !== null && !isRigStrategyId(rigStrategy)) {
    throw new Error(`未知建模策略: "${String(rigStrategy)}"`);
  }
  const url = `/api/sessions/${encodeURIComponent(trimmedId)}/rig-strategy`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rigStrategy }),
  });
  const rawText = await res.text();
  let parsed: Record<string, unknown> | null = null;
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const errMsg =
      parsed && typeof parsed.error === "string" && parsed.error.trim()
        ? parsed.error.trim()
        : rawText.trim() || `更新建模策略失败（HTTP ${res.status}）`;
    throw new Error(errMsg);
  }
  if (!parsed || typeof parsed.id !== "string") {
    throw new Error("建模策略更新响应格式无效");
  }
  return parsed as unknown as ProjectSummary;
}

/**
 * 新建项目弹窗内的 2×2 建模策略选择器：
 * 在建项阶段显式锁定原画视角与拓扑预期，避免后续 AI 对单面立绘强做跨视角动作。
 */
export function RigStrategyPicker({ engine, value, onChange, disabled = false }: RigStrategyPickerProps) {
  const [showInputs, setShowInputs] = useState(true);
  const strategies = listRigStrategies(engine);
  const activeSpec: RigStrategySpec | null = value && isRigStrategyId(value) ? RIG_STRATEGIES[value] : null;

  return (
    <div className="grid gap-1.5 rounded-lg border border-border bg-surface p-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">建模策略（视角与拓扑边界）</span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => setShowInputs((v) => !v)}
            className="border-0 bg-transparent p-0 text-[10px] text-primary-ink hover:underline disabled:opacity-50"
          >
            {showInputs ? "收起输入建议" : "输入建议"}
          </button>
          <button
            type="button"
            aria-pressed={value === ""}
            disabled={disabled}
            onClick={() => onChange("")}
            className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors disabled:opacity-50 ${
              value === ""
                ? "border-primary bg-primary-soft font-medium text-primary-ink"
                : "border-border bg-background text-muted hover:text-foreground"
            }`}
          >
            自动/不固定
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="选择建模策略">
        {strategies.map((spec) => {
          const selected = value === spec.id;
          return (
            <button
              key={spec.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              onClick={() => onChange(spec.id)}
              className={`flex flex-col items-start gap-1 rounded-md border p-2 text-left transition-colors disabled:opacity-50 ${
                selected
                  ? "border-primary bg-primary-soft text-primary-ink"
                  : "border-border bg-background text-foreground hover:border-border-strong"
              }`}
            >
              <div className="flex w-full items-center justify-between gap-1">
                <span className="text-[11px] font-semibold leading-tight">{spec.shortLabel}</span>
                <span
                  className={`shrink-0 rounded px-1 py-0.2 text-[9px] font-medium ${
                    selected ? "bg-background/80 text-primary-ink" : "bg-secondary text-muted"
                  }`}
                >
                  {spec.badge}
                </span>
              </div>
              <span className="line-clamp-2 text-[10px] leading-snug text-muted">{spec.tagline}</span>
            </button>
          );
        })}
      </div>

      {showInputs && (
        <div className="rounded border border-border/80 bg-background px-2 py-1.5 text-[10px] leading-relaxed text-muted">
          {activeSpec ? (
            <>
              <span className="font-medium text-foreground">建议输入：</span>
              {activeSpec.recommendedInputs}
            </>
          ) : (
            "未固定策略：沿用通用行业底层规范，AI 将按素材实际分层与对称度自行判断视角。"
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 工作台（拆图面板 / Spine 动作面板）内嵌建模策略栏：
 * 支持即时切换持久化、展开关键拓扑约束，并一键生成对应引擎的建模起步指令。
 */
export function RigStrategyBar({
  sessionId,
  engine,
  value,
  onChanged,
  attach,
  compact = false,
}: RigStrategyBarProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);

  const strategies = listRigStrategies(engine);
  const spec: RigStrategySpec | null = value && isRigStrategyId(value) ? RIG_STRATEGIES[value] : null;

  async function handleSelectChange(rawNext: string) {
    if (busy) return;
    const nextStrategy: RigStrategyId | null = rawNext ? (rawNext as RigStrategyId) : null;
    if (nextStrategy === (value ?? null)) return;
    setBusy(true);
    setError("");
    try {
      const updated = await updateSessionRigStrategy(sessionId, nextStrategy);
      onChanged(updated.rigStrategy);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="当前建模策略"
      className={`flex flex-col gap-1.5 rounded-lg border border-border bg-surface text-xs ${compact ? "p-2" : "p-2.5"}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
              spec ? "bg-primary-soft text-primary-ink" : "bg-secondary text-muted"
            }`}
          >
            {spec ? spec.shortLabel : "未固定策略"}
          </span>
          {spec && !compact && (
            <span className="truncate text-[10px] text-muted" title={spec.badge}>
              {spec.badge}
            </span>
          )}
        </div>
        <select
          aria-label="建模策略"
          disabled={busy}
          value={spec?.id ?? ""}
          onChange={(e) => void handleSelectChange(e.target.value)}
          className="h-7 min-w-[140px] flex-1 rounded border border-border-strong bg-background px-1.5 text-[11px] text-foreground disabled:opacity-60"
        >
          <option value="">未固定策略（通用规范）</option>
          {strategies.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </div>

      {spec ? (
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <button
            type="button"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((v) => !v)}
            className="border-0 bg-transparent p-0 text-[10px] text-primary-ink hover:underline"
          >
            {detailsOpen ? "▾ 收起策略约束" : "▸ 查看头耳/软布/视角约束"}
          </button>
          {attach && (
            <Button
              type="button"
              variant="outline"
              className="h-6 px-2 text-[10px]"
              disabled={busy}
              onClick={() => attach({ text: spec.quickStarterPrompt[engine] })}
            >
              按此策略生成建模指令
            </Button>
          )}
        </div>
      ) : (
        <div className="text-[10px] leading-relaxed text-muted">
          选择策略可锁定对称预检阈值、头耳拓扑与跨视角动作预警。
        </div>
      )}

      {detailsOpen && spec && (
        <dl className="m-0 grid gap-1 rounded border border-border/80 bg-background p-2 text-[10px] leading-relaxed [&_dd]:m-0 [&_dd]:text-foreground [&_dt]:font-semibold [&_dt]:text-muted">
          <div>
            <dt>建议输入</dt>
            <dd>{spec.recommendedInputs}</dd>
          </div>
          <div>
            <dt>头耳拓扑</dt>
            <dd>{spec.headTopologyRule}</dd>
          </div>
          <div>
            <dt>软布拓扑</dt>
            <dd>{spec.softClothRule}</dd>
          </div>
          <div>
            <dt>视角边界</dt>
            <dd>{spec.viewBoundaryRule}</dd>
          </div>
        </dl>
      )}

      {error && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded border border-danger/30 bg-danger-soft px-2 py-1 text-[10px] text-danger"
        >
          <span className="break-words">{error}</span>
          <button
            type="button"
            onClick={() => setError("")}
            className="shrink-0 border-0 bg-transparent p-0 text-[10px] text-danger hover:underline"
          >
            关闭
          </button>
        </div>
      )}
    </section>
  );
}

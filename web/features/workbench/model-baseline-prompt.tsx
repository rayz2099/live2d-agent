import { AlertTriangle, Settings2 } from "lucide-react";

/**
 * 模型档位软提示二次确认条：仅在低档位模型或低思考强度首次发送时展示，
 * 让画师在继续发送与调整模型之间做显式选择，不阻塞正常测试或应急使用。
 */
export function ModelBaselinePrompt({
  reason,
  onAdjustModel,
  onContinue,
}: {
  reason: string;
  onAdjustModel(): void;
  onContinue(): void;
}) {
  return (
    <div
      id="model-baseline-prompt"
      role="alert"
      aria-live="polite"
      className="mx-3 mb-2 flex shrink-0 flex-col gap-2 rounded-lg border border-warning/40 bg-warning-soft px-2.5 py-2 text-[11px] leading-snug text-warning"
    >
      <div className="flex items-start gap-1.5">
        <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 text-foreground">{reason}</span>
      </div>
      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={onAdjustModel}
          className="inline-flex cursor-pointer items-center gap-1 rounded border border-border-strong bg-background px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
        >
          <Settings2 size={11} aria-hidden="true" />
          <span>去调整模型</span>
        </button>
        <button
          type="button"
          onClick={onContinue}
          className="inline-flex cursor-pointer items-center rounded border border-warning/45 bg-warning/15 px-2.5 py-1 text-[11px] font-medium text-warning transition-colors hover:bg-warning/25"
        >
          仍然继续
        </button>
      </div>
    </div>
  );
}

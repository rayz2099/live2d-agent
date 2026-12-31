import { RotateCcw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

/** 轻量二次确认回退按钮：防止误点撤销多轮上下文，点击后原位切换为确认态并自动超时复位。 */
export function RewindMessageButton({
  disabled,
  onConfirm,
}: {
  disabled: boolean;
  onConfirm(): void;
}) {
  const [confirming, setConfirming] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);
  useEffect(() => () => clearTimer(), [clearTimer]);
  useEffect(() => {
    if (disabled && confirming) {
      clearTimer();
      setConfirming(false);
    }
  }, [clearTimer, confirming, disabled]);

  if (confirming) {
    return (
      <span className="inline-flex items-center gap-1">
        <button
          type="button"
          aria-label="确认回退"
          title="确认撤销该消息及后续上下文"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            clearTimer();
            setConfirming(false);
            onConfirm();
          }}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border-0 bg-danger-soft px-1.5 py-0.5 text-[11px] leading-none font-medium text-danger transition-colors hover:bg-danger/20"
        >
          <RotateCcw size={11} aria-hidden="true" />
          <span>确认回退？</span>
        </button>
        <button
          type="button"
          aria-label="取消回退"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            clearTimer();
            setConfirming(false);
          }}
          className="inline-flex shrink-0 cursor-pointer items-center rounded border-0 bg-transparent px-1 py-0.5 text-[11px] leading-none text-muted transition-colors hover:bg-accent hover:text-foreground"
        >
          取消
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      disabled={disabled}
      aria-label="回退到此消息前"
      title={disabled ? "请先停止当前生成后再回退" : "回退到此消息前（撤销该消息及后续上下文）"}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (disabled) return;
        clearTimer();
        setConfirming(true);
        timer.current = setTimeout(() => {
          timer.current = null;
          setConfirming(false);
        }, 4000);
      }}
      className="inline-flex shrink-0 cursor-pointer items-center rounded border-0 bg-transparent p-1 text-muted opacity-70 transition-[opacity,color,background-color] group-hover/msg:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 disabled:cursor-not-allowed disabled:opacity-35"
    >
      <RotateCcw size={11} aria-hidden="true" />
    </button>
  );
}

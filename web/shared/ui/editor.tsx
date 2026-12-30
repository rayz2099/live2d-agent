import type { MouseEventHandler, PointerEventHandler, ReactNode } from "react";

/** 检查器和对话栏共享紧凑标题密度，避免页面各自维护边线与高度。 */
export function PanelHeading({
  children,
  className = "",
  title,
  onPointerDown,
  onDoubleClick,
}: {
  children: ReactNode;
  className?: string;
  title?: string;
  onPointerDown?: PointerEventHandler<HTMLDivElement>;
  onDoubleClick?: MouseEventHandler<HTMLDivElement>;
}) {
  return (
    <div
      title={title}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      className={`flex h-9 min-w-0 shrink-0 items-center gap-1.5 border-b border-border pr-2 pl-3 text-primary-ink ${className}`}
    >
      {children}
    </div>
  );
}

/** 原生弹窗共享表单排版，保留调用方的提交和取消生命周期。 */
export const dialogClass = "m-auto w-[420px] max-w-[92vw] rounded-xl border border-border bg-background p-0 text-foreground shadow-[0_20px_50px_rgb(15_23_42/0.18)] backdrop:bg-slate-900/25 [&_form]:grid [&_form]:gap-3.5 [&_form]:p-5 [&_h3]:m-0 [&_h3]:text-[15px] [&_p]:text-muted [&_p]:leading-[1.8]";

/** 文件路径与项目名称共用输入约束，错误不清空用户已输入的内容。 */
export function FormField({ children }: { children: ReactNode }) {
  return <label className="grid gap-1 text-muted [&_input]:h-9 [&_input]:min-w-0 [&_input]:rounded-md [&_input]:border [&_input]:border-border-strong [&_input]:bg-surface [&_input]:px-2.5 [&_input]:text-foreground">{children}</label>;
}

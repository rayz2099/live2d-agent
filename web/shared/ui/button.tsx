import type { ComponentProps } from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";

// 基于 shadcn/ui Button；仅保留当前业务需要的变体，避免引入整套组件库。
const variants = cva("inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md border border-transparent text-xs font-medium whitespace-nowrap no-underline outline-none transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45", {
  variants: { variant: {
    default: "bg-primary text-primary-foreground hover:bg-primary/90",
    outline: "border-border-strong bg-background text-foreground hover:bg-accent",
    ghost: "bg-transparent text-foreground hover:bg-accent",
    tab: "h-9 rounded-none border-b-2 bg-transparent text-muted hover:bg-accent aria-selected:border-b-primary aria-selected:bg-transparent aria-selected:text-primary aria-pressed:border-b-primary aria-pressed:text-primary",
    stop: "h-[26px] border-danger/30 bg-background text-danger hover:border-danger hover:bg-danger-soft",
  } }, defaultVariants: { variant: "default" },
});

/** 统一紧凑尺寸及键盘焦点，链接和按钮保持相同的可见反馈。 */
export function Button({ className, variant, asChild = false, ...props }: ComponentProps<"button"> & VariantProps<typeof variants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "button";
  const classes = twMerge(clsx("h-8 px-3", variants({ variant }), className));
  return <Comp data-slot="button" className={classes} {...props} />;
}

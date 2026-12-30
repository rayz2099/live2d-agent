/**
 * Photoshop 风格左侧 36px 紧凑竖排图层工具栏：
 * 提供折叠开关、抓手、矩形选区、多边形套索、魔棒、画笔选区、橡皮擦、原画还原刷 (Y)、笔刷尺寸与 2×2 底色切换。
 */
import { useEffect } from "react";
import { Keyboard, PanelLeftClose } from "lucide-react";
import type { DecomposeBackdrop, DecomposeMaskTool } from "./decompose-controller";
import { isEditableOrChatTarget, PS_TOOL_SPECS, stepBrushRadius } from "./layer-ps-hotkeys";

const BACKDROPS: ReadonlyArray<{ id: DecomposeBackdrop; title: string; swatch: string }> = [
  { id: "checker", title: "棋盘透明底", swatch: "bg-[conic-gradient(#d8dce2_25%,#f4f6f9_0_50%,#d8dce2_0_75%,#f4f6f9_0)] bg-[length:8px_8px]" },
  { id: "dark", title: "深色底检查白边", swatch: "bg-[#1a1f28]" },
  { id: "white", title: "白底检查黑边", swatch: "bg-white" },
  { id: "green", title: "绿幕底检查羽尖漏底", swatch: "bg-[#13c74a]" },
];

export function LayerToolRail({
  tool,
  brushRadius,
  backdrop,
  disabled,
  readOnly = false,
  spacePanning,
  macTopFlush = false,
  disableGlobalHotkeys = false,
  onSelectTool,
  onChangeBrushRadius,
  onChangeBackdrop,
  onCollapse,
  onToggleShortcuts,
}: {
  tool: DecomposeMaskTool;
  brushRadius: number;
  backdrop: DecomposeBackdrop;
  disabled?: boolean;
  readOnly?: boolean;
  spacePanning?: boolean;
  /** macOS hiddenInset 下工具栏贴顶时，顶部让出 40px 无竖边框拖拽带以承接交通灯，避免压住折叠按钮。 */
  macTopFlush?: boolean;
  disableGlobalHotkeys?: boolean;
  onSelectTool(next: DecomposeMaskTool): void;
  onChangeBrushRadius(radius: number): void;
  onChangeBackdrop(next: DecomposeBackdrop): void;
  onCollapse?(): void;
  onToggleShortcuts?(): void;
}) {
  // 独立挂载时自行响应 PS 单键切工具；由 LayerPsWorkspace 托管时关闭以免重复绑定。
  useEffect(() => {
    if (disableGlobalHotkeys) return;
    const onKey = (e: KeyboardEvent) => {
      if (disabled || readOnly || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableOrChatTarget(e.target)) return;
      const upper = e.key.toUpperCase();
      const match = PS_TOOL_SPECS.find((spec) => spec.key === upper);
      if (match) {
        e.preventDefault();
        onSelectTool(match.id);
      } else if (e.key === "[") {
        e.preventDefault();
        onChangeBrushRadius(stepBrushRadius(brushRadius, -1));
      } else if (e.key === "]") {
        e.preventDefault();
        onChangeBrushRadius(stepBrushRadius(brushRadius, 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [disableGlobalHotkeys, disabled, readOnly, brushRadius, onSelectTool, onChangeBrushRadius]);

  const showBrushSizes = tool === "brush" || tool === "eraser" || tool === "restore";

  return (
    <nav
      aria-label="图层工具栏"
      data-testid="ps-tool-rail"
      className={
        macTopFlush
          ? "flex w-9 shrink-0 flex-col bg-surface"
          : "flex w-9 shrink-0 flex-col items-center gap-0.5 border-r border-border-strong bg-surface py-1"
      }
    >
      {macTopFlush && (
        <div
          data-mac-titlebar="true"
          data-testid="ps-tool-rail-mac-drag"
          className="desktop-titlebar-drag h-10 w-full shrink-0 border-b border-border bg-background/95"
          aria-hidden="true"
        />
      )}
      <div
        className={
          macTopFlush
            ? "flex min-h-0 flex-1 flex-col items-center gap-0.5 border-r border-border-strong bg-surface py-1"
            : "contents"
        }
      >
      {onCollapse && (
        <button
          type="button"
          aria-label="隐藏左侧工具栏"
          title="隐藏左侧工具栏 (Tab)"
          onClick={onCollapse}
          className="mb-0.5 flex h-7 w-7 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-secondary hover:text-slate-900"
        >
          <PanelLeftClose size={16} />
        </button>
      )}

      {PS_TOOL_SPECS.map((spec) => {
        const Icon = spec.icon;
        const active = spacePanning ? spec.id === "none" : tool === spec.id;
        const toolDisabled = (Boolean(disabled) || readOnly) && spec.id !== "none";
        const hintText = readOnly && spec.id !== "none"
          ? `${spec.label} (${spec.key})（只读模式：切至「编辑」后可用）`
          : `${spec.label} (${spec.key}) — ${spec.hint}`;
        return (
          <button
            key={spec.id}
            type="button"
            disabled={toolDisabled}
            aria-label={`${spec.label} (${spec.key})`}
            aria-pressed={active}
            title={hintText}
            onClick={() => onSelectTool(spec.id)}
            className={`relative flex h-7 w-7 items-center justify-center rounded-md border transition-colors ${
              active
                ? "border-primary bg-primary-soft text-primary-ink shadow-2xs"
                : "border-transparent bg-transparent text-slate-600 hover:bg-secondary hover:text-slate-900"
            } disabled:opacity-40`}
          >
            <Icon size={16} />
          </button>
        );
      })}

      {showBrushSizes && !readOnly && (
        <div className="mt-1 flex w-full flex-col items-center gap-0.5 border-t border-border pt-1">
          <button
            type="button"
            disabled={disabled}
            aria-label="放大笔刷"
            title="放大笔刷 (])"
            onClick={() => onChangeBrushRadius(stepBrushRadius(brushRadius, 1))}
            className="flex h-4 w-7 items-center justify-center rounded text-[10px] leading-none text-muted hover:bg-secondary hover:text-foreground disabled:opacity-40"
          >
            +
          </button>
          <span
            data-testid="ps-brush-radius-readout"
            title="当前笔刷半径（按 [ / ] 调节）"
            className="font-mono text-[9px] leading-none text-foreground tabular-nums"
          >
            {brushRadius}
          </span>
          <button
            type="button"
            disabled={disabled}
            aria-label="缩小笔刷"
            title="缩小笔刷 ([)"
            onClick={() => onChangeBrushRadius(stepBrushRadius(brushRadius, -1))}
            className="flex h-4 w-7 items-center justify-center rounded text-[10px] leading-none text-muted hover:bg-secondary hover:text-foreground disabled:opacity-40"
          >
            −
          </button>
        </div>
      )}

      <div className="mt-auto flex flex-col items-center gap-1 border-t border-border pt-1.5">
        <div className="grid grid-cols-2 gap-0.5">
          {BACKDROPS.map((b) => (
            <button
              key={b.id}
              type="button"
              aria-label={b.title}
              aria-pressed={backdrop === b.id}
              title={b.title}
              onClick={() => onChangeBackdrop(b.id)}
              className={`size-3.5 rounded-[2px] border ${b.swatch} ${
                backdrop === b.id ? "ring-1 ring-primary ring-offset-1" : "border-border-strong"
              }`}
            />
          ))}
        </div>
        {onToggleShortcuts && (
          <button
            type="button"
            aria-label="快捷键帮助 (?)"
            title="PS 快捷键速查 (?)"
            onClick={onToggleShortcuts}
            className="flex h-7 w-7 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-secondary hover:text-slate-900"
          >
            <Keyboard size={16} />
          </button>
        )}
      </div>
      </div>
    </nav>
  );
}

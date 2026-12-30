/**
 * 选区浮动 contextual 操作条：
 * 一键完成智能补图、提取新层（自动纹理补底）、擦除、还原原画与去杂边，支持 Cmd/Ctrl+J 触发提取表单。
 */
import { useEffect, useState } from "react";
import { Eraser, Layers, RotateCcw, Sparkles, WandSparkles, X } from "lucide-react";
import { formatPsKey } from "./layer-ps-hotkeys";

export function LayerSelectionBar({
  strokeCount,
  polygonCount,
  targetLayerName,
  busy,
  extractRequestTick = 0,
  onSmartInpaint,
  onExtractLayer,
  onErase,
  onRestore,
  onDefringe,
  onClear,
}: {
  strokeCount: number;
  polygonCount: number;
  targetLayerName: string;
  busy: boolean;
  extractRequestTick?: number;
  onSmartInpaint(mode: "auto" | "texture" | "generative"): void | Promise<void>;
  onExtractLayer(name: string, autoSmartInpaint: boolean): void | Promise<void>;
  onErase(): void | Promise<void>;
  onRestore(): void | Promise<void>;
  onDefringe(): void | Promise<void>;
  onClear(): void;
}) {
  const [extracting, setExtracting] = useState(false);
  const [layerName, setLayerName] = useState("");
  const [autoFill, setAutoFill] = useState(true);

  const hasSelection = strokeCount > 0 || polygonCount >= 3;

  // 响应 Cmd/Ctrl+J 等外部提取指令，自动打开命名输入框。
  useEffect(() => {
    if (extractRequestTick > 0 && hasSelection && !busy) {
      setLayerName(`${targetLayerName}-拆分`);
      setExtracting(true);
    }
  }, [extractRequestTick, hasSelection, busy, targetLayerName]);

  if (!hasSelection) return null;

  const badgeText = polygonCount >= 3 ? `多边形 ${polygonCount} 点` : `${strokeCount} 笔选区`;

  return (
    <div
      role="toolbar"
      aria-label="选区快捷操作"
      className="absolute bottom-2.5 left-1/2 z-20 flex max-w-[96%] -translate-x-1/2 items-center gap-1 overflow-x-auto whitespace-nowrap rounded-xl border border-border-strong bg-background/95 px-2 py-1.5 text-[11px] shadow-lg backdrop-blur"
    >
      <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[9px] text-muted">
        {targetLayerName} · {badgeText}
      </span>

      <button
        type="button"
        disabled={busy}
        title={`智能补图 (${formatPsKey("Shift+Backspace")} / Shift+F5)`}
        onClick={() => void onSmartInpaint("auto")}
        className="inline-flex h-6 items-center gap-1 rounded-md border border-primary bg-primary px-2 text-[10px] font-medium text-white hover:opacity-90 disabled:opacity-50"
      >
        <Sparkles size={11} /> 智能补图
      </button>

      {!extracting ? (
        <button
          type="button"
          disabled={busy}
          title={`提取新层并可选补底 (${formatPsKey("Ctrl+J")})`}
          onClick={() => {
            setLayerName(`${targetLayerName}-拆分`);
            setExtracting(true);
          }}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-border-strong bg-surface px-1.5 text-[10px] text-foreground hover:bg-secondary disabled:opacity-50"
        >
          <Layers size={11} /> 提取新层(+补底)
        </button>
      ) : (
        <form
          className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface px-1.5 py-0.5"
          onSubmit={(e) => {
            e.preventDefault();
            const nm = layerName.trim();
            if (!nm) return;
            setExtracting(false);
            void onExtractLayer(nm, autoFill);
          }}
        >
          <input
            aria-label="新图层名称"
            className="h-5 w-24 rounded border border-border bg-background px-1.5 text-[10px] text-foreground"
            value={layerName}
            onChange={(e) => setLayerName(e.target.value)}
            placeholder="新层名称"
            autoFocus
          />
          <label className="inline-flex items-center gap-0.5 text-[9px] text-muted">
            <input type="checkbox" checked={autoFill} onChange={(e) => setAutoFill(e.target.checked)} />
            补底
          </label>
          <button
            type="submit"
            disabled={busy || !layerName.trim()}
            className="h-5 rounded bg-primary px-1.5 text-[10px] text-white disabled:opacity-50"
          >
            确定
          </button>
          <button
            type="button"
            className="h-5 px-1 text-[10px] text-muted hover:text-foreground"
            onClick={() => setExtracting(false)}
          >
            取消
          </button>
        </form>
      )}

      <button
        type="button"
        disabled={busy}
        title={`擦除选区像素 (${formatPsKey("Backspace")})`}
        onClick={() => void onErase()}
        className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-surface px-1.5 text-[10px] text-foreground hover:bg-secondary disabled:opacity-50"
      >
        <Eraser size={11} /> 擦除
      </button>

      <button
        type="button"
        disabled={busy}
        title="从原画还原选区像素"
        onClick={() => void onRestore()}
        className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-surface px-1.5 text-[10px] text-foreground hover:bg-secondary disabled:opacity-50"
      >
        <RotateCcw size={11} /> 还原原画
      </button>

      <button
        type="button"
        disabled={busy}
        title="清理选区边缘杂色"
        onClick={() => void onDefringe()}
        className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-surface px-1.5 text-[10px] text-foreground hover:bg-secondary disabled:opacity-50"
      >
        <WandSparkles size={11} /> 去杂边
      </button>

      <button
        type="button"
        aria-label="清空选区"
        title={`取消选区 (${formatPsKey("Ctrl+D")} / Esc)`}
        onClick={onClear}
        className="inline-flex size-6 items-center justify-center rounded border border-transparent text-muted hover:bg-secondary hover:text-danger"
      >
        <X size={12} />
      </button>
    </div>
  );
}

/**
 * 拆图 PS 级污点巡检与人机共编清理子面板。
 *
 * 为何独立成组件：保持 decompose-panel.tsx 紧凑清晰，同时把「扫描孤岛 -> 肉眼核对/勾选 ->
 * 一键清微尘/擦除/还原/修补/去晕 -> 框选交 AI」全流程与后端 HTTP API 对齐。
 */

import { useEffect, useState } from "react";
import { Button } from "../../shared/ui/button";
import type { Attachment } from "./chat";
import type { DecomposeLayerItem } from "./decompose-api";
import {
  computeMaskStrokesBounds,
  type DecomposeController,
  type DecomposeMaskTool,
} from "./decompose-controller";

const QUICK_TOOLS: ReadonlyArray<[DecomposeMaskTool, string]> = [
  ["none", "抓手"],
  ["rect", "矩形"],
  ["brush", "画笔"],
];

export function DecomposeCleanupPane({
  ctrl,
  selectedLeaf,
  attach,
}: {
  ctrl: DecomposeController;
  selectedLeaf: DecomposeLayerItem | null;
  attach?: (value: Attachment) => void;
}) {
  const { busy, busyAction, latestCleanupInspect, maskStrokes, state } = ctrl;
  const [checkedIds, setCheckedIds] = useState<number[]>([]);
  const [showSecondary, setShowSecondary] = useState(false);
  const [featherPx, setFeatherPx] = useState(2);
  const [chokePx, setChokePx] = useState(0);
  const [decontaminatePx, setDecontaminatePx] = useState(2);
  const [alphaCutoff, setAlphaCutoff] = useState(10);
  const [localMsg, setLocalMsg] = useState("");

  useEffect(() => {
    setCheckedIds([]);
    setLocalMsg("");
  }, [latestCleanupInspect?.revId, latestCleanupInspect?.targetLyid, selectedLeaf?.lyid]);

  const inspect =
    latestCleanupInspect && selectedLeaf && latestCleanupInspect.targetLyid === selectedLeaf.lyid
      ? latestCleanupInspect
      : null;
  const visibleIslands = inspect
    ? inspect.islands.filter((isl) => isl.kind === "suspicious" || (showSecondary && isl.kind === "secondary_part"))
    : [];

  function toggleIsland(id: number) {
    setCheckedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function handleViewInspectSheet() {
    if (!inspect) return;
    ctrl.setPreviewCandidate({
      batchId: "cleanup-inspect",
      candidateIndex: inspect.targetLyid,
      previewUrl: inspect.previewUrl,
      label: `#${inspect.targetLyid} 污点巡检放大图`,
    });
  }

  function handleHandOffToAgent() {
    if (!attach || !selectedLeaf) return;
    const bounds = computeMaskStrokesBounds(maskStrokes, state?.canvas ?? null);
    const canvas = state?.canvas;
    const parts = [
      `请使用 PS 清理工具精修图层 #${selectedLeaf.lyid}（${selectedLeaf.name}）`,
    ];
    if (bounds && canvas && canvas.width > 0 && canvas.height > 0) {
      const b1000 = [
        Math.round((bounds.x / canvas.width) * 1000),
        Math.round((bounds.y / canvas.height) * 1000),
        Math.round(((bounds.x + bounds.width) / canvas.width) * 1000),
        Math.round(((bounds.y + bounds.height) / canvas.height) * 1000),
      ];
      parts.push(
        `重点区域 region_rect={x:${bounds.x},y:${bounds.y},width:${bounds.width},height:${bounds.height}} / bbox_1000=[${b1000.join(",")}]`,
      );
    }
    if (checkedIds.length > 0) {
      parts.push(`已勾选可疑孤岛 #${checkedIds.join(", #")}`);
    }
    parts.push("先调用 decompose_inspect_layer 或 decompose_run_script（调用 ctx.ops.inspectArtifacts）确认是否为抠图污渍（勿误删真实星屑/发丝），再批处理擦除或修补，最后调用 l2d_sync_psd 无损热刷图集。");
    attach({ text: parts.join("；") });
  }

  return (
    <div className="flex flex-col gap-2" data-testid="decompose-cleanup-pane">
      <div className="flex items-center justify-between gap-2 text-[10px] text-muted">
        <span className="truncate">
          目标图层：
          <b className="font-mono text-foreground">
            {selectedLeaf ? `#${selectedLeaf.lyid} ${selectedLeaf.name}` : "未选中叶子图层"}
          </b>
        </span>
      </div>

      {/* 1. 确定性巡检与微尘打底 */}
      <div className="flex flex-col gap-1.5 rounded border border-border bg-surface p-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            data-testid="cleanup-inspect-btn"
            className="h-7 px-2.5 text-[11px]"
            disabled={busy || !selectedLeaf}
            onClick={() => {
              if (!selectedLeaf) return;
              setLocalMsg("");
              void ctrl.inspectArtifacts({ targetLyid: selectedLeaf.lyid });
            }}
          >
            {busyAction === "cleanup-inspect" ? "扫描中…" : "扫描污点与色晕"}
          </Button>
          <Button
            data-testid="cleanup-auto-dust-btn"
            variant="outline"
            className="h-7 px-2 text-[11px]"
            disabled={busy || !selectedLeaf}
            onClick={() => {
              if (!selectedLeaf) return;
              setLocalMsg("");
              void ctrl.eraseRegion({ targetLyid: selectedLeaf.lyid, autoDust: true });
            }}
          >
            {busyAction === "cleanup-erase" ? "处理中…" : "一键清微尘"}
          </Button>
        </div>

        {inspect && (
          <div className="flex flex-col gap-1 rounded border border-border/80 bg-background p-1.5 text-[10px]">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono tabular-nums">
              <span>
                微尘 <b className="text-sky-500">{inspect.dustCount}</b>
              </span>
              <span>
                可疑 <b className="text-rose-500">{inspect.suspiciousCount}</b>
              </span>
              <span>
                次部件 <b className="text-amber-500">{inspect.secondaryPartCount}</b>
              </span>
              <span>
                色晕 <b>{inspect.edgeHaloPixels}px</b>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="cleanup-view-sheet-btn"
                className="border-0 bg-transparent p-0 text-[10px] font-medium text-primary hover:underline"
                onClick={handleViewInspectSheet}
              >
                查看放大审视图
              </button>
              {inspect.secondaryPartCount > 0 && (
                <label className="ml-auto flex cursor-pointer items-center gap-1 text-[10px] text-muted">
                  <input
                    type="checkbox"
                    checked={showSecondary}
                    onChange={(e) => setShowSecondary(e.target.checked)}
                  />
                  显示次部件
                </label>
              )}
            </div>
          </div>
        )}

        {inspect && visibleIslands.length > 0 && (
          <div className="flex flex-col gap-1">
            <div className="max-h-[132px] overflow-auto rounded border border-border bg-background p-1">
              {visibleIslands.slice(0, 60).map((isl) => {
                const checked = checkedIds.includes(isl.id);
                return (
                  <label
                    key={isl.id}
                    className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 font-mono text-[10px] hover:bg-accent"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleIsland(isl.id)}
                    />
                    <span className={isl.kind === "suspicious" ? "font-semibold text-rose-500" : "text-amber-500"}>
                      #{isl.id}
                    </span>
                    <span className="tabular-nums text-foreground">{isl.area}px</span>
                    <span className="tabular-nums text-muted">A:{isl.maxAlpha}</span>
                    <span className="ml-auto truncate tabular-nums text-muted">
                      ({isl.bbox[0]},{isl.bbox[1]})
                    </span>
                  </label>
                );
              })}
            </div>
            <Button
              data-testid="cleanup-delete-islands-btn"
              variant="outline"
              className="h-7 justify-center border-danger/50 text-[11px] text-danger hover:bg-danger-soft"
              disabled={busy || !selectedLeaf || checkedIds.length === 0}
              onClick={() => {
                if (!selectedLeaf || checkedIds.length === 0) return;
                setLocalMsg("");
                void ctrl.eraseRegion({ targetLyid: selectedLeaf.lyid, islandIds: checkedIds });
              }}
            >
              删除勾选孤岛 ({checkedIds.length})
            </Button>
          </div>
        )}
      </div>

      {/* 2. 画布选区 PS 手修 */}
      <div className="flex flex-col gap-1.5 rounded border border-border bg-surface p-1.5">
        <div className="flex flex-wrap items-center gap-1 text-[10px]">
          <span className="text-muted">选区工具：</span>
          {QUICK_TOOLS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={ctrl.maskTool === id}
              onClick={() => ctrl.setMaskTool(id)}
              className={`rounded border px-1.5 py-0.5 text-[10px] ${
                ctrl.maskTool === id
                  ? "border-primary bg-primary-soft font-medium text-primary-ink"
                  : "border-border bg-background text-muted hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
          <span className="ml-auto font-mono text-muted tabular-nums">
            {maskStrokes.length > 0 ? `${maskStrokes.length} 笔` : "未绘制"}
          </span>
          {maskStrokes.length > 0 && (
            <button
              type="button"
              className="border-0 bg-transparent p-0 text-[10px] text-danger hover:underline"
              onClick={() => ctrl.clearMaskStrokes()}
            >
              清空
            </button>
          )}
        </div>

        <label className="flex items-center gap-2 text-[10px] text-muted">
          <span className="shrink-0">羽化</span>
          <input
            type="range"
            min={0}
            max={24}
            value={featherPx}
            onChange={(e) => setFeatherPx(Number(e.target.value))}
            className="flex-1"
          />
          <span className="w-8 text-right font-mono tabular-nums text-foreground">{featherPx}px</span>
        </label>

        <div className="grid grid-cols-3 gap-1">
          <Button
            data-testid="cleanup-erase-selection-btn"
            variant="outline"
            className="h-7 px-1 text-[11px]"
            disabled={busy || !selectedLeaf || maskStrokes.length === 0}
            onClick={() => {
              if (!selectedLeaf) return;
              if (maskStrokes.length === 0) {
                setLocalMsg("请先在画布上框选或涂抹要擦除的区域");
                return;
              }
              setLocalMsg("");
              void ctrl.eraseRegion({
                targetLyid: selectedLeaf.lyid,
                maskStrokes,
                featherPx,
              });
            }}
          >
            擦除选区
          </Button>
          <Button
            data-testid="cleanup-restore-btn"
            variant="outline"
            className="h-7 px-1 text-[11px]"
            disabled={busy || !selectedLeaf || maskStrokes.length === 0}
            onClick={() => {
              if (!selectedLeaf) return;
              setLocalMsg("");
              void ctrl.restoreSource({
                targetLyid: selectedLeaf.lyid,
                maskStrokes,
                featherPx,
              });
            }}
          >
            原画还原
          </Button>
          <Button
            data-testid="cleanup-heal-btn"
            variant="outline"
            className="h-7 px-1 text-[11px]"
            disabled={busy || !selectedLeaf || maskStrokes.length === 0}
            onClick={() => {
              if (!selectedLeaf) return;
              setLocalMsg("");
              void ctrl.healPatch({
                targetLyid: selectedLeaf.lyid,
                maskStrokes,
              });
            }}
          >
            选区修补
          </Button>
        </div>
      </div>

      {/* 3. 边缘去色晕与收边 */}
      <div className="flex flex-col gap-1.5 rounded border border-border bg-surface p-1.5">
        <div className="grid grid-cols-3 gap-1.5">
          <label className="grid gap-0.5 text-[10px] text-muted">
            <span>收边(px)</span>
            <input
              aria-label="边缘收边像素"
              type="number"
              min={0}
              max={4}
              value={chokePx}
              onChange={(e) => setChokePx(Math.max(0, Math.min(4, Number(e.target.value) || 0)))}
              className="h-6 rounded border border-border-strong bg-background px-1 font-mono text-[11px]"
            />
          </label>
          <label className="grid gap-0.5 text-[10px] text-muted">
            <span>去色晕</span>
            <input
              aria-label="去色晕采样深度"
              type="number"
              min={0}
              max={6}
              value={decontaminatePx}
              onChange={(e) => setDecontaminatePx(Math.max(0, Math.min(6, Number(e.target.value) || 0)))}
              className="h-6 rounded border border-border-strong bg-background px-1 font-mono text-[11px]"
            />
          </label>
          <label className="grid gap-0.5 text-[10px] text-muted">
            <span>截断阈值</span>
            <input
              aria-label="透明残影截断阈值"
              type="number"
              min={0}
              max={80}
              value={alphaCutoff}
              onChange={(e) => setAlphaCutoff(Math.max(0, Math.min(80, Number(e.target.value) || 0)))}
              className="h-6 rounded border border-border-strong bg-background px-1 font-mono text-[11px]"
            />
          </label>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            data-testid="cleanup-defringe-btn"
            variant="outline"
            className="h-7 flex-1 justify-center text-[11px]"
            disabled={busy || !selectedLeaf}
            onClick={() => {
              if (!selectedLeaf) return;
              setLocalMsg("");
              void ctrl.defringeEdge({
                targetLyid: selectedLeaf.lyid,
                chokePx,
                decontaminatePx,
                alphaCutoff,
                ...(maskStrokes.length > 0 ? { maskStrokes } : {}),
              });
            }}
          >
            {busyAction === "cleanup-defringe"
              ? "去晕中…"
              : maskStrokes.length > 0
                ? "局部边缘去晕"
                : "整层边缘去晕"}
          </Button>
          {attach && (
            <Button
              data-testid="cleanup-handoff-ai-btn"
              variant="outline"
              className="h-7 px-2 text-[11px]"
              disabled={!selectedLeaf}
              onClick={handleHandOffToAgent}
            >
              框选交 AI 精修
            </Button>
          )}
        </div>
      </div>

      {localMsg && <div className="text-[10px] text-warning">{localMsg}</div>}
    </div>
  );
}

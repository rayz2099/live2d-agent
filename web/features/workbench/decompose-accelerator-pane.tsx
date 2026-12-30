import { useEffect, useMemo, useState } from "react";
import { Button } from "../../shared/ui/button";
import type { AcceleratorEngineInfo, DecomposeLayerItem } from "./decompose-api";
import { computeMaskStrokesBounds, type DecomposeController } from "./decompose-controller";

const CATEGORY_LABEL: Record<string, string> = {
  macro_layered: "宏观分层",
  anatomy_slots: "解剖槽位",
  segment_cutout: "精确抠图",
  inpaint_peel: "局部剥离",
};

const PHASE_LABEL: Record<string, string> = {
  queued: "排队等待 GPU",
  running: "启动推理进程",
  stage1: "Stage 1 视觉语义编码",
  stage2: "Stage 2 扩散分层生成",
  packaging: "画布校准与封装图层",
  importing: "配准写入 PSD 修订",
  done: "已完成",
  cancelled: "已取消",
  error: "失败",
};

const PRESET_LABEL: Record<string, string> = {
  rigging_11layers: "立绘 11 层拆件",
  bbox_6layers: "BBox 精确 6 层",
  summer_pool_7layers: "插画 7 层示例",
  christmas_poster_6layers: "海报 6 层示例",
};

function formatGpuSummary(gpu?: Record<string, unknown>): string | null {
  if (!gpu || gpu.available !== true) return null;
  const name = typeof gpu.name === "string" ? gpu.name.replace("NVIDIA GeForce ", "") : "GPU";
  const freeMb = typeof gpu.memoryFreeMb === "number" ? gpu.memoryFreeMb : null;
  const totalMb = typeof gpu.memoryTotalMb === "number" ? gpu.memoryTotalMb : null;
  if (freeMb !== null && totalMb !== null) {
    return `${name} · 空闲 ${(freeMb / 1024).toFixed(1)} / ${(totalMb / 1024).toFixed(1)} GiB`;
  }
  return name;
}

/**
 * 拆图面板独立 MCP 加速器区：
 * 展示实时探活/显存/引擎分类、动态能力表单（分辨率/层数/量化/模板/0-999 BBox 插入）与异步任务进度/取消。
 */
export function DecomposeAcceleratorPane({
  ctrl,
  selectedLeaf,
}: {
  ctrl: DecomposeController;
  selectedLeaf: DecomposeLayerItem | null;
}) {
  const { state, busy, acceleratorsHealth, healthLoading, activeAccelJob } = ctrl;
  const accList = state?.accelerators ?? [];

  const [accName, setAccName] = useState("");
  const [engineId, setEngineId] = useState("");
  const [accUseTarget, setAccUseTarget] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [resolution, setResolution] = useState(512);
  const [numLayers, setNumLayers] = useState(6);
  const [ditQuant, setDitQuant] = useState<"int8" | "none">("int8");
  const [preset, setPreset] = useState("");
  const [seed, setSeed] = useState(42);
  const [reuseEmbeds, setReuseEmbeds] = useState(true);
  const [preserveSourcePixels, setPreserveSourcePixels] = useState(true);
  const [maskOnly, setMaskOnly] = useState(false);
  const [preserveSourceAlpha, setPreserveSourceAlpha] = useState(true);
  const [exclusiveOwnership, setExclusiveOwnership] = useState(false);
  const [autoOrderLayers, setAutoOrderLayers] = useState(true);
  const [useSelectionRoi, setUseSelectionRoi] = useState(false);
  const [localError, setLocalError] = useState("");

  useEffect(() => {
    if (accList.length > 0 && !accList.includes(accName)) {
      setAccName(accList[0]!);
    }
  }, [accList, accName]);

  useEffect(() => {
    if (accList.length > 0 && acceleratorsHealth.length === 0 && !healthLoading) {
      void ctrl.refreshAcceleratorsHealth();
    }
  }, [accList.length]);

  const currentHealth = useMemo(
    () => acceleratorsHealth.find((h) => h.name === accName) ?? null,
    [acceleratorsHealth, accName],
  );
  const engines: AcceleratorEngineInfo[] = currentHealth?.engines ?? [];

  useEffect(() => {
    if (engines.length === 0) {
      setEngineId("");
      return;
    }
    if (!engines.some((e) => e.id === engineId)) {
      const preferred =
        engines.find((e) => e.id === currentHealth?.defaultEngine && e.available) ??
        engines.find((e) => e.available) ??
        engines[0]!;
      setEngineId(preferred.id);
      if (preferred.defaultResolution) setResolution(preferred.defaultResolution);
    }
  }, [engines, currentHealth?.defaultEngine, engineId]);

  const selectedEngine = useMemo(
    () => engines.find((e) => e.id === engineId) ?? null,
    [engines, engineId],
  );
  const isMacroLayered = !selectedEngine || selectedEngine.category === "macro_layered";
  const supportsPrompt = selectedEngine ? Boolean(selectedEngine.supportsPrompt) : true;
  const supportsBbox = selectedEngine ? Boolean(selectedEngine.supportsBbox) : false;
  const resOptions =
    selectedEngine?.resolutions && selectedEngine.resolutions.length > 0
      ? selectedEngine.resolutions
      : [512, 1024];
  const presets = selectedEngine?.presets ?? [];

  function insertBboxFromSelection() {
    const canvas = state?.canvas;
    if (!canvas) return;
    const bounds = computeMaskStrokesBounds(ctrl.maskStrokes, canvas);
    if (!bounds) {
      setLocalError("请先在画布使用「矩形」或「画笔」工具圈出目标区域");
      return;
    }
    setLocalError("");
    const x1 = Math.max(0, Math.min(999, Math.round((bounds.x / canvas.width) * 1000)));
    const y1 = Math.max(0, Math.min(999, Math.round((bounds.y / canvas.height) * 1000)));
    const x2 = Math.max(x1 + 1, Math.min(999, Math.round(((bounds.x + bounds.width) / canvas.width) * 1000)));
    const y2 = Math.max(y1 + 1, Math.min(999, Math.round(((bounds.y + bounds.height) / canvas.height) * 1000)));
    const snippet = `bbox [${x1}, ${y1}, ${x2}, ${y2}] (normalized 0-999 coordinates on a 1000x1000 scale, xyxy)`;
    setPrompt((prev) => (prev.trim() ? `${prev.trim()}\n${snippet}` : snippet));
  }

  const selectionBounds = useMemo(
    () => computeMaskStrokesBounds(ctrl.maskStrokes, state?.canvas ?? null),
    [ctrl.maskStrokes, state?.canvas],
  );

  function buildEngineOptions(): Record<string, unknown> {
    const options: Record<string, unknown> = { resolution, seed };
    if (isMacroLayered) {
      options.num_layers = numLayers;
      options.dit_quant = resolution >= 1024 || numLayers >= 7 ? "int8" : ditQuant;
      options.reuse_embeds = reuseEmbeds;
      if (preset && !prompt.trim()) options.preset = preset;
    }
    return options;
  }

  async function submitJob() {
    if (!accName) {
      setLocalError("未选择可用的 MCP 加速器");
      return;
    }
    if (selectedEngine && !selectedEngine.available) {
      setLocalError(selectedEngine.error ?? `引擎 ${selectedEngine.id} 当前不可用`);
      return;
    }
    if (useSelectionRoi && !selectionBounds) {
      setLocalError("已勾选「仅推理画布选区 ROI」，请先在画布用矩形或画笔圈出区域");
      return;
    }
    setLocalError("");
    const targetLyid = accUseTarget && selectedLeaf ? selectedLeaf.lyid : undefined;
    await ctrl.startAccelerateJob({
      acceleratorName: accName,
      engine: selectedEngine?.id || undefined,
      targetLyid,
      prompt: prompt.trim() || undefined,
      roiRect: useSelectionRoi && selectionBounds ? selectionBounds : undefined,
      preserveSourcePixels: maskOnly ? false : preserveSourcePixels,
      maskOnly,
      preserveSourceAlpha,
      exclusiveOwnership,
      autoOrderLayers,
      options: buildEngineOptions(),
    });
  }

  async function submitRegenerateSelected() {
    if (!selectedLeaf || !accName) return;
    if (selectedEngine && !selectedEngine.available) {
      setLocalError(selectedEngine.error ?? `引擎 ${selectedEngine.id} 当前不可用`);
      return;
    }
    setLocalError("");
    await ctrl.regenerateLayer({
      targetLyid: selectedLeaf.lyid,
      acceleratorName: accName,
      engine: selectedEngine?.id || undefined,
      prompt: prompt.trim() || undefined,
      sourceMode: "original",
      options: buildEngineOptions(),
      preserveSourcePixels: maskOnly ? false : preserveSourcePixels,
      maskOnly,
      preserveSourceAlpha,
      exclusiveOwnership,
    });
  }

  const jobRunning = Boolean(
    activeAccelJob &&
      (activeAccelJob.status === "queued" ||
        activeAccelJob.status === "running" ||
        activeAccelJob.status === "importing"),
  );

  if (accList.length === 0) {
    return (
      <div className="rounded-md border border-border bg-surface p-2.5 text-[11px] leading-relaxed text-muted">
        尚未在 <code className="rounded bg-secondary px-1 font-mono">config.yaml</code> 或 Settings 中配置统一拆图 MCP（
        <code className="rounded bg-secondary px-1 font-mono">decompose.accelerators</code>
        ）。可前往设置页添加 <code className="rounded bg-secondary px-1 font-mono">http://127.0.0.1:18420/mcp</code>，
        或继续使用内置「剥离 / 原位补底」搭配 Google Nano Banana。
      </div>
    );
  }

  const gpuText = formatGpuSummary(currentHealth?.gpu);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] text-muted">统一拆图 MCP 服务</span>
        <button
          type="button"
          className="border-0 bg-transparent p-0 text-[10px] text-primary hover:underline disabled:opacity-50"
          disabled={healthLoading}
          onClick={() => void ctrl.refreshAcceleratorsHealth()}
        >
          {healthLoading ? "探测中…" : "刷新状态"}
        </button>
      </div>

      <select
        aria-label="选择 MCP 加速器"
        className="h-7 rounded border border-border-strong bg-surface px-1.5 text-[11px] text-foreground"
        value={accName}
        onChange={(e) => setAccName(e.target.value)}
      >
        {accList.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>

      {currentHealth && (
        <div className="flex flex-col gap-1 rounded border border-border bg-surface px-2 py-1.5 text-[10px]">
          <div className="flex items-center justify-between gap-2">
            <span className={currentHealth.reachable ? "font-medium text-emerald-700 dark:text-emerald-300" : "font-medium text-danger"}>
              {currentHealth.reachable ? "在线" : "离线"} · {currentHealth.status}
            </span>
            <span className="font-mono text-muted tabular-nums">
              {currentHealth.latencyMs}ms{currentHealth.supportsAsync ? " · 异步" : ""}
            </span>
          </div>
          {gpuText && <div className="font-mono text-muted">{gpuText}</div>}
          {currentHealth.error && <div className="break-words text-danger">{currentHealth.error}</div>}
        </div>
      )}

      {engines.length > 0 && (
        <label className="grid gap-0.5 text-[10px] text-muted">
          <span>拆图引擎（按能力分类）</span>
          <select
            aria-label="选择拆图引擎"
            className="h-7 rounded border border-border-strong bg-surface px-1.5 text-[11px] text-foreground"
            value={engineId}
            onChange={(e) => {
              const next = engines.find((item) => item.id === e.target.value);
              setEngineId(e.target.value);
              if (next?.defaultResolution) setResolution(next.defaultResolution);
            }}
          >
            {engines.map((eng) => (
              <option key={eng.id} value={eng.id} disabled={!eng.available}>
                [{CATEGORY_LABEL[eng.category] ?? eng.category}] {eng.name}
                {eng.available ? "" : " (不可用)"}
              </option>
            ))}
          </select>
          {selectedEngine?.description && <span className="text-[10px] text-subtle">{selectedEngine.description}</span>}
        </label>
      )}

      <div className="grid grid-cols-2 gap-1.5">
        <label className="grid gap-0.5 text-[10px] text-muted">
          <span>分辨率</span>
          <select
            aria-label="拆图分辨率"
            className="h-7 rounded border border-border-strong bg-surface px-1.5 font-mono text-[11px] text-foreground"
            value={resolution}
            onChange={(e) => setResolution(Number(e.target.value))}
          >
            {resOptions.map((r) => (
              <option key={r} value={r}>
                {r}px{r <= 512 ? " (快速)" : r >= 1024 ? " (高清)" : ""}
              </option>
            ))}
          </select>
        </label>
        {isMacroLayered ? (
          <label className="grid gap-0.5 text-[10px] text-muted">
            <span>图层数</span>
            <input
              aria-label="拆图层数"
              type="number"
              min={2}
              max={selectedEngine?.maxLayers ?? 12}
              className="h-7 rounded border border-border-strong bg-surface px-1.5 font-mono text-[11px] text-foreground"
              value={numLayers}
              onChange={(e) => setNumLayers(Math.max(2, Math.min(12, Number(e.target.value) || 6)))}
            />
          </label>
        ) : (
          <label className="grid gap-0.5 text-[10px] text-muted">
            <span>Seed</span>
            <input
              aria-label="随机种子"
              type="number"
              min={0}
              className="h-7 rounded border border-border-strong bg-surface px-1.5 font-mono text-[11px] text-foreground"
              value={seed}
              onChange={(e) => setSeed(Math.max(0, Number(e.target.value) || 0))}
            />
          </label>
        )}
      </div>

      {isMacroLayered && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-muted">
          <label className="flex items-center gap-1">
            <span>量化</span>
            <select
              aria-label="DiT 量化模式"
              className="h-6 rounded border border-border-strong bg-surface px-1 font-mono text-[10px] text-foreground"
              value={resolution >= 1024 || numLayers >= 7 ? "int8" : ditQuant}
              disabled={resolution >= 1024 || numLayers >= 7}
              onChange={(e) => setDitQuant(e.target.value === "none" ? "none" : "int8")}
            >
              <option value="int8">int8 (稳显存)</option>
              <option value="none">bf16 (仅512小层)</option>
            </select>
          </label>
          <label className="flex cursor-pointer items-center gap-1 text-foreground">
            <input
              type="checkbox"
              checked={reuseEmbeds}
              onChange={(e) => setReuseEmbeds(e.target.checked)}
            />
            <span>复用编码缓存</span>
          </label>
        </div>
      )}

      <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-foreground">
        <input
          type="checkbox"
          checked={accUseTarget}
          disabled={!selectedLeaf}
          onChange={(e) => setAccUseTarget(e.target.checked)}
        />
        <span>
          仅作用于当前选中层
          {selectedLeaf ? ` (#${selectedLeaf.lyid} ${selectedLeaf.name})` : "（请先选中叶子层）"}
        </span>
      </label>

      {supportsPrompt && (
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-muted">
            <span>Layer Plan / 提示词（可选）</span>
            {supportsBbox && (
              <button
                type="button"
                data-testid="insert-bbox-btn"
                className="border-0 bg-transparent p-0 text-[10px] text-primary hover:underline"
                onClick={insertBboxFromSelection}
              >
                插入选区 BBox (0-999)
              </button>
            )}
          </div>
          {presets.length > 0 && (
            <select
              aria-label="选择拆层模板"
              className="h-6 rounded border border-border-strong bg-surface px-1.5 text-[10px] text-foreground"
              value={preset}
              onChange={(e) => setPreset(e.target.value)}
            >
              <option value="">不使用预设模板（按层数自动生成）</option>
              {presets.map((p) => (
                <option key={p} value={p}>
                  {PRESET_LABEL[p] ?? p}
                </option>
              ))}
            </select>
          )}
          <textarea
            aria-label="MCP 加速器提示词"
            rows={3}
            className="rounded border border-border-strong bg-surface p-1.5 text-[11px] text-foreground"
            placeholder="例如：Layer 1: Front Hair. ... 或点击上方「插入选区 BBox (0-999)」"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </div>
      )}

      {localError && <div className="text-[10px] text-danger">{localError}</div>}

      {activeAccelJob && (
        <div
          data-testid="accel-job-status"
          className="flex flex-col gap-1 rounded border border-primary/30 bg-primary-soft/50 px-2 py-1.5 text-[10px]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {PHASE_LABEL[activeAccelJob.phase] ?? activeAccelJob.phase}
              {activeAccelJob.engine ? ` · ${activeAccelJob.engine}` : ""}
            </span>
            <span className="font-mono text-muted tabular-nums">{activeAccelJob.elapsedSec.toFixed(1)}s</span>
          </div>
          {activeAccelJob.queuePosition && activeAccelJob.queuePosition > 1 ? (
            <div className="text-muted">前方排队：第 {activeAccelJob.queuePosition} 位</div>
          ) : null}
          {activeAccelJob.error && <div className="break-words text-danger">{activeAccelJob.error}</div>}
          {jobRunning && (
            <Button
              type="button"
              variant="outline"
              className="mt-0.5 h-6 justify-center text-[10px] text-danger"
              onClick={() => void ctrl.cancelAccelerateJob(activeAccelJob.jobId)}
            >
              取消拆图任务
            </Button>
          )}
        </div>
      )}

      <div className="grid grid-cols-2 gap-x-2 gap-y-1 rounded border border-border/80 bg-surface p-2 text-[10px] text-foreground">
        <label className="flex cursor-pointer items-center gap-1">
          <input
            type="checkbox"
            checked={preserveSourcePixels}
            disabled={maskOnly}
            onChange={(e) => {
              setPreserveSourcePixels(e.target.checked);
              if (e.target.checked) setMaskOnly(false);
            }}
          />
          <span>原图像素回填</span>
        </label>
        <label className="flex cursor-pointer items-center gap-1">
          <input
            type="checkbox"
            checked={maskOnly}
            onChange={(e) => {
              setMaskOnly(e.target.checked);
              if (e.target.checked) setPreserveSourcePixels(false);
            }}
          />
          <span>仅提取遮罩</span>
        </label>
        <label className="flex cursor-pointer items-center gap-1">
          <input
            type="checkbox"
            checked={preserveSourceAlpha}
            onChange={(e) => setPreserveSourceAlpha(e.target.checked)}
          />
          <span>保留原始 Alpha</span>
        </label>
        <label className="flex cursor-pointer items-center gap-1">
          <input
            type="checkbox"
            checked={exclusiveOwnership}
            onChange={(e) => setExclusiveOwnership(e.target.checked)}
          />
          <span>去重归属</span>
        </label>
        <label className="flex cursor-pointer items-center gap-1">
          <input
            type="checkbox"
            checked={autoOrderLayers}
            onChange={(e) => setAutoOrderLayers(e.target.checked)}
          />
          <span>自动校正层序</span>
        </label>
        <label className="flex cursor-pointer items-center gap-1">
          <input
            type="checkbox"
            checked={useSelectionRoi}
            disabled={!selectionBounds}
            onChange={(e) => setUseSelectionRoi(e.target.checked)}
          />
          <span>{selectionBounds ? "仅推理选区 ROI" : "仅推理选区(无)"}</span>
        </label>
      </div>

      <Button
        type="button"
        data-testid="run-accelerate-btn"
        className="h-6 justify-center text-[10px]"
        disabled={busy || jobRunning || (selectedEngine ? !selectedEngine.available : false)}
        onClick={() => void submitJob()}
      >
        {jobRunning
          ? "异步拆层运行中…"
          : `运行 ${selectedEngine ? selectedEngine.id : accName}`}
      </Button>

      {selectedLeaf && (
        <Button
          type="button"
          variant="outline"
          data-testid="regenerate-layer-btn"
          className="h-6 justify-center text-[10px]"
          disabled={busy || jobRunning || (selectedEngine ? !selectedEngine.available : false)}
          onClick={() => void submitRegenerateSelected()}
        >
          仅重拆当前选中层 (#{selectedLeaf.lyid})
        </Button>
      )}
    </div>
  );
}

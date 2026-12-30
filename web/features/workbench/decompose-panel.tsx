import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../shared/ui/button";
import type { Attachment } from "./chat";
import type { SessionImageItem } from "./decompose-api";
import {
  computeMaskStrokesBounds,
  findDecomposeLayer,
  flattenDecomposeLayers,
  type DecomposeController,
  type DecomposeMaskTool,
} from "./decompose-controller";
import { DecomposeAcceleratorPane } from "./decompose-accelerator-pane";
import { DecomposeCleanupPane } from "./decompose-cleanup-pane";
import { DecomposeLayerTree } from "./decompose-layer-tree";
import { RigStrategyBar } from "./rig-strategy-selector";
import {
  DecomposeBatchesSection,
  DecomposePoseStressCard,
  DecomposePreflightCard,
  DecomposeRsiCard,
} from "./decompose-review";

type ActionTab = "peel" | "inpaint" | "variant" | "cleanup" | "accelerate";

const ACTION_TABS: ReadonlyArray<[ActionTab, string]> = [
  ["peel", "剥离 (Peel)"],
  ["inpaint", "原位补底"],
  ["variant", "生成变体"],
  ["cleanup", "修图清理"],
  ["accelerate", "MCP 加速器"],
];

type GenerateVariantRole = "variant" | "prop";

const VARIANT_ROLE_OPTS: ReadonlyArray<[GenerateVariantRole, string]> = [
  ["variant", "变体 (variant)"],
  ["prop", "道具 (prop)"],
];

const MASK_QUICK_OPTS: ReadonlyArray<[DecomposeMaskTool, string]> = [
  ["none", "无选区"],
  ["rect", "矩形"],
  ["brush", "画笔"],
];

/** 复用的会话参考图下拉选择器，关联已落盘的对话图片供拆图与补底调用。 */
function ReferenceImagePicker({
  images,
  value,
  onChange,
}: {
  images: SessionImageItem[];
  value: string;
  onChange(next: string): void;
}) {
  return (
    <label className="grid gap-1 text-[10px] text-muted">
      <span>参考图（可选）</span>
      <select
        aria-label="选择会话参考图"
        className="h-7 rounded border border-border-strong bg-background px-1.5 text-[11px] text-foreground"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">不使用参考图</option>
        {images.map((img) => (
          <option key={img.id} value={img.id}>
            {img.filename} ({img.width}×{img.height})
          </option>
        ))}
      </select>
      {images.length === 0 && (
        <span className="text-[10px] text-subtle">在右侧 AI 对话发送图片后会自动落盘并出现在此列表</span>
      )}
    </label>
  );
}

/** 与中心画布联动的选区开关条，提示画师可先框选/涂抹再执行剥离或补底。 */
function MaskQuickControls({ ctrl }: { ctrl: DecomposeController }) {
  return (
    <div className="flex flex-wrap items-center gap-1 rounded border border-border/80 bg-surface px-1.5 py-1 text-[10px]">
      <span className="text-muted">画布选区：</span>
      {MASK_QUICK_OPTS.map(([id, label]) => (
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
        {ctrl.maskStrokes.length > 0 ? `已标 ${ctrl.maskStrokes.length} 笔` : "未标记"}
      </span>
      {ctrl.maskStrokes.length > 0 && (
        <button
          type="button"
          className="border-0 bg-transparent p-0 text-[10px] text-danger hover:underline"
          onClick={() => ctrl.clearMaskStrokes()}
        >
          清空
        </button>
      )}
    </div>
  );
}

/**
 * 拆图与编辑态 PSD 统一左侧检查器面板：
 * 同时装配在 Live2D 与 Spine 工作台，承载单层提醒、修订回滚、图层树编辑、剥离/补底/变体/MCP 操作、候选采纳与 RSI 质量门禁。
 */
export function DecomposePanel({
  ctrl,
  attach,
}: {
  ctrl: DecomposeController;
  attach?: (value: Attachment) => void;
}) {
  const { state, loading, busy, busyAction, error, statusNote, selectedLyid, referenceImages } = ctrl;
  const sourceInputRef = useRef<HTMLInputElement>(null);
  const missingSource = Boolean(state && !state.initialized && state.hasSourceAsset === false);

  const [actionTab, setActionTab] = useState<ActionTab>("peel");
  const [peelName, setPeelName] = useState("");
  const [peelGroup, setPeelGroup] = useState("");
  const [peelPrompt, setPeelPrompt] = useState("");
  const [peelRefId, setPeelRefId] = useState("");
  const [peelCount, setPeelCount] = useState(2);

  const [inpaintOccluders, setInpaintOccluders] = useState<number[]>([]);
  const [inpaintPrompt, setInpaintPrompt] = useState("");
  const [inpaintRefId, setInpaintRefId] = useState("");
  const [inpaintCount, setInpaintCount] = useState(2);

  const [variantName, setVariantName] = useState("");
  const [variantRole, setVariantRole] = useState<GenerateVariantRole>("variant");
  const [variantRoi, setVariantRoi] = useState({ x: 0, y: 0, width: 512, height: 512 });
  const [variantPrompt, setVariantPrompt] = useState("");
  const [variantRefId, setVariantRefId] = useState("");
  const [variantCount, setVariantCount] = useState(2);

  const [localError, setLocalError] = useState("");

  const flatNodes = useMemo(() => (state ? flattenDecomposeLayers(state.layers) : []), [state]);
  const leafLayers = useMemo(() => flatNodes.filter((n) => n.item.kind === "layer").map((n) => n.item), [flatNodes]);
  const selectedNode = useMemo(
    () => (state ? findDecomposeLayer(state.layers, selectedLyid) : null),
    [state, selectedLyid],
  );
  const selectedLeaf = selectedNode?.kind === "layer" ? selectedNode : null;

  useEffect(() => {
    if (!state?.canvas) return;
    setVariantRoi((prev) => {
      if (prev.width > 0 && prev.height > 0 && prev.width <= state.canvas!.width && prev.height <= state.canvas!.height) {
        return prev;
      }
      const w = Math.min(512, state.canvas!.width);
      const h = Math.min(512, state.canvas!.height);
      return { x: 0, y: 0, width: w, height: h };
    });
  }, [state?.canvas?.width, state?.canvas?.height]);

  useEffect(() => {
    if (selectedLeaf) {
      setInpaintOccluders((prev) => prev.filter((id) => id !== selectedLeaf.lyid));
    }
  }, [selectedLeaf?.lyid]);

  function fillVariantRoiFromStrokes() {
    const bounds = computeMaskStrokesBounds(ctrl.maskStrokes, state?.canvas ?? null);
    if (!bounds) {
      setLocalError("画布上尚未绘制有效选区，请先用矩形或画笔圈出变体位置");
      return;
    }
    setLocalError("");
    setVariantRoi(bounds);
  }

  function fillVariantRoiFullCanvas() {
    if (!state?.canvas) return;
    setLocalError("");
    setVariantRoi({ x: 0, y: 0, width: state.canvas.width, height: state.canvas.height });
  }

  async function submitPeel() {
    if (!selectedLeaf) {
      setLocalError("请先在图层树中选择一个叶子像素图层作为剥离目标");
      return;
    }
    const partName = peelName.trim();
    const prompt = peelPrompt.trim();
    if (!partName || !prompt) {
      setLocalError("请填写要剥离的部件名与底层补全提示词");
      return;
    }
    setLocalError("");
    const groupName = peelGroup.trim() || undefined;
    const referenceImageId = peelRefId || undefined;
    await ctrl.peel({
      targetLyid: selectedLeaf.lyid,
      partName,
      groupName,
      prompt,
      referenceImageId,
      candidateCount: peelCount,
    });
  }

  async function submitInpaint() {
    if (!selectedLeaf) {
      setLocalError("请先在图层树中选择一个叶子像素图层执行原位补底");
      return;
    }
    const prompt = inpaintPrompt.trim();
    if (!prompt) {
      setLocalError("请填写原位补底提示词");
      return;
    }
    setLocalError("");
    const occluderLyids = inpaintOccluders.length > 0 ? inpaintOccluders : undefined;
    const referenceImageId = inpaintRefId || undefined;
    await ctrl.inpaint({
      targetLyid: selectedLeaf.lyid,
      occluderLyids,
      prompt,
      referenceImageId,
      candidateCount: inpaintCount,
    });
  }

  async function submitVariant() {
    const name = variantName.trim();
    const prompt = variantPrompt.trim();
    if (!name || !prompt) {
      setLocalError("请填写变体/道具名称与生成提示词");
      return;
    }
    if (variantRoi.width <= 0 || variantRoi.height <= 0) {
      setLocalError("ROI 宽高必须大于 0");
      return;
    }
    setLocalError("");
    const referenceImageId = variantRefId || undefined;
    await ctrl.variant({
      name,
      variantRole,
      roiRect: variantRoi,
      prompt,
      referenceImageId,
      candidateCount: variantCount,
    });
  }

  if (!ctrl.sessionId) {
    return <div className="p-3 text-xs text-muted">打开或新建项目后使用拆图工作台</div>;
  }

  const combinedErr = localError || error;
  const preflight = state?.latestPreflight ?? null;
  const poseStress = state?.latestPoseStress ?? null;
  const backdropKind = preflight?.backdrop.kind;
  const isChromaBackdrop = backdropKind === "chroma_green" || backdropKind === "chroma_blue";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-2 text-xs">
      {ctrl.engine && (
        <RigStrategyBar
          sessionId={ctrl.sessionId}
          engine={ctrl.engine}
          value={ctrl.rigStrategy}
          onChanged={(next) => ctrl.setRigStrategy(next)}
          attach={attach}
        />
      )}

      {combinedErr && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-md border border-danger/30 bg-danger-soft px-2.5 py-2 text-[11px] text-danger"
        >
          <span className="break-words">{combinedErr}</span>
          <button
            type="button"
            className="shrink-0 border-0 bg-transparent p-0 text-[10px] text-danger hover:underline"
            onClick={() => {
              setLocalError("");
              ctrl.clearError();
            }}
          >
            关闭
          </button>
        </div>
      )}

      {statusNote && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-md border border-primary/20 bg-primary-soft/70 px-2.5 py-1.5 text-[11px] text-primary-ink"
        >
          <span className="truncate">{statusNote}</span>
          <button
            type="button"
            className="shrink-0 border-0 bg-transparent p-0 text-[10px] text-muted hover:text-foreground"
            onClick={() => ctrl.clearStatus()}
          >
            收起
          </button>
        </div>
      )}

      {loading && !state && <div className="p-3 text-center text-muted">正在读取拆图与编辑态 PSD 状态…</div>}

      {state?.isFlatSingleLayer && (
        <section
          role="region"
          aria-label="单层原画提醒"
          className="flex flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning-soft p-2.5 text-[11px]"
        >
          <div className="font-semibold text-warning">单层原画提醒</div>
          <p className="m-0 leading-relaxed text-foreground">当前素材为单层原画，建议先完成拆图与补底再绑定</p>
          {!state.initialized && (
            <Button
              className="h-7 justify-center text-[11px]"
              disabled={busy}
              onClick={() => void ctrl.init()}
            >
              {busyAction === "init" ? "初始化中…" : "初始化编辑态 PSD"}
            </Button>
          )}
        </section>
      )}

      {state && !state.initialized && !state.isFlatSingleLayer && (
        <section className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-2.5 text-[11px]">
          <div className="font-semibold text-foreground">
            {missingSource ? "尚未导入拆图原画" : "尚未初始化编辑态 PSD"}
          </div>
          <p className="m-0 text-muted">
            {missingSource
              ? "当前为空白工程，上传单张原画（PNG/JPG/WebP）或分层 PSD 即可直接初始化并进入拆图流程。"
              : "初始化后将建立版本化分层文档与 RSI 质量基线，不破坏原始工程输入。"}
          </p>
          {missingSource ? (
            <>
              <input
                ref={sourceInputRef}
                type="file"
                accept=".png,.jpg,.jpeg,.webp,.psd"
                aria-label="上传拆图原画或 PSD 文件"
                hidden
                onChange={(e) => {
                  const picked = e.target.files?.[0];
                  e.target.value = "";
                  if (picked) void ctrl.init(picked);
                }}
              />
              <Button
                data-testid="decompose-upload-source-btn"
                className="h-7 justify-center text-[11px]"
                disabled={busy}
                onClick={() => sourceInputRef.current?.click()}
              >
                {busyAction === "init" ? "上传并初始化中…" : "上传原画 PNG / PSD 开始拆图"}
              </Button>
            </>
          ) : (
            <Button className="h-7 justify-center text-[11px]" disabled={busy} onClick={() => void ctrl.init()}>
              {busyAction === "init" ? "初始化中…" : "初始化编辑态 PSD"}
            </Button>
          )}
        </section>
      )}

      {state?.initialized && (
        <>
          <section
            aria-label="编辑态修订工具栏"
            className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-2"
          >
            <div className="flex items-center gap-1.5">
              <span className="shrink-0 text-[10px] text-muted">修订</span>
              <select
                aria-label="切换编辑态修订"
                disabled={busy}
                className="h-7 min-w-0 flex-1 rounded border border-border-strong bg-background px-1.5 font-mono text-[11px] text-foreground"
                value={state.revId ?? ""}
                onChange={(e) => {
                  const nextRev = e.target.value;
                  if (nextRev && nextRev !== state.revId) void ctrl.checkout(nextRev);
                }}
              >
                {state.revisions.map((rev) => (
                  <option key={rev.revId} value={rev.revId}>
                    {rev.revId} · {rev.summary}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-1">
              <Button
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={busy}
                onClick={() => void ctrl.verifyRsi()}
              >
                {busyAction === "verify" ? "校验中…" : "刷新 RSI"}
              </Button>
              <Button
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={busy}
                onClick={() => void ctrl.applyOp({ op: "flip_canvas_horizontal" }, "水平镜像画布")}
              >
                水平镜像
              </Button>
              <Button
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={busy}
                onClick={() => void ctrl.runPreflight()}
              >
                {busyAction === "preflight" ? "预检中…" : "原画预检"}
              </Button>
              <Button
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={busy}
                onClick={() => void ctrl.runPoseStressRsi()}
              >
                {busyAction === "stress-rsi" ? "压测中…" : "姿态压测"}
              </Button>
              <Button
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={busy}
                onClick={() => ctrl.downloadPsd()}
              >
                下载分层 PSD
              </Button>
              <Button
                className="h-6 px-2 text-[11px]"
                disabled={busy}
                onClick={() => void ctrl.publish()}
              >
                {busyAction === "publish" ? "同步中…" : "同步到绑定"}
              </Button>
            </div>
          </section>

          {isChromaBackdrop && preflight && (
            <section
              role="region"
              aria-label="幕布背景抠图提示"
              className="flex flex-col gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-[11px]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-success">
                  检测到{backdropKind === "chroma_blue" ? "蓝幕" : "绿幕"}背景
                </span>
                <span className="font-mono text-[10px] text-muted tabular-nums">
                  边界不透明 {preflight.backdrop.borderOpaquePct.toFixed(0)}%
                </span>
              </div>
              <p className="m-0 leading-relaxed text-foreground">
                建议先清除纯色幕布与边缘溢色，再进行部件剥离与 RSI 质量对比。
              </p>
              <Button
                className="h-7 justify-center text-[11px]"
                disabled={busy}
                onClick={() => {
                  const opts = leafLayers.length > 1 && selectedLeaf ? { targetLyid: selectedLeaf.lyid } : {};
                  void ctrl.extractChromaKey(opts);
                }}
              >
                {busyAction === "chroma-key" ? "抠图去溢色中…" : "绿幕抠图去溢色"}
              </Button>
            </section>
          )}

          <DecomposeLayerTree layers={state.layers} ctrl={ctrl} />

          <section className="flex flex-col gap-2 rounded-lg border border-border bg-background p-2">
            {state.imageProvider && (
              <div
                data-testid="decompose-image-provider-badge"
                className="flex items-center justify-between gap-2 rounded border border-border/70 bg-surface px-2 py-1 text-[10px] text-muted"
              >
                <span className="shrink-0 whitespace-nowrap">内置生图</span>
                <span className="truncate font-mono text-foreground">
                  {state.imageProvider.api} / {state.imageProvider.model}
                </span>
              </div>
            )}
            <div className="flex flex-wrap gap-1 border-b border-border pb-1.5" role="tablist" aria-label="拆图操作模式">
              {ACTION_TABS.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={actionTab === id}
                  onClick={() => {
                    setActionTab(id);
                    setLocalError("");
                  }}
                  className={`rounded border px-2 py-0.5 text-[10px] ${
                    actionTab === id
                      ? "border-primary bg-primary-soft font-medium text-primary-ink"
                      : "border-border bg-surface text-muted hover:text-foreground"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {actionTab === "peel" && (
              <div className="flex flex-col gap-1.5">
                <div className="text-[10px] text-muted">
                  目标图层：
                  <b className="font-mono text-foreground">
                    {selectedLeaf ? `#${selectedLeaf.lyid} ${selectedLeaf.name}` : "未选中叶子图层"}
                  </b>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <label className="grid gap-0.5 text-[10px] text-muted">
                    <span>部件名</span>
                    <input
                      aria-label="剥离部件名"
                      className="h-7 rounded border border-border-strong bg-surface px-1.5 text-[11px] text-foreground"
                      placeholder="如：左耳 / 围巾"
                      value={peelName}
                      onChange={(e) => setPeelName(e.target.value)}
                    />
                  </label>
                  <label className="grid gap-0.5 text-[10px] text-muted">
                    <span>目标分组（可选）</span>
                    <input
                      aria-label="剥离目标分组"
                      className="h-7 rounded border border-border-strong bg-surface px-1.5 text-[11px] text-foreground"
                      placeholder="如：头部"
                      value={peelGroup}
                      onChange={(e) => setPeelGroup(e.target.value)}
                    />
                  </label>
                </div>
                <MaskQuickControls ctrl={ctrl} />
                <ReferenceImagePicker images={referenceImages} value={peelRefId} onChange={setPeelRefId} />
                <label className="grid gap-0.5 text-[10px] text-muted">
                  <span>提示词（描述移除该部件后的底层补全效果）</span>
                  <textarea
                    aria-label="剥离提示词"
                    rows={2}
                    className="rounded border border-border-strong bg-surface p-1.5 text-[11px] text-foreground"
                    placeholder="移除前景围巾，补全干净的脖颈与衣领线条"
                    value={peelPrompt}
                    onChange={(e) => setPeelPrompt(e.target.value)}
                  />
                </label>
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-1 text-[10px] text-muted">
                    <span>候选数</span>
                    <input
                      aria-label="剥离候选数量"
                      type="number"
                      min={1}
                      max={4}
                      className="h-6 w-12 rounded border border-border-strong bg-surface px-1 font-mono text-[11px]"
                      value={peelCount}
                      onChange={(e) => setPeelCount(Math.max(1, Math.min(4, Number(e.target.value) || 1)))}
                    />
                  </label>
                  <Button
                    className="h-7 px-3 text-[11px]"
                    disabled={busy || !selectedLeaf}
                    onClick={() => void submitPeel()}
                  >
                    {busyAction === "peel" ? "剥离生成中…" : "生成剥离候选"}
                  </Button>
                </div>
              </div>
            )}

            {actionTab === "inpaint" && (
              <div className="flex flex-col gap-1.5">
                <div className="text-[10px] text-muted">
                  补底目标：
                  <b className="font-mono text-foreground">
                    {selectedLeaf ? `#${selectedLeaf.lyid} ${selectedLeaf.name}` : "未选中叶子图层"}
                  </b>
                </div>
                {leafLayers.length > 1 && (
                  <div className="flex flex-col gap-1">
                    <span className="text-[10px] text-muted">遮挡上层（可选，自动生成补底遮罩）</span>
                    <div className="max-h-[84px] overflow-auto rounded border border-border bg-surface p-1">
                      {leafLayers
                        .filter((l) => l.lyid !== selectedLeaf?.lyid)
                        .map((l) => {
                          const checked = inpaintOccluders.includes(l.lyid);
                          return (
                            <label
                              key={l.lyid}
                              className="flex cursor-pointer items-center gap-1.5 px-1 py-0.5 text-[10px] hover:bg-accent"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  setInpaintOccluders((prev) =>
                                    checked ? prev.filter((id) => id !== l.lyid) : [...prev, l.lyid],
                                  )
                                }
                              />
                              <span className="font-mono text-muted">#{l.lyid}</span>
                              <span className="truncate text-foreground">{l.name}</span>
                            </label>
                          );
                        })}
                    </div>
                  </div>
                )}
                <MaskQuickControls ctrl={ctrl} />
                <ReferenceImagePicker images={referenceImages} value={inpaintRefId} onChange={setInpaintRefId} />
                <label className="grid gap-0.5 text-[10px] text-muted">
                  <span>补底提示词</span>
                  <textarea
                    aria-label="原位补底提示词"
                    rows={2}
                    className="rounded border border-border-strong bg-surface p-1.5 text-[11px] text-foreground"
                    placeholder="补全被遮挡位置的完整皮毛与平滑轮廓，非遮罩区域保持冻结"
                    value={inpaintPrompt}
                    onChange={(e) => setInpaintPrompt(e.target.value)}
                  />
                </label>
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-1 text-[10px] text-muted">
                    <span>候选数</span>
                    <input
                      aria-label="补底候选数量"
                      type="number"
                      min={1}
                      max={4}
                      className="h-6 w-12 rounded border border-border-strong bg-surface px-1 font-mono text-[11px]"
                      value={inpaintCount}
                      onChange={(e) => setInpaintCount(Math.max(1, Math.min(4, Number(e.target.value) || 1)))}
                    />
                  </label>
                  <Button
                    className="h-7 px-3 text-[11px]"
                    disabled={busy || !selectedLeaf}
                    onClick={() => void submitInpaint()}
                  >
                    {busyAction === "inpaint" ? "补底生成中…" : "生成补底候选"}
                  </Button>
                </div>
              </div>
            )}

            {actionTab === "variant" && (
              <div className="flex flex-col gap-1.5">
                <div className="grid grid-cols-2 gap-1.5">
                  <label className="grid gap-0.5 text-[10px] text-muted">
                    <span>名称</span>
                    <input
                      aria-label="变体名称"
                      className="h-7 rounded border border-border-strong bg-surface px-1.5 text-[11px] text-foreground"
                      placeholder="如：闭眼 / 灯泡道具"
                      value={variantName}
                      onChange={(e) => setVariantName(e.target.value)}
                    />
                  </label>
                  <label className="grid gap-0.5 text-[10px] text-muted">
                    <span>角色类型</span>
                    <select
                      aria-label="变体角色类型"
                      className="h-7 rounded border border-border-strong bg-surface px-1.5 text-[11px] text-foreground"
                      value={variantRole}
                      onChange={(e) => setVariantRole(e.target.value as GenerateVariantRole)}
                    >
                      {VARIANT_ROLE_OPTS.map(([role, label]) => (
                        <option key={role} value={role}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="flex flex-col gap-1 rounded border border-border/80 bg-surface p-1.5">
                  <div className="flex items-center justify-between gap-1 text-[10px]">
                    <span className="text-muted">ROI 像素区域</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        className="border-0 bg-transparent p-0 text-[10px] text-primary hover:underline"
                        onClick={fillVariantRoiFromStrokes}
                      >
                        从选区填入
                      </button>
                      <button
                        type="button"
                        className="border-0 bg-transparent p-0 text-[10px] text-muted hover:text-foreground hover:underline"
                        onClick={fillVariantRoiFullCanvas}
                      >
                        全画布
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-4 gap-1">
                    {(
                      [
                        ["x", "X"],
                        ["y", "Y"],
                        ["width", "宽"],
                        ["height", "高"],
                      ] as const
                    ).map(([key, label]) => (
                      <label key={key} className="grid gap-0.5 text-[9px] text-muted">
                        <span>{label}</span>
                        <input
                          aria-label={`ROI ${label}`}
                          type="number"
                          className="h-6 rounded border border-border-strong bg-background px-1 font-mono text-[10px]"
                          value={variantRoi[key]}
                          onChange={(e) => setVariantRoi((prev) => ({ ...prev, [key]: Number(e.target.value) || 0 }))}
                        />
                      </label>
                    ))}
                  </div>
                </div>
                <ReferenceImagePicker images={referenceImages} value={variantRefId} onChange={setVariantRefId} />
                <label className="grid gap-0.5 text-[10px] text-muted">
                  <span>生成提示词</span>
                  <textarea
                    aria-label="变体提示词"
                    rows={2}
                    className="rounded border border-border-strong bg-surface p-1.5 text-[11px] text-foreground"
                    placeholder="透明背景的开心眯眼替换部件，画风与线条粗细严格对齐原画"
                    value={variantPrompt}
                    onChange={(e) => setVariantPrompt(e.target.value)}
                  />
                </label>
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-1 text-[10px] text-muted">
                    <span>候选数</span>
                    <input
                      aria-label="变体候选数量"
                      type="number"
                      min={1}
                      max={4}
                      className="h-6 w-12 rounded border border-border-strong bg-surface px-1 font-mono text-[11px]"
                      value={variantCount}
                      onChange={(e) => setVariantCount(Math.max(1, Math.min(4, Number(e.target.value) || 1)))}
                    />
                  </label>
                  <Button className="h-7 px-3 text-[11px]" disabled={busy} onClick={() => void submitVariant()}>
                    {busyAction === "variant" ? "生成中…" : "生成变体候选"}
                  </Button>
                </div>
              </div>
            )}

            {actionTab === "cleanup" && (
              <DecomposeCleanupPane ctrl={ctrl} selectedLeaf={selectedLeaf} attach={attach} />
            )}

            {actionTab === "accelerate" && (
              <DecomposeAcceleratorPane ctrl={ctrl} selectedLeaf={selectedLeaf} />
            )}
          </section>

          <DecomposeBatchesSection batches={state.batches} ctrl={ctrl} />

          <DecomposePreflightCard preflight={preflight} ctrl={ctrl} attach={attach} />

          <DecomposeRsiCard rsi={state.latestRsi} ctrl={ctrl} attach={attach} />

          <DecomposePoseStressCard stress={poseStress} ctrl={ctrl} attach={attach} />
        </>
      )}
    </div>
  );
}

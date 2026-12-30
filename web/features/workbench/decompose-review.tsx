import { useMemo, useState } from "react";
import { Button } from "../../shared/ui/button";
import type { Attachment } from "./chat";
import type {
  DecomposeBackdropKind,
  DecomposeBatch,
  DecomposePoseStressSummary,
  DecomposePreflightCheckStatus,
  DecomposePreflightReadiness,
  DecomposePreflightSummary,
  DecomposeRsiSummary,
} from "./decompose-api";
import type { DecomposeController } from "./decompose-controller";

const BATCH_KIND_LABEL: Record<DecomposeBatch["kind"], string> = {
  peel: "剥离",
  inpaint: "补底",
  variant: "变体",
};

const READINESS_META: Record<DecomposePreflightReadiness, { label: string; cls: string }> = {
  ready: { label: "就绪", cls: "bg-success-soft text-success" },
  needs_prep: { label: "需预处理", cls: "bg-warning-soft text-warning" },
  high_risk: { label: "高风险", cls: "bg-danger-soft text-danger" },
};

const BACKDROP_LABEL: Record<DecomposeBackdropKind, string> = {
  transparent: "透明背景",
  chroma_green: "绿幕背景",
  chroma_blue: "蓝幕背景",
  solid_paper: "纯色纸底",
  complex: "复杂背景",
};

const CHECK_STATUS_META: Record<DecomposePreflightCheckStatus, { label: string; cls: string }> = {
  pass: { label: "通过", cls: "bg-success-soft text-success" },
  warn: { label: "注意", cls: "bg-warning-soft text-warning" },
  fail: { label: "失败", cls: "bg-danger-soft text-danger" },
};

/** 展示剥离/补底/变体候选批次缩略图列表，支持单图放大部分预览与原子采纳。 */
export function DecomposeBatchesSection({
  batches,
  ctrl,
}: {
  batches: DecomposeBatch[];
  ctrl: DecomposeController;
}) {
  const [applyHiddenMap, setApplyHiddenMap] = useState<Record<string, boolean>>({});
  const busy = ctrl.busy;

  const sortedBatches = useMemo(() => {
    if (!batches.length) return [];
    return [...batches].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [batches]);

  return (
    <section className="flex flex-col gap-1.5 rounded-lg border border-border bg-background p-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold text-foreground">候选批次 ({sortedBatches.length})</span>
      </div>
      {sortedBatches.length === 0 ? (
        <div className="py-2 text-center text-[10px] text-muted">
          暂无候选批次；提交「剥离 / 补底 / 变体」后将在此预览并采纳。
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {sortedBatches.map((batch) => {
            const defaultHidden = batch.kind === "variant";
            const applyHidden = applyHiddenMap[batch.batchId] ?? defaultHidden;
            return (
              <div key={batch.batchId} className="rounded-md border border-border bg-surface p-1.5">
                <div className="flex items-center justify-between gap-1 text-[10px]">
                  <div className="flex min-w-0 items-center gap-1">
                    <span className="shrink-0 rounded bg-primary-soft px-1 py-0.2 font-medium text-primary-ink">
                      {BATCH_KIND_LABEL[batch.kind]}
                    </span>
                    <b className="truncate text-foreground">{batch.name}</b>
                    {batch.targetLyid !== undefined && (
                      <span className="shrink-0 font-mono text-muted">#{batch.targetLyid}</span>
                    )}
                  </div>
                  {batch.kind === "variant" && (
                    <label className="flex shrink-0 cursor-pointer items-center gap-1 text-[10px] text-muted">
                      <input
                        type="checkbox"
                        checked={applyHidden}
                        onChange={(e) =>
                          setApplyHiddenMap((prev) => ({ ...prev, [batch.batchId]: e.target.checked }))
                        }
                      />
                      <span>默认隐藏</span>
                    </label>
                  )}
                </div>
                <p className="mt-0.5 mb-1.5 line-clamp-2 text-[10px] text-muted" title={batch.prompt}>
                  {batch.prompt}
                </p>
                <div className="grid grid-cols-2 gap-1.5">
                  {batch.candidates.map((cand) => {
                    const isApplied = batch.appliedIndex === cand.index;
                    const isPreviewing =
                      ctrl.previewCandidate?.batchId === batch.batchId &&
                      ctrl.previewCandidate?.candidateIndex === cand.index;
                    const metricEntries = cand.metrics ? Object.entries(cand.metrics).slice(0, 2) : [];
                    return (
                      <div
                        key={cand.index}
                        className={`flex flex-col gap-1 rounded border p-1 ${
                          isPreviewing ? "border-primary bg-primary-soft/40" : "border-border bg-background"
                        }`}
                      >
                        <button
                          type="button"
                          className="checker-image flex h-[76px] w-full items-center justify-center overflow-hidden rounded border border-border/70 p-0"
                          title="点击在中心画布放大检视候选"
                          onClick={() =>
                            ctrl.setPreviewCandidate({
                              batchId: batch.batchId,
                              candidateIndex: cand.index,
                              previewUrl: cand.previewUrl,
                              label: `${batch.name} · 候选 #${cand.index + 1}`,
                            })
                          }
                        >
                          <img
                            src={cand.previewUrl}
                            alt={`${batch.name} 候选 #${cand.index + 1}`}
                            className="max-h-full max-w-full object-contain"
                          />
                        </button>
                        {metricEntries.length > 0 && (
                          <div className="truncate font-mono text-[9px] text-muted tabular-nums">
                            {metricEntries.map(([k, v]) => `${k}:${Number(v).toFixed(2)}`).join(" ")}
                          </div>
                        )}
                        <Button
                          variant={isApplied ? "outline" : "default"}
                          className="h-6 w-full px-1.5 text-[10px]"
                          disabled={busy || isApplied}
                          onClick={() =>
                            void ctrl.applyBatch({
                              batchId: batch.batchId,
                              candidateIndex: cand.index,
                              hidden: batch.kind === "variant" ? applyHidden : undefined,
                            })
                          }
                        >
                          {isApplied ? `已采纳 #${cand.index + 1}` : "采纳候选"}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** 展示 RSI 质量闸门的定量指标与显式问题清单，并支持跳转四视图或引用给 AI。 */
export function DecomposeRsiCard({
  rsi,
  ctrl,
  attach,
}: {
  rsi: DecomposeRsiSummary | null;
  ctrl: DecomposeController;
  attach?: (value: Attachment) => void;
}) {
  if (!rsi) {
    return (
      <section className="rounded-lg border border-border bg-surface p-2 text-[11px] text-muted">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">RSI 质量闸门</span>
          <Button
            variant="outline"
            className="h-6 px-2 text-[10px]"
            disabled={ctrl.busy || !ctrl.state?.initialized}
            onClick={() => void ctrl.verifyRsi()}
          >
            执行校验
          </Button>
        </div>
        <p className="mt-1 mb-0 text-[10px]">尚未生成 RSI 校验报告，点击「刷新 RSI」检查合成还原误差与边缘光晕。</p>
      </section>
    );
  }

  const m = rsi.metrics;
  const badgeCls = rsi.passed ? "bg-success-soft text-success" : "bg-warning-soft text-warning";

  return (
    <section className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-2 text-[11px]">
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-foreground">RSI 质量闸门</span>
          <span className={`rounded-full px-1.5 py-0.2 text-[10px] font-medium ${badgeCls}`}>
            {rsi.passed ? "通过" : "待修"}
          </span>
        </div>
        <span className="font-mono text-[10px] text-muted">{rsi.revId}</span>
      </div>

      <dl className="m-0 grid grid-cols-2 gap-x-2 gap-y-1 rounded border border-border/70 bg-background px-2 py-1.5 font-mono text-[10px] tabular-nums [&_dd]:m-0 [&_dd]:text-right [&_dd]:font-medium [&_dd]:text-foreground [&_dt]:text-muted">
        <dt>RMSE</dt>
        <dd>{m.compositeRmse.toFixed(2)}</dd>
        <dt>MaxDiff</dt>
        <dd>{m.maxChannelDiff}</dd>
        <dt>越界漂移</dt>
        <dd>{m.outsideMaskDriftPct.toFixed(2)}%</dd>
        <dt>透明光晕</dt>
        <dd>{m.alphaHaloPixels} px</dd>
        <dt>可见 / 总层</dt>
        <dd>
          {m.visibleLayerCount} / {m.layerCount}
        </dd>
      </dl>

      {m.emptyLayerLyids.length > 0 && (
        <div className="rounded border border-warning/30 bg-warning-soft px-2 py-1 text-[10px] text-warning">
          检测到空图层 lyid：{m.emptyLayerLyids.map((id) => `#${id}`).join("、")}
        </div>
      )}

      {rsi.issues.length > 0 && (
        <ul className="m-0 flex flex-col gap-1 pl-4 text-[10px] text-danger">
          {rsi.issues.map((issue, i) => (
            <li key={i}>{issue}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-1">
        {(
          [
            ["composite", "合成"],
            ["diff", "差分"],
            ["checker", "棋盘"],
            ["contact", "接触表"],
          ] as const
        ).map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            onClick={() => {
              ctrl.setPreviewCandidate(null);
              ctrl.setStageMode(mode);
            }}
            className="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] text-muted hover:border-primary hover:text-primary"
          >
            {label}
          </button>
        ))}
        {attach && (
          <button
            type="button"
            className="ml-auto rounded border border-border bg-background px-1.5 py-0.5 text-[10px] text-primary hover:border-primary"
            onClick={() => {
              const summary = [
                `[RSI ${rsi.revId} ${rsi.passed ? "通过" : "待修"}]`,
                `RMSE=${m.compositeRmse.toFixed(2)}`,
                `MaxDiff=${m.maxChannelDiff}`,
                `Drift=${m.outsideMaskDriftPct.toFixed(2)}%`,
                `AlphaHalo=${m.alphaHaloPixels}px`,
                rsi.issues.length > 0 ? `问题：${rsi.issues.join("；")}` : "无告警项",
              ].join("，");
              attach({ text: `${summary}。请基于当前编辑态 PSD 继续优化拆图与补底：` });
            }}
          >
            引用给 AI
          </button>
        )}
      </div>
    </section>
  );
}

/** 展示原画预检（Pre-flight）就绪度评分、幕布背景类型、逐项检查状态与整改建议。 */
export function DecomposePreflightCard({
  preflight,
  ctrl,
  attach,
}: {
  preflight: DecomposePreflightSummary | null;
  ctrl: DecomposeController;
  attach?: (value: Attachment) => void;
}) {
  if (!preflight) {
    return (
      <section className="rounded-lg border border-border bg-surface p-2 text-[11px] text-muted">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">原画预检（Pre-flight）</span>
          <Button
            variant="outline"
            className="h-6 px-2 text-[10px]"
            disabled={ctrl.busy || !ctrl.state?.initialized}
            onClick={() => void ctrl.runPreflight()}
          >
            {ctrl.busyAction === "preflight" ? "预检中…" : "执行预检"}
          </Button>
        </div>
        <p className="mt-1 mb-0 text-[10px]">
          尚未执行原画预检，点击「原画预检」检测背景幕布、边缘留白、对称度与线条颗粒。
        </p>
      </section>
    );
  }

  const readinessMeta = READINESS_META[preflight.readiness];
  const backdropLabel = BACKDROP_LABEL[preflight.backdrop.kind];
  const mg = preflight.margins;
  const marginTip = `上 ${mg.top}px · 右 ${mg.right}px · 下 ${mg.bottom}px · 左 ${mg.left}px`;

  return (
    <section
      aria-label="原画预检卡片"
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-2 text-[11px]"
    >
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-foreground">原画预检（Pre-flight）</span>
          <span className={`rounded-full px-1.5 py-0.2 text-[10px] font-medium ${readinessMeta.cls}`}>
            {readinessMeta.label}
          </span>
        </div>
        <span className="font-mono text-[11px] font-semibold text-foreground tabular-nums">
          {preflight.score}/100
        </span>
      </div>

      <dl className="m-0 grid grid-cols-2 gap-x-2 gap-y-1 rounded border border-border/70 bg-background px-2 py-1.5 font-mono text-[10px] tabular-nums [&_dd]:m-0 [&_dd]:text-right [&_dd]:font-medium [&_dd]:text-foreground [&_dt]:text-muted">
        <dt>背景类型</dt>
        <dd>
          {backdropLabel} ({preflight.backdrop.borderOpaquePct.toFixed(0)}%)
        </dd>
        <dt title={marginTip}>最小留白</dt>
        <dd title={marginTip}>{mg.minPct.toFixed(1)}%</dd>
        <dt>对称度</dt>
        <dd>{Math.round(preflight.symmetryScore * 100)}%</dd>
        <dt>肢体分离</dt>
        <dd>{Math.round(preflight.limbSeparationScore * 100)}%</dd>
        <dt>轮廓线宽</dt>
        <dd>{preflight.outlineThicknessPx.toFixed(1)} px</dd>
        <dt>纹理颗粒</dt>
        <dd>σ {preflight.grainProfile.grainStd.toFixed(1)}</dd>
      </dl>

      {preflight.checks.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[10px]">
          {preflight.checks.map((chk) => {
            const stMeta = CHECK_STATUS_META[chk.status];
            return (
              <li
                key={chk.id}
                className="flex items-start gap-1.5 rounded border border-border/60 bg-background px-1.5 py-1"
              >
                <span className={`shrink-0 rounded px-1 py-0.2 text-[9px] font-medium ${stMeta.cls}`}>
                  {stMeta.label}
                </span>
                <div className="min-w-0 flex-1 leading-snug">
                  <span className="font-medium text-foreground">{chk.label}</span>
                  <span className="text-muted">：{chk.detail}</span>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {preflight.recommendations.length > 0 && (
        <div className="rounded border border-border/70 bg-background px-2 py-1.5 text-[10px]">
          <div className="mb-0.5 font-medium text-foreground">处理建议</div>
          <ul className="m-0 flex flex-col gap-0.5 pl-4 text-muted">
            {preflight.recommendations.map((rec, idx) => (
              <li key={idx}>{rec}</li>
            ))}
          </ul>
        </div>
      )}

      {attach && (
        <div className="flex justify-end">
          <button
            type="button"
            className="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] text-primary hover:border-primary"
            onClick={() => {
              const summary = [
                `[原画预检 ${readinessMeta.label} ${preflight.score}/100]`,
                `背景=${backdropLabel}`,
                `最小留白=${mg.minPct.toFixed(1)}%`,
                preflight.recommendations.length > 0
                  ? `建议：${preflight.recommendations.join("；")}`
                  : "无整改建议",
              ].join("，");
              attach({ text: `${summary}。请结合预检报告协助处理当前原画：` });
            }}
          >
            引用给 AI
          </button>
        </div>
      )}
    </section>
  );
}

/** 展示 4 面板姿态压测 RSI（Pose-Stress RSI）关节缝隙指标、问题清单与快速切换画布按钮。 */
export function DecomposePoseStressCard({
  stress,
  ctrl,
  attach,
}: {
  stress: DecomposePoseStressSummary | null;
  ctrl: DecomposeController;
  attach?: (value: Attachment) => void;
}) {
  if (!stress) {
    return (
      <section className="rounded-lg border border-border bg-surface p-2 text-[11px] text-muted">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">姿态压测（Pose-Stress RSI）</span>
          <Button
            variant="outline"
            className="h-6 px-2 text-[10px]"
            disabled={ctrl.busy || !ctrl.state?.initialized}
            onClick={() => void ctrl.runPoseStressRsi()}
          >
            {ctrl.busyAction === "stress-rsi" ? "压测中…" : "运行压测"}
          </Button>
        </div>
        <p className="mt-1 mb-0 text-[10px]">
          尚未运行姿态压测，点击「姿态压测」模拟转头、抬臂、抬腿与表情切换，检查关节接缝撕裂。
        </p>
      </section>
    );
  }

  const m = stress.metrics;
  const badgeCls = stress.passed ? "bg-success-soft text-success" : "bg-danger-soft text-danger";

  return (
    <section
      aria-label="姿态压测卡片"
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-2 text-[11px]"
    >
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-foreground">姿态压测（Pose-Stress RSI）</span>
          <span className={`rounded-full px-1.5 py-0.2 text-[10px] font-medium ${badgeCls}`}>
            {stress.passed ? "通过" : "发现接缝风险"}
          </span>
        </div>
        <span className="font-mono text-[10px] text-muted">{stress.revId}</span>
      </div>

      <dl className="m-0 grid grid-cols-2 gap-x-2 gap-y-1 rounded border border-border/70 bg-background px-2 py-1.5 font-mono text-[10px] tabular-nums [&_dd]:m-0 [&_dd]:text-right [&_dd]:font-medium [&_dd]:text-foreground [&_dt]:text-muted">
        <dt>撕裂缝隙</dt>
        <dd>{m.tearSlitPixels} px</dd>
        <dt>颈部漏缝</dt>
        <dd>{m.headGapPixels} px</dd>
        <dt>肩部漏缝</dt>
        <dd>{m.shoulderGapPixels} px</dd>
        <dt>髋部漏缝</dt>
        <dd>{m.hipGapPixels} px</dd>
        <dt>表情测试</dt>
        <dd>{m.expressionsTested} 项</dd>
      </dl>

      {stress.issues.length > 0 && (
        <ul className="m-0 flex flex-col gap-1 pl-4 text-[10px] text-danger">
          {stress.issues.map((issue, idx) => (
            <li key={idx}>{issue}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          className="rounded border border-primary/50 bg-primary-soft/60 px-2 py-0.5 text-[10px] font-medium text-primary-ink hover:border-primary"
          onClick={() => {
            ctrl.setPreviewCandidate(null);
            ctrl.setStageMode("pose-stress");
          }}
        >
          查看 4 面板压测图
        </button>
        {attach && (
          <button
            type="button"
            className="ml-auto rounded border border-border bg-background px-1.5 py-0.5 text-[10px] text-primary hover:border-primary"
            onClick={() => {
              const summary = [
                `[姿态压测 ${stress.revId} ${stress.passed ? "通过" : "发现接缝风险"}]`,
                `tearSlit=${m.tearSlitPixels}px`,
                `headGap=${m.headGapPixels}px`,
                `shoulderGap=${m.shoulderGapPixels}px`,
                `hipGap=${m.hipGapPixels}px`,
                `expressions=${m.expressionsTested}`,
                stress.issues.length > 0 ? `问题：${stress.issues.join("；")}` : "无接缝告警",
              ].join("，");
              attach({ text: `${summary}。请针对压测暴露的关节缝隙补底并润色接缝：` });
            }}
          >
            引用给 AI
          </button>
        )}
      </div>
    </section>
  );
}

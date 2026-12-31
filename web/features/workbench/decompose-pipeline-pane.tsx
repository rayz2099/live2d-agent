/**
 * 分级 DAG 拆层流水线面板：提供档位/后端选择、分阶段进度条、L2D 5 项质检与一键去重/针孔自愈。
 * 严格停留在图层视图，完成后刷新图层树供画师确认，绝不自动跳转到建模。
 */
import { useEffect, useState } from "react";
import { ShieldCheck, Sparkles, Square } from "lucide-react";
import type { DecomposeController } from "./decompose-controller";
import {
  cancelDecomposePipelineJob,
  getDecomposePipelineJob,
  runDecomposeHealPinholes,
  runDecomposeL2dAudit,
  startDecomposePipelineJob,
  type L2dAuditReportView,
  type L2dRemediationItemView,
  type PipelineBackend,
  type PipelineJobView,
  type PipelineTier,
} from "./decompose-pipeline-api";

const PHASE_TEXT: Record<string, string> = {
  queued: "排队中",
  p1_body: "P1 全身宏观拆层",
  p2_p3_head: "P2 脸部 ∥ P3 头发",
  rear_hair_check: "后发覆盖专检",
  p4_eyes: "P4 眼部精拆与左右劈分",
  commercial_parts: "商业口腔/闭眼变体",
  postprocess_audit: "原画回填与 L2D 质检",
  committing: "原子写入 PSD 修订",
  done: "已完成（请确认图层）",
  error: "失败",
  cancelled: "已取消",
};

export function DecomposePipelinePane({
  ctrl,
  disabled,
}: {
  ctrl: DecomposeController;
  disabled: boolean;
}) {
  const [tier, setTier] = useState<PipelineTier>("standard");
  const [backend, setBackend] = useState<PipelineBackend>("auto");
  const [bypassCache, setBypassCache] = useState(false);
  const [job, setJob] = useState<PipelineJobView | null>(() => ctrl.state?.activePipelineJob ?? null);
  const [audit, setAudit] = useState<L2dAuditReportView | null>(null);
  const [diagUrl, setDiagUrl] = useState<string | null>(null);
  const [busyLocal, setBusyLocal] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  // 切回已存在后台流水线任务的项目时自动恢复轮询与进度展示
  useEffect(() => {
    const activeJob = ctrl.state?.activePipelineJob;
    if (!activeJob) return;
    setJob((prev) => (prev && prev.jobId === activeJob.jobId ? prev : activeJob));
  }, [ctrl.state?.activePipelineJob]);

  const running = Boolean(job && (job.status === "queued" || job.status === "running"));
  const hasMingAcc = (ctrl.state?.accelerators.length ?? 0) > 0;

  useEffect(() => {
    if (!running || !job || !ctrl.sessionId) return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const res = await getDecomposePipelineJob(ctrl.sessionId!, job.jobId);
        if (!active) return;
        setJob(res.job);
        if (res.job.l2dAudit) setAudit(res.job.l2dAudit);
        if (res.job.status === "done") {
          await ctrl.refresh();
        } else if (res.job.status === "error") {
          setErrMsg(res.job.error ?? "分级拆层失败");
        }
      } catch (e) {
        if (active) setErrMsg(e instanceof Error ? e.message : String(e));
      }
    }, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [running, job?.jobId, ctrl.sessionId]);

  const handleStart = async () => {
    if (!ctrl.sessionId) return;
    setErrMsg(null);
    setBusyLocal(true);
    try {
      const res = await startDecomposePipelineJob(ctrl.sessionId, {
        tier,
        backend,
        bypassCache,
      });
      setJob(res.job);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyLocal(false);
    }
  };

  const handleCancel = async () => {
    if (!ctrl.sessionId || !job) return;
    try {
      const res = await cancelDecomposePipelineJob(ctrl.sessionId, job.jobId);
      setJob(res.job);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAudit = async () => {
    if (!ctrl.sessionId) return;
    setErrMsg(null);
    setBusyLocal(true);
    try {
      const res = await runDecomposeL2dAudit(ctrl.sessionId);
      setAudit(res.audit);
      setDiagUrl(res.rearHairDiagUrl ?? null);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyLocal(false);
    }
  };

  const handleRemediate = async (item: L2dRemediationItemView) => {
    if (!ctrl.sessionId) return;
    setErrMsg(null);
    setBusyLocal(true);
    try {
      if (item.suggestedAction === "heal_pinholes") {
        await runDecomposeHealPinholes(ctrl.sessionId, [item.lyid]);
        await ctrl.refresh();
        await handleAudit();
      } else if (item.suggestedAction === "reassign_mask_deduplicate" && item.secondaryLyid) {
        const res = await fetch(`/api/sessions/${encodeURIComponent(ctrl.sessionId)}/decompose/reassign-mask`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "deduplicate", layers: [item.secondaryLyid, item.lyid] }),
        });
        if (!res.ok) throw new Error(await res.text());
        await ctrl.refresh();
        await handleAudit();
      } else {
        ctrl.setSelectedLyid(item.lyid);
      }
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyLocal(false);
    }
  };

  return (
    <div className="grid gap-1.5 rounded border border-border bg-background/80 p-1.5">
      <div className="grid grid-cols-2 gap-1">
        <select
          aria-label="分级拆层档位"
          disabled={disabled || running}
          value={tier}
          onChange={(e) => setTier(e.target.value as PipelineTier)}
          className="h-6 rounded border border-border-strong bg-surface px-1 text-[10px] text-foreground"
        >
          <option value="standard">L2D 实战 (18–28层)</option>
          <option value="commercial">商业精修 (40+层)</option>
        </select>
        <select
          aria-label="分级拆层后端"
          disabled={disabled || running}
          value={backend}
          onChange={(e) => setBackend(e.target.value as PipelineBackend)}
          className="h-6 rounded border border-border-strong bg-surface px-1 text-[10px] text-foreground"
        >
          <option value="auto">自动选择（优先 Nano Banana）</option>
          <option value="gemini-interactions">Nano Banana (Gemini 原生 RGBA)</option>
          <option value="ming-image" disabled={!hasMingAcc}>
            {hasMingAcc ? "Ming-Image GPU" : "Ming-Image GPU（已禁用）"}
          </option>
          <option value="hybrid" disabled={!hasMingAcc}>
            {hasMingAcc ? "混合轨 (Ming+Banana)" : "混合轨（需启用 Ming）"}
          </option>
        </select>
      </div>

      <label className="flex items-center gap-1 text-[9px] text-muted">
        <input
          type="checkbox"
          checked={bypassCache}
          onChange={(e) => setBypassCache(e.target.checked)}
          disabled={disabled || running}
        />
        <span>忽略本地 SHA-256 缓存重跑（始终上传全分辨率原图）</span>
      </label>

      <div className="flex gap-1">
        {running ? (
          <button
            type="button"
            onClick={() => void handleCancel()}
            className="inline-flex h-6 flex-1 items-center justify-center gap-1 rounded border border-danger bg-danger px-2 text-[10px] font-medium text-white"
          >
            <Square size={10} /> 取消 ({job?.elapsedSec.toFixed(0)}s)
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled || busyLocal || !ctrl.state?.initialized}
            onClick={() => void handleStart()}
            className="inline-flex h-6 flex-1 items-center justify-center gap-1 rounded border border-primary bg-primary px-2 text-[10px] font-medium text-white hover:opacity-90 disabled:opacity-45"
          >
            <Sparkles size={11} /> 启动 L2D 分级拆层
          </button>
        )}
        <button
          type="button"
          disabled={disabled || busyLocal || running || !ctrl.state?.initialized}
          onClick={() => void handleAudit()}
          title="检查跨层双影重叠、脸后后发覆盖与眼白/口腔蒙版针孔"
          className="inline-flex h-6 items-center justify-center gap-1 rounded border border-border-strong bg-surface px-2 text-[10px] text-foreground hover:bg-secondary disabled:opacity-45"
        >
          <ShieldCheck size={11} /> L2D 质检
        </button>
      </div>

      {job && (
        <div className="grid gap-0.5 rounded border border-border bg-surface px-1.5 py-1 text-[9px] text-muted">
          <div className="flex items-center justify-between">
            <span className="font-medium text-foreground">{PHASE_TEXT[job.phase] ?? job.phase}</span>
            <span className="font-mono tabular-nums">{job.elapsedSec.toFixed(1)}s</span>
          </div>
          {job.cacheHits.length > 0 && (
            <div className="text-emerald-700 dark:text-emerald-300">缓存命中：{job.cacheHits.join(", ")}</div>
          )}
          {job.notes.map((n, i) => (
            <div key={i} className="text-foreground/80">· {n}</div>
          ))}
        </div>
      )}

      {errMsg && <div className="break-words rounded border border-danger/40 bg-danger/10 px-1.5 py-1 text-[9px] text-danger">{errMsg}</div>}

      {audit && (
        <div className="grid gap-1 rounded border border-border bg-surface px-1.5 py-1 text-[9px]">
          <div className={audit.passed ? "font-medium text-emerald-700 dark:text-emerald-300" : "font-medium text-amber-700 dark:text-amber-300"}>
            {audit.passed ? "L2D 质检通过（无双影/后发缺口/蒙版撕裂）" : `检出 ${audit.remediations.length} 项待处理问题`}
          </div>
          {audit.remediations.map((item, idx) => (
            <div key={idx} className="flex items-start justify-between gap-1 rounded bg-background px-1 py-0.5">
              <span className="min-w-0 flex-1 text-foreground/90">{item.summary}</span>
              {(item.suggestedAction === "heal_pinholes" || item.suggestedAction === "reassign_mask_deduplicate") && (
                <button
                  type="button"
                  disabled={disabled || busyLocal}
                  onClick={() => void handleRemediate(item)}
                  className="shrink-0 rounded border border-primary/50 bg-primary-soft px-1 text-[9px] text-primary-ink hover:bg-primary/20"
                >
                  {item.suggestedAction === "heal_pinholes" ? "自愈" : "去重"}
                </button>
              )}
            </div>
          ))}
          {diagUrl && (
            <a href={diagUrl} target="_blank" rel="noreferrer" className="text-primary hover:underline">
              查看后发左右移位 4 联诊断图
            </a>
          )}
        </div>
      )}
    </div>
  );
}

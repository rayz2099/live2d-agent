import type { Live2dProject } from "../../../packages/live2d-editor/src/core/model";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { uiStore } from "../../../packages/live2d-editor/src/store/ui";
import {
  renderLive2dClipToVideo,
  validateVideoRenderPlan,
  type VideoRenderOptions,
  type VideoRenderPlan,
  type VideoRenderProgress,
} from "./render-capture";
import type { ExportVideoResponse, Live2dVideoFormat } from "./types";

export type VideoJobStatus = "running" | "completed" | "failed" | "cancelled";
export type VideoJobPhase = "queued" | "warming_physics" | "rendering" | "uploading" | "transcoding" | "done";

export interface VideoRenderJobSnapshot {
  jobId: string;
  projectId: string;
  format: Live2dVideoFormat;
  status: VideoJobStatus;
  phase: VideoJobPhase;
  motion: string;
  width: number;
  height: number;
  fps: number;
  startTime: number;
  endTime: number;
  renderedFrames: number;
  totalFrames: number;
  uploadedBytes: number;
  progressPct: number;
  startedAt: number;
  finishedAt: number | null;
  elapsedMs: number;
  estimatedRemainingMs: number | null;
  result?: ExportVideoResponse;
  error?: string;
}

export type VideoRenderRunner = (ctx: {
  projectId: string;
  plan: VideoRenderPlan;
  projectSnapshot: Live2dProject;
  signal: AbortSignal;
  onProgress: (progress: VideoRenderProgress) => void;
}) => Promise<ExportVideoResponse>;

interface InternalVideoJob {
  jobId: string;
  projectId: string;
  status: VideoJobStatus;
  phase: VideoJobPhase;
  plan: VideoRenderPlan;
  renderedFrames: number;
  uploadedBytes: number;
  startedAt: number;
  finishedAt: number | null;
  controller: AbortController;
  done: Promise<void>;
  result?: ExportVideoResponse;
  error?: string;
}

const MAX_RETAINED_FINISHED = 20;
const MAX_RETAINED_GLOBAL = 60;
const NOTIFY_THROTTLE_MS = 200;

function computeProgressPct(phase: VideoJobPhase, rendered: number, total: number): number {
  if (phase === "done") return 100;
  if (total <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, rendered / total));
  if (phase === "transcoding") return 95;
  return Math.min(94, Math.round(ratio * 90));
}

function defaultRunner(ctx: Parameters<VideoRenderRunner>[0]): Promise<ExportVideoResponse> {
  return renderLive2dClipToVideo(ctx.projectId, {
    plan: ctx.plan,
    projectSnapshot: ctx.projectSnapshot,
    signal: ctx.signal,
    onProgress: ctx.onProgress,
    isolatedRenderer: true,
    useChunkedUpload: true,
  });
}

function cloneProjectSnapshot(project: Live2dProject): Live2dProject {
  // 冻结不可变快照（MVCC），后台渲染期间画师或 AI 继续编辑均不会污染当前视频导出。
  if (typeof structuredClone === "function") return structuredClone(project);
  return JSON.parse(JSON.stringify(project)) as Live2dProject;
}

/**
 * 浏览器端离屏视频异步任务管理器：
 * 1) 同工程互斥单活任务，短控制 RPC 立即返回或长轮询等待；
 * 2) 维护实时帧进度、剩余时间估算与端到端 AbortSignal 取消；
 * 3) 对 UI 层提供节流订阅，并保留最近 20 条终态记录供回查。
 */
export class VideoRenderJobManager {
  private readonly jobs = new Map<string, InternalVideoJob>();
  private readonly listeners = new Set<() => void>();
  private lastNotifyAt = 0;

  constructor(private readonly runner: VideoRenderRunner = defaultRunner) {}

  startJob(projectId: string, opts: VideoRenderOptions = {}): VideoRenderJobSnapshot {
    const active = this.findActive(projectId);
    if (active) {
      throw new Error(`当前工程已有正在导出的视频任务（jobId=${active.jobId}，${active.renderedFrames}/${active.plan.totalFrames} 帧），请等待完成或先取消`);
    }
    const current = docStore.get();
    const plan = validateVideoRenderPlan(current, uiStore.get().activeClipId, opts);
    const snapshot = cloneProjectSnapshot(current);

    const jobId = `vid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const job: InternalVideoJob = {
      jobId,
      projectId,
      status: "running",
      phase: "queued",
      plan,
      renderedFrames: 0,
      uploadedBytes: 0,
      startedAt: Date.now(),
      finishedAt: null,
      controller,
      done,
    };
    this.jobs.set(jobId, job);
    this.notify(true);

    void (async () => {
      try {
        const res = await this.runner({
          projectId,
          plan,
          projectSnapshot: snapshot,
          signal: controller.signal,
          onProgress: (p) => {
            if (job.status !== "running") return;
            const phaseChanged = job.phase !== p.phase;
            job.phase = p.phase;
            job.renderedFrames = p.renderedFrames;
            job.uploadedBytes = p.uploadedBytes;
            this.notify(phaseChanged || p.renderedFrames === p.totalFrames);
          },
        });
        if (job.status !== "running") return;
        job.status = "completed";
        job.phase = "done";
        job.renderedFrames = plan.totalFrames;
        job.finishedAt = Date.now();
        job.result = res;
      } catch (err) {
        if (job.status !== "running") return;
        if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          job.status = "cancelled";
          job.error = "视频渲染已取消";
        } else {
          job.status = "failed";
          job.error = err instanceof Error ? err.message : String(err);
        }
        job.finishedAt = Date.now();
      } finally {
        resolveDone();
        this.pruneFinished(projectId);
        this.notify(true);
      }
    })();

    return this.toSnapshot(job);
  }

  getJob(projectId: string, jobId: string): VideoRenderJobSnapshot | null {
    const job = this.jobs.get(jobId);
    if (!job || job.projectId !== projectId) return null;
    return this.toSnapshot(job);
  }

  getActiveJob(projectId: string): VideoRenderJobSnapshot | null {
    const job = this.findActive(projectId);
    return job ? this.toSnapshot(job) : null;
  }

  listJobs(projectId: string): VideoRenderJobSnapshot[] {
    const list: InternalVideoJob[] = [];
    for (const job of this.jobs.values()) {
      if (job.projectId === projectId) list.push(job);
    }
    list.sort((a, b) => b.startedAt - a.startedAt);
    return list.map((j) => this.toSnapshot(j));
  }

  /** 等待任务达到终态、waitMs 超时或调用方 signal 中止（注意：signal 仅结束本次等待，不中止任务本身）。 */
  async waitJob(
    projectId: string,
    jobId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<VideoRenderJobSnapshot> {
    const job = this.jobs.get(jobId);
    if (!job || job.projectId !== projectId) {
      throw new Error(`未找到视频渲染任务：${jobId}`);
    }
    if (job.status === "running" && waitMs > 0 && !signal?.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          job.done,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
            if (signal) {
              onAbort = () => resolve();
              signal.addEventListener("abort", onAbort, { once: true });
            }
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      }
    }
    return this.toSnapshot(job);
  }

  cancelJob(projectId: string, jobId: string): VideoRenderJobSnapshot {
    const job = this.jobs.get(jobId);
    if (!job || job.projectId !== projectId) {
      throw new Error(`未找到视频渲染任务：${jobId}`);
    }
    if (job.status === "running") {
      job.status = "cancelled";
      job.finishedAt = Date.now();
      job.error = "视频渲染已取消";
      job.controller.abort();
      this.notify(true);
    }
    return this.toSnapshot(job);
  }

  cancelAllForProject(projectId: string, purgeFinished = false): void {
    let changed = false;
    for (const [jobId, job] of this.jobs.entries()) {
      if (job.projectId !== projectId) continue;
      if (job.status === "running") {
        job.status = "cancelled";
        job.finishedAt = Date.now();
        job.error = "页面离开，视频渲染已取消";
        job.controller.abort();
        changed = true;
      } else if (purgeFinished) {
        this.jobs.delete(jobId);
        changed = true;
      }
    }
    if (changed) this.notify(true);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private findActive(projectId: string): InternalVideoJob | null {
    for (const job of this.jobs.values()) {
      if (job.projectId === projectId && job.status === "running") return job;
    }
    return null;
  }

  private pruneFinished(projectId: string): void {
    const projectFinished: InternalVideoJob[] = [];
    const globalFinished: InternalVideoJob[] = [];
    for (const job of this.jobs.values()) {
      if (job.status === "running") continue;
      globalFinished.push(job);
      if (job.projectId === projectId) projectFinished.push(job);
    }
    if (projectFinished.length > MAX_RETAINED_FINISHED) {
      projectFinished.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
      const drop = projectFinished.length - MAX_RETAINED_FINISHED;
      for (let i = 0; i < drop; i++) {
        this.jobs.delete(projectFinished[i]!.jobId);
      }
    }
    if (globalFinished.length > MAX_RETAINED_GLOBAL) {
      const remaining = globalFinished.filter((j) => this.jobs.has(j.jobId));
      remaining.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
      const drop = remaining.length - MAX_RETAINED_GLOBAL;
      for (let i = 0; i < drop; i++) {
        this.jobs.delete(remaining[i]!.jobId);
      }
    }
  }

  private notify(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastNotifyAt < NOTIFY_THROTTLE_MS) return;
    this.lastNotifyAt = now;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private toSnapshot(job: InternalVideoJob): VideoRenderJobSnapshot {
    const endAt = job.finishedAt ?? Date.now();
    const elapsedMs = Math.max(0, endAt - job.startedAt);
    const total = job.plan.totalFrames;
    const progressPct = computeProgressPct(job.phase, job.renderedFrames, total);
    let estimatedRemainingMs: number | null = null;
    if (job.status === "running" && job.renderedFrames >= 2 && job.renderedFrames < total) {
      const avgPerFrame = elapsedMs / job.renderedFrames;
      estimatedRemainingMs = Math.max(0, Math.round(avgPerFrame * (total - job.renderedFrames)));
    }
    return {
      jobId: job.jobId,
      projectId: job.projectId,
      format: job.plan.format,
      status: job.status,
      phase: job.phase,
      motion: job.plan.motionName,
      width: job.plan.width,
      height: job.plan.height,
      fps: job.plan.fps,
      startTime: Math.round(job.plan.start * 1000) / 1000,
      endTime: Math.round(job.plan.end * 1000) / 1000,
      renderedFrames: job.renderedFrames,
      totalFrames: total,
      uploadedBytes: job.uploadedBytes,
      progressPct,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      elapsedMs,
      estimatedRemainingMs,
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }
}

export const videoJobManager = new VideoRenderJobManager();

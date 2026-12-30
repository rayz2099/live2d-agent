import type { McpJobSnapshot, McpJobStatus, McpToolResult } from "./types";

interface InternalJob {
  id: string;
  label: string;
  status: McpJobStatus;
  progress: string;
  startedAt: number;
  finishedAt: number | null;
  controller: AbortController;
  done: Promise<void>;
  result?: McpToolResult;
  error?: string;
}

const MAX_RETAINED_FINISHED = 200;

/**
 * 内存异步任务管理器：
 * 保障重操作（大 PSD 导入、补图、MP4 导出）在同步等待超时后不会丢弃结果，
 * 外部 Agent 可随时通过 job_wait 续等并拿到完整文本与 ImageContent 图片。
 */
export class McpJobManager {
  private readonly jobs = new Map<string, InternalJob>();

  start(label: string, runner: (signal: AbortSignal) => Promise<McpToolResult>): McpJobSnapshot {
    const id = `mcp-job-${crypto.randomUUID().slice(0, 12)}`;
    const controller = new AbortController();
    const startedAt = Date.now();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const job: InternalJob = {
      id,
      label,
      status: "running",
      progress: `正在执行 ${label}`,
      startedAt,
      finishedAt: null,
      controller,
      done,
    };
    this.jobs.set(id, job);

    void (async () => {
      try {
        const res = await runner(controller.signal);
        if (job.status === "cancelled") return;
        job.status = "completed";
        job.progress = "已完成";
        job.finishedAt = Date.now();
        job.result = res;
      } catch (err) {
        if (job.status === "cancelled") return;
        const msg = err instanceof Error ? err.message : String(err);
        job.status = "failed";
        job.progress = "执行失败";
        job.finishedAt = Date.now();
        job.error = msg;
      } finally {
        resolveDone();
        this.pruneFinished();
      }
    })();

    return this.snapshot(job);
  }

  /** 在指定超时窗口内等待任务终态；未结束时返回运行态快照供后续继续 job_wait。 */
  async wait(jobId: string, timeoutMs: number): Promise<McpToolResult> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`未找到异步任务: ${jobId}`);
    }
    if (job.status === "running" && timeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          job.done,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    return this.formatWaitOutcome(job);
  }

  /** 取消运行中的异步任务并触发 AbortSignal。 */
  cancel(jobId: string): McpJobSnapshot {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`未找到异步任务: ${jobId}`);
    }
    if (job.status === "running") {
      job.status = "cancelled";
      job.progress = "已取消";
      job.finishedAt = Date.now();
      job.controller.abort(new Error("任务已被外部 Agent 取消"));
    }
    return this.snapshot(job);
  }

  get(jobId: string): McpJobSnapshot | undefined {
    const job = this.jobs.get(jobId);
    return job ? this.snapshot(job) : undefined;
  }

  private formatWaitOutcome(job: InternalJob): McpToolResult {
    if (job.status === "completed" && job.result) {
      return job.result;
    }
    if (job.status === "failed") {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...this.snapshot(job),
                error: job.error ?? "任务执行失败",
              },
              null,
              2,
            ),
          },
        ],
      };
    }
    if (job.status === "cancelled") {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(this.snapshot(job), null, 2) }],
      };
    }
    const snap = this.snapshot(job);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ...snap,
              hint: "任务仍在后台运行，请调用 job_wait 继续等待最终结果与渲染图片",
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  private snapshot(job: InternalJob): McpJobSnapshot {
    const end = job.finishedAt ?? Date.now();
    return {
      job_id: job.id,
      label: job.label,
      status: job.status,
      progress: job.progress,
      started_at: job.startedAt,
      finished_at: job.finishedAt,
      elapsed_ms: Math.max(0, end - job.startedAt),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  private pruneFinished(): void {
    const finished: InternalJob[] = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running") finished.push(job);
    }
    if (finished.length <= MAX_RETAINED_FINISHED) return;
    finished.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    const removeCount = finished.length - MAX_RETAINED_FINISHED;
    for (let i = 0; i < removeCount; i++) {
      this.jobs.delete(finished[i]!.id);
    }
  }
}

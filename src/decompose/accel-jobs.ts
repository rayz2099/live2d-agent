/**
 * 异步拆图加速任务仓储与归一化 BBox 换算工具。
 *
 * 为何独立成模块：避免 src/decompose/service.ts 进一步膨胀，并让异步任务取消、
 * TTL 回收与 0-999 BBox 坐标校验可独立单测。
 */

import type { AcceleratorJobView, CanvasRect } from "./types";

const MAX_JOBS_PER_SESSION = 16;
const JOB_TTL_MS = 30 * 60 * 1000;

interface InternalAccelJob {
  view: AcceleratorJobView;
  startedMs: number;
  ctrl: AbortController;
}

/** 严格校验 0..1000 归一化 [x1, y1, x2, y2] 并换算为画布像素矩形。 */
export function convertBbox1000ToCanvasRect(
  bbox: readonly number[],
  canvasWidth: number,
  canvasHeight: number,
): CanvasRect {
  if (!Number.isInteger(canvasWidth) || !Number.isInteger(canvasHeight) || canvasWidth <= 0 || canvasHeight <= 0) {
    throw new Error(`目标画布尺寸非法: ${canvasWidth}x${canvasHeight}`);
  }
  if (!Array.isArray(bbox) || bbox.length !== 4) {
    throw new Error("bbox1000 必须是包含 4 个数值的数组 [x1, y1, x2, y2]");
  }
  const [x1, y1, x2, y2] = bbox as [number, number, number, number];
  if (![x1, y1, x2, y2].every((v) => typeof v === "number" && Number.isFinite(v))) {
    throw new Error("bbox1000 坐标必须全部为有限数值");
  }
  if (x1 < 0 || y1 < 0 || x2 > 1000 || y2 > 1000 || x2 <= x1 || y2 <= y1) {
    throw new Error(`bbox1000 越界或倒置（需满足 0<=x1<x2<=1000, 0<=y1<y2<=1000）: [${x1}, ${y1}, ${x2}, ${y2}]`);
  }
  const px0 = Math.max(0, Math.min(canvasWidth - 1, Math.floor((x1 / 1000) * canvasWidth)));
  const py0 = Math.max(0, Math.min(canvasHeight - 1, Math.floor((y1 / 1000) * canvasHeight)));
  const px1 = Math.max(px0 + 1, Math.min(canvasWidth, Math.ceil((x2 / 1000) * canvasWidth)));
  const py1 = Math.max(py0 + 1, Math.min(canvasHeight, Math.ceil((y2 / 1000) * canvasHeight)));
  return { x: px0, y: py0, width: px1 - px0, height: py1 - py0 };
}

/** 进程级会话异步拆图任务仓储，统一管理轮询快照、取消信号与 TTL 回收。 */
export class DecomposeAccelJobStore {
  private readonly jobs = new Map<string, InternalAccelJob>();

  private sweep(): void {
    const now = Date.now();
    const finished: InternalAccelJob[] = [];
    for (const item of this.jobs.values()) {
      if (item.view.status === "done" || item.view.status === "error" || item.view.status === "cancelled") {
        finished.push(item);
      }
    }
    finished.sort((a, b) => a.startedMs - b.startedMs);
    for (const item of finished) {
      const doneMs = item.view.finishedAt ? Date.parse(item.view.finishedAt) : item.startedMs;
      if (now - doneMs > JOB_TTL_MS || this.jobs.size > MAX_JOBS_PER_SESSION) {
        this.jobs.delete(item.view.jobId);
      }
    }
  }

  /** 创建一个新的异步任务记录并绑定专属 AbortController。 */
  create(params: {
    sessionId: string;
    acceleratorName: string;
    engine?: string;
    targetLyid?: number;
  }): { job: AcceleratorJobView; signal: AbortSignal } {
    this.sweep();
    const jobId = `acc-${crypto.randomUUID().slice(0, 12)}`;
    const nowMs = Date.now();
    const ctrl = new AbortController();
    const view: AcceleratorJobView = {
      jobId,
      sessionId: params.sessionId,
      acceleratorName: params.acceleratorName,
      ...(params.engine ? { engine: params.engine } : {}),
      ...(params.targetLyid !== undefined ? { targetLyid: params.targetLyid } : {}),
      status: "queued",
      phase: "queued",
      elapsedSec: 0,
      createdAt: new Date(nowMs).toISOString(),
    };
    this.jobs.set(jobId, { view, startedMs: nowMs, ctrl });
    return { job: { ...view }, signal: ctrl.signal };
  }

  /** 更新进行中任务的状态与阶段，自动计算累计耗时。 */
  update(jobId: string, patch: Partial<AcceleratorJobView>): AcceleratorJobView | null {
    const rec = this.jobs.get(jobId);
    if (!rec) return null;
    if (rec.view.status === "cancelled" && patch.status && patch.status !== "cancelled") {
      return { ...rec.view };
    }
    Object.assign(rec.view, patch);
    if (patch.status === "done" || patch.status === "error" || patch.status === "cancelled") {
      rec.view.finishedAt = rec.view.finishedAt ?? new Date().toISOString();
    }
    rec.view.elapsedSec = Math.max(0, Math.round(((Date.now() - rec.startedMs) / 1000) * 100) / 100);
    return { ...rec.view };
  }

  /** 读取指定会话的单个任务快照。 */
  get(sessionId: string, jobId: string): AcceleratorJobView | null {
    const rec = this.jobs.get(jobId);
    if (!rec || rec.view.sessionId !== sessionId) return null;
    if (rec.view.status === "queued" || rec.view.status === "running" || rec.view.status === "importing") {
      rec.view.elapsedSec = Math.max(0, Math.round(((Date.now() - rec.startedMs) / 1000) * 100) / 100);
    }
    return { ...rec.view };
  }

  /** 返回该会话当前最新一条活跃任务（无活跃任务返回 null）。 */
  getActiveForSession(sessionId: string): AcceleratorJobView | null {
    let latest: InternalAccelJob | null = null;
    for (const rec of this.jobs.values()) {
      if (rec.view.sessionId !== sessionId) continue;
      if (rec.view.status !== "queued" && rec.view.status !== "running" && rec.view.status !== "importing") continue;
      if (!latest || rec.startedMs > latest.startedMs) latest = rec;
    }
    if (!latest) return null;
    latest.view.elapsedSec = Math.max(0, Math.round(((Date.now() - latest.startedMs) / 1000) * 100) / 100);
    return { ...latest.view };
  }

  /** 标记任务为已取消并触发 AbortController，联动下游 MCP 发送 decompose_cancel。 */
  cancel(sessionId: string, jobId: string): AcceleratorJobView | null {
    const rec = this.jobs.get(jobId);
    if (!rec || rec.view.sessionId !== sessionId) return null;
    if (rec.view.status === "done" || rec.view.status === "error" || rec.view.status === "cancelled") {
      return { ...rec.view };
    }
    rec.ctrl.abort();
    rec.view.status = "cancelled";
    rec.view.phase = "cancelled";
    rec.view.finishedAt = new Date().toISOString();
    rec.view.elapsedSec = Math.max(0, Math.round(((Date.now() - rec.startedMs) / 1000) * 100) / 100);
    return { ...rec.view };
  }
}

/** 进程级共享异步拆图任务仓储，保证多次按请求实例化 DecomposeService 时仍能查到同一任务。 */
export const globalDecomposeAccelJobs = new DecomposeAccelJobStore();

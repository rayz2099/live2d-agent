"""单卡互斥异步拆图任务调度器。

为何采用严格单工作线程 + FIFO 队列：
24GB 级单卡上 ming-image（峰值 15GB）并发推理必 OOM；
统一经由 JobManager 串行调度既保护单卡显存，又让 HTTP/MCP /health 与状态轮询保持毫秒响应。
"""

from __future__ import annotations

import queue
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from engines.base import DecomposeEngine, EngineRequest, EngineResult

MAX_RETAINED_JOBS = 32
JOB_TTL_SEC = 1800.0


@dataclass
class JobEntry:
    job_id: str
    engine_id: str
    category: str
    req: EngineRequest
    status: str = "queued"
    phase: str = "queued"
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    error: str | None = None
    result: EngineResult | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event)

    def to_status_dict(self, queue_position: int = 0) -> dict[str, Any]:
        end_ts = self.finished_at if self.finished_at is not None else time.time()
        start_ts = self.started_at if self.started_at is not None else self.created_at
        return {
            "job_id": self.job_id,
            "engine": self.engine_id,
            "category": self.category,
            "status": self.status,
            "phase": self.phase,
            "queue_position": queue_position,
            "elapsed_sec": round(max(0.0, end_ts - start_ts), 2),
            "error": self.error,
            "metadata": self.result.metadata if self.result else None,
        }


class JobManager:
    """线程安全的单卡串行拆图任务队列，支持异步轮询、取消与同步等待。"""

    def __init__(self, work_dir: Path | None = None) -> None:
        self.work_dir = work_dir
        self._lock = threading.Lock()
        self._jobs: dict[str, JobEntry] = {}
        self._queue: queue.Queue[tuple[JobEntry, DecomposeEngine]] = queue.Queue()
        self._pending_ids: list[str] = []
        self._active_job_id: str | None = None
        self._done_events: dict[str, threading.Event] = {}
        self._worker = threading.Thread(target=self._run_loop, name="decompose-gpu-worker", daemon=True)
        self._worker.start()

    def _sweep_locked(self) -> None:
        """按 TTL 与最大数量淘汰历史已完成任务，防止大图 PNG 长期驻留内存。"""
        now = time.time()
        finished = [
            j
            for j in self._jobs.values()
            if j.status in ("done", "error", "cancelled")
        ]
        finished.sort(key=lambda x: x.finished_at or x.created_at)
        for job in list(finished):
            expired = (now - (job.finished_at or job.created_at)) > JOB_TTL_SEC
            overflow = len(self._jobs) > MAX_RETAINED_JOBS
            if expired or overflow:
                self._jobs.pop(job.job_id, None)
                self._done_events.pop(job.job_id, None)

    def submit(self, engine: DecomposeEngine, req: EngineRequest) -> dict[str, Any]:
        job_id = uuid.uuid4().hex
        full_req = EngineRequest(
            image_bytes=req.image_bytes,
            orig_width=req.orig_width,
            orig_height=req.orig_height,
            prompt=req.prompt,
            options=req.options,
            work_dir=self.work_dir,
        )
        entry = JobEntry(
            job_id=job_id,
            engine_id=engine.engine_id,
            category=engine.category,
            req=full_req,
        )
        ev = threading.Event()
        with self._lock:
            self._sweep_locked()
            self._jobs[job_id] = entry
            self._done_events[job_id] = ev
            self._pending_ids.append(job_id)
            q_pos = len(self._pending_ids)
        self._queue.put((entry, engine))
        return entry.to_status_dict(queue_position=q_pos)

    def get_status(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            entry = self._jobs.get(job_id)
            if entry is None:
                raise KeyError(f"任务不存在: {job_id}")
            q_pos = self._pending_ids.index(job_id) + 1 if job_id in self._pending_ids else 0
            return entry.to_status_dict(queue_position=q_pos)

    def get_result(self, job_id: str) -> EngineResult:
        with self._lock:
            entry = self._jobs.get(job_id)
            if entry is None:
                raise KeyError(f"任务不存在: {job_id}")
            if entry.status == "error":
                raise RuntimeError(entry.error or "任务执行失败")
            if entry.status == "cancelled":
                raise InterruptedError("任务已取消")
            if entry.status != "done" or entry.result is None:
                raise ValueError(f"任务尚未完成（当前状态: {entry.status}）")
            return entry.result

    def cancel(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            entry = self._jobs.get(job_id)
            if entry is None:
                raise KeyError(f"任务不存在: {job_id}")
            entry.cancel_event.set()
            if entry.status == "queued":
                entry.status = "cancelled"
                entry.phase = "cancelled"
                entry.finished_at = time.time()
                if job_id in self._pending_ids:
                    self._pending_ids.remove(job_id)
                ev = self._done_events.get(job_id)
                if ev:
                    ev.set()
            return entry.to_status_dict(queue_position=0)

    def run_sync(self, engine: DecomposeEngine, req: EngineRequest) -> EngineResult:
        """向后兼容同步入口：复用同一单卡互斥队列阻塞等待完成。"""
        info = self.submit(engine, req)
        job_id = info["job_id"]
        with self._lock:
            ev = self._done_events.get(job_id)
        if ev is not None:
            ev.wait()
        return self.get_result(job_id)

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "busy": self._active_job_id is not None,
                "activeJobId": self._active_job_id,
                "queueLength": len(self._pending_ids),
            }

    def _run_loop(self) -> None:
        while True:
            entry, engine = self._queue.get()
            with self._lock:
                if entry.job_id in self._pending_ids:
                    self._pending_ids.remove(entry.job_id)
                if entry.cancel_event.is_set() or entry.status == "cancelled":
                    entry.status = "cancelled"
                    entry.phase = "cancelled"
                    entry.finished_at = time.time()
                    ev = self._done_events.get(entry.job_id)
                    if ev:
                        ev.set()
                    continue
                entry.status = "running"
                entry.phase = "running"
                entry.started_at = time.time()
                self._active_job_id = entry.job_id

            def _on_phase(phase: str, target: JobEntry = entry) -> None:
                with self._lock:
                    if target.status == "running":
                        target.phase = phase

            try:
                res = engine.run(entry.req, on_phase=_on_phase, cancel_event=entry.cancel_event)
                with self._lock:
                    if entry.cancel_event.is_set():
                        entry.status = "cancelled"
                        entry.phase = "cancelled"
                    else:
                        entry.result = res
                        entry.status = "done"
                        entry.phase = "done"
                    entry.finished_at = time.time()
            except InterruptedError:
                with self._lock:
                    entry.status = "cancelled"
                    entry.phase = "cancelled"
                    entry.finished_at = time.time()
            except Exception as exc:  # noqa: BLE001
                with self._lock:
                    entry.status = "error"
                    entry.phase = "error"
                    entry.error = f"{type(exc).__name__}: {exc}"
                    entry.finished_at = time.time()
            finally:
                with self._lock:
                    self._active_job_id = None
                    ev = self._done_events.get(entry.job_id)
                    if ev:
                        ev.set()
                self._queue.task_done()

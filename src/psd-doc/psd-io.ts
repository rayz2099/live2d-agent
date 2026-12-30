import { PsdDocError, type MaterializeResult, type PsdDocManifest, type RawSourceRecord } from "./types";
import type { PsdDocWorkerJob, PsdDocWorkerReply, PsdImportPayload } from "./psd-worker";

const WORKER_TIMEOUT_MS = 120_000;

interface RefCapableWorker extends Worker {
  ref?: () => void;
  unref?: () => void;
}

let activeWorker: RefCapableWorker | null = null;
let jobQueue: Promise<unknown> = Promise.resolve();

/** 获取或重建常驻 PSD Worker，将重型编解码完全隔离在主事件循环之外。 */
function ensureWorker(): RefCapableWorker {
  if (activeWorker) return activeWorker;
  const workerUrl = new URL("./psd-worker.ts", import.meta.url).href;
  const created = new Worker(workerUrl) as RefCapableWorker;
  activeWorker = created;
  return created;
}

/** 销毁异常或超时的 Worker 实例，防止卡死任务拖累后续编辑请求。 */
function resetWorker(target: RefCapableWorker): void {
  target.terminate();
  if (activeWorker === target) {
    activeWorker = null;
  }
}

/** 串行调度 Worker 任务并附带超时保护，空闲时主动 unref 避免阻塞进程退出。 */
function dispatchWorkerJob(job: PsdDocWorkerJob): Promise<PsdDocWorkerReply> {
  const runTask = (): Promise<PsdDocWorkerReply> =>
    new Promise<PsdDocWorkerReply>((resolve, reject) => {
      const worker = ensureWorker();
      worker.ref?.();

      const timer = setTimeout(() => {
        resetWorker(worker);
        const timeoutErr = new PsdDocError("PSD Worker 处理超时", "PSD_WORKER_TIMEOUT");
        reject(timeoutErr);
      }, WORKER_TIMEOUT_MS);

      worker.onmessage = (event: MessageEvent<PsdDocWorkerReply>) => {
        clearTimeout(timer);
        worker.unref?.();
        resolve(event.data);
      };

      worker.onerror = (event: ErrorEvent) => {
        clearTimeout(timer);
        resetWorker(worker);
        const msg = event.message || "PSD Worker 运行异常";
        const err = new PsdDocError(msg, "PSD_WORKER_ERROR");
        reject(err);
      };

      worker.postMessage(job);
    });

  const task = jobQueue.then(runTask);
  jobQueue = task.catch(() => undefined);
  return task;
}

export interface PsdMaterializeReq {
  manifest: PsdDocManifest;
  blobsDir: string;
  outPath: string;
  originalPsdPath?: string;
  rawSources?: Record<string, RawSourceRecord>;
}

/** 在独立 Worker 中导入并解码 PSD，提取紧致直通图层块至 BlobStore。 */
export async function importPsdInWorker(
  psdPath: string,
  blobsDir: string,
): Promise<PsdImportPayload> {
  const job: PsdDocWorkerJob = {
    op: "import",
    psdPath,
    blobsDir,
  };
  const reply = await dispatchWorkerJob(job);
  if (!reply.ok) {
    throw new PsdDocError(reply.error, reply.code);
  }
  if (!("importResult" in reply)) {
    throw new PsdDocError("PSD Worker 返回结果类型不匹配（缺少 importResult）", "PSD_WORKER_ERROR");
  }
  return reply.importResult;
}

/** 在独立 Worker 中将清单物化为标准 8-bit RGBA PSD，并强制刷新 Section 5 合图。 */
export async function materializePsdInWorker(
  req: PsdMaterializeReq,
): Promise<MaterializeResult> {
  const job: PsdDocWorkerJob = {
    op: "materialize",
    manifest: req.manifest,
    blobsDir: req.blobsDir,
    outPath: req.outPath,
    ...(req.originalPsdPath ? { originalPsdPath: req.originalPsdPath } : {}),
    ...(req.rawSources ? { rawSources: req.rawSources } : {}),
  };
  const reply = await dispatchWorkerJob(job);
  if (!reply.ok) {
    throw new PsdDocError(reply.error, reply.code);
  }
  if (!("materializeResult" in reply)) {
    throw new PsdDocError("PSD Worker 返回结果类型不匹配（缺少 materializeResult）", "PSD_WORKER_ERROR");
  }
  return reply.materializeResult;
}

/** 显式关闭常驻 PSD Worker，供测试清理与进程退出钩子调用。 */
export function closePsdDocWorker(): void {
  if (!activeWorker) return;
  const target = activeWorker;
  activeWorker = null;
  target.terminate();
}

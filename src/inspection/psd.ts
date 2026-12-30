import { stat } from "node:fs/promises";
import { LibraryError } from "../library/inspect";
import type { PsdDoc } from "./types";
import type { PsdJob } from "./psd-worker";

type Reply = { doc?: PsdDoc; png?: Uint8Array; error?: string; status?: 400 | 403 | 404 | 413 | 422 };
type Job = { op: "doc" } | { op: "composite" } | { op: "layer"; id: string };
const TIMEOUT = 60_000;
let worker: Worker | null = null;
let queue: Promise<unknown> = Promise.resolve();

/** 串行投递到常驻 worker：单份 PSD 只解码一次；超时则重建 worker，不让卡死的解码拖住后续请求。 */
function run(job: PsdJob): Promise<Reply> {
  const task = queue.then(() => new Promise<Reply>((resolve, reject) => {
    const w = worker ??= new Worker(new URL("./psd-worker.ts", import.meta.url).href);
    const timer = setTimeout(() => { w.terminate(); worker = null; reject(new LibraryError("PSD 解码超时", 413)); }, TIMEOUT);
    w.onmessage = (e: MessageEvent<Reply>) => { clearTimeout(timer); resolve(e.data); };
    w.onerror = (e) => { clearTimeout(timer); w.terminate(); worker = null; reject(new LibraryError(e.message, 422)); };
    w.postMessage(job);
  }));
  queue = task.catch(() => undefined);
  return task;
}

/** 缓存键带 mtime 与大小，源文件被画师覆盖后自动重新解码。 */
async function request(path: string, job: Job): Promise<Reply> {
  const info = await stat(path);
  const reply = await run({ ...job, path, key: `${path}:${info.mtimeMs}:${info.size}` });
  if (reply.error) throw new LibraryError(reply.error, reply.status ?? 422);
  return reply;
}

export const psdDoc = async (path: string) => (await request(path, { op: "doc" })).doc!;
export const psdComposite = async (path: string) => (await request(path, { op: "composite" })).png!;
export const psdLayer = async (path: string, id: string) => (await request(path, { op: "layer", id })).png!;

/** 测试与服务退出时释放 worker，避免进程悬挂。 */
export function closePsdWorker() { worker?.terminate(); worker = null; }

import { compositePng, layerPng, parsePsd, type ParsedPsd } from "./psd-decode";
import { LibraryError } from "../library/inspect";

/** 常驻 worker 只缓存最近一份 PSD：画师连续点选图层时不必每次重新解码整份文件。 */
export type PsdJob = { key: string; path: string; op: "doc" } | { key: string; path: string; op: "composite" } | { key: string; path: string; op: "layer"; id: string };
const scope = globalThis as unknown as { onmessage: (e: MessageEvent<PsdJob>) => void; postMessage(v: unknown): void };
let cached: { key: string; parsed: ParsedPsd } | null = null;

scope.onmessage = async ({ data: job }) => {
  try {
    if (cached?.key !== job.key) {
      cached = null; // 先释放旧文件，避免新旧两份像素同时驻留。
      cached = { key: job.key, parsed: parsePsd(new Uint8Array(await Bun.file(job.path).arrayBuffer())) };
    }
    const parsed = cached.parsed;
    if (job.op === "doc") scope.postMessage({ doc: parsed.doc });
    else scope.postMessage({ png: job.op === "composite" ? compositePng(parsed) : layerPng(parsed, job.id) });
  } catch (err) {
    const status = err instanceof LibraryError ? err.status : 422;
    scope.postMessage({ error: err instanceof Error ? err.message : String(err), status });
  }
};

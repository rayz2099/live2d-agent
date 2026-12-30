import { stat } from "node:fs/promises";

interface LayerPreview { name: string; visible: boolean; opacity: number; children: LayerPreview[] }
export interface PsdPreview { png: Uint8Array; width: number; height: number; layers: LayerPreview[] }
const cache = new Map<string, { stamp: number; result: Promise<PsdPreview> }>();

/** 按源文件时间缓存，并合并同一原画的并发请求，避免重复大图解码。 */
export async function psdPreview(path: string): Promise<PsdPreview> {
  const info = await stat(path);
  const prev = cache.get(path);
  if (prev?.stamp === info.mtimeMs) return prev.result;
  const result = decode(path);
  cache.set(path, { stamp: info.mtimeMs, result });
  if (cache.size > 12) cache.delete(cache.keys().next().value!);
  try { return await result; }
  catch (err) { if (cache.get(path)?.result === result) cache.delete(path); throw err; }
}

/** 失败或超时都终止 worker；不把无法读取的 PSD 替换成无关预览。 */
async function decode(path: string): Promise<PsdPreview> {
  const worker = new Worker(new URL("./psd-worker.ts", import.meta.url).href);
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await new Promise<PsdPreview>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("PSD 预览解码超时")), 30000);
      worker.onmessage = (event: MessageEvent<PsdPreview & { error?: string }>) => {
        if (event.data.error) reject(new Error(event.data.error));
        else resolve(event.data);
      };
      worker.onerror = (event) => reject(new Error(event.message));
      worker.postMessage({ path });
    });
  } finally { clearTimeout(timer!); worker.terminate(); }
}

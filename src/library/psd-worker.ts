import { initializeCanvas, readPsd, type Layer } from "ag-psd";
import { createCanvas, ImageData } from "@napi-rs/canvas";

// ag-psd 仍需工厂处理内部暂存画布；像素数据本身不经过透明度预乘转换。
initializeCanvas((w, h) => createCanvas(w, h) as unknown as HTMLCanvasElement);

/** PSD 解码隔离到 worker，避免大画布阻塞聊天与 HTTP 主线程。 */
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<{ path: string }>) => void;
  postMessage: (data: unknown) => void;
};

/** 只返回面板所需结构；不把大像素数组或 Photoshop 私有记录发给浏览器。 */
function layers(items: Layer[]): unknown[] {
  return items.map((layer) => ({ name: layer.name, visible: !layer.hidden, opacity: layer.opacity,
    children: layer.children ? layers(layer.children) : [] }));
}

scope.onmessage = async (event) => {
  try {
    const file = Bun.file(event.data.path);
    const header = new DataView(await file.slice(0, 26).arrayBuffer());
    if (header.byteLength < 26 || header.getUint32(0) !== 0x38425053) throw new Error("不是有效的 PSD 文件");
    const h = header.getUint32(14), w = header.getUint32(18);
    if (w > 30_000 || h > 30_000 || w * h > 100_000_000 || w < 1 || h < 1 || file.size > 2 * 1024 ** 3) throw new Error("PSD 超出当前预览上限（单边 30000px / 1 亿像素 / 2 GiB）");
    const buffer = Buffer.from(await file.arrayBuffer());
    const psd = readPsd(buffer, { skipLayerImageData: true, skipThumbnail: true, skipLinkedFilesData: true,
      useImageData: true, totalMemoryLimit: 1024 * 1024 ** 2 });
    const image = psd.imageData;
    if (!image) throw new Error("PSD 没有可读取的合成原画；请另存包含合成图的 PSD 后重新导入");
    const canvas = createCanvas(psd.width, psd.height);
    const rgba = new Uint8ClampedArray(image.data);
    canvas.getContext("2d").putImageData(new ImageData(rgba, psd.width, psd.height), 0, 0);
    const scale = Math.min(1, 1280 / Math.max(psd.width, psd.height));
    const preview = createCanvas(Math.max(1, Math.round(psd.width * scale)), Math.max(1, Math.round(psd.height * scale)));
    preview.getContext("2d").drawImage(canvas, 0, 0, preview.width, preview.height);
    scope.postMessage({ png: preview.toBuffer("image/png"), layers: layers(psd.children ?? []), width: psd.width, height: psd.height });
  } catch (err) { scope.postMessage({ error: err instanceof Error ? err.message : String(err) }); }
};

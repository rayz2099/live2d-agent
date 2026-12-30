import type { ImageOut } from "../../src/agent/events";
export type { ImageOut };
export const dataUrl = (image: ImageOut) => `data:${image.mimeType};base64,${image.data}`;

/** 透明区域垫白并限制长边，避免引用画面耗尽模型输入与网络带宽。 */
export async function compressImage(blob: Blob): Promise<ImageOut> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const k = Math.min(1, 1536 / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.width * k); canvas.height = Math.round(img.height * k);
    const ctx = canvas.getContext("2d"); if (!ctx) throw new Error("浏览器无法创建图片画布");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return { mimeType: "image/jpeg", data: canvas.toDataURL("image/jpeg", 0.9).split(",")[1]! };
  } finally { URL.revokeObjectURL(url); }
}

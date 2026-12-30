/**
 * 高性能图像处理底层封装（基于 Apache-2.0 `sharp` / libvips）。
 *
 * 为何独立封装：集中收口无损 PNG 编解码、裁切、缩放与 256 网格重叠采样，
 * 确保直通 Alpha（straight-alpha）RGBA 在缩放/重采样过程中不混入黑底脏色。
 */
import { availableParallelism, cpus } from "node:os";
import sharp from "sharp";
import { assertValidRgba } from "./rgba-utils";
import type { CanvasRect, RgbaBuffer } from "./types";

export interface SharpPerformanceStats {
  highPerformance: boolean;
  cacheMemoryMb: number;
  cacheItems: number;
  concurrency: number;
}

let activeSharpStats: SharpPerformanceStats = {
  highPerformance: false,
  cacheMemoryMb: 32,
  cacheItems: 8,
  concurrency: Math.min(4, Math.max(1, availableParallelism())),
};

/**
 * 按运行模式配置 libvips 缓存与并发线程数。
 * 桌面端与显式高性能模式放开 256MB 缓存与最高 8 线程以加速拆图/缩放；
 * 服务端多人部署默认收紧为 32MB / 4 线程，防止多任务并发导致 Linux 宿主机 OOM。
 */
export function configureSharpPerformance(opts?: { highPerformance?: boolean }): SharpPerformanceStats {
  const highPerf =
    opts?.highPerformance ??
    (process.env.LIVE2D_HIGH_PERF === "1" ||
      process.env.LIVE2D_DESKTOP === "1" ||
      Bun.argv.includes("--desktop"));
  const cacheMemoryMb = highPerf ? 256 : 32;
  const cacheItems = highPerf ? 64 : 8;
  sharp.cache({ memory: cacheMemoryMb, files: 0, items: cacheItems });
  const envConc = Number(process.env.VIPS_CONCURRENCY);
  let concurrency: number;
  if (Number.isInteger(envConc) && envConc > 0) {
    concurrency = envConc;
  } else {
    const cpuCount = Math.max(1, cpus().length || availableParallelism());
    concurrency = highPerf ? Math.min(8, cpuCount) : Math.min(4, Math.max(1, availableParallelism()));
    sharp.concurrency(concurrency);
  }
  activeSharpStats = { highPerformance: highPerf, cacheMemoryMb, cacheItems, concurrency };
  return { ...activeSharpStats };
}

/** 返回当前生效的 sharp 性能配置，供 `/api/desktop/status` 展示真实运行档位。 */
export function getSharpPerformanceStats(): SharpPerformanceStats {
  return { ...activeSharpStats };
}

configureSharpPerformance();

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIG = [0xff, 0xd8, 0xff];

/** 检测输入字节流是否为 JPEG（防止云端生图接口将有损 JPG 伪装成 .png 返回）。 */
export function isJpegMagic(bytes: Uint8Array | Buffer): boolean {
  return (
    bytes.length >= 3 &&
    bytes[0] === JPEG_SIG[0] &&
    bytes[1] === JPEG_SIG[1] &&
    bytes[2] === JPEG_SIG[2]
  );
}

/** 严格校验字节流是否为真实 PNG 文件头（拒绝伪装 JPG / 截断文件）。 */
export function isPngMagic(bytes: Uint8Array | Buffer): boolean {
  if (bytes.length < PNG_SIG.length) return false;
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

/** 将直通 Alpha RGBA 缓冲编码为无损 PNG（libvips）；百万像素以上启用 adaptiveFiltering 以大幅减小网络载荷。 */
export async function fastPngEncode(buf: RgbaBuffer, compressionLevel = 6): Promise<Buffer> {
  assertValidRgba(buf, "fastPngEncode");
  return sharp(buf.data, {
    raw: { width: buf.width, height: buf.height, channels: 4 },
  })
    .png({ compressionLevel, adaptiveFiltering: buf.width * buf.height > 1_000_000 })
    .toBuffer();
}

/** 解码 PNG/JPG/WebP 字节流为 4 通道直通 Alpha RgbaBuffer；strictPng=true 时拒绝非 PNG 魔数。 */
export async function fastDecodeImage(
  bytes: Uint8Array | Buffer,
  opts?: { strictPng?: boolean },
): Promise<RgbaBuffer> {
  if (bytes.byteLength === 0) {
    throw new Error("fastDecodeImage 输入字节为空");
  }
  if (opts?.strictPng) {
    if (isJpegMagic(bytes)) {
      throw new Error("拒收伪装成 PNG 的有损 JPEG 字节流（魔数 FF D8 FF）");
    }
    if (!isPngMagic(bytes)) {
      throw new Error("返回图像不是有效的 PNG 文件（缺少 89 50 4E 47 文件头）");
    }
  }
  const { data, info } = await sharp(Buffer.from(bytes))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength).slice(),
  };
}

/** 裁切直通 Alpha RGBA 矩形区域，自动校验范围不越界。 */
export async function fastCropRgba(buf: RgbaBuffer, rect: CanvasRect): Promise<RgbaBuffer> {
  assertValidRgba(buf, "fastCropRgba");
  const x = Math.max(0, Math.floor(rect.x));
  const y = Math.max(0, Math.floor(rect.y));
  const w = Math.min(buf.width - x, Math.floor(rect.width));
  const h = Math.min(buf.height - y, Math.floor(rect.height));
  if (w <= 0 || h <= 0) {
    throw new Error(`fastCropRgba 裁切区域无效: ${JSON.stringify(rect)} on ${buf.width}x${buf.height}`);
  }
  const { data, info } = await sharp(buf.data, {
    raw: { width: buf.width, height: buf.height, channels: 4 },
  })
    .extract({ left: x, top: y, width: w, height: h })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength).slice(),
  };
}

/** 按预乘 Alpha 方式缩放直通 RGBA 图像并解乘还原，避免透明边界出现暗晕。 */
export async function fastResizeRgba(
  buf: RgbaBuffer,
  width: number,
  height: number,
  kernel: "lanczos3" | "mitchell" | "nearest" = "lanczos3",
): Promise<RgbaBuffer> {
  assertValidRgba(buf, "fastResizeRgba");
  const dstW = Math.max(1, Math.round(width));
  const dstH = Math.max(1, Math.round(height));
  if (dstW === buf.width && dstH === buf.height) {
    return { width: dstW, height: dstH, data: new Uint8ClampedArray(buf.data) };
  }
  // 预乘 RGB 防止 libvips 插值透明零色像素时产生黑边。
  const premul = new Uint8Array(buf.data.length);
  const src = buf.data;
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3]!;
    if (a === 0) continue;
    const f = a / 255;
    premul[i] = Math.round(src[i]! * f);
    premul[i + 1] = Math.round(src[i + 1]! * f);
    premul[i + 2] = Math.round(src[i + 2]! * f);
    premul[i + 3] = a;
  }
  const { data, info } = await sharp(premul, {
    raw: { width: buf.width, height: buf.height, channels: 4 },
  })
    .resize(dstW, dstH, { fit: "fill", kernel })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const out = new Uint8ClampedArray(info.width * info.height * 4);
  for (let i = 0; i < out.length; i += 4) {
    const a = data[i + 3]!;
    if (a === 0) continue;
    const inv = 255 / a;
    out[i] = Math.min(255, Math.round(data[i]! * inv));
    out[i + 1] = Math.min(255, Math.round(data[i + 1]! * inv));
    out[i + 2] = Math.min(255, Math.round(data[i + 2]! * inv));
    out[i + 3] = a;
  }
  return { width: info.width, height: info.height, data: out };
}

/** 将整张画布坐标系下的图层等比下采样到不超过 maxWidth 宽的统一审计网格。 */
export async function fastDownsampleToGrid(buf: RgbaBuffer, maxWidth = 256): Promise<RgbaBuffer> {
  assertValidRgba(buf, "fastDownsampleToGrid");
  if (buf.width <= maxWidth) {
    return { width: buf.width, height: buf.height, data: new Uint8ClampedArray(buf.data) };
  }
  const scale = maxWidth / buf.width;
  const targetH = Math.max(1, Math.round(buf.height * scale));
  return fastResizeRgba(buf, maxWidth, targetH, "mitchell");
}

/**
 * 将模型全画幅输出按等比 cover-scale + 居中裁切还原为目标画布尺寸。
 * 为何不用非等比拉伸：Gemini 1:1 等接口会将矩形立绘等比信箱化填入方框，直接拉伸会造成比例畸变与配准漂移。
 */
export async function fitFullFrameToInput(
  buf: RgbaBuffer,
  targetW: number,
  targetH: number,
): Promise<RgbaBuffer> {
  assertValidRgba(buf, "fitFullFrameToInput");
  const dstW = Math.max(1, Math.round(targetW));
  const dstH = Math.max(1, Math.round(targetH));
  if (buf.width === dstW && buf.height === dstH) {
    return { width: dstW, height: dstH, data: new Uint8ClampedArray(buf.data) };
  }
  const srcAspect = buf.width / buf.height;
  const dstAspect = dstW / dstH;
  if (Math.abs(srcAspect - dstAspect) / dstAspect <= 0.005) {
    return fastResizeRgba(buf, dstW, dstH);
  }
  const scale = Math.max(dstW / buf.width, dstH / buf.height);
  const scaledW = Math.max(dstW, Math.round(buf.width * scale));
  const scaledH = Math.max(dstH, Math.round(buf.height * scale));
  const scaled = await fastResizeRgba(buf, scaledW, scaledH);
  return fastCropRgba(scaled, {
    x: Math.floor((scaledW - dstW) / 2),
    y: Math.floor((scaledH - dstH) / 2),
    width: dstW,
    height: dstH,
  });
}

/** 采样四条画布边缘判定原画是否为透明背景立绘（用于自动丢弃模型硬补的占位白底）。 */
export function hasTransparentCanvasBorder(
  buf: RgbaBuffer,
  alphaThreshold = 16,
  minRatio = 0.3,
): boolean {
  assertValidRgba(buf, "hasTransparentCanvasBorder");
  const { width: w, height: h, data } = buf;
  const stride = Math.max(1, Math.floor(Math.max(w, h) / 512));
  let total = 0;
  let transparent = 0;
  const sample = (x: number, y: number) => {
    total++;
    if (data[(y * w + x) * 4 + 3]! < alphaThreshold) transparent++;
  };
  for (let x = 0; x < w; x += stride) {
    sample(x, 0);
    if (h > 1) sample(x, h - 1);
  }
  for (let y = stride; y < h - 1; y += stride) {
    sample(0, y);
    if (w > 1) sample(w - 1, y);
  }
  return total > 0 && transparent / total >= minRatio;
}

/** 计算缓冲区内容 SHA-256 十六进制摘要。 */
export async function sha256Hex(input: Uint8Array | Buffer | string): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

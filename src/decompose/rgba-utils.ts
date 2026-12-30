import { rename, rm } from "node:fs/promises";
import { RgbaImage } from "../inpaint/image";
import { decodeImageBytes } from "../inpaint/raster-ops";
import type { RgbaBuffer } from "./types";

/** 校验直通 Alpha 像素缓冲区尺寸与字节长度一致性，尽早暴露越界与畸形输入。 */
export function assertValidRgba(buf: RgbaBuffer, label: string): void {
  const validDims = Number.isInteger(buf.width) && Number.isInteger(buf.height) && buf.width > 0 && buf.height > 0;
  if (!validDims) {
    throw new Error(`${label} 图像尺寸非法: ${buf.width}x${buf.height}`);
  }
  const expected = buf.width * buf.height * 4;
  if (buf.data.length !== expected) {
    throw new Error(`${label} 像素字节数不匹配: 期望 ${expected}, 实际 ${buf.data.length}`);
  }
}

/** 将引擎无关的 RgbaBuffer 转换为 src/inpaint 的 RgbaImage，避免重复实现边缘外延等底层算子。 */
export function toRgbaImage(buf: RgbaBuffer): RgbaImage {
  assertValidRgba(buf, "RgbaBuffer");
  const bytes = new Uint8Array(buf.data.length);
  bytes.set(buf.data);
  return new RgbaImage(buf.width, buf.height, bytes);
}

/** 将 src/inpaint 的 RgbaImage 转回标准 RgbaBuffer，保持直通 Alpha 数据零损失。 */
export function fromRgbaImage(img: RgbaImage): RgbaBuffer {
  const clamped = new Uint8ClampedArray(img.data.length);
  clamped.set(img.data);
  return { width: img.width, height: img.height, data: clamped };
}

/** 直接编码无损直通 Alpha PNG，绕过 Canvas 预乘以保护 Color Bleed 透明区色彩。 */
export function rgbaBufferToPng(buf: RgbaBuffer): Buffer {
  const img = toRgbaImage(buf);
  return img.toPng();
}

/** 解码 PNG/JPEG/WebP 字节流为标准 RgbaBuffer；8-bit RGB/RGBA PNG 走直通解码以保留透明区外延色彩。 */
export async function pngToRgbaBuffer(bytes: Uint8Array | Buffer): Promise<RgbaBuffer> {
  const isStraight8BitPng =
    bytes.length >= 26 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[24] === 8 &&
    (bytes[25] === 2 || bytes[25] === 6);
  if (isStraight8BitPng) {
    const straight = RgbaImage.fromPng(bytes);
    return fromRgbaImage(straight);
  }
  const decoded = await decodeImageBytes(bytes);
  return fromRgbaImage(decoded);
}

/** 原子落盘二进制或文本工件，确保中断不会留下损坏的 PNG 或清单文件。 */
export async function writeFileAtomic(destPath: string, data: Buffer | Uint8Array | string): Promise<void> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const tmpPath = `${destPath}.tmp-${suffix}`;
  try {
    await Bun.write(tmpPath, data);
    await rename(tmpPath, destPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** 对直通 Alpha 图像执行标准 Porter-Duff source-over 合成，确保剥离检验与 RSI 合图口径完全一致。 */
export function compositeSourceOver(top: RgbaBuffer, bottom: RgbaBuffer): RgbaBuffer {
  assertValidRgba(top, "top");
  assertValidRgba(bottom, "bottom");
  if (top.width !== bottom.width || top.height !== bottom.height) {
    throw new Error(`合成图层尺寸不一致: top=${top.width}x${top.height}, bottom=${bottom.width}x${bottom.height}`);
  }
  const total = top.width * top.height;
  const out = new Uint8ClampedArray(total * 4);
  const td = top.data;
  const bd = bottom.data;

  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const ta = td[o + 3]! / 255;
    const ba = bd[o + 3]! / 255;
    const invTa = 1 - ta;
    const outA = ta + ba * invTa;
    if (outA <= 1e-6) continue;
    const factor = ba * invTa;
    const r = (td[o]! * ta + bd[o]! * factor) / outA;
    const g = (td[o + 1]! * ta + bd[o + 1]! * factor) / outA;
    const b = (td[o + 2]! * ta + bd[o + 2]! * factor) / outA;
    out[o] = Math.round(r);
    out[o + 1] = Math.round(g);
    out[o + 2] = Math.round(b);
    out[o + 3] = Math.round(outA * 255);
  }
  return { width: top.width, height: top.height, data: out };
}

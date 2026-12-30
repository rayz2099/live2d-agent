import { createHash } from "node:crypto";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { PsdDocError, type PixelPayload, type RgbaBuffer, type TrimmedRgba } from "./types";

export { blendChannel, compositeDocument, type BlobRgbaLoader } from "./compositor";

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const SHA256_RE = /^[a-f0-9]{64}$/;

/** 预计算标准 IEEE 802.3 CRC32 查找表，保证 PNG 编码与解码校验零外部依赖。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** 计算字节切片的 PNG 块 CRC32 校验值。 */
function calcCrc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    const idx = (crc ^ buf[i]!) & 0xff;
    crc = CRC_TABLE[idx]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 构造包含长度、块类型、载荷与 CRC32 的标准 PNG 块。 */
function makePngChunk(type: string, body: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + body.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, body.length, false);
  for (let i = 0; i < 4; i++) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(body, 8);
  const crcSlice = chunk.subarray(4, 8 + body.length);
  const crc = calcCrc32(crcSlice);
  view.setUint32(8 + body.length, crc, false);
  return chunk;
}

/** 计算 PNG Paeth 预测器值，供解码过滤类型 4 使用。 */
function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 判断字节数组是否带有合法 8 字节 PNG 魔数签名。 */
export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIG.length) return false;
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

/** 校验直通 RGBA 缓冲区维度与字节长度，防止越界访问或畸形像素写入。 */
export function assertValidRgba(rgba: RgbaBuffer): RgbaBuffer {
  const { width, height, data } = rgba;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new PsdDocError(`RGBA 尺寸非法: ${width}x${height}`, "INVALID_RGBA");
  }
  const need = width * height * 4;
  if (data.length !== need) {
    throw new PsdDocError(`RGBA 字节长度不匹配: 期望 ${need}, 实际 ${data.length}`, "INVALID_RGBA");
  }
  return rgba;
}

/**
 * 将直通 Alpha RGBA 编码为无损 8-bit RGBA PNG，完全绕过 Canvas/Skia 以杜绝预乘精度损失。
 */
export function encodePngRgba(rgba: RgbaBuffer): Uint8Array {
  assertValidRgba(rgba);
  const { width, height, data } = rgba;

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // 8-bit per channel
  ihdr[9] = 6; // RGBA color type

  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dstStart = y * (stride + 1);
    const srcStart = y * stride;
    raw[dstStart] = 0;
    const rowSlice = data.subarray(srcStart, srcStart + stride);
    raw.set(rowSlice, dstStart + 1);
  }

  const deflated = deflateSync(raw);
  const idatBody = new Uint8Array(deflated.buffer, deflated.byteOffset, deflated.byteLength);
  const ihdrChunk = makePngChunk("IHDR", ihdr);
  const idatChunk = makePngChunk("IDAT", idatBody);
  const emptyBody = new Uint8Array(0);
  const iendChunk = makePngChunk("IEND", emptyBody);

  const total = PNG_SIG.length + ihdrChunk.length + idatChunk.length + iendChunk.length;
  const out = new Uint8Array(total);
  let pos = 0;
  out.set(PNG_SIG, pos);
  pos += PNG_SIG.length;
  out.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  out.set(idatChunk, pos);
  pos += idatChunk.length;
  out.set(iendChunk, pos);
  return out;
}

interface ParsedPngChunks {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  idatParts: Uint8Array[];
  palette: Uint8Array | null;
  trns: Uint8Array | null;
}

/** 扫描并校验 PNG 块序列与 CRC32，拒绝截断或损坏的二进制输入。 */
function parsePngChunks(bytes: Uint8Array): ParsedPngChunks {
  if (!isPngBytes(bytes)) {
    throw new PsdDocError("不是合法的 PNG 文件头", "INVALID_PNG");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let seenIhdr = false;
  let seenIend = false;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;

  while (pos < bytes.byteLength) {
    if (pos + 12 > bytes.byteLength) {
      throw new PsdDocError("PNG 块头截断", "INVALID_PNG");
    }
    const len = view.getUint32(pos, false);
    const type = String.fromCharCode(
      bytes[pos + 4]!,
      bytes[pos + 5]!,
      bytes[pos + 6]!,
      bytes[pos + 7]!,
    );
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    const crcEnd = dataEnd + 4;
    if (crcEnd > bytes.byteLength) {
      throw new PsdDocError(`PNG 块 ${type} 数据截断`, "INVALID_PNG");
    }

    const crcSpan = bytes.subarray(pos + 4, dataEnd);
    const expectedCrc = calcCrc32(crcSpan);
    const actualCrc = view.getUint32(dataEnd, false);
    if (expectedCrc !== actualCrc) {
      throw new PsdDocError(`PNG 块 ${type} CRC32 校验失败`, "INVALID_PNG");
    }

    if (type === "IHDR") {
      if (len !== 13) throw new PsdDocError("PNG IHDR 块长度非法", "INVALID_PNG");
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const comp = bytes[dataStart + 10]!;
      const filt = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;
      if (comp !== 0 || filt !== 0) {
        throw new PsdDocError("PNG 压缩或过滤方式不受支持", "INVALID_PNG");
      }
      seenIhdr = true;
    } else if (type === "PLTE") {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      const idatSlice = bytes.subarray(dataStart, dataEnd);
      idatParts.push(idatSlice);
    } else if (type === "IEND") {
      seenIend = true;
      break;
    }
    pos = crcEnd;
  }

  if (!seenIhdr || !seenIend || idatParts.length === 0) {
    throw new PsdDocError("PNG 缺少必需的 IHDR / IDAT / IEND 块", "INVALID_PNG");
  }

  return { width, height, bitDepth, colorType, interlace, idatParts, palette, trns };
}

/** 反转单行 PNG 扫描线过滤器，恢复原始通道字节。 */
function unfilterScanline(
  filterType: number,
  raw: Uint8Array,
  rawOffset: number,
  cur: Uint8Array,
  prev: Uint8Array,
  stride: number,
  bpp: number,
): void {
  for (let i = 0; i < stride; i++) {
    const x = raw[rawOffset + i]!;
    const a = i >= bpp ? cur[i - bpp]! : 0;
    const b = prev[i]!;
    const c = i >= bpp ? prev[i - bpp]! : 0;

    let val: number;
    if (filterType === 0) {
      val = x;
    } else if (filterType === 1) {
      val = (x + a) & 0xff;
    } else if (filterType === 2) {
      val = (x + b) & 0xff;
    } else if (filterType === 3) {
      const avg = (a + b) >>> 1;
      val = (x + avg) & 0xff;
    } else if (filterType === 4) {
      const pred = paethPredictor(a, b, c);
      val = (x + pred) & 0xff;
    } else {
      throw new PsdDocError(`不支持的 PNG 扫描线过滤类型: ${filterType}`, "INVALID_PNG");
    }
    cur[i] = val;
  }
}

/** 将解滤后的各色域 PNG 行像素展开为标准直通 8-bit RGBA。 */
function expandScanlineToRgba(
  cur: Uint8Array,
  out: Uint8ClampedArray,
  rowIndex: number,
  width: number,
  colorType: number,
  palette: Uint8Array | null,
  trns: Uint8Array | null,
): void {
  const rowBase = rowIndex * width * 4;
  if (colorType === 6) {
    out.set(cur, rowBase);
    return;
  }
  if (colorType === 2) {
    const hasTrns = trns !== null && trns.length >= 6;
    const trR = hasTrns ? trns[1]! : -1;
    const trG = hasTrns ? trns[3]! : -1;
    const trB = hasTrns ? trns[5]! : -1;
    for (let x = 0; x < width; x++) {
      const s = x * 3;
      const d = rowBase + x * 4;
      const r = cur[s]!;
      const g = cur[s + 1]!;
      const b = cur[s + 2]!;
      out[d] = r;
      out[d + 1] = g;
      out[d + 2] = b;
      out[d + 3] = hasTrns && r === trR && g === trG && b === trB ? 0 : 255;
    }
    return;
  }
  if (colorType === 0) {
    const hasTrns = trns !== null && trns.length >= 2;
    const trGray = hasTrns ? trns[1]! : -1;
    for (let x = 0; x < width; x++) {
      const g = cur[x]!;
      const d = rowBase + x * 4;
      out[d] = g;
      out[d + 1] = g;
      out[d + 2] = g;
      out[d + 3] = hasTrns && g === trGray ? 0 : 255;
    }
    return;
  }
  if (colorType === 4) {
    for (let x = 0; x < width; x++) {
      const s = x * 2;
      const d = rowBase + x * 4;
      const g = cur[s]!;
      out[d] = g;
      out[d + 1] = g;
      out[d + 2] = g;
      out[d + 3] = cur[s + 1]!;
    }
    return;
  }
  if (colorType === 3) {
    if (!palette) {
      throw new PsdDocError("索引色 PNG 缺少 PLTE 调色板块", "INVALID_PNG");
    }
    const maxEntry = Math.floor(palette.length / 3);
    for (let x = 0; x < width; x++) {
      const idx = cur[x]!;
      if (idx >= maxEntry) {
        throw new PsdDocError(`索引色 PNG 像素索引越界: ${idx}`, "INVALID_PNG");
      }
      const p = idx * 3;
      const d = rowBase + x * 4;
      out[d] = palette[p]!;
      out[d + 1] = palette[p + 1]!;
      out[d + 2] = palette[p + 2]!;
      out[d + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
    return;
  }
  throw new PsdDocError(`不支持的 PNG 颜色类型: ${colorType}`, "UNSUPPORTED_PNG");
}

/**
 * 纯 TypeScript 无损解码 8-bit PNG 为直通 Alpha RGBA，避免 Skia 解码预乘引入半透明误差。
 */
export function decodePngRgba(bytes: Uint8Array): RgbaBuffer {
  const parsed = parsePngChunks(bytes);
  const { width, height, bitDepth, colorType, interlace, idatParts, palette, trns } = parsed;

  if (width < 1 || height < 1) {
    throw new PsdDocError(`PNG 尺寸非法: ${width}x${height}`, "INVALID_PNG");
  }
  if (interlace !== 0) {
    throw new PsdDocError("暂不支持隔行扫描（Adam7）PNG", "UNSUPPORTED_PNG");
  }
  if (bitDepth !== 8) {
    throw new PsdDocError(`仅支持 8-bit PNG，当前位深: ${bitDepth}`, "UNSUPPORTED_PNG");
  }

  let bpp: number;
  if (colorType === 6) bpp = 4;
  else if (colorType === 2) bpp = 3;
  else if (colorType === 4) bpp = 2;
  else if (colorType === 0 || colorType === 3) bpp = 1;
  else throw new PsdDocError(`不支持的 PNG 颜色类型: ${colorType}`, "UNSUPPORTED_PNG");

  let totalIdat = 0;
  for (const part of idatParts) {
    totalIdat += part.byteLength;
  }
  const merged = new Uint8Array(totalIdat);
  let offset = 0;
  for (const part of idatParts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }

  let inflated: Buffer;
  try {
    inflated = inflateSync(merged);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new PsdDocError(`PNG IDAT 解压失败: ${msg}`, "INVALID_PNG");
  }

  const stride = width * bpp;
  const expectedLen = height * (stride + 1);
  if (inflated.byteLength < expectedLen) {
    throw new PsdDocError(
      `PNG 解压后字节长度不足: 期望 ${expectedLen}, 实际 ${inflated.byteLength}`,
      "INVALID_PNG",
    );
  }

  const raw = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  const out = new Uint8ClampedArray(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const lineStart = y * (stride + 1);
    const filterType = raw[lineStart]!;
    unfilterScanline(filterType, raw, lineStart + 1, cur, prev, stride, bpp);
    expandScanlineToRgba(cur, out, y, width, colorType, palette, trns);
    const swap = prev;
    prev = cur;
    cur = swap;
  }

  return { width, height, data: out };
}

/** 统一把算子入参的 RGBA 缓冲或 PNG 字节解析为直通 Alpha RgbaBuffer。 */
export function resolvePixelPayload(payload: PixelPayload): RgbaBuffer {
  if (payload instanceof Uint8Array) {
    return decodePngRgba(payload);
  }
  return assertValidRgba(payload);
}

/**
 * 裁剪直通 RGBA 像素至最小非零 Alpha 包围盒；若全透明则返回 null 交由上层显式处理。
 */
export function trimAlphaBounds(
  rgba: RgbaBuffer,
  offsetX = 0,
  offsetY = 0,
): TrimmedRgba | null {
  assertValidRgba(rgba);
  if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) {
    throw new PsdDocError(`trimAlphaBounds 偏移量必须为有限数值: (${offsetX}, ${offsetY})`, "INVALID_TRIM_OFFSET");
  }
  const { width, height, data } = rgba;

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const rowBase = y * width;
    for (let x = 0; x < width; x++) {
      const alpha = data[(rowBase + x) * 4 + 3]!;
      if (alpha === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < minX || maxY < minY) {
    return null;
  }

  const cropW = maxX - minX + 1;
  const cropH = maxY - minY + 1;
  if (minX === 0 && minY === 0 && cropW === width && cropH === height) {
    const copy = new Uint8ClampedArray(data);
    return {
      left: offsetX,
      top: offsetY,
      width: cropW,
      height: cropH,
      rgba: { width: cropW, height: cropH, data: copy },
    };
  }

  const cropped = new Uint8ClampedArray(cropW * cropH * 4);
  const rowBytes = cropW * 4;
  for (let row = 0; row < cropH; row++) {
    const srcStart = ((minY + row) * width + minX) * 4;
    const rowSlice = data.subarray(srcStart, srcStart + rowBytes);
    cropped.set(rowSlice, row * rowBytes);
  }

  return {
    left: offsetX + minX,
    top: offsetY + minY,
    width: cropW,
    height: cropH,
    rgba: { width: cropW, height: cropH, data: cropped },
  };
}

/** 水平镜像翻转直通 RGBA 像素，保持每个像素原始四通道值无损不变。 */
export function flipRgbaHorizontal(rgba: RgbaBuffer): RgbaBuffer {
  assertValidRgba(rgba);
  const { width, height, data } = rgba;
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < height; y++) {
    const rowBase = y * width;
    for (let x = 0; x < width; x++) {
      const srcIdx = (rowBase + x) * 4;
      const dstIdx = (rowBase + (width - 1 - x)) * 4;
      out[dstIdx] = data[srcIdx]!;
      out[dstIdx + 1] = data[srcIdx + 1]!;
      out[dstIdx + 2] = data[srcIdx + 2]!;
      out[dstIdx + 3] = data[srcIdx + 3]!;
    }
  }
  return { width, height, data: out };
}

/** 计算字节内容的 SHA-256 十六进制摘要，用于内容寻址去重。 */
export function sha256Hex(bytes: Uint8Array): string {
  const hash = createHash("sha256");
  hash.update(bytes);
  return hash.digest("hex");
}

/**
 * 内容寻址直通 PNG 块存储（blobs/<sha256>.png），提供幂等原子落盘与去重读取。
 */
export class BlobStore {
  constructor(readonly blobsDir: string) {}

  /** 校验哈希格式并解析物理路径，杜绝路径穿越风险。 */
  private blobPath(blobHash: string): string {
    if (!SHA256_RE.test(blobHash)) {
      throw new PsdDocError(`非法 blobHash 格式: ${blobHash}`, "INVALID_BLOB_HASH");
    }
    return join(this.blobsDir, `${blobHash}.png`);
  }

  /** 判断指定哈希块是否已存在。 */
  async has(blobHash: string): Promise<boolean> {
    const filePath = this.blobPath(blobHash);
    try {
      await stat(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /** 编码直通 RGBA 并幂等原子写入内容寻址目录，返回稳定 SHA-256 哈希。 */
  async putRgba(rgba: RgbaBuffer): Promise<{ blobHash: string; pngBytes: Uint8Array }> {
    const pngBytes = encodePngRgba(rgba);
    const blobHash = sha256Hex(pngBytes);
    const targetPath = this.blobPath(blobHash);

    const exists = await this.has(blobHash);
    if (exists) {
      return { blobHash, pngBytes };
    }

    await mkdir(this.blobsDir, { recursive: true });
    const suffix = crypto.randomUUID();
    const tmpPath = `${targetPath}.tmp-${suffix}`;
    try {
      await Bun.write(tmpPath, pngBytes);
      await rename(tmpPath, targetPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    return { blobHash, pngBytes };
  }

  /** 校验外部 PNG 并归一化重编码为标准直通 RGBA PNG 存入，保证相同像素恒得相同哈希。 */
  async putPng(pngBytes: Uint8Array): Promise<string> {
    const rgba = decodePngRgba(pngBytes);
    const res = await this.putRgba(rgba);
    return res.blobHash;
  }

  /** 读取原始无损 PNG 字节；缺失时显式报错。 */
  async getPng(blobHash: string): Promise<Uint8Array> {
    const filePath = this.blobPath(blobHash);
    const file = Bun.file(filePath);
    const exists = await file.exists();
    if (!exists) {
      throw new PsdDocError(`未找到像素块: ${blobHash}`, "BLOB_NOT_FOUND");
    }
    return await file.bytes();
  }

  /** 读取并解码为直通 Alpha RgbaBuffer。 */
  async getRgba(blobHash: string): Promise<RgbaBuffer> {
    const pngBytes = await this.getPng(blobHash);
    return decodePngRgba(pngBytes);
  }
}

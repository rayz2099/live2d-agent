/**
 * Live2D Cubism CAFF 容器读写实现（.cmo3 与 .can3 共用）。
 *
 * 二进制布局：明文文件头(26B) → 明文预览块(28B) → 异或文件表 → 各条目数据块 → 可选独立预览 PNG → 末尾守卫字节 'b''c'。
 * 压缩条目采用单文件 `contents` ZIP 封装：写出时生成标准无 Data Descriptor 的 LFH + CD + EOCD，
 * 读取时同时兼容真实官方 Cubism 编辑器输出的带 Data Descriptor 无目录流式 ZIP。
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  CAFF_COLOR_TYPE_NONE,
  CAFF_COMPRESS_NO,
  CAFF_IMAGE_TYPE_NONE,
  CAFF_IMAGE_TYPE_PNG,
  CAFF_MAGIC,
  type CaffArchive,
  type CaffCompressOption,
  type CaffEntry,
  type CaffPreview,
} from './types';

const HEADER_AND_PREVIEW_BYTES = 54;
const GUARD_BYTE_0 = 0x62; // 'b'
const GUARD_BYTE_1 = 0x63; // 'c'
const TAG_PREVIEW = 'preview';
const ZIP_ENTRY_NAME = new TextEncoder().encode('contents');
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_DESC_SIG = 0x08074b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_LOCAL_HEADER_SIZE = 30;
const ZIP_CD_HEADER_SIZE = 46;
const ZIP_EOCD_SIZE = 22;
const ZIP_DESC_SIZE = 16;
const ZIP_VERSION = 20;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

const COMPRESS_LEVEL: Record<CaffCompressOption, number> = {
  raw: 0,
  fast: 1,
  small: 5,
};

const COMPRESS_BY_NO = new Map<number, CaffCompressOption>([
  [CAFF_COMPRESS_NO.raw, 'raw'],
  [CAFF_COMPRESS_NO.fast, 'fast'],
  [CAFF_COMPRESS_NO.small, 'small'],
]);

const CRC32_TABLE = buildCrc32Table();

/** 预生成 IEEE 802.3 CRC32 查找表，避免压缩包打包/解包时逐位计算拖慢大文件。 */
function buildCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
}

/** 计算字节数组的标准 ZIP CRC32 校验值（无符号 32 位）。 */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 将本地时间编码为 MS-DOS 日期/时间字段；越界年份钳制到 1980-01-01 防止高位溢出。 */
function currentDosDateTime(): { dosTime: number; dosDate: number } {
  const now = new Date();
  const year = now.getFullYear();
  if (year < 1980 || year > 2107) {
    return { dosTime: 0x0000, dosDate: 0x0021 };
  }
  const dosDate = ((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  return { dosTime, dosDate };
}

function readU16LE(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8);
}

function readU32LE(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
}

function writeU16LE(out: Uint8Array, at: number, value: number): void {
  out[at] = value & 0xff;
  out[at + 1] = (value >>> 8) & 0xff;
}

function writeU32LE(out: Uint8Array, at: number, value: number): void {
  out[at] = value & 0xff;
  out[at + 1] = (value >>> 8) & 0xff;
  out[at + 2] = (value >>> 16) & 0xff;
  out[at + 3] = (value >>> 24) & 0xff;
}

/**
 * 将单文件明文封装为名为 `contents` 的标准 ZIP（不含 Data Descriptor，含 CD 与 EOCD）。
 *
 * 采用标准无 Data Descriptor 结构以便 Python zipfile 等通用工具直接解析，同时 raw DEFLATE
 * 流本身自带终止标记，兼容 Cubism 编辑器及 CaffZip.kt 的流式解压逻辑。
 */
function zipSingleContents(content: Uint8Array, level: number): Uint8Array {
  const rawDeflated = deflateRawSync(content, { level });
  const compressed = new Uint8Array(rawDeflated.buffer, rawDeflated.byteOffset, rawDeflated.byteLength);
  const checksum = crc32(content);
  const { dosTime, dosDate } = currentDosDateTime();
  const nameLen = ZIP_ENTRY_NAME.length;
  const localSize = ZIP_LOCAL_HEADER_SIZE + nameLen;
  const cdOffset = localSize + compressed.length;
  const cdSize = ZIP_CD_HEADER_SIZE + nameLen;
  const out = new Uint8Array(cdOffset + cdSize + ZIP_EOCD_SIZE);

  // Local File Header（无 bit 3，直接写入真实 CRC 与长度）
  writeU32LE(out, 0, ZIP_LOCAL_SIG);
  writeU16LE(out, 4, ZIP_VERSION);
  writeU16LE(out, 6, ZIP_FLAG_UTF8);
  writeU16LE(out, 8, ZIP_METHOD_DEFLATE);
  writeU16LE(out, 10, dosTime);
  writeU16LE(out, 12, dosDate);
  writeU32LE(out, 14, checksum);
  writeU32LE(out, 18, compressed.length);
  writeU32LE(out, 22, content.length);
  writeU16LE(out, 26, nameLen);
  writeU16LE(out, 28, 0);
  out.set(ZIP_ENTRY_NAME, ZIP_LOCAL_HEADER_SIZE);

  out.set(compressed, localSize);

  // Central Directory Header
  writeU32LE(out, cdOffset, ZIP_CD_SIG);
  writeU16LE(out, cdOffset + 4, ZIP_VERSION);
  writeU16LE(out, cdOffset + 6, ZIP_VERSION);
  writeU16LE(out, cdOffset + 8, ZIP_FLAG_UTF8);
  writeU16LE(out, cdOffset + 10, ZIP_METHOD_DEFLATE);
  writeU16LE(out, cdOffset + 12, dosTime);
  writeU16LE(out, cdOffset + 14, dosDate);
  writeU32LE(out, cdOffset + 16, checksum);
  writeU32LE(out, cdOffset + 20, compressed.length);
  writeU32LE(out, cdOffset + 24, content.length);
  writeU16LE(out, cdOffset + 28, nameLen);
  writeU16LE(out, cdOffset + 30, 0);
  writeU16LE(out, cdOffset + 32, 0);
  writeU16LE(out, cdOffset + 34, 0);
  writeU16LE(out, cdOffset + 36, 0);
  writeU32LE(out, cdOffset + 38, 0);
  writeU32LE(out, cdOffset + 42, 0);
  out.set(ZIP_ENTRY_NAME, cdOffset + ZIP_CD_HEADER_SIZE);

  // End of Central Directory Record
  const eocdOffset = cdOffset + cdSize;
  writeU32LE(out, eocdOffset, ZIP_EOCD_SIG);
  writeU16LE(out, eocdOffset + 4, 0);
  writeU16LE(out, eocdOffset + 6, 0);
  writeU16LE(out, eocdOffset + 8, 1);
  writeU16LE(out, eocdOffset + 10, 1);
  writeU32LE(out, eocdOffset + 12, cdSize);
  writeU32LE(out, eocdOffset + 16, cdOffset);
  writeU16LE(out, eocdOffset + 20, 0);

  return out;
}

/**
 * 解包 CAFF 条目的单文件 `contents` ZIP 流。
 *
 * 同时兼容两种形态：标准无 Data Descriptor ZIP（按头部 compressedSize 精确切片）与官方 Cubism
 * 输出的带 Data Descriptor 部分 ZIP（忽略被置零的头部长度，剥离尾部 16B descriptor）。
 */
function unzipSingleContents(stored: Uint8Array): Uint8Array {
  if (stored.length < ZIP_LOCAL_HEADER_SIZE || readU32LE(stored, 0) !== ZIP_LOCAL_SIG) {
    throw new Error('CAFF 压缩条目不是有效的 ZIP Local File Header');
  }
  const flags = readU16LE(stored, 6);
  const method = readU16LE(stored, 8);
  const headerCrc = readU32LE(stored, 14);
  const headerCompSize = readU32LE(stored, 18);
  const headerUncompSize = readU32LE(stored, 22);
  const nameLen = readU16LE(stored, 26);
  const extraLen = readU16LE(stored, 28);
  const payloadStart = ZIP_LOCAL_HEADER_SIZE + nameLen + extraLen;
  if (payloadStart > stored.length) {
    throw new Error('CAFF ZIP Local File Header 长度越界');
  }

  let payloadEnd = stored.length;
  let expectedCrc: number | null = null;
  let expectedSize: number | null = null;
  const usesDescriptor = (flags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0;

  if (!usesDescriptor && payloadStart + headerCompSize <= stored.length && (method === ZIP_METHOD_STORE || headerCompSize > 0)) {
    payloadEnd = payloadStart + headerCompSize;
    expectedCrc = headerCrc;
    expectedSize = headerUncompSize;
  } else if (stored.length >= payloadStart + ZIP_DESC_SIZE && readU32LE(stored, stored.length - ZIP_DESC_SIZE) === ZIP_DESC_SIG) {
    const descStart = stored.length - ZIP_DESC_SIZE;
    payloadEnd = descStart;
    expectedCrc = readU32LE(stored, descStart + 4);
    expectedSize = readU32LE(stored, descStart + 12);
  }

  let decoded: Uint8Array;
  if (method === ZIP_METHOD_STORE) {
    decoded = stored.slice(payloadStart, payloadEnd);
  } else if (method === ZIP_METHOD_DEFLATE) {
    const inflated = inflateRawSync(stored.subarray(payloadStart, payloadEnd));
    decoded = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  } else {
    throw new Error(`不支持的 CAFF ZIP 压缩方式: ${method}`);
  }

  if (expectedSize !== null && expectedSize > 0 && decoded.length !== expectedSize) {
    throw new Error(`CAFF ZIP 解压长度不一致: 期望 ${expectedSize}，实际 ${decoded.length}`);
  }
  if (expectedCrc !== null && expectedCrc !== 0 && crc32(decoded) !== expectedCrc) {
    throw new Error('CAFF ZIP CRC32 校验失败');
  }
  return decoded;
}

/** 计算 64 位字段的异或掩码，严格对齐 BinaryWriter.kt 的有符号 32 位符号扩展行为。 */
function i64XorMask(key: number): bigint {
  const signed = BigInt(key | 0);
  return (signed << 32n) | signed;
}

/** 计算 MSB-first 7-bit varint 编码字节数。 */
function varIntSize(value: number): number {
  if (value < 0) throw new Error(`varint 不能为负数: ${value}`);
  if (value < 0x80) return 1;
  if (value < 0x4000) return 2;
  if (value < 0x200000) return 3;
  if (value < 0x10000000) return 4;
  throw new Error(`varint 超出 4 字节上限: ${value}`);
}

/** 大端序且支持字段级 XOR 混淆的 CAFF 二进制读取器。 */
class CaffBinaryReader {
  private position = 0;

  constructor(private readonly data: Uint8Array) {}

  seek(offset: number): void {
    if (offset < 0 || offset > this.data.length) {
      throw new Error(`CAFF 读取偏移越界: ${offset} (总长 ${this.data.length})`);
    }
    this.position = offset;
  }

  skip(count: number): void {
    this.ensure(count);
    this.position += count;
  }

  readU8(key: number): number {
    this.ensure(1);
    const raw = this.data[this.position++]!;
    return (raw ^ (key & 0xff)) & 0xff;
  }

  readI16(key: number): number {
    this.ensure(2);
    const high = this.data[this.position++]!;
    const low = this.data[this.position++]!;
    const combined = (high << 8) | low;
    const decoded = combined ^ (key & 0xffff);
    return (decoded << 16) >> 16;
  }

  readI32(key: number): number {
    this.ensure(4);
    const p = this.position;
    const combined =
      (this.data[p]! << 24) |
      (this.data[p + 1]! << 16) |
      (this.data[p + 2]! << 8) |
      this.data[p + 3]!;
    this.position += 4;
    return (combined ^ key) | 0;
  }

  /** 读取大端 64 位整数的低 32 位（官方写端高 32 位存在历史伪影，真实偏移始终落在低 32 位）。 */
  readLow32OfI64(key: number): number {
    this.ensure(8);
    const p = this.position;
    let combined = 0n;
    for (let i = 0; i < 8; i++) {
      combined = (combined << 8n) | BigInt(this.data[p + i]!);
    }
    this.position += 8;
    const decoded = combined ^ i64XorMask(key);
    return Number(decoded & 0xffffffffn);
  }

  readBool(key: number): boolean {
    return this.readU8(key) !== 0;
  }

  /** 读取 MSB-first 7-bit varint（与 BinaryReader.kt / src/library/can3.ts 严格对齐）。 */
  readVarInt(key: number): number {
    const b0 = this.readU8(key);
    if ((b0 & 0x80) === 0) return b0;
    const b1 = this.readU8(key);
    if ((b1 & 0x80) === 0) return ((b0 & 0x7f) << 7) | b1;
    const b2 = this.readU8(key);
    if ((b2 & 0x80) === 0) return ((b0 & 0x7f) << 14) | ((b1 & 0x7f) << 7) | b2;
    const b3 = this.readU8(key);
    if ((b3 & 0x80) === 0) return ((b0 & 0x7f) << 21) | ((b1 & 0x7f) << 14) | ((b2 & 0x7f) << 7) | b3;
    throw new Error(`CAFF varint 超过 4 字节，偏移 ${this.position - 4}`);
  }

  readString(key: number): string {
    const len = this.readVarInt(key);
    return TEXT_DECODER.decode(this.readBytes(len, key));
  }

  readBytes(count: number, key: number): Uint8Array {
    this.ensure(count);
    const start = this.position;
    this.position += count;
    if (key === 0) {
      return this.data.slice(start, start + count);
    }
    const out = new Uint8Array(count);
    const mask = key & 0xff;
    for (let i = 0; i < count; i++) {
      out[i] = this.data[start + i]! ^ mask;
    }
    return out;
  }

  private ensure(count: number): void {
    if (count < 0 || this.position + count > this.data.length) {
      throw new Error(`CAFF 读取越界: 偏移 ${this.position} 长度 ${count} (总长 ${this.data.length})`);
    }
  }
}

/** 大端序且支持字段级 XOR 混淆的 CAFF 二进制写入器（预分配精确长度，避免多次扩容）。 */
class CaffBinaryWriter {
  private readonly buffer: Uint8Array;
  private position = 0;

  constructor(size: number) {
    this.buffer = new Uint8Array(size);
  }

  skip(count: number): void {
    this.position += count;
  }

  writeU8(value: number, key: number): void {
    this.buffer[this.position++] = (value ^ (key & 0xff)) & 0xff;
  }

  writeI16(value: number, key: number): void {
    const encoded = (value ^ (key & 0xffff)) & 0xffff;
    this.buffer[this.position++] = (encoded >>> 8) & 0xff;
    this.buffer[this.position++] = encoded & 0xff;
  }

  writeI32(value: number, key: number): void {
    const encoded = (value ^ key) >>> 0;
    this.buffer[this.position++] = (encoded >>> 24) & 0xff;
    this.buffer[this.position++] = (encoded >>> 16) & 0xff;
    this.buffer[this.position++] = (encoded >>> 8) & 0xff;
    this.buffer[this.position++] = encoded & 0xff;
  }

  /** 写入大端 64 位整数；使用有符号 key 掩码对齐 Cubism 编辑器及 BinaryWriter.kt。 */
  writeI64(value: number, key: number): void {
    const encoded = BigInt.asUintN(64, BigInt(value) ^ i64XorMask(key));
    for (let i = 0; i < 8; i++) {
      this.buffer[this.position + i] = Number((encoded >> BigInt(56 - 8 * i)) & 0xffn);
    }
    this.position += 8;
  }

  writeBool(value: boolean, key: number): void {
    this.writeU8(value ? 1 : 0, key);
  }

  writeVarInt(value: number, key: number): void {
    if (value < 0x80) {
      this.writeU8(value, key);
    } else if (value < 0x4000) {
      this.writeU8(((value >>> 7) & 0x7f) | 0x80, key);
      this.writeU8(value & 0x7f, key);
    } else if (value < 0x200000) {
      this.writeU8(((value >>> 14) & 0x7f) | 0x80, key);
      this.writeU8(((value >>> 7) & 0x7f) | 0x80, key);
      this.writeU8(value & 0x7f, key);
    } else if (value < 0x10000000) {
      this.writeU8(((value >>> 21) & 0x7f) | 0x80, key);
      this.writeU8(((value >>> 14) & 0x7f) | 0x80, key);
      this.writeU8(((value >>> 7) & 0x7f) | 0x80, key);
      this.writeU8(value & 0x7f, key);
    } else {
      throw new Error(`varint 超出 4 字节上限: ${value}`);
    }
  }

  writeStringBytes(utf8: Uint8Array, key: number): void {
    this.writeVarInt(utf8.length, key);
    this.writeBytes(utf8, key);
  }

  writeBytes(bytes: Uint8Array, key: number): void {
    if (key === 0) {
      this.buffer.set(bytes, this.position);
    } else {
      const mask = key & 0xff;
      for (let i = 0; i < bytes.length; i++) {
        this.buffer[this.position + i] = bytes[i]! ^ mask;
      }
    }
    this.position += bytes.length;
  }

  finish(): Uint8Array {
    if (this.position !== this.buffer.length) {
      throw new Error(`CAFF 写出长度不匹配: 预期 ${this.buffer.length}，实际 ${this.position}`);
    }
    return this.buffer;
  }
}

interface EntryMeta {
  path: string;
  tag: string;
  offset: number;
  storedSize: number;
  obfuscated: boolean;
  compression: CaffCompressOption;
}

/** 判断字节序列是否以明文 `CAFF` 魔数开头。 */
export function isCaff(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x43 && // 'C'
    bytes[1] === 0x41 && // 'A'
    bytes[2] === 0x46 && // 'F'
    bytes[3] === 0x46 // 'F'
  );
}

/** 解析完整 CAFF 容器并解密、解压所有条目与可选缩略预览。 */
export function readCaff(bytes: Uint8Array): CaffArchive {
  if (bytes.length < HEADER_AND_PREVIEW_BYTES + 2 || !isCaff(bytes)) {
    throw new Error('不是有效的 CAFF 容器文件');
  }
  const reader = new CaffBinaryReader(bytes);

  // 文件头（明文）
  reader.skip(4);
  const archiveVersion: [number, number, number] = [reader.readU8(0), reader.readU8(0), reader.readU8(0)];
  const formatIdentifier = TEXT_DECODER.decode(reader.readBytes(4, 0));
  const formatVersion: [number, number, number] = [reader.readU8(0), reader.readU8(0), reader.readU8(0)];
  const obfuscateKey = reader.readI32(0);
  reader.skip(8);

  // 预览块（明文）
  const previewImageType = reader.readU8(0);
  const previewColorType = reader.readU8(0);
  reader.skip(2);
  const previewWidth = reader.readI16(0);
  const previewHeight = reader.readI16(0);
  const previewStartPos = reader.readLow32OfI64(0);
  const previewFileSize = reader.readI32(0);
  reader.skip(8);

  // 文件表（经 obfuscateKey 异或）
  const entryCount = reader.readI32(obfuscateKey);
  if (entryCount < 0) {
    throw new Error(`CAFF 文件表条目数非法: ${entryCount}`);
  }
  const metas: EntryMeta[] = new Array(entryCount);
  for (let i = 0; i < entryCount; i++) {
    const path = reader.readString(obfuscateKey);
    const tag = reader.readString(obfuscateKey);
    const offset = reader.readLow32OfI64(obfuscateKey);
    const storedSize = reader.readI32(obfuscateKey);
    if (storedSize < 0) {
      throw new Error(`CAFF 条目 ${path} 字节长度非法: ${storedSize}`);
    }
    const obfuscated = reader.readBool(obfuscateKey);
    const compressNo = reader.readU8(obfuscateKey);
    const compression = COMPRESS_BY_NO.get(compressNo);
    if (!compression) {
      throw new Error(`未知 CAFF 压缩枚举值: ${compressNo} (条目 ${path})`);
    }
    reader.skip(8);
    metas[i] = { path, tag, offset, storedSize, obfuscated, compression };
  }

  // 数据块解混淆与解压
  const entries: CaffEntry[] = new Array(entryCount);
  for (let i = 0; i < entryCount; i++) {
    const meta = metas[i]!;
    reader.seek(meta.offset);
    const stored = reader.readBytes(meta.storedSize, meta.obfuscated ? obfuscateKey : 0);
    const content = meta.compression === 'raw' ? stored : unzipSingleContents(stored);
    entries[i] = {
      path: meta.path,
      tag: meta.tag,
      content,
      compression: meta.compression,
      obfuscated: meta.obfuscated,
    };
  }

  // 预览 PNG（明文原始字节）
  let previewPng: Uint8Array | null = null;
  if (previewImageType === CAFF_IMAGE_TYPE_PNG && previewFileSize > 0) {
    reader.seek(previewStartPos);
    previewPng = reader.readBytes(previewFileSize, 0);
  }
  const preview: CaffPreview = {
    imageType: previewImageType,
    colorType: previewColorType,
    width: previewWidth,
    height: previewHeight,
    png: previewPng,
  };

  return {
    archiveVersion,
    formatIdentifier,
    formatVersion,
    obfuscateKey,
    preview,
    entries,
  };
}

/**
 * 将 CAFF 容器对象序列化为二进制字节流。
 *
 * 偏移量在单次遍历内预先算定并一次性写入；若携带 PNG 预览且存在未混淆未压缩的 `preview` 条目，
 * 直接复用该条目偏移以避免重复存储；否则将预览 PNG 附加在数据块末尾与守卫字节之间。
 */
export function writeCaff(archive: CaffArchive): Uint8Array {
  const formatIdBytes = TEXT_ENCODER.encode(archive.formatIdentifier);
  if (formatIdBytes.length !== 4) {
    throw new Error(`CAFF formatIdentifier 必须为 4 字节: '${archive.formatIdentifier}'`);
  }
  const key = archive.obfuscateKey | 0;
  const entryCount = archive.entries.length;
  const pathBytesList: Uint8Array[] = new Array(entryCount);
  const tagBytesList: Uint8Array[] = new Array(entryCount);
  const storedBlobs: Uint8Array[] = new Array(entryCount);

  let tableBytes = 4; // entryCount
  for (let i = 0; i < entryCount; i++) {
    const entry = archive.entries[i]!;
    const pathBytes = TEXT_ENCODER.encode(entry.path);
    const tagBytes = TEXT_ENCODER.encode(entry.tag);
    pathBytesList[i] = pathBytes;
    tagBytesList[i] = tagBytes;
    tableBytes += varIntSize(pathBytes.length) + pathBytes.length;
    tableBytes += varIntSize(tagBytes.length) + tagBytes.length;
    tableBytes += 8 + 4 + 1 + 1 + 8; // startPos, fileSize, obfuscated, compress, skip(8)

    storedBlobs[i] = entry.compression === 'raw'
      ? entry.content
      : zipSingleContents(entry.content, COMPRESS_LEVEL[entry.compression]);
  }

  const offsets = new Array<number>(entryCount);
  let cursor = HEADER_AND_PREVIEW_BYTES + tableBytes;
  for (let i = 0; i < entryCount; i++) {
    offsets[i] = cursor;
    cursor += storedBlobs[i]!.length;
  }

  // 解析预览写入策略
  const hasPngPreview = archive.preview.imageType === CAFF_IMAGE_TYPE_PNG;
  if (hasPngPreview && (!archive.preview.png || archive.preview.png.length === 0)) {
    throw new Error('CAFF 预览标记为 PNG 但缺少 preview.png 数据');
  }
  let previewStart = 0;
  let previewSize = 0;
  let trailingPreview: Uint8Array | null = null;
  if (hasPngPreview && archive.preview.png) {
    const reuseIdx = archive.entries.findIndex(
      (entry) => entry.tag === TAG_PREVIEW && !entry.obfuscated && entry.compression === 'raw',
    );
    if (reuseIdx >= 0) {
      previewStart = offsets[reuseIdx]!;
      previewSize = storedBlobs[reuseIdx]!.length;
    } else {
      previewStart = cursor;
      previewSize = archive.preview.png.length;
      trailingPreview = archive.preview.png;
      cursor += previewSize;
    }
  }

  const writer = new CaffBinaryWriter(cursor + 2);

  // 文件头（明文）
  writer.writeBytes(TEXT_ENCODER.encode(CAFF_MAGIC), 0);
  writer.writeU8(archive.archiveVersion[0], 0);
  writer.writeU8(archive.archiveVersion[1], 0);
  writer.writeU8(archive.archiveVersion[2], 0);
  writer.writeBytes(formatIdBytes, 0);
  writer.writeU8(archive.formatVersion[0], 0);
  writer.writeU8(archive.formatVersion[1], 0);
  writer.writeU8(archive.formatVersion[2], 0);
  writer.writeI32(key, 0);
  writer.skip(8);

  // 预览块（明文）
  if (hasPngPreview) {
    writer.writeU8(CAFF_IMAGE_TYPE_PNG, 0);
    writer.writeU8(archive.preview.colorType, 0);
    writer.skip(2);
    writer.writeI16(archive.preview.width, 0);
    writer.writeI16(archive.preview.height, 0);
    writer.writeI64(previewStart, 0);
    writer.writeI32(previewSize, 0);
    writer.skip(8);
  } else {
    writer.writeU8(CAFF_IMAGE_TYPE_NONE, 0);
    writer.writeU8(CAFF_COLOR_TYPE_NONE, 0);
    writer.skip(2);
    writer.writeI16(0, 0);
    writer.writeI16(0, 0);
    writer.writeI64(0, 0);
    writer.writeI32(0, 0);
    writer.skip(8);
  }

  // 文件表（经 obfuscateKey 异或）
  writer.writeI32(entryCount, key);
  for (let i = 0; i < entryCount; i++) {
    const entry = archive.entries[i]!;
    writer.writeStringBytes(pathBytesList[i]!, key);
    writer.writeStringBytes(tagBytesList[i]!, key);
    writer.writeI64(offsets[i]!, key);
    writer.writeI32(storedBlobs[i]!.length, key);
    writer.writeBool(entry.obfuscated, key);
    writer.writeU8(CAFF_COMPRESS_NO[entry.compression], key);
    writer.skip(8);
  }

  // 条目数据块
  for (let i = 0; i < entryCount; i++) {
    const entry = archive.entries[i]!;
    writer.writeBytes(storedBlobs[i]!, entry.obfuscated ? key : 0);
  }

  // 未被条目表引用的独立预览 PNG（明文）
  if (trailingPreview) {
    writer.writeBytes(trailingPreview, 0);
  }

  // 末尾守卫字节（明文 'b' 'c'）
  writer.writeU8(GUARD_BYTE_0, 0);
  writer.writeU8(GUARD_BYTE_1, 0);

  return writer.finish();
}

import { deflateRawSync } from "node:zlib";

export interface ZipEntryInput {
  path: string;
  data: Uint8Array;
  modifiedAt?: Date;
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const VERSION_NEEDED = 20;
const VERSION_MADE_BY_UNIX = (3 << 8) | 20;
const UNIX_FILE_MODE = 0o100644 << 16;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** 计算标准 IEEE 802.3 CRC-32 校验和，供 PKZIP 归档与无损 PNG 块编码复用。 */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    const idx = (crc ^ data[i]!) & 0xff;
    crc = (crc >>> 8) ^ CRC_TABLE[idx]!;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 将归档成员路径规范化为安全的相对 POSIX 路径，防止路径穿越或同名覆盖。 */
function normalizeZipPath(rawPath: string): string {
  const unified = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!unified || unified.includes("\0")) {
    throw new Error(`ZIP 条目路径非法：${rawPath}`);
  }
  const parts = unified.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`ZIP 条目路径不得包含空段或上级跳转：${rawPath}`);
  }
  return parts.join("/");
}

/** 编码 MS-DOS 时间戳字段，避免跨平台解压软件把文件修改时间显示为异常年份。 */
function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear()) - 1980;
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = ((year & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

interface PreparedEntry {
  nameBytes: Uint8Array;
  payload: Uint8Array;
  method: number;
  crc: number;
  uncompressedSize: number;
  dosTime: number;
  dosDate: number;
  localOffset: number;
}

/**
 * 纯内置 PKZIP 打包器（基于 node:zlib deflateRawSync 与 UTF-8 标志位 0x0800），
 * 消除外部 /usr/bin/zip 二进制依赖并保证中文文件名在 macOS/Windows 解压不乱码。
 */
export function buildZipArchive(entries: ZipEntryInput[]): Uint8Array {
  if (entries.length > 0xffff) {
    throw new Error("ZIP 条目数量超过标准 PKZIP 65535 上限");
  }
  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const prepared: PreparedEntry[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanPath = normalizeZipPath(entry.path);
    if (seen.has(cleanPath)) {
      throw new Error(`ZIP 条目路径重复：${cleanPath}`);
    }
    seen.add(cleanPath);

    const nameBytes = encoder.encode(cleanPath);
    if (nameBytes.length > 0xffff) {
      throw new Error(`ZIP 文件名过长：${cleanPath}`);
    }
    const raw = entry.data;
    const crc = crc32(raw);
    const deflated = raw.length > 0 ? deflateRawSync(raw) : new Uint8Array(0);
    const useDeflate = raw.length > 0 && deflated.length < raw.length;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const payload = useDeflate ? new Uint8Array(deflated) : raw;
    const { dosTime, dosDate } = encodeDosDateTime(entry.modifiedAt ?? new Date());

    prepared.push({
      nameBytes,
      payload,
      method,
      crc,
      uncompressedSize: raw.length,
      dosTime,
      dosDate,
      localOffset: offset,
    });
    offset += 30 + nameBytes.length + payload.length;
  }

  let centralSize = 0;
  for (const item of prepared) {
    centralSize += 46 + item.nameBytes.length;
  }
  const totalBytes = offset + centralSize + 22;
  if (totalBytes > 0xffffffff) {
    throw new Error("ZIP 归档总体积超过标准 4GB 上限");
  }

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let pos = 0;

  for (const item of prepared) {
    view.setUint32(pos, LOCAL_FILE_HEADER_SIG, true);
    view.setUint16(pos + 4, VERSION_NEEDED, true);
    view.setUint16(pos + 6, UTF8_FLAG, true);
    view.setUint16(pos + 8, item.method, true);
    view.setUint16(pos + 10, item.dosTime, true);
    view.setUint16(pos + 12, item.dosDate, true);
    view.setUint32(pos + 14, item.crc, true);
    view.setUint32(pos + 18, item.payload.length, true);
    view.setUint32(pos + 22, item.uncompressedSize, true);
    view.setUint16(pos + 26, item.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true);
    pos += 30;

    out.set(item.nameBytes, pos);
    pos += item.nameBytes.length;
    out.set(item.payload, pos);
    pos += item.payload.length;
  }

  const centralStart = pos;
  for (const item of prepared) {
    view.setUint32(pos, CENTRAL_DIR_HEADER_SIG, true);
    view.setUint16(pos + 4, VERSION_MADE_BY_UNIX, true);
    view.setUint16(pos + 6, VERSION_NEEDED, true);
    view.setUint16(pos + 8, UTF8_FLAG, true);
    view.setUint16(pos + 10, item.method, true);
    view.setUint16(pos + 12, item.dosTime, true);
    view.setUint16(pos + 14, item.dosDate, true);
    view.setUint32(pos + 16, item.crc, true);
    view.setUint32(pos + 20, item.payload.length, true);
    view.setUint32(pos + 24, item.uncompressedSize, true);
    view.setUint16(pos + 28, item.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true);
    view.setUint16(pos + 32, 0, true);
    view.setUint16(pos + 34, 0, true);
    view.setUint16(pos + 36, 0, true);
    view.setUint32(pos + 38, UNIX_FILE_MODE, true);
    view.setUint32(pos + 42, item.localOffset, true);
    pos += 46;

    out.set(item.nameBytes, pos);
    pos += item.nameBytes.length;
  }

  view.setUint32(pos, EOCD_SIG, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, prepared.length, true);
  view.setUint16(pos + 10, prepared.length, true);
  view.setUint32(pos + 12, centralSize, true);
  view.setUint32(pos + 16, centralStart, true);
  view.setUint16(pos + 20, 0, true);

  return out;
}

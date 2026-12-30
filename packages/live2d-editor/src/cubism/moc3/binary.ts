/**
 * `.moc3` 二进制读写原语：小端 DataView 缓冲、对齐、64B 定长 ID 与类型安全的 SectionSink。
 *
 * 严格区分 UTF-8 字节长度与 UTF-16 码元长度，避免 CJK/emoji 截断时产生半个代理对或非法 UTF-8 序列。
 */

import type { ElementType, MocVersion } from './types';
import { getSectionDef, sectionIndex, type SectionName } from './sections';

/** `.moc3` 所有 ID 字段的固定记录宽度（含 NUL 终止符）。 */
export const ID_STRIDE = 64;

/** `.moc3` 文件头长度（字节）。 */
export const MOC_HEADER_SIZE = 64;

/** `.moc3` 文件整体及大多数数据段对齐边界。 */
export const MOC_SECTION_ALIGN = 64;

/** `.moc3` ID 段对齐边界（与官方 Editor 输出保持一致）。 */
export const MOC_ID_SECTION_ALIGN = 4;

/** 关键形顶点/控制点池（section 71）每块按 16 个 float（64B）对齐。 */
export const POS_VALUE_FLOAT_ALIGN = 16;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/** 将 value 向上对齐到 alignment 的整数倍。 */
export function alignUp(value: number, alignment: number): number {
  if (alignment <= 1) return value;
  return Math.ceil(value / alignment) * alignment;
}

/** 测量字符串 UTF-8 编码后的字节数。 */
export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/** 判断 ID 能否连同 NUL 终止符完整写入 64B 记录。 */
export function fitsIdRecord(id: string): boolean {
  return utf8ByteLength(id) < ID_STRIDE;
}

/** 按 Unicode 字符边界截断 ID，确保加上 suffix 后 UTF-8 字节数严格小于 64。 */
export function fittedToIdRecord(id: string, suffix = ''): string {
  const suffixBytes = utf8ByteLength(suffix);
  const chars = Array.from(id);
  while (chars.length > 0 && utf8ByteLength(chars.join('')) + suffixBytes >= ID_STRIDE) {
    chars.pop();
  }
  return chars.join('') + suffix;
}

/** 可自动扩容的小端二进制写入器。 */
export class LittleEndianWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 64) {
    const cap = Math.max(16, Math.trunc(initialCapacity));
    this.buf = new Uint8Array(cap);
    this.view = new DataView(this.buf.buffer);
  }

  get position(): number {
    return this.pos;
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const grown = new Uint8Array(nextCap);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
    this.view = new DataView(this.buf.buffer);
  }

  writeU8(value: number): void {
    this.ensure(1);
    this.view.setUint8(this.pos, value & 0xff);
    this.pos += 1;
  }

  writeU16(value: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, value & 0xffff, true);
    this.pos += 2;
  }

  writeInt32(value: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, value | 0, true);
    this.pos += 4;
  }

  writeU32(value: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, value >>> 0, true);
    this.pos += 4;
  }

  writeFloat32(value: number): void {
    this.ensure(4);
    this.view.setFloat32(this.pos, value, true);
    this.pos += 4;
  }

  writeBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.byteLength;
  }

  writeInts(values: ArrayLike<number>): void {
    const len = values.length;
    if (len === 0) return;
    this.ensure(len * 4);
    for (let i = 0; i < len; i++) {
      this.view.setInt32(this.pos, values[i]! | 0, true);
      this.pos += 4;
    }
  }

  writeU32s(values: ArrayLike<number>): void {
    const len = values.length;
    if (len === 0) return;
    this.ensure(len * 4);
    for (let i = 0; i < len; i++) {
      this.view.setUint32(this.pos, values[i]! >>> 0, true);
      this.pos += 4;
    }
  }

  writeFloats(values: ArrayLike<number>): void {
    const len = values.length;
    if (len === 0) return;
    this.ensure(len * 4);
    for (let i = 0; i < len; i++) {
      this.view.setFloat32(this.pos, values[i]!, true);
      this.pos += 4;
    }
  }

  writeShorts(values: ArrayLike<number>): void {
    const len = values.length;
    if (len === 0) return;
    this.ensure(len * 2);
    for (let i = 0; i < len; i++) {
      this.view.setUint16(this.pos, values[i]! & 0xffff, true);
      this.pos += 2;
    }
  }

  /** 写入定长 width 字节的 UTF-8 NUL 填充字符串；超长抛错以防静默损坏 ID。 */
  writeFixedString(text: string, width = ID_STRIDE): void {
    const encoded = utf8Encoder.encode(text);
    if (encoded.byteLength >= width) {
      throw new Error(`ID "${text}" UTF-8 长度 ${encoded.byteLength} 超过定长记录上限 ${width - 1}`);
    }
    this.ensure(width);
    this.buf.fill(0, this.pos, this.pos + width);
    this.buf.set(encoded, this.pos);
    this.pos += width;
  }

  /** 填充 count 个零字节（依赖 ArrayBuffer 扩容或显式 fill 保证干净零值）。 */
  zeroPad(count: number): void {
    if (count <= 0) return;
    this.ensure(count);
    this.buf.fill(0, this.pos, this.pos + count);
    this.pos += count;
  }

  alignTo(alignment: number): void {
    const aligned = alignUp(this.pos, alignment);
    if (aligned > this.pos) {
      this.zeroPad(aligned - this.pos);
    }
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/** 带严格越界检查的小端二进制读取器。 */
export class LittleEndianReader {
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
  private pos = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get position(): number {
    return this.pos;
  }

  get length(): number {
    return this.bytes.byteLength;
  }

  seek(offset: number): void {
    if (offset < 0 || offset > this.bytes.byteLength) {
      throw new Error(`MOC3 读取越界: seek ${offset} / ${this.bytes.byteLength}`);
    }
    this.pos = offset;
  }

  private assertRemaining(size: number, label: string): void {
    if (this.pos + size > this.bytes.byteLength) {
      throw new Error(`MOC3 section 截断 (${label}): offset=${this.pos}, need=${size}, len=${this.bytes.byteLength}`);
    }
  }

  readU8(): number {
    this.assertRemaining(1, 'u8');
    const v = this.view.getUint8(this.pos);
    this.pos += 1;
    return v;
  }

  readU16(): number {
    this.assertRemaining(2, 'u16');
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  readInt16(): number {
    this.assertRemaining(2, 'i16');
    const v = this.view.getInt16(this.pos, true);
    this.pos += 2;
    return v;
  }

  readInt32(): number {
    this.assertRemaining(4, 'i32');
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readU32(): number {
    this.assertRemaining(4, 'u32');
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readFloat32(): number {
    this.assertRemaining(4, 'f32');
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readBytes(count: number): Uint8Array {
    if (count < 0) throw new Error(`MOC3 非法读取长度: ${count}`);
    this.assertRemaining(count, 'bytes');
    const slice = this.bytes.slice(this.pos, this.pos + count);
    this.pos += count;
    return slice;
  }

  /** 读取定长 width 字节的 NUL 终止 UTF-8 字符串，首个 0x00 之前的内容作为 ID。 */
  readFixedString(width = ID_STRIDE): string {
    this.assertRemaining(width, 'str64');
    const start = this.pos;
    let end = start;
    const limit = start + width;
    while (end < limit && this.bytes[end] !== 0) {
      end += 1;
    }
    this.pos = limit;
    return utf8Decoder.decode(this.bytes.subarray(start, end));
  }
}

/**
 * 收集单个 lowering 产出的 section 字节表。
 *
 * 按目标版本解析槽位并自动忽略低版本不存在的段，同时在写入前校验 ElementType，
 * 避免把 i32 误写进 f32 段导致核心库按错误步长解析。
 */
export class SectionSink {
  private readonly map = new Map<number, Uint8Array>();

  constructor(private readonly version: MocVersion) {}

  toMap(): Map<number, Uint8Array> {
    return this.map;
  }

  /** 原样写入预打包字节（例如 section 71 或全零运行时槽）；目标版本无此槽时跳过。 */
  putBytes(name: SectionName, bytes: Uint8Array): void {
    const idx = sectionIndex(name, this.version);
    if (idx >= 0) {
      this.map.set(idx, bytes);
    }
  }

  putZeros(name: SectionName, byteCount: number): void {
    this.putBytes(name, new Uint8Array(Math.max(0, byteCount)));
  }

  putInts(name: SectionName, values: ArrayLike<number>): void {
    this.requireElement(name, 'I32', 'U32');
    const writer = new LittleEndianWriter(values.length * 4);
    writer.writeInts(values);
    this.putBytes(name, writer.toUint8Array());
  }

  putU32s(name: SectionName, values: ArrayLike<number>): void {
    this.requireElement(name, 'U32', 'I32');
    const writer = new LittleEndianWriter(values.length * 4);
    writer.writeU32s(values);
    this.putBytes(name, writer.toUint8Array());
  }

  putFloats(name: SectionName, values: ArrayLike<number>): void {
    this.requireElement(name, 'F32');
    const writer = new LittleEndianWriter(values.length * 4);
    writer.writeFloats(values);
    this.putBytes(name, writer.toUint8Array());
  }

  putShorts(name: SectionName, values: ArrayLike<number>): void {
    this.requireElement(name, 'I16');
    const writer = new LittleEndianWriter(values.length * 2);
    writer.writeShorts(values);
    this.putBytes(name, writer.toUint8Array());
  }

  putIds(name: SectionName, identifiers: readonly string[]): void {
    this.requireElement(name, 'ID');
    const writer = new LittleEndianWriter(identifiers.length * ID_STRIDE);
    for (let i = 0; i < identifiers.length; i++) {
      writer.writeFixedString(identifiers[i]!, ID_STRIDE);
    }
    this.putBytes(name, writer.toUint8Array());
  }

  putFloatConcat<T>(name: SectionName, items: readonly T[], select: (item: T) => ArrayLike<number>): void {
    this.requireElement(name, 'F32');
    let total = 0;
    for (let i = 0; i < items.length; i++) total += select(items[i]!).length;
    const writer = new LittleEndianWriter(total * 4);
    for (let i = 0; i < items.length; i++) writer.writeFloats(select(items[i]!));
    this.putBytes(name, writer.toUint8Array());
  }

  putShortConcat<T>(name: SectionName, items: readonly T[], select: (item: T) => ArrayLike<number>): void {
    this.requireElement(name, 'I16');
    let total = 0;
    for (let i = 0; i < items.length; i++) total += select(items[i]!).length;
    const writer = new LittleEndianWriter(total * 2);
    for (let i = 0; i < items.length; i++) writer.writeShorts(select(items[i]!));
    this.putBytes(name, writer.toUint8Array());
  }

  private requireElement(name: SectionName, ...allowed: ElementType[]): void {
    const def = getSectionDef(name);
    if (!allowed.includes(def.element)) {
      throw new Error(`Section ${name} 类型为 ${def.element}，不能按 ${allowed.join('/')} 写入`);
    }
  }
}

/** 获取指定 ElementType 的单元素字节宽度。 */
export function elementByteSize(element: ElementType): number {
  switch (element) {
    case 'U8':
      return 1;
    case 'I16':
      return 2;
    case 'I32':
    case 'U32':
    case 'F32':
      return 4;
    case 'U64':
      return 8;
    case 'ID':
      return ID_STRIDE;
  }
}

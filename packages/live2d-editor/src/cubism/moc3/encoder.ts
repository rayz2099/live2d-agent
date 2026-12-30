/**
 * `.moc3` 容器编码器：Header 64B + Offset Table + 保留区 + 对齐后的各段 + EOF 64B 对齐。
 *
 * v6 保留区终点为 0x16C0，v1..v5 为 0x7C0；ID 段起始 4B 对齐，其余段起始 64B 对齐。
 */

import { LittleEndianWriter, MOC_HEADER_SIZE, MOC_SECTION_ALIGN, alignUp } from './binary';
import { lowerMocDocument } from './lowering-tables';
import { headerRegionSize, sectionAlignments, sectionCount } from './sections';
import { mocVersionFromByte, type MocDocument } from './types';

const MOC3_MAGIC = new Uint8Array([0x4d, 0x4f, 0x43, 0x33]); // "MOC3"

/** 将按槽位序排列的 section 负载打包为合法 `.moc3` 字节流。 */
export function encodeMoc3Sections(
  versionByte: number,
  isBigEndian: boolean,
  sections: readonly Uint8Array[],
): Uint8Array {
  const version = mocVersionFromByte(versionByte);
  const total = sections.length;
  const headerRegion = headerRegionSize(versionByte);
  if (MOC_HEADER_SIZE + total * 4 > headerRegion) {
    throw new Error(`偏移表 (${total} 槽) 溢出头保留区 (${headerRegion} B)`);
  }

  const alignments = sectionAlignments(version, total);
  const offsets = new Uint32Array(total);
  let cursor = headerRegion;
  for (let i = 0; i < total; i++) {
    cursor = alignUp(cursor, alignments[i]!);
    offsets[i] = cursor;
    cursor += sections[i]!.byteLength;
  }

  const writer = new LittleEndianWriter(alignUp(cursor, MOC_SECTION_ALIGN));
  writer.writeBytes(MOC3_MAGIC);
  writer.writeU8(versionByte);
  writer.writeU8(isBigEndian ? 1 : 0);
  writer.zeroPad(MOC_HEADER_SIZE - writer.position);
  writer.writeU32s(offsets);
  writer.zeroPad(headerRegion - writer.position);
  for (let i = 0; i < total; i++) {
    writer.zeroPad(offsets[i]! - writer.position);
    writer.writeBytes(sections[i]!);
  }
  writer.alignTo(MOC_SECTION_ALIGN);
  return writer.toUint8Array();
}

/** 将 MocDocument 从零编码为完整 `.moc3` 二进制，不依赖任何参考容器。 */
export function encodeMoc3(doc: MocDocument, isBigEndian = false): Uint8Array {
  if (isBigEndian) {
    throw new Error('暂不支持写出大端 .moc3 文件');
  }
  const synthesized = lowerMocDocument(doc);
  const total = sectionCount(doc.version);
  const sections: Uint8Array[] = new Array(total);
  for (let i = 0; i < total; i++) {
    sections[i] = synthesized.get(i) ?? new Uint8Array(0);
  }
  return encodeMoc3Sections(doc.version, false, sections);
}

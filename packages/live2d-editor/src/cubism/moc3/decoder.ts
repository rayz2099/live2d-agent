/**
 * `.moc3` (v1..v6) 容器校验与完整语义解码器。
 *
 * 对齐 vendor/psd2live/umamo/src/main/kotlin/org/umamo/format/moc3/decode/：
 * 执行魔数、版本、64B 总长对齐、偏移表边界与段内越界校验，供无损往返验证与官方样本差分对比。
 */

import { LittleEndianReader, MOC_HEADER_SIZE, MOC_SECTION_ALIGN, elementByteSize } from './binary';
import { CI, getSectionDef, sectionIndex, type SectionName } from './sections';
import {
  ParameterType,
  mocVersionFromByte,
  type DecodedMoc3,
  type MocArtMesh,
  type MocArtMeshKeyform,
  type MocBlendShape,
  type MocBlendShapeKeyform,
  type MocBlendShapeLimit,
  type MocBlendShapeTarget,
  type MocCanvasInfo,
  type MocDeformer,
  type MocDocument,
  type MocGlue,
  type MocKeyformBinding,
  type MocOffscreen,
  type MocParameter,
  type MocPart,
  type MocRenderOrderGroup,
  type MocRgb,
  type MocVersion,
  type Sizing,
} from './types';

function readAt<T extends ArrayLike<number>>(arr: T, idx: number, label: string): number {
  if (idx < 0 || idx >= arr.length) {
    throw new Error(`MOC3 section 截断 (${label}): index=${idx}, len=${arr.length}`);
  }
  return arr[idx]!;
}

function sliceFloat(src: Float32Array, start: number, len: number, label: string): Float32Array {
  if (start < 0 || len < 0 || start + len > src.length) {
    throw new Error(`MOC3 float section 截断 (${label}): ${start}+${len} / ${src.length}`);
  }
  return src.slice(start, start + len);
}

function sliceInt(src: Int32Array, start: number, len: number, label: string): Int32Array {
  if (start < 0 || len < 0 || start + len > src.length) {
    throw new Error(`MOC3 int section 截断 (${label}): ${start}+${len} / ${src.length}`);
  }
  return src.slice(start, start + len);
}

function sliceU16(src: Uint16Array, start: number, len: number, label: string): Uint16Array {
  if (start < 0 || len < 0 || start + len > src.length) {
    throw new Error(`MOC3 u16 section 截断 (${label}): ${start}+${len} / ${src.length}`);
  }
  return src.slice(start, start + len);
}

class SectionReader {
  constructor(
    private readonly version: MocVersion,
    private readonly countInfo: Uint32Array,
    private readonly rawSections: Uint8Array[],
  ) {}

  private ci(idx: number): number {
    return idx < this.countInfo.length ? this.countInfo[idx]! : 0;
  }

  private sizingCount(sizing: Sizing): number {
    switch (sizing) {
      case 'PER_PART': return this.ci(CI.PARTS);
      case 'PER_DEFORMER': return this.ci(CI.DEFORMERS);
      case 'PER_WARP': return this.ci(CI.WARPS);
      case 'PER_ROTATION': return this.ci(CI.ROTATIONS);
      case 'PER_DRAWABLE': return this.ci(CI.DRAWABLES);
      case 'PER_PARAMETER': return this.ci(CI.PARAMETERS);
      case 'PER_GLUE': return this.ci(CI.GLUES);
      case 'PER_RENDER_ORDER_GROUP': return this.ci(CI.RENDER_ORDER_GROUPS);
      case 'PER_RENDER_ORDER_CHILD': return this.ci(CI.RENDER_ORDER_CHILDREN);
      case 'PER_OFFSCREEN': return this.ci(CI.OFFSCREENS);
      case 'PER_BLENDSHAPE_WARP': return this.ci(CI.BLENDSHAPE_WARPS);
      case 'PER_BLENDSHAPE_MESH': return this.ci(CI.BLENDSHAPE_MESHES);
      case 'PER_BLENDSHAPE_ROTATION': return this.ci(CI.BLENDSHAPE_ROTATIONS);
      case 'PER_BLENDSHAPE_PART': return this.ci(CI.BLENDSHAPE_PARTS);
      case 'PER_BLENDSHAPE_GLUE': return this.ci(CI.BLENDSHAPE_GLUES);
      case 'PER_PART_FORM': return this.ci(CI.PART_FORMS);
      case 'PER_WARP_FORM': return this.ci(CI.WARP_FORMS);
      case 'PER_ROTATION_FORM': return this.ci(CI.ROTATION_FORMS);
      case 'PER_ARTMESH_FORM': return this.ci(CI.ARTMESH_FORMS);
      case 'PER_OFFSCREEN_FORM': return this.ci(CI.OFFSCREEN_KEYFORMS);
      case 'TABLE': return -1;
    }
  }

  private rawSlice(name: SectionName): Uint8Array | null {
    const idx = sectionIndex(name, this.version);
    if (idx < 0 || idx >= this.rawSections.length) return null;
    const s = this.rawSections[idx]!;
    return s.byteLength > 0 ? s : null;
  }

  isPresent(name: SectionName): boolean {
    return this.rawSlice(name) !== null;
  }

  private countFor(name: SectionName, slice: Uint8Array): number {
    const def = getSectionDef(name);
    const capacity = Math.floor(slice.byteLength / elementByteSize(def.element));
    if (def.sizing === 'TABLE') return capacity;
    return Math.min(this.sizingCount(def.sizing), capacity);
  }

  intArray(name: SectionName): Int32Array {
    const slice = this.rawSlice(name);
    if (!slice) return new Int32Array(0);
    const count = this.countFor(name, slice);
    const r = new LittleEndianReader(slice);
    const out = new Int32Array(count);
    for (let i = 0; i < count; i++) out[i] = r.readInt32();
    return out;
  }

  floatArray(name: SectionName): Float32Array {
    const slice = this.rawSlice(name);
    if (!slice) return new Float32Array(0);
    const count = this.countFor(name, slice);
    const r = new LittleEndianReader(slice);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) out[i] = r.readFloat32();
    return out;
  }

  u16Array(name: SectionName): Uint16Array {
    const slice = this.rawSlice(name);
    if (!slice) return new Uint16Array(0);
    const count = this.countFor(name, slice);
    const r = new LittleEndianReader(slice);
    const out = new Uint16Array(count);
    for (let i = 0; i < count; i++) out[i] = r.readU16();
    return out;
  }

  u8Array(name: SectionName): Uint8Array {
    const slice = this.rawSlice(name);
    if (!slice) return new Uint8Array(0);
    return slice.slice(0, this.countFor(name, slice));
  }

  idArray(name: SectionName): string[] {
    const slice = this.rawSlice(name);
    if (!slice) return [];
    const count = this.countFor(name, slice);
    const r = new LittleEndianReader(slice);
    const out: string[] = new Array(count);
    for (let i = 0; i < count; i++) out[i] = r.readFixedString(64);
    return out;
  }
}

class ColorTables {
  readonly isPresent: boolean;
  private readonly mr: Float32Array;
  private readonly mg: Float32Array;
  private readonly mb: Float32Array;
  private readonly sr: Float32Array;
  private readonly sg: Float32Array;
  private readonly sb: Float32Array;

  constructor(sr: SectionReader) {
    this.isPresent = sr.isPresent('COLOR_MULTIPLY_R');
    this.mr = sr.floatArray('COLOR_MULTIPLY_R');
    this.mg = sr.floatArray('COLOR_MULTIPLY_G');
    this.mb = sr.floatArray('COLOR_MULTIPLY_B');
    this.sr = sr.floatArray('COLOR_SCREEN_R');
    this.sg = sr.floatArray('COLOR_SCREEN_G');
    this.sb = sr.floatArray('COLOR_SCREEN_B');
  }

  get rowCount(): number {
    return this.mr.length;
  }

  multiplyAtRow(row: number): MocRgb | null {
    if (!this.isPresent || row < 0 || row >= this.mr.length) return null;
    return { r: this.mr[row]!, g: this.mg[row]!, b: this.mb[row]! };
  }

  screenAtRow(row: number): MocRgb | null {
    if (!this.isPresent || row < 0 || row >= this.sr.length) return null;
    return { r: this.sr[row]!, g: this.sg[row]!, b: this.sb[row]! };
  }

  multiplyForKeyform(base: number | undefined, gridIdx: number): MocRgb | null {
    return base === undefined || base < 0 ? null : this.multiplyAtRow(base + gridIdx);
  }

  screenForKeyform(base: number | undefined, gridIdx: number): MocRgb | null {
    return base === undefined || base < 0 ? null : this.screenAtRow(base + gridIdx);
  }
}

class BindingResolver {
  private readonly owningParameter: Int32Array;
  private readonly keyOffset: Int32Array;
  private readonly keyCount: Int32Array;
  private readonly slot: Int32Array;
  private readonly start: Int32Array;
  private readonly count: Int32Array;
  readonly keyPositions: Float32Array;
  readonly collected = new Map<number, MocKeyformBinding>();

  constructor(sr: SectionReader) {
    const perParam = sr.intArray('PARAMETER_BINDING_COUNT');
    let total = 0;
    for (let i = 0; i < perParam.length; i++) total += perParam[i]!;
    this.owningParameter = new Int32Array(total);
    let cursor = 0;
    for (let p = 0; p < perParam.length; p++) {
      for (let k = 0; k < perParam[p]!; k++) this.owningParameter[cursor++] = p;
    }
    this.keyOffset = sr.intArray('BINDING_KEY_OFFSET');
    this.keyCount = sr.intArray('BINDING_KEY_COUNT');
    this.slot = sr.intArray('KEYFORM_BINDING_SLOT');
    this.start = sr.intArray('KEYFORM_BINDING_START');
    this.count = sr.intArray('KEYFORM_BINDING_COUNT');
    this.keyPositions = sr.floatArray('KEY_POSITIONS');
  }

  binding(index: number): MocKeyformBinding {
    const hit = this.collected.get(index);
    if (hit) return hit;
    const s = readAt(this.start, index, 'KEYFORM_BINDING_START');
    const c = readAt(this.count, index, 'KEYFORM_BINDING_COUNT');
    const axes = [];
    for (let a = 0; a < c; a++) {
      const slotIdx = readAt(this.slot, s + a, 'KEYFORM_BINDING_SLOT');
      const off = readAt(this.keyOffset, slotIdx, 'BINDING_KEY_OFFSET');
      const kc = readAt(this.keyCount, slotIdx, 'BINDING_KEY_COUNT');
      axes.push({
        parameterIndex: readAt(this.owningParameter, slotIdx, 'owningParameter'),
        keyPositions: sliceFloat(this.keyPositions, off, kc, 'KEY_POSITIONS'),
      });
    }
    const resolved: MocKeyformBinding = { index, axes };
    this.collected.set(index, resolved);
    return resolved;
  }

  gridSize(index: number): number {
    const b = this.binding(index);
    let size = 1;
    for (const a of b.axes) size *= a.keyPositions.length;
    return size;
  }

  staticAwareGridSize(index: number): number {
    return index <= 0 ? 1 : this.gridSize(index);
  }

  registerStoredBindings(count: number): void {
    for (let i = 0; i < count; i++) this.binding(i);
  }

  hasParameterUnionRegion(isBlendFree: boolean): boolean {
    if (!isBlendFree) return false;
    const seen = new Map<number, Set<string>>();
    for (const b of this.collected.values()) {
      for (const axis of b.axes) {
        let set = seen.get(axis.parameterIndex);
        if (!set) {
          set = new Set<string>();
          seen.set(axis.parameterIndex, set);
        }
        const buf = new Uint32Array(axis.keyPositions.buffer, axis.keyPositions.byteOffset, axis.keyPositions.length);
        set.add(Array.from(buf).join(','));
      }
    }
    let mainTotal = 0;
    for (const set of seen.values()) {
      for (const sig of set) mainTotal += sig ? sig.split(',').length : 0;
    }
    for (let i = mainTotal; i < this.keyPositions.length; i++) {
      if (this.keyPositions[i] !== 0) return true;
    }
    return false;
  }
}

function decodeBlendShapes(
  sr: SectionReader,
  paramCount: number,
  keyPositions: Float32Array,
  posValues: Float32Array,
  warpPosIdx: Int32Array,
  meshPosIdx: Int32Array,
  warpOpacity: Float32Array,
  meshOpacity: Float32Array,
  meshDrawOrder: Float32Array,
  rotOpacity: Float32Array,
  rotAngle: Float32Array,
  rotOx: Float32Array,
  rotOy: Float32Array,
  rotScale: Float32Array,
  rotRefX: Int32Array,
  rotRefY: Int32Array,
  partDrawOrder: Float32Array,
  colorTables: ColorTables,
  warpToDeformer: number[],
  rotToDeformer: number[],
  warpCpCounts: number[],
  meshVertCounts: number[],
  colorDeltaRowStart: number,
): MocBlendShape[] {
  if (!sr.isPresent('BLENDSHAPE_PARAMETER_BEGIN')) return [];

  const paramBegin = sr.intArray('BLENDSHAPE_PARAMETER_BEGIN');
  const paramBindingCount = sr.intArray('BLENDSHAPE_PARAMETER_COUNT');
  let totalOwners = 0;
  for (let p = 0; p < paramCount; p++) totalOwners += paramBindingCount[p] ?? 0;
  const bindingOwner = new Int32Array(totalOwners);
  for (let p = 0; p < paramCount; p++) {
    const cnt = paramBindingCount[p] ?? 0;
    const beg = paramBegin[p] ?? 0;
    for (let k = 0; k < cnt; k++) bindingOwner[beg + k] = p;
  }

  const bKeyOffset = sr.intArray('BLENDSHAPE_BINDING_KEY_OFFSET');
  const bKeyCount = sr.intArray('BLENDSHAPE_BINDING_KEY_COUNT');
  const bNeutral = sr.intArray('BLENDSHAPE_BINDING_NEUTRAL');
  const recBinding = sr.intArray('BLENDSHAPE_RECORD_BINDING');
  const recBase = sr.intArray('BLENDSHAPE_RECORD_BASE');
  const recSubstart = sr.intArray('BLENDSHAPE_RECORD_SUBSTART');
  const recCornerCount = sr.intArray('BLENDSHAPE_RECORD_CORNER_COUNT');

  const hasSub = sr.isPresent('BLENDSHAPE_SUB_INDEX');
  const subIndex = hasSub ? sr.intArray('BLENDSHAPE_SUB_INDEX') : new Int32Array(0);
  const subParam = hasSub ? sr.intArray('BLENDSHAPE_SUB_PARAMETER') : new Int32Array(0);
  const subKeyOff = hasSub ? sr.intArray('BLENDSHAPE_SUB_KEY_OFFSET') : new Int32Array(0);
  const subKeyCnt = hasSub ? sr.intArray('BLENDSHAPE_SUB_KEY_COUNT') : new Int32Array(0);
  const subKeys = hasSub ? sr.floatArray('BLENDSHAPE_SUB_KEYS') : new Float32Array(0);
  const subWeights = hasSub ? sr.floatArray('BLENDSHAPE_SUB_WEIGHT_VALUES') : new Float32Array(0);

  // 探测颜色增量区是否存在（兼容无颜色增量尾区的老式 4.2 文件）。
  const recordCount = recBinding.length;
  const partOwned = new Uint8Array(recordCount);
  if (sr.isPresent('BLENDSHAPE_PART_OBJECT')) {
    const pStarts = sr.intArray('BLENDSHAPE_PART_RECORD_START');
    const pCounts = sr.intArray('BLENDSHAPE_PART_RECORD_COUNT');
    for (let i = 0; i < pStarts.length; i++) {
      for (let r = pStarts[i]!; r < pStarts[i]! + pCounts[i]!; r++) {
        if (r >= 0 && r < recordCount) partOwned[r] = 1;
      }
    }
  }
  const colorRead = new Uint8Array(recordCount);
  const markRead = (obj: SectionName, st: SectionName, cn: SectionName) => {
    if (!sr.isPresent(obj)) return;
    const starts = sr.intArray(st);
    const counts = sr.intArray(cn);
    for (let i = 0; i < starts.length; i++) {
      for (let r = starts[i]!; r < starts[i]! + counts[i]!; r++) {
        if (r >= 0 && r < recordCount) colorRead[r] = 1;
      }
    }
  };
  markRead('BLENDSHAPE_WARP_OBJECT', 'BLENDSHAPE_WARP_RECORD_START', 'BLENDSHAPE_WARP_RECORD_COUNT');
  markRead('BLENDSHAPE_MESH_OBJECT', 'BLENDSHAPE_MESH_RECORD_START', 'BLENDSHAPE_MESH_RECORD_COUNT');
  markRead('BLENDSHAPE_ROTATION_OBJECT', 'BLENDSHAPE_ROTATION_RECORD_START', 'BLENDSHAPE_ROTATION_RECORD_COUNT');

  let reqRowEnd = colorDeltaRowStart;
  let probe = colorDeltaRowStart;
  for (let r = 0; r < recordCount; r++) {
    if (!partOwned[r]) {
      const end = probe + bKeyCount[recBinding[r]!]!;
      if (colorRead[r] && end > reqRowEnd) reqRowEnd = end;
      probe = end;
    }
  }
  const recordColorRow = new Int32Array(recordCount).fill(-1);
  if (colorTables.isPresent && reqRowEnd <= colorTables.rowCount) {
    let cur = colorDeltaRowStart;
    for (let r = 0; r < recordCount; r++) {
      if (!partOwned[r]) {
        recordColorRow[r] = cur;
        cur += bKeyCount[recBinding[r]!]!;
      }
    }
  }

  const limitsFor = (recIdx: number): MocBlendShapeLimit[] => {
    if (!hasSub || recIdx >= recCornerCount.length) return [];
    const cnt = recCornerCount[recIdx]!;
    if (cnt === 0) return [];
    const st = recSubstart[recIdx]!;
    const out: MocBlendShapeLimit[] = [];
    for (let i = st; i < st + cnt; i++) {
      const sb = subIndex[i]!;
      const off = subKeyOff[sb]!;
      const kc = subKeyCnt[sb]!;
      out.push({
        parameterIndex: subParam[sb]!,
        keyPositions: sliceFloat(subKeys, off, kc, 'BLENDSHAPE_SUB_KEYS'),
        weights: sliceFloat(subWeights, off, kc, 'BLENDSHAPE_SUB_WEIGHT_VALUES'),
      });
    }
    return out;
  };

  const out: MocBlendShape[] = [];
  const readGroup = (
    objName: SectionName,
    stName: SectionName,
    cnName: SectionName,
    target: MocBlendShapeTarget,
    toDeformer: number[] | null,
  ) => {
    if (!sr.isPresent(objName)) return;
    const objIdx = sr.intArray(objName);
    const starts = sr.intArray(stName);
    const counts = sr.intArray(cnName);
    for (let g = 0; g < objIdx.length; g++) {
      const localIdx = objIdx[g]!;
      const targetIdx = toDeformer ? (toDeformer[localIdx] ?? localIdx) : localIdx;
      const rStart = starts[g]!;
      const rCount = counts[g]!;
      for (let recIdx = rStart; recIdx < rStart + rCount; recIdx++) {
        const bIdx = readAt(recBinding, recIdx, 'BLENDSHAPE_RECORD_BINDING');
        const kOff = readAt(bKeyOffset, bIdx, 'BLENDSHAPE_BINDING_KEY_OFFSET');
        const kCnt = readAt(bKeyCount, bIdx, 'BLENDSHAPE_BINDING_KEY_COUNT');
        const base = readAt(recBase, recIdx, 'BLENDSHAPE_RECORD_BASE');
        const colorRow = recordColorRow[recIdx]!;
        const keyforms: MocBlendShapeKeyform[] = [];
        for (let ki = 0; ki < kCnt; ki++) {
          const row = base + ki;
          const mul = colorRow < 0 ? null : colorTables.multiplyAtRow(colorRow + ki);
          const scr = colorRow < 0 ? null : colorTables.screenAtRow(colorRow + ki);
          if (target === 'WARP') {
            const pOff = readAt(warpPosIdx, row, 'WARP_KEYFORM_INDEX');
            keyforms.push({
              kind: 'warp',
              form: {
                controlPoints: sliceFloat(posValues, pOff, warpCpCounts[localIdx]! * 2, 'KEYFORM_POSITION_VALUES'),
                opacity: readAt(warpOpacity, row, 'WARP_OPACITY'),
                multiplyColor: mul,
                screenColor: scr,
              },
            });
          } else if (target === 'ART_MESH') {
            const pOff = readAt(meshPosIdx, row, 'KEYFORM_POSITION_INDEX');
            keyforms.push({
              kind: 'mesh',
              form: {
                vertexPositions: sliceFloat(posValues, pOff, meshVertCounts[localIdx]! * 2, 'KEYFORM_POSITION_VALUES'),
                opacity: readAt(meshOpacity, row, 'ARTMESH_OPACITY'),
                drawOrder: readAt(meshDrawOrder, row, 'ARTMESH_DRAW_ORDER'),
                multiplyColor: mul,
                screenColor: scr,
              },
            });
          } else if (target === 'ROTATION') {
            keyforms.push({
              kind: 'rotation',
              form: {
                originX: readAt(rotOx, row, 'ROTATION_ORIGIN_X'),
                originY: readAt(rotOy, row, 'ROTATION_ORIGIN_Y'),
                angle: readAt(rotAngle, row, 'ROTATION_ANGLE'),
                scale: readAt(rotScale, row, 'ROTATION_SCALE'),
                reflectX: readAt(rotRefX, row, 'ROTATION_REFLECT_X') !== 0,
                reflectY: readAt(rotRefY, row, 'ROTATION_REFLECT_Y') !== 0,
                opacity: readAt(rotOpacity, row, 'ROTATION_OPACITY'),
                multiplyColor: mul,
                screenColor: scr,
              },
            });
          } else {
            keyforms.push({ kind: 'part', drawOrderDelta: readAt(partDrawOrder, row, 'PART_DRAW_ORDER') });
          }
        }
        out.push({
          target,
          targetIndex: targetIdx,
          parameterIndex: readAt(bindingOwner, bIdx, 'bindingOwner'),
          keyPositions: sliceFloat(keyPositions, kOff, kCnt, 'KEY_POSITIONS'),
          neutralKeyIndex: readAt(bNeutral, bIdx, 'BLENDSHAPE_BINDING_NEUTRAL'),
          recordBase: base,
          limits: limitsFor(recIdx),
          keyforms,
        });
      }
    }
  };

  readGroup('BLENDSHAPE_WARP_OBJECT', 'BLENDSHAPE_WARP_RECORD_START', 'BLENDSHAPE_WARP_RECORD_COUNT', 'WARP', warpToDeformer);
  readGroup('BLENDSHAPE_MESH_OBJECT', 'BLENDSHAPE_MESH_RECORD_START', 'BLENDSHAPE_MESH_RECORD_COUNT', 'ART_MESH', null);
  readGroup('BLENDSHAPE_ROTATION_OBJECT', 'BLENDSHAPE_ROTATION_RECORD_START', 'BLENDSHAPE_ROTATION_RECORD_COUNT', 'ROTATION', rotToDeformer);
  readGroup('BLENDSHAPE_PART_OBJECT', 'BLENDSHAPE_PART_RECORD_START', 'BLENDSHAPE_PART_RECORD_COUNT', 'PART', null);
  return out;
}

/** 解析并校验 `.moc3` 字节流，返回原始容器元信息与完整 MocDocument。 */
export function decodeMoc3(bytes: Uint8Array): DecodedMoc3 {
  if (bytes.byteLength < MOC_HEADER_SIZE) {
    throw new Error(`MOC3 文件过短: ${bytes.byteLength} B`);
  }
  if (bytes[0] !== 0x4d || bytes[1] !== 0x4f || bytes[2] !== 0x43 || bytes[3] !== 0x33) {
    throw new Error('MOC3 文件魔数非法（期望 "MOC3"）');
  }
  if (bytes.byteLength % MOC_SECTION_ALIGN !== 0) {
    throw new Error(`MOC3 文件长度 ${bytes.byteLength} 未按 64B 对齐`);
  }
  const version = mocVersionFromByte(bytes[4]!);
  const isBigEndian = bytes[5]! !== 0;
  if (isBigEndian) {
    throw new Error('暂不支持大端 .moc3 解码');
  }

  const reader = new LittleEndianReader(bytes);
  reader.seek(0x40);
  const offsetList: number[] = [];
  while (reader.position + 4 <= bytes.byteLength) {
    const off = reader.readU32();
    if (off === 0) break;
    offsetList.push(off);
  }
  if (offsetList.length === 0) {
    throw new Error('MOC3 偏移表为空');
  }
  const tableEnd = MOC_HEADER_SIZE + offsetList.length * 4;
  if (offsetList[0]! < tableEnd) {
    throw new Error(`MOC3 偏移表 (${tableEnd}) 越过首段偏移 (${offsetList[0]})`);
  }

  const offsets = Uint32Array.from(offsetList);
  const rawSections: Uint8Array[] = new Array(offsets.length);
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i]!;
    const end = i + 1 < offsets.length ? offsets[i + 1]! : bytes.byteLength;
    if (start < MOC_HEADER_SIZE || start > bytes.byteLength || end < start || end > bytes.byteLength) {
      throw new Error(`MOC3 section ${i} 偏移越界: [${start}, ${end}) / ${bytes.byteLength}`);
    }
    rawSections[i] = bytes.slice(start, end);
  }

  const ciRaw = rawSections[sectionIndex('COUNT_INFO', version)] ?? new Uint8Array(0);
  const ciReader = new LittleEndianReader(ciRaw);
  const countInfo = new Uint32Array(Math.floor(ciRaw.byteLength / 4));
  for (let i = 0; i < countInfo.length; i++) countInfo[i] = ciReader.readU32();

  const sr = new SectionReader(version, countInfo, rawSections);
  const canvasVals = sr.floatArray('CANVAS');
  const canvas: MocCanvasInfo | null = canvasVals.length >= 5
    ? {
        pixelsPerUnit: canvasVals[0]!,
        originX: canvasVals[1]!,
        originY: canvasVals[2]!,
        width: canvasVals[3]!,
        height: canvasVals[4]!,
      }
    : null;

  const paramCount = countInfo[CI.PARAMETERS] ?? 0;
  const paramIds = sr.idArray('PARAM_ID');
  const paramMax = sr.floatArray('PARAM_MAX');
  const paramMin = sr.floatArray('PARAM_MIN');
  const paramDef = sr.floatArray('PARAM_DEFAULT');
  const paramRep = sr.intArray('PARAM_REPEAT');
  const paramTypes = sr.isPresent('PARAM_TYPE') ? sr.intArray('PARAM_TYPE') : null;
  const parameters: MocParameter[] = [];
  for (let i = 0; i < paramCount; i++) {
    const rawType = paramTypes ? paramTypes[i]! : null;
    parameters.push({
      id: paramIds[i] ?? '',
      minimumValue: paramMin[i] ?? 0,
      maximumValue: paramMax[i] ?? 0,
      defaultValue: paramDef[i] ?? 0,
      type: rawType === null ? null : (rawType === 1 ? ParameterType.BLEND_SHAPE : ParameterType.NORMAL),
      repeats: (paramRep[i] ?? 0) !== 0,
    });
  }

  const bindings = new BindingResolver(sr);
  bindings.registerStoredBindings(countInfo[CI.KEYFORM_BINDINGS] ?? 0);
  const colorTables = new ColorTables(sr);

  const posValues = sr.floatArray('KEYFORM_POSITION_VALUES');
  const warpPosIdx = sr.intArray('WARP_KEYFORM_INDEX');
  const meshPosIdx = sr.intArray('KEYFORM_POSITION_INDEX');
  const partDrawOrder = sr.floatArray('PART_DRAW_ORDER');
  const warpOpacity = sr.floatArray('WARP_OPACITY');
  const meshOpacity = sr.floatArray('ARTMESH_OPACITY');
  const meshDrawOrder = sr.floatArray('ARTMESH_DRAW_ORDER');
  const rotOpacity = sr.floatArray('ROTATION_OPACITY');
  const rotAngle = sr.floatArray('ROTATION_ANGLE');
  const rotOx = sr.floatArray('ROTATION_ORIGIN_X');
  const rotOy = sr.floatArray('ROTATION_ORIGIN_Y');
  const rotScale = sr.floatArray('ROTATION_SCALE');
  const rotRefX = sr.intArray('ROTATION_REFLECT_X');
  const rotRefY = sr.intArray('ROTATION_REFLECT_Y');

  // Parts
  const partCount = countInfo[CI.PARTS] ?? 0;
  const partIds = sr.idArray('PART_ID');
  const partParents = sr.intArray('PART_PARENT');
  const partBind = sr.intArray('PART_KEYFORM_BINDING');
  const partBase = sr.intArray('PART_KEYFORM_BASE');
  const partVis = sr.intArray('PART_VISIBLE_ARTMESHES');
  const parts: MocPart[] = [];
  for (let i = 0; i < partCount; i++) {
    const bIdx = readAt(partBind, i, 'PART_KEYFORM_BINDING');
    const gs = bindings.staticAwareGridSize(bIdx);
    const base = readAt(partBase, i, 'PART_KEYFORM_BASE');
    parts.push({
      id: partIds[i] ?? '',
      parentPartIndex: partParents[i] ?? -1,
      keyformBindingIndex: bIdx,
      drawOrderKeyforms: sliceFloat(partDrawOrder, base, gs, 'PART_DRAW_ORDER'),
      isVisible: (partVis[i] ?? 1) !== 0,
    });
  }

  // Deformers
  const defCount = countInfo[CI.DEFORMERS] ?? 0;
  const defIds = sr.idArray('DEFORMER_ID');
  const defType = sr.intArray('DEFORMER_TYPE');
  const defVis = sr.intArray('DEFORMER_IS_VISIBLE');
  const defEn = sr.intArray('DEFORMER_IS_ENABLED');
  const defParentPart = sr.intArray('DEFORMER_PARENT_PART');
  const defParent = sr.intArray('DEFORMER_PARENT');
  const warpBind = sr.intArray('WARP_KEYFORM_BINDING');
  const warpBase = sr.intArray('WARP_KEYFORM_BASE');
  const warpRows = sr.intArray('WARP_ROWS');
  const warpCols = sr.intArray('WARP_COLUMNS');
  const warpMode = sr.isPresent('WARP_MODE') ? sr.intArray('WARP_MODE') : null;
  const warpColorBase = sr.isPresent('WARP_COLOR_BASE') ? sr.intArray('WARP_COLOR_BASE') : null;
  const rotBind = sr.intArray('ROTATION_KEYFORM_BINDING');
  const rotBase = sr.intArray('ROTATION_KEYFORM_BASE');
  const rotBaseAngle = sr.floatArray('ROTATION_BASE_ANGLE');
  const rotColorBase = sr.isPresent('ROTATION_COLOR_BASE') ? sr.intArray('ROTATION_COLOR_BASE') : null;

  const warpCpCounts: number[] = [];
  for (let i = 0; i < warpRows.length; i++) warpCpCounts.push((warpRows[i]! + 1) * (warpCols[i]! + 1));

  const deformers: MocDeformer[] = [];
  const warpToDeformer: number[] = [];
  const rotToDeformer: number[] = [];
  let nextW = 0;
  let nextR = 0;
  for (let di = 0; di < defCount; di++) {
    if (readAt(defType, di, 'DEFORMER_TYPE') === 0) {
      const wl = nextW++;
      warpToDeformer.push(di);
      const bIdx = readAt(warpBind, wl, 'WARP_KEYFORM_BINDING');
      const base = readAt(warpBase, wl, 'WARP_KEYFORM_BASE');
      const gs = bindings.gridSize(bIdx);
      const cp = warpCpCounts[wl]!;
      const kfs = [];
      for (let g = 0; g < gs; g++) {
        const pOff = readAt(warpPosIdx, base + g, 'WARP_KEYFORM_INDEX');
        kfs.push({
          controlPoints: sliceFloat(posValues, pOff, cp * 2, 'KEYFORM_POSITION_VALUES'),
          opacity: readAt(warpOpacity, base + g, 'WARP_OPACITY'),
          multiplyColor: colorTables.multiplyForKeyform(warpColorBase?.[wl], g),
          screenColor: colorTables.screenForKeyform(warpColorBase?.[wl], g),
        });
      }
      deformers.push({
        kind: 'warp',
        id: defIds[di] ?? '',
        keyformBindingIndex: bIdx,
        isVisible: (defVis[di] ?? 1) !== 0,
        isEnabled: (defEn[di] ?? 1) !== 0,
        parentPartIndex: defParentPart[di] ?? -1,
        parentDeformerIndex: readAt(defParent, di, 'DEFORMER_PARENT'),
        rows: readAt(warpRows, wl, 'WARP_ROWS'),
        columns: readAt(warpCols, wl, 'WARP_COLUMNS'),
        mode: warpMode ? (warpMode[wl] ?? 0) : 0,
        keyforms: kfs,
      });
    } else {
      const rl = nextR++;
      rotToDeformer.push(di);
      const bIdx = readAt(rotBind, rl, 'ROTATION_KEYFORM_BINDING');
      const base = readAt(rotBase, rl, 'ROTATION_KEYFORM_BASE');
      const gs = bindings.gridSize(bIdx);
      const kfs = [];
      for (let g = 0; g < gs; g++) {
        kfs.push({
          originX: readAt(rotOx, base + g, 'ROTATION_ORIGIN_X'),
          originY: readAt(rotOy, base + g, 'ROTATION_ORIGIN_Y'),
          angle: readAt(rotAngle, base + g, 'ROTATION_ANGLE'),
          scale: readAt(rotScale, base + g, 'ROTATION_SCALE'),
          reflectX: readAt(rotRefX, base + g, 'ROTATION_REFLECT_X') !== 0,
          reflectY: readAt(rotRefY, base + g, 'ROTATION_REFLECT_Y') !== 0,
          opacity: readAt(rotOpacity, base + g, 'ROTATION_OPACITY'),
          multiplyColor: colorTables.multiplyForKeyform(rotColorBase?.[rl], g),
          screenColor: colorTables.screenForKeyform(rotColorBase?.[rl], g),
        });
      }
      deformers.push({
        kind: 'rotation',
        id: defIds[di] ?? '',
        keyformBindingIndex: bIdx,
        isVisible: (defVis[di] ?? 1) !== 0,
        isEnabled: (defEn[di] ?? 1) !== 0,
        parentPartIndex: defParentPart[di] ?? -1,
        parentDeformerIndex: readAt(defParent, di, 'DEFORMER_PARENT'),
        baseAngle: readAt(rotBaseAngle, rl, 'ROTATION_BASE_ANGLE'),
        keyforms: kfs,
      });
    }
  }

  // ArtMeshes
  const meshCount = countInfo[CI.DRAWABLES] ?? 0;
  const meshIds = sr.idArray('ARTMESH_ID');
  const meshTex = sr.intArray('ARTMESH_TEXTURE');
  const meshFlags = sr.u8Array('ARTMESH_CONSTANT_FLAGS');
  const meshExtBlend = sr.isPresent('ARTMESH_EXTENDED_BLEND') ? sr.intArray('ARTMESH_EXTENDED_BLEND') : null;
  const meshVis = sr.intArray('ARTMESH_IS_VISIBLE');
  const meshEn = sr.intArray('ARTMESH_IS_ENABLED');
  const meshParentPart = sr.intArray('ARTMESH_PARENT_PART');
  const meshParentDef = sr.intArray('ARTMESH_PARENT_DEFORMER');
  const meshVertCnt = sr.intArray('ARTMESH_VERTEX_COUNT');
  const meshIdxCnt = sr.intArray('ARTMESH_INDEX_COUNT');
  const meshMaskCnt = sr.intArray('ARTMESH_MASK_COUNT');
  const meshBind = sr.intArray('ARTMESH_KEYFORM_BINDING');
  const meshBase = sr.intArray('ARTMESH_KEYFORM_BASE');
  const meshColorBase = sr.isPresent('ARTMESH_COLOR_BASE') ? sr.intArray('ARTMESH_COLOR_BASE') : null;
  const uvData = sr.floatArray('ARTMESH_UV_DATA');
  const idxData = sr.u16Array('ARTMESH_INDEX_DATA');
  const maskData = sr.intArray('MASK_INDEX_DATA');

  const offMaskCounts = sr.isPresent('OFFSCREEN_MASK_COUNT') ? sr.intArray('OFFSCREEN_MASK_COUNT') : new Int32Array(0);
  let maskCursor = 0;
  for (let i = 0; i < offMaskCounts.length; i++) maskCursor += offMaskCounts[i]!;

  let uvCursor = 0;
  let idxCursor = 0;
  const meshVertCounts: number[] = [];
  const artMeshes: MocArtMesh[] = [];
  for (let mi = 0; mi < meshCount; mi++) {
    const vc = meshVertCnt[mi] ?? 0;
    const ic = meshIdxCnt[mi] ?? 0;
    const mc = meshMaskCnt[mi] ?? 0;
    meshVertCounts.push(vc);
    const uvs = sliceFloat(uvData, uvCursor, vc * 2, 'ARTMESH_UV_DATA');
    const tris = sliceU16(idxData, idxCursor, ic, 'ARTMESH_INDEX_DATA');
    const masks = sliceInt(maskData, maskCursor, mc, 'MASK_INDEX_DATA');
    uvCursor += vc * 2;
    idxCursor += ic;
    maskCursor += mc;

    const bIdx = readAt(meshBind, mi, 'ARTMESH_KEYFORM_BINDING');
    const base = readAt(meshBase, mi, 'ARTMESH_KEYFORM_BASE');
    const gs = bindings.gridSize(bIdx);
    const kfs: MocArtMeshKeyform[] = [];
    for (let g = 0; g < gs; g++) {
      const pOff = readAt(meshPosIdx, base + g, 'KEYFORM_POSITION_INDEX');
      kfs.push({
        vertexPositions: sliceFloat(posValues, pOff, vc * 2, 'KEYFORM_POSITION_VALUES'),
        opacity: readAt(meshOpacity, base + g, 'ARTMESH_OPACITY'),
        drawOrder: readAt(meshDrawOrder, base + g, 'ARTMESH_DRAW_ORDER'),
        multiplyColor: colorTables.multiplyForKeyform(meshColorBase?.[mi], g),
        screenColor: colorTables.screenForKeyform(meshColorBase?.[mi], g),
      });
    }
    artMeshes.push({
      id: meshIds[mi] ?? '',
      textureIndex: meshTex[mi] ?? 0,
      constantFlags: meshFlags[mi] ?? 0,
      extendedBlend: meshExtBlend ? (meshExtBlend[mi] ?? 0) : 0,
      isVisible: (meshVis[mi] ?? 1) !== 0,
      isEnabled: (meshEn[mi] ?? 1) !== 0,
      parentPartIndex: meshParentPart[mi] ?? -1,
      parentDeformerIndex: readAt(meshParentDef, mi, 'ARTMESH_PARENT_DEFORMER'),
      vertexUvs: uvs,
      triangleIndices: tris,
      maskDrawableIndices: masks,
      keyformBindingIndex: bIdx,
      keyforms: kfs,
    });
  }

  // Glues
  const glues: MocGlue[] = [];
  const gMeshA = sr.intArray('GLUE_MESH_A');
  if (gMeshA.length > 0) {
    const gMeshB = sr.intArray('GLUE_MESH_B');
    const gIds = sr.idArray('GLUE_ID');
    const gBind = sr.intArray('GLUE_KEYFORM_BINDING');
    const gVStart = sr.intArray('GLUE_VERTEX_START');
    const gVCount = sr.intArray('GLUE_VERTEX_COUNT');
    const gKOff = sr.intArray('GLUE_KEY_OFFSET');
    const gKCount = sr.intArray('GLUE_KEY_COUNT');
    const gWeights = sr.floatArray('GLUE_WEIGHTS');
    const gIndices = sr.u16Array('GLUE_VERTEX_INDICES');
    const gInt = sr.floatArray('GLUE_INTENSITIES');
    for (let gi = 0; gi < gMeshA.length; gi++) {
      const vs = gVStart[gi]!;
      const pairCount = Math.floor(gVCount[gi]! / 2);
      const pairs = [];
      for (let pi = 0; pi < pairCount; pi++) {
        pairs.push({
          vertexA: gIndices[vs + 2 * pi]!,
          vertexB: gIndices[vs + 2 * pi + 1]!,
          weightA: gWeights[vs + 2 * pi]!,
          weightB: gWeights[vs + 2 * pi + 1]!,
        });
      }
      const bIdx = gBind[gi]!;
      bindings.binding(bIdx);
      glues.push({
        id: gIds[gi] ?? '',
        meshAIndex: gMeshA[gi]!,
        meshBIndex: gMeshB[gi]!,
        keyformBindingIndex: bIdx,
        pairs,
        intensityKeyforms: sliceFloat(gInt, gKOff[gi]!, gKCount[gi]!, 'GLUE_INTENSITIES'),
      });
    }
  }

  // RenderOrderGroups
  const renderOrderGroups: MocRenderOrderGroup[] = [];
  const groupCount = countInfo[CI.RENDER_ORDER_GROUPS] ?? 0;
  if (groupCount > 0) {
    const rCount = sr.intArray('RENDER_ORDER_CHILD_COUNT');
    const rKind = sr.intArray('RENDER_ORDER_CHILD_KIND');
    const rIdx = sr.intArray('RENDER_ORDER_CHILD_INDEX');
    const rGrp = sr.intArray('RENDER_ORDER_GROUP_INDEX');
    let cur = 0;
    for (let gi = 0; gi < groupCount; gi++) {
      const cnt = rCount[gi]!;
      const children = [];
      for (let ci = 0; ci < cnt; ci++) {
        children.push({
          kind: readAt(rKind, cur + ci, 'RENDER_ORDER_CHILD_KIND'),
          index: readAt(rIdx, cur + ci, 'RENDER_ORDER_CHILD_INDEX'),
          groupIndex: readAt(rGrp, cur + ci, 'RENDER_ORDER_GROUP_INDEX'),
        });
      }
      cur += cnt;
      renderOrderGroups.push({ children });
    }
  }

  // BlendShapes
  const baseDefForms = deformers.reduce((s, d) => s + d.keyforms.length, 0);
  const baseMeshForms = artMeshes.reduce((s, m) => s + m.keyforms.length, 0);
  const colorDeltaRowStart = (countInfo[CI.OFFSCREEN_KEYFORMS] ?? 0) + baseDefForms + baseMeshForms;
  const blendShapes = decodeBlendShapes(
    sr,
    paramCount,
    bindings.keyPositions,
    posValues,
    warpPosIdx,
    meshPosIdx,
    warpOpacity,
    meshOpacity,
    meshDrawOrder,
    rotOpacity,
    rotAngle,
    rotOx,
    rotOy,
    rotScale,
    rotRefX,
    rotRefY,
    partDrawOrder,
    colorTables,
    warpToDeformer,
    rotToDeformer,
    warpCpCounts,
    meshVertCounts,
    colorDeltaRowStart,
  );

  // Offscreens (v6)
  const offscreens: MocOffscreen[] = [];
  const offCount = countInfo[CI.OFFSCREENS] ?? 0;
  if (offCount > 0 && sr.isPresent('OFFSCREEN_OWNER_PART')) {
    const owner = sr.intArray('OFFSCREEN_OWNER_PART');
    const oFlags = sr.u8Array('OFFSCREEN_CONSTANT_FLAGS');
    const oBlend = sr.intArray('OFFSCREEN_BLEND_MODE');
    const oMaskCnt = sr.intArray('OFFSCREEN_MASK_COUNT');
    const oMaskBase = sr.intArray('OFFSCREEN_MASK_BASE');
    const oOpacity = sr.floatArray('OFFSCREEN_OPACITY');
    let rowCursor = 0;
    for (let oi = 0; oi < offCount; oi++) {
      const ownerPartIdx = readAt(owner, oi, 'OFFSCREEN_OWNER_PART');
      const kfCnt = parts[ownerPartIdx]!.drawOrderKeyforms.length;
      const keyforms = [];
      for (let ki = 0; ki < kfCnt; ki++) {
        const row = rowCursor + ki;
        keyforms.push({
          opacity: readAt(oOpacity, row, 'OFFSCREEN_OPACITY'),
          multiplyColor: colorTables.multiplyAtRow(row),
          screenColor: colorTables.screenAtRow(row),
        });
      }
      rowCursor += kfCnt;
      const mBase = readAt(oMaskBase, oi, 'OFFSCREEN_MASK_BASE');
      const mCnt = readAt(oMaskCnt, oi, 'OFFSCREEN_MASK_COUNT');
      offscreens.push({
        ownerPartIndex: ownerPartIdx,
        constantFlags: oFlags[oi] ?? 0,
        blendMode: oBlend[oi] ?? 0,
        maskCount: mCnt,
        keyforms,
        maskIndices: sliceInt(maskData, mBase, mCnt, 'OFFSCREEN_MASK_INDICES'),
      });
    }
  }

  const document: MocDocument = {
    version,
    canvas,
    parameters,
    keyformBindings: new Map(bindings.collected),
    parts,
    deformers,
    artMeshes,
    glues,
    renderOrderGroups,
    blendShapes,
    offscreens,
    keyPositionsHasParameterUnion: bindings.hasParameterUnionRegion(blendShapes.length === 0),
  };

  return {
    header: bytes.slice(0, MOC_HEADER_SIZE),
    offsets,
    countInfo,
    sections: rawSections,
    version,
    isBigEndian,
    document,
  };
}

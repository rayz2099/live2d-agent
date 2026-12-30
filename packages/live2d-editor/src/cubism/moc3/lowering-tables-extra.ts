/**
 * `.moc3` 表格降级下半部分：auxiliary、keyformGrid、blendShapes、runtimeSlots、derivedIndexes 与 countInfo。
 *
 * 从 lowering-tables.ts 拆分以控制单文件不超过 1000 行；与上半部分共享同一份 LoweringContext 推导快照，
 * 确保 CountInfo 声明的容量与各段写入长度严格一致。
 */

import { LittleEndianWriter, POS_VALUE_FLOAT_ALIGN, SectionSink, alignUp } from './binary';
import { float32ArrayKey } from './keyform-bundle';
import type { LoweringContext } from './lowering-tables';
import {
  MocVersion,
  ParameterType,
  type MocBlendShape,
  type MocBlendShapeKeyform,
  type MocBlendShapeTarget,
  type MocDocument,
} from './types';

const SNAP_TYPE = 3;
const INT32_MAX = 0x7fffffff;

function prefixSum(counts: readonly number[], base = 0): number[] {
  const out = new Array<number>(counts.length);
  let cursor = base;
  for (let i = 0; i < counts.length; i++) {
    out[i] = cursor;
    cursor += counts[i]!;
  }
  return out;
}

export function auxiliarySections(ctx: LoweringContext): Map<number, Uint8Array> {
  const { doc } = ctx;
  const sink = new SectionSink(doc.version);

  if (doc.glues.length > 0) {
    const vertexStart: number[] = [];
    const vertexCount: number[] = [];
    const keyOffset: number[] = [];
    const keyCount: number[] = [];
    const weights: number[] = [];
    const indices: number[] = [];
    const intensities: number[] = [];
    for (const g of doc.glues) {
      vertexStart.push(weights.length);
      vertexCount.push(g.pairs.length * 2);
      for (const pair of g.pairs) {
        weights.push(pair.weightA, pair.weightB);
        indices.push(pair.vertexA & 0xffff, pair.vertexB & 0xffff);
      }
      keyOffset.push(intensities.length);
      keyCount.push(g.intensityKeyforms.length);
      for (let i = 0; i < g.intensityKeyforms.length; i++) intensities.push(g.intensityKeyforms[i]!);
    }
    sink.putInts('GLUE_VERTEX_START', vertexStart);
    sink.putInts('GLUE_VERTEX_COUNT', vertexCount);
    sink.putInts('GLUE_KEY_OFFSET', keyOffset);
    sink.putInts('GLUE_KEY_COUNT', keyCount);
    sink.putFloats('GLUE_WEIGHTS', weights);
    sink.putFloats('GLUE_INTENSITIES', intensities);
    sink.putShorts('GLUE_VERTEX_INDICES', indices);
  }

  if (doc.renderOrderGroups.length > 0) {
    const groups = doc.renderOrderGroups;
    const childCount: number[] = [];
    const childKind: number[] = [];
    const childIndex: number[] = [];
    const childGroupIndex: number[] = [];
    for (const g of groups) {
      childCount.push(g.children.length);
      for (const ch of g.children) {
        childKind.push(ch.kind);
        childIndex.push(ch.index);
        childGroupIndex.push(ch.groupIndex);
      }
    }
    sink.putInts('RENDER_ORDER_CHILD_COUNT', childCount);
    sink.putInts('RENDER_ORDER_CHILD_KIND', childKind);
    sink.putInts('RENDER_ORDER_CHILD_INDEX', childIndex);
    sink.putInts('RENDER_ORDER_GROUP_INDEX', childGroupIndex);

    const ownerParts = new Set(doc.offscreens.map((o) => o.ownerPartIndex));
    const memo = new Map<number, number>();
    const renderCount = (groupIdx: number): number => {
      const hit = memo.get(groupIdx);
      if (hit !== undefined) return hit;
      let total = 0;
      for (const ch of groups[groupIdx]!.children) {
        total += ch.kind === 0 ? 1 : (ownerParts.has(ch.index) ? 1 : 0) + renderCount(ch.groupIndex);
      }
      memo.set(groupIdx, total);
      return total;
    };

    const renderCounts: number[] = [];
    const maxDraw: number[] = [];
    const minDraw: number[] = [];
    for (let gi = 0; gi < groups.length; gi++) {
      renderCounts.push(renderCount(gi));
      const orders = groups[gi]!.children.map((ch) => {
        const val = ch.kind === 0
          ? doc.artMeshes[ch.index]!.keyforms[0]!.drawOrder
          : doc.parts[ch.index]!.drawOrderKeyforms[0]!;
        return Math.trunc(0.001 + Math.fround(val));
      });
      maxDraw.push(orders.length > 0 ? Math.max(...orders) : -INT32_MAX);
      minDraw.push(orders.length > 0 ? Math.min(...orders) : INT32_MAX);
    }
    sink.putInts('RENDER_ORDER_GROUP_RENDER_COUNT', renderCounts);
    sink.putInts('RENDER_ORDER_GROUP_MAX_DRAW_ORDER', maxDraw);
    sink.putInts('RENDER_ORDER_GROUP_MIN_DRAW_ORDER', minDraw);
  }

  // v6 官方 Core 即使无离屏组仍要求 152/160 按 partCount 填充 -1，防止读取越界。
  if (doc.parts.length > 0) {
    const offByPart = new Array<number>(doc.parts.length).fill(-1);
    doc.offscreens.forEach((o, i) => {
      if (o.ownerPartIndex >= 0 && o.ownerPartIndex < offByPart.length) offByPart[o.ownerPartIndex] = i;
    });
    sink.putInts('OFFSCREEN_BY_PART', offByPart);
    sink.putInts('OFFSCREEN_BY_PART_ALIAS', offByPart);
  }

  if (doc.offscreens.length > 0) {
    sink.putInts('OFFSCREEN_OWNER_PART', doc.offscreens.map((o) => o.ownerPartIndex));
    const flags = new Uint8Array(doc.offscreens.length);
    for (let i = 0; i < doc.offscreens.length; i++) flags[i] = doc.offscreens[i]!.constantFlags & 0xff;
    sink.putBytes('OFFSCREEN_CONSTANT_FLAGS', flags);
    sink.putInts('OFFSCREEN_BLEND_MODE', doc.offscreens.map((o) => o.blendMode));
    sink.putInts('OFFSCREEN_MASK_COUNT', doc.offscreens.map((o) => o.maskCount));
    sink.putInts('OFFSCREEN_MASK_BASE', prefixSum(doc.offscreens.map((o) => o.maskCount)));
    if (doc.offscreens.every((o) => o.keyforms.length > 0)) {
      const opacities: number[] = [];
      for (const o of doc.offscreens) for (const kf of o.keyforms) opacities.push(kf.opacity);
      sink.putFloats('OFFSCREEN_OPACITY', opacities);
      const identity = Array.from({ length: opacities.length }, (_, i) => i);
      sink.putInts('OFFSCREEN_KEYFORM_MULTIPLY_ROW', identity);
      sink.putInts('OFFSCREEN_KEYFORM_SCREEN_ROW', identity);
    }
  }
  return sink.toMap();
}

export function keyformGridSections(ctx: LoweringContext): Map<number, Uint8Array> {
  const { doc } = ctx;
  const sink = new SectionSink(doc.version);
  const paramCount = doc.parameters.length;

  const pbIndex = new Map<string, number>();
  const pbOrder: number[][] = [];
  const pbCount = new Array<number>(paramCount).fill(0);
  for (let p = 0; p < paramCount; p++) {
    const map = ctx.keySetsByParameter[p]!;
    pbCount[p] = map.size;
    for (const [sig, keys] of map) {
      pbIndex.set(`${p}|${sig}`, pbOrder.length);
      pbOrder.push(keys);
    }
  }

  const keyOffset: number[] = [];
  const keyCount: number[] = [];
  const keyPositions: number[] = [];
  for (const keys of pbOrder) {
    keyOffset.push(keyPositions.length);
    keyCount.push(keys.length);
    for (const k of keys) keyPositions.push(k);
  }

  const kbStart: number[] = [];
  const kbCount: number[] = [];
  const kbSlot: number[] = [];
  for (let bi = 0; bi < ctx.bindingCount; bi++) {
    const axes = ctx.bindingAxes[bi]!;
    kbStart.push(kbSlot.length);
    kbCount.push(axes.length);
    for (const axis of axes) {
      kbSlot.push(pbIndex.get(`${axis.parameterIndex}|${float32ArrayKey(axis.keyPositions)}`)!);
    }
  }

  sink.putInts('PARAMETER_BINDING_COUNT', pbCount);
  const pbStart = new Array<number>(paramCount).fill(0);
  let pbCursor = 0;
  for (let p = 0; p < paramCount; p++) {
    if (pbCount[p]! > 0) {
      pbStart[p] = pbCursor;
      pbCursor += pbCount[p]!;
    } else if (doc.parameters[p]!.type === ParameterType.BLEND_SHAPE) {
      pbStart[p] = 0;
    } else {
      pbStart[p] = -1;
    }
  }
  sink.putInts('PARAM_BINDING_START', pbStart);
  sink.putInts('BINDING_KEY_OFFSET', keyOffset);
  sink.putInts('BINDING_KEY_COUNT', keyCount);

  for (const bk of ctx.blendLayout.bindingKeys) {
    for (let i = 0; i < bk.length; i++) keyPositions.push(bk[i]!);
  }
  const unionBase = keyPositions.length;
  const unionCounts: number[] = [];
  if (ctx.writesUnionRegion) {
    for (const keys of ctx.unionKeysByParameter) {
      unionCounts.push(keys.length);
      for (const k of keys) keyPositions.push(k);
    }
  }
  sink.putFloats('KEY_POSITIONS', keyPositions);
  if (ctx.version >= MocVersion.V42 && unionCounts.length > 0) {
    sink.putInts('PARAM_KEY_START', prefixSum(unionCounts, unionBase));
    sink.putInts('PARAM_KEY_COUNT', unionCounts);
  }
  sink.putInts('KEYFORM_BINDING_SLOT', kbSlot);
  sink.putInts('KEYFORM_BINDING_START', kbStart);
  sink.putInts('KEYFORM_BINDING_COUNT', kbCount);
  return sink.toMap();
}

export function blendShapeSections(ctx: LoweringContext): Map<number, Uint8Array> {
  const { doc, blendLayout: layout } = ctx;
  const sink = new SectionSink(doc.version);
  if (doc.parameters.length > 0) {
    sink.putInts('BLENDSHAPE_PARAMETER_BEGIN', layout.parameterBegin);
    sink.putInts('BLENDSHAPE_PARAMETER_COUNT', layout.parameterBindingCount);
  }
  if (!ctx.hasBlendShapes) return sink.toMap();

  const bKeyOffset: number[] = [];
  let keyCursor = ctx.mainGridKeyTotal;
  for (const bk of layout.bindingKeys) {
    bKeyOffset.push(keyCursor);
    keyCursor += bk.length;
  }
  sink.putInts('BLENDSHAPE_BINDING_KEY_OFFSET', bKeyOffset);
  sink.putInts('BLENDSHAPE_BINDING_KEY_COUNT', layout.bindingKeys.map((b) => b.length));
  sink.putInts('BLENDSHAPE_BINDING_NEUTRAL', layout.bindingNeutral);
  sink.putInts('BLENDSHAPE_RECORD_BINDING', layout.bindingIndexOfRecord);

  const kindCursor = new Map<MocBlendShapeTarget, number>([
    ['WARP', ctx.warps.reduce((s, w) => s + w.keyforms.length, 0)],
    ['ART_MESH', doc.artMeshes.reduce((s, m) => s + m.keyforms.length, 0)],
    ['ROTATION', ctx.rotations.reduce((s, r) => s + r.keyforms.length, 0)],
    ['PART', doc.parts.reduce((s, p) => s + p.drawOrderKeyforms.length, 0)],
  ]);
  const recordBases: number[] = [];
  for (const r of layout.recordsInFileOrder) {
    const cur = kindCursor.get(r.target)!;
    recordBases.push(cur);
    kindCursor.set(r.target, cur + r.keyPositions.length);
  }
  sink.putInts('BLENDSHAPE_RECORD_BASE', recordBases);
  sink.putInts('BLENDSHAPE_RECORD_KEY_COUNT', layout.recordsInFileOrder.map((r) => r.keyPositions.length));

  const substarts: number[] = [];
  const cornerCounts: number[] = [];
  const subIndices: number[] = [];
  let cornerCursor = 0;
  for (const r of layout.recordsInFileOrder) {
    substarts.push(cornerCursor);
    cornerCounts.push(r.limits.length);
    cornerCursor += r.limits.length;
    for (const limit of r.limits) subIndices.push(layout.poolIndexOf(limit));
  }
  sink.putInts('BLENDSHAPE_RECORD_SUBSTART', substarts);
  sink.putInts('BLENDSHAPE_RECORD_CORNER_COUNT', cornerCounts);
  if (layout.pool.length > 0) {
    const subKeyOffset: number[] = [];
    const subKeyCount: number[] = [];
    const subKeys: number[] = [];
    const subWeights: number[] = [];
    for (const entry of layout.pool) {
      subKeyOffset.push(subKeys.length);
      subKeyCount.push(entry.keyPositions.length);
      for (let i = 0; i < entry.keyPositions.length; i++) subKeys.push(entry.keyPositions[i]!);
      for (let i = 0; i < entry.weights.length; i++) subWeights.push(entry.weights[i]!);
    }
    sink.putInts('BLENDSHAPE_SUB_INDEX', subIndices);
    sink.putInts('BLENDSHAPE_SUB_PARAMETER', layout.pool.map((e) => e.parameterIndex));
    sink.putInts('BLENDSHAPE_SUB_KEY_OFFSET', subKeyOffset);
    sink.putInts('BLENDSHAPE_SUB_KEY_COUNT', subKeyCount);
    sink.putFloats('BLENDSHAPE_SUB_KEYS', subKeys);
    sink.putFloats('BLENDSHAPE_SUB_WEIGHT_VALUES', subWeights);
  }

  const putTrio = (
    records: MocBlendShape[],
    recordOffset: number,
    localOf: (targetIdx: number) => number,
    objName: 'BLENDSHAPE_WARP_OBJECT' | 'BLENDSHAPE_MESH_OBJECT' | 'BLENDSHAPE_PART_OBJECT' | 'BLENDSHAPE_ROTATION_OBJECT',
    startName: 'BLENDSHAPE_WARP_RECORD_START' | 'BLENDSHAPE_MESH_RECORD_START' | 'BLENDSHAPE_PART_RECORD_START' | 'BLENDSHAPE_ROTATION_RECORD_START',
    countName: 'BLENDSHAPE_WARP_RECORD_COUNT' | 'BLENDSHAPE_MESH_RECORD_COUNT' | 'BLENDSHAPE_PART_RECORD_COUNT' | 'BLENDSHAPE_ROTATION_RECORD_COUNT',
  ) => {
    if (records.length === 0) return;
    const objIdx: number[] = [];
    const starts: number[] = [];
    const counts: number[] = [];
    for (let i = 0; i < records.length; i++) {
      const local = localOf(records[i]!.targetIndex);
      if (objIdx.length === 0 || objIdx[objIdx.length - 1] !== local) {
        objIdx.push(local);
        starts.push(recordOffset + i);
        counts.push(1);
      } else {
        counts[counts.length - 1] = counts[counts.length - 1]! + 1;
      }
    }
    sink.putInts(objName, objIdx);
    sink.putInts(startName, starts);
    sink.putInts(countName, counts);
  };

  const meshOff = layout.warpRecords.length;
  const partOff = meshOff + layout.meshRecords.length;
  const rotOff = partOff + layout.partRecords.length;
  putTrio(layout.warpRecords, 0, (i) => layout.warpLocalByDeformer.get(i) ?? i, 'BLENDSHAPE_WARP_OBJECT', 'BLENDSHAPE_WARP_RECORD_START', 'BLENDSHAPE_WARP_RECORD_COUNT');
  putTrio(layout.meshRecords, meshOff, (i) => i, 'BLENDSHAPE_MESH_OBJECT', 'BLENDSHAPE_MESH_RECORD_START', 'BLENDSHAPE_MESH_RECORD_COUNT');
  putTrio(layout.partRecords, partOff, (i) => i, 'BLENDSHAPE_PART_OBJECT', 'BLENDSHAPE_PART_RECORD_START', 'BLENDSHAPE_PART_RECORD_COUNT');
  putTrio(layout.rotationRecords, rotOff, (i) => layout.rotationLocalByDeformer.get(i) ?? i, 'BLENDSHAPE_ROTATION_OBJECT', 'BLENDSHAPE_ROTATION_RECORD_START', 'BLENDSHAPE_ROTATION_RECORD_COUNT');
  return sink.toMap();
}

export function runtimeSlotSections(doc: MocDocument): Map<number, Uint8Array> {
  const sink = new SectionSink(doc.version);
  sink.putZeros('PART_RUNTIME_SLOT', doc.parts.length * 8);
  sink.putZeros('DEFORMER_RUNTIME_SLOT', doc.deformers.length * 8);
  sink.putZeros('ARTMESH_RUNTIME_SLOT', doc.artMeshes.length * 8);
  sink.putZeros('ARTMESH_RUNTIME_SLOT_A', doc.artMeshes.length * 8);
  sink.putZeros('ARTMESH_RUNTIME_SLOT_B', doc.artMeshes.length * 8);
  sink.putZeros('ARTMESH_RUNTIME_SLOT_C', doc.artMeshes.length * 8);
  sink.putZeros('PARAM_RUNTIME_SLOT', doc.parameters.length * 8);
  sink.putZeros('PARAM_RUNTIME_SLOT_A', doc.parameters.length * 8);
  sink.putZeros('GLUE_RUNTIME_SLOT', doc.glues.length * 8);
  sink.putZeros('OFFSCREEN_RUNTIME_SLOT', doc.offscreens.length * 8);
  return sink.toMap();
}

export function derivedIndexSections(ctx: LoweringContext): Map<number, Uint8Array> {
  const { doc } = ctx;
  const sink = new SectionSink(doc.version);
  sink.putInts('PART_KEYFORM_COUNT', doc.parts.map((p) => p.drawOrderKeyforms.length));
  sink.putInts('WARP_KEYFORM_COUNT', ctx.warps.map((w) => w.keyforms.length));
  sink.putInts('ROTATION_KEYFORM_COUNT', ctx.rotations.map((r) => r.keyforms.length));
  sink.putInts('ARTMESH_UV_START', prefixSum(doc.artMeshes.map((m) => m.vertexUvs.length)));
  sink.putInts('ARTMESH_INDEX_START', prefixSum(doc.artMeshes.map((m) => m.triangleIndices.length)));
  const offMaskTotal = doc.offscreens.reduce((s, o) => s + o.maskIndices.length, 0);
  sink.putInts('ARTMESH_MASK_START', prefixSum(doc.artMeshes.map((m) => m.maskDrawableIndices.length), offMaskTotal));
  sink.putInts('RENDER_ORDER_CHILD_START', prefixSum(doc.renderOrderGroups.map((g) => g.children.length)));
  sink.putInts('PARAM_SNAP_TYPE', doc.parameters.map(() => SNAP_TYPE));
  sink.putIds('GLUE_ID', doc.glues.map((g) => g.id));
  return sink.toMap();
}

export function countInfoSection(ctx: LoweringContext): Uint8Array {
  const { doc, warps, rotations } = ctx;
  const blendLayout = ctx.hasBlendShapes ? ctx.blendLayout : null;
  const deltaRows = (recs: MocBlendShape[] | null) => (recs ? recs.reduce((s, r) => s + r.keyPositions.length, 0) : 0);

  let posFloats = 0;
  for (const w of warps) for (const k of w.keyforms) posFloats += alignUp(k.controlPoints.length, POS_VALUE_FLOAT_ALIGN);
  for (const m of doc.artMeshes) for (const k of m.keyforms) posFloats += alignUp(k.vertexPositions.length, POS_VALUE_FLOAT_ALIGN);
  if (blendLayout) {
    for (const r of blendLayout.warpRecords) {
      for (const k of r.keyforms as MocBlendShapeKeyform[]) {
        if (k.kind === 'warp') posFloats += alignUp(k.form.controlPoints.length, POS_VALUE_FLOAT_ALIGN);
      }
    }
    for (const r of blendLayout.meshRecords) {
      for (const k of r.keyforms as MocBlendShapeKeyform[]) {
        if (k.kind === 'mesh') posFloats += alignUp(k.form.vertexPositions.length, POS_VALUE_FLOAT_ALIGN);
      }
    }
  }

  // v5 起 CountInfo 扩展为 64 words（256B），v1..v4 为 32 words（128B）。
  const fieldCount = doc.version >= MocVersion.V50 ? 64 : 32;
  const ci = new Uint32Array(fieldCount);
  ci[0] = doc.parts.length;
  ci[1] = doc.deformers.length;
  ci[2] = warps.length;
  ci[3] = rotations.length;
  ci[4] = doc.artMeshes.length;
  ci[5] = doc.parameters.length;
  ci[6] = doc.parts.reduce((s, p) => s + p.drawOrderKeyforms.length, 0) + deltaRows(blendLayout?.partRecords ?? null);
  ci[7] = warps.reduce((s, w) => s + w.keyforms.length, 0) + deltaRows(blendLayout?.warpRecords ?? null);
  ci[8] = rotations.reduce((s, r) => s + r.keyforms.length, 0) + deltaRows(blendLayout?.rotationRecords ?? null);
  ci[9] = doc.artMeshes.reduce((s, m) => s + m.keyforms.length, 0) + deltaRows(blendLayout?.meshRecords ?? null);
  ci[10] = posFloats;
  let bindingSlots = 0;
  for (const b of doc.keyformBindings.values()) bindingSlots += b.axes.length;
  ci[11] = bindingSlots;
  ci[12] = ctx.bindingCount;
  ci[13] = ctx.totalParamBindings;
  let keyTotal = ctx.mainGridKeyTotal + ctx.blendLayout.bindingKeys.reduce((s, b) => s + b.length, 0);
  if (ctx.writesUnionRegion) keyTotal += ctx.unionKeysByParameter.reduce((s, u) => s + u.length, 0);
  ci[14] = keyTotal;
  ci[15] = doc.artMeshes.reduce((s, m) => s + m.vertexUvs.length, 0);
  ci[16] = doc.artMeshes.reduce((s, m) => s + m.triangleIndices.length, 0);
  ci[17] = doc.artMeshes.reduce((s, m) => s + m.maskDrawableIndices.length, 0)
    + doc.offscreens.reduce((s, o) => s + o.maskCount, 0);
  ci[18] = doc.renderOrderGroups.length;
  ci[19] = doc.renderOrderGroups.reduce((s, g) => s + g.children.length, 0);
  ci[20] = doc.glues.length;
  ci[21] = 2 * doc.glues.reduce((s, g) => s + g.pairs.length, 0);
  ci[22] = doc.glues.reduce((s, g) => s + g.intensityKeyforms.length, 0);

  const offKfTotal = doc.offscreens.reduce((s, o) => s + o.keyforms.length, 0);
  const colorRows = blendLayout && !ctx.hasColorDeltaRows
    ? warps.reduce((s, w) => s + w.keyforms.length, 0)
      + rotations.reduce((s, r) => s + r.keyforms.length, 0)
      + doc.artMeshes.reduce((s, m) => s + m.keyforms.length, 0)
      + offKfTotal
    : ci[7]! + ci[8]! + ci[9]! + offKfTotal;
  if (doc.version >= MocVersion.V42) {
    ci[23] = colorRows;
    ci[24] = colorRows;
  }
  const put = (idx: number, val: number) => {
    if (idx < fieldCount) ci[idx] = val;
  };
  if (blendLayout) {
    put(25, blendLayout.bindingKeys.length);
    put(26, blendLayout.recordsInFileOrder.length);
    put(27, new Set(blendLayout.warpRecords.map((r) => r.targetIndex)).size);
    put(28, new Set(blendLayout.meshRecords.map((r) => r.targetIndex)).size);
    put(29, blendLayout.recordsInFileOrder.reduce((s, r) => s + r.limits.length, 0));
    put(30, blendLayout.pool.length);
    put(31, blendLayout.pool.reduce((s, l) => s + l.keyPositions.length, 0));
    put(32, new Set(blendLayout.partRecords.map((r) => r.targetIndex)).size);
    put(33, new Set(blendLayout.rotationRecords.map((r) => r.targetIndex)).size);
  }
  put(35, doc.offscreens.length);
  put(36, offKfTotal);

  const writer = new LittleEndianWriter(fieldCount * 4);
  writer.writeU32s(ci);
  return writer.toUint8Array();
}

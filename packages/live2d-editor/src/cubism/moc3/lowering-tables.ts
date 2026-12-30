/**
 * 将 MocDocument 语义模型降级为 `.moc3` 各槽位字节数组（严格单所有权 merge）。
 *
 * 与 vendor/psd2live/umamo/src/main/kotlin/org/umamo/format/moc3/encode/ 下全部 producer 对齐：
 * structural、valueTables、color、auxiliary、keyformGrid、blendShapes、runtimeSlots、
 * derivedIndexes 与 countInfo 各自拥有互不重叠的槽位集合，任何重复认领立即抛错。
 */

import {
  LittleEndianWriter,
  POS_VALUE_FLOAT_ALIGN,
  SectionSink,
  alignUp,
} from './binary';
import { float32ArrayKey, float32Key } from './keyform-bundle';
import {
  auxiliarySections,
  blendShapeSections,
  countInfoSection,
  derivedIndexSections,
  keyformGridSections,
  runtimeSlotSections,
} from './lowering-tables-extra';
import { sectionByIndex, sectionIndex } from './sections';
import {
  MocVersion,
  ParameterType,
  type MocBlendShape,
  type MocBlendShapeLimit,
  type MocDocument,
  type MocRgb,
  type MocRotationDeformer,
  type MocWarpDeformer,
} from './types';

export interface BlendShapeLayout {
  warpRecords: MocBlendShape[];
  meshRecords: MocBlendShape[];
  partRecords: MocBlendShape[];
  rotationRecords: MocBlendShape[];
  recordsInFileOrder: MocBlendShape[];
  warpLocalByDeformer: Map<number, number>;
  rotationLocalByDeformer: Map<number, number>;
  bindingKeys: Float32Array[];
  bindingNeutral: number[];
  bindingOwnerParameter: number[];
  parameterBegin: number[];
  parameterBindingCount: number[];
  bindingIndexOfRecord: number[];
  pool: MocBlendShapeLimit[];
  poolIndexOf: (limit: MocBlendShapeLimit) => number;
}

export interface LoweringContext {
  doc: MocDocument;
  version: MocVersion;
  warps: MocWarpDeformer[];
  rotations: MocRotationDeformer[];
  blendLayout: BlendShapeLayout;
  hasBlendShapes: boolean;
  hasColorDeltaRows: boolean;
  bindingCount: number;
  bindingAxes: { parameterIndex: number; keyPositions: number[] }[][];
  keySetsByParameter: Map<string, number[]>[];
  totalParamBindings: number;
  mainGridKeyTotal: number;
  unionKeysByParameter: number[][];
  writesUnionRegion: boolean;
}

function hasColorDeltaRows(doc: MocDocument): boolean {
  return doc.blendShapes.some((b) =>
    b.keyforms.some((kf) => {
      if (kf.kind === 'warp' || kf.kind === 'mesh' || kf.kind === 'rotation') {
        return kf.form.multiplyColor !== null;
      }
      return false;
    }),
  );
}

function buildBlendShapeLayout(doc: MocDocument): BlendShapeLayout {
  const warpLocalByDeformer = new Map<number, number>();
  const rotationLocalByDeformer = new Map<number, number>();
  let nextWarp = 0;
  let nextRot = 0;
  for (let i = 0; i < doc.deformers.length; i++) {
    if (doc.deformers[i]!.kind === 'warp') warpLocalByDeformer.set(i, nextWarp++);
    else rotationLocalByDeformer.set(i, nextRot++);
  }

  const byLocal = (list: MocBlendShape[], map: Map<number, number>) =>
    list.slice().sort((a, b) => (map.get(a.targetIndex) ?? Number.MAX_SAFE_INTEGER) - (map.get(b.targetIndex) ?? Number.MAX_SAFE_INTEGER));

  const warpRecords = byLocal(doc.blendShapes.filter((b) => b.target === 'WARP'), warpLocalByDeformer);
  const meshRecords = doc.blendShapes.filter((b) => b.target === 'ART_MESH').sort((a, b) => a.targetIndex - b.targetIndex);
  const partRecords = doc.blendShapes.filter((b) => b.target === 'PART').sort((a, b) => a.targetIndex - b.targetIndex);
  const rotationRecords = byLocal(doc.blendShapes.filter((b) => b.target === 'ROTATION'), rotationLocalByDeformer);
  const recordsInFileOrder = [...warpRecords, ...meshRecords, ...partRecords, ...rotationRecords];

  // 去重 BlendShape 绑定：按 parameterIndex 升序排列，参数内保留首次出现顺序（稳定排序）。
  const bindingMap = new Map<string, { parameterIndex: number; keys: Float32Array; neutralKeyIndex: number }>();
  const recordSig = (r: MocBlendShape) => `${r.parameterIndex}|${r.neutralKeyIndex}|${float32ArrayKey(r.keyPositions)}`;
  for (const r of recordsInFileOrder) {
    const sig = recordSig(r);
    if (!bindingMap.has(sig)) {
      bindingMap.set(sig, {
        parameterIndex: r.parameterIndex,
        keys: r.keyPositions,
        neutralKeyIndex: r.neutralKeyIndex,
      });
    }
  }
  const orderedBindings = Array.from(bindingMap.entries())
    .map(([sig, val], ord) => ({ sig, val, ord }))
    .sort((a, b) => (a.val.parameterIndex !== b.val.parameterIndex ? a.val.parameterIndex - b.val.parameterIndex : a.ord - b.ord));

  const bindingKeys = orderedBindings.map((b) => b.val.keys);
  const bindingNeutral = orderedBindings.map((b) => b.val.neutralKeyIndex);
  const bindingOwnerParameter = orderedBindings.map((b) => b.val.parameterIndex);
  const bindingIdxBySig = new Map<string, number>();
  orderedBindings.forEach((b, i) => bindingIdxBySig.set(b.sig, i));
  const bindingIndexOfRecord = recordsInFileOrder.map((r) => bindingIdxBySig.get(recordSig(r))!);

  const parameterBegin = new Array<number>(doc.parameters.length).fill(0);
  const parameterBindingCount = new Array<number>(doc.parameters.length).fill(0);
  let cursor = 0;
  for (let p = 0; p < doc.parameters.length; p++) {
    let count = 0;
    for (let i = 0; i < bindingOwnerParameter.length; i++) {
      if (bindingOwnerParameter[i] === p) count++;
    }
    parameterBindingCount[p] = count;
    // 无绑定占位规则：BLEND_SHAPE 参数写 -1，NORMAL 参数写 0（官方语料实锤）。
    if (count > 0) {
      parameterBegin[p] = cursor;
      cursor += count;
    } else if (doc.parameters[p]!.type === ParameterType.BLEND_SHAPE) {
      parameterBegin[p] = -1;
    } else {
      parameterBegin[p] = 0;
    }
  }

  const limitSig = (l: MocBlendShapeLimit) =>
    `${l.parameterIndex}|${float32ArrayKey(l.keyPositions)}|${float32ArrayKey(l.weights)}`;
  const distinctLimits = new Map<string, { limit: MocBlendShapeLimit; ord: number }>();
  let ordCounter = 0;
  for (const r of recordsInFileOrder) {
    for (const l of r.limits) {
      const sig = limitSig(l);
      if (!distinctLimits.has(sig)) distinctLimits.set(sig, { limit: l, ord: ordCounter++ });
    }
  }
  const orderedPool = Array.from(distinctLimits.entries())
    .sort((a, b) => (a[1].limit.parameterIndex !== b[1].limit.parameterIndex ? a[1].limit.parameterIndex - b[1].limit.parameterIndex : a[1].ord - b[1].ord));
  const pool = orderedPool.map((e) => e[1].limit);
  const poolIdxBySig = new Map<string, number>();
  orderedPool.forEach((e, i) => poolIdxBySig.set(e[0], i));

  return {
    warpRecords,
    meshRecords,
    partRecords,
    rotationRecords,
    recordsInFileOrder,
    warpLocalByDeformer,
    rotationLocalByDeformer,
    bindingKeys,
    bindingNeutral,
    bindingOwnerParameter,
    parameterBegin,
    parameterBindingCount,
    bindingIndexOfRecord,
    pool,
    poolIndexOf: (limit) => poolIdxBySig.get(limitSig(limit))!,
  };
}

function buildContext(doc: MocDocument): LoweringContext {
  const warps: MocWarpDeformer[] = [];
  const rotations: MocRotationDeformer[] = [];
  for (const d of doc.deformers) {
    if (d.kind === 'warp') warps.push(d);
    else rotations.push(d);
  }
  const blendLayout = buildBlendShapeLayout(doc);
  const hasBlendShapes = doc.blendShapes.length > 0;
  const colorDeltas = hasColorDeltaRows(doc);

  let maxBindingIdx = -1;
  for (const idx of doc.keyformBindings.keys()) {
    if (idx > maxBindingIdx) maxBindingIdx = idx;
  }
  const bindingCount = maxBindingIdx + 1;
  const bindingAxes: { parameterIndex: number; keyPositions: number[] }[][] = [];
  for (let i = 0; i < bindingCount; i++) {
    const b = doc.keyformBindings.get(i);
    bindingAxes.push(
      b
        ? b.axes.map((a) => ({
            parameterIndex: a.parameterIndex,
            keyPositions: Array.from(a.keyPositions, float32Key),
          }))
        : [],
    );
  }

  const keySetsByParameter = Array.from({ length: doc.parameters.length }, () => new Map<string, number[]>());
  for (const axes of bindingAxes) {
    for (const axis of axes) {
      const map = keySetsByParameter[axis.parameterIndex];
      if (!map) continue;
      const sig = float32ArrayKey(axis.keyPositions);
      if (!map.has(sig)) map.set(sig, axis.keyPositions);
    }
  }
  let totalParamBindings = 0;
  let mainGridKeyTotal = 0;
  for (const map of keySetsByParameter) {
    totalParamBindings += map.size;
    for (const keys of map.values()) mainGridKeyTotal += keys.length;
  }

  // 每个参数的排序并集键（合并主网格键与 BlendShape 绑定键）。
  const unionKeysByParameter = doc.parameters.map((_, pIdx) => {
    const uniq = new Set<number>();
    for (const keys of keySetsByParameter[pIdx]!.values()) {
      for (const k of keys) uniq.add(float32Key(k));
    }
    for (let bi = 0; bi < blendLayout.bindingKeys.length; bi++) {
      if (blendLayout.bindingOwnerParameter[bi] === pIdx) {
        const bk = blendLayout.bindingKeys[bi]!;
        for (let ki = 0; ki < bk.length; ki++) uniq.add(float32Key(bk[ki]!));
      }
    }
    return Array.from(uniq).sort((a, b) => a - b);
  });

  const writesUnionRegion = hasBlendShapes || doc.keyPositionsHasParameterUnion || doc.version >= MocVersion.V42;
  return {
    doc,
    version: doc.version,
    warps,
    rotations,
    blendLayout,
    hasBlendShapes,
    hasColorDeltaRows: colorDeltas,
    bindingCount,
    bindingAxes,
    keySetsByParameter,
    totalParamBindings,
    mainGridKeyTotal,
    unionKeysByParameter,
    writesUnionRegion,
  };
}

function structuralSections(ctx: LoweringContext): Map<number, Uint8Array> {
  const { doc } = ctx;
  const sink = new SectionSink(doc.version);
  if (doc.canvas) {
    sink.putFloats('CANVAS', [
      doc.canvas.pixelsPerUnit,
      doc.canvas.originX,
      doc.canvas.originY,
      doc.canvas.width,
      doc.canvas.height,
      0,
    ]);
  }

  // Parameters
  sink.putIds('PARAM_ID', doc.parameters.map((p) => p.id));
  sink.putFloats('PARAM_MAX', doc.parameters.map((p) => p.maximumValue));
  sink.putFloats('PARAM_MIN', doc.parameters.map((p) => p.minimumValue));
  sink.putFloats('PARAM_DEFAULT', doc.parameters.map((p) => p.defaultValue));
  sink.putInts('PARAM_REPEAT', doc.parameters.map((p) => (p.repeats ? 1 : 0)));
  if (doc.parameters.some((p) => p.type !== null)) {
    sink.putInts('PARAM_TYPE', doc.parameters.map((p) => p.type ?? ParameterType.NORMAL));
  }

  // Parts（s7 承载可见性，s8 在全部语料中恒为 1）
  sink.putIds('PART_ID', doc.parts.map((p) => p.id));
  sink.putInts('PART_VISIBLE_ARTMESHES', doc.parts.map((p) => (p.isVisible ? 1 : 0)));
  sink.putInts('PART_VISIBLE_DEFORMERS', doc.parts.map(() => 1));
  sink.putInts('PART_PARENT', doc.parts.map((p) => p.parentPartIndex));
  sink.putInts('PART_KEYFORM_BINDING', doc.parts.map((p) => p.keyformBindingIndex));

  // ArtMeshes
  sink.putIds('ARTMESH_ID', doc.artMeshes.map((m) => m.id));
  sink.putInts('ARTMESH_TEXTURE', doc.artMeshes.map((m) => m.textureIndex));
  const flags = new Uint8Array(doc.artMeshes.length);
  for (let i = 0; i < doc.artMeshes.length; i++) flags[i] = doc.artMeshes[i]!.constantFlags & 0xff;
  sink.putBytes('ARTMESH_CONSTANT_FLAGS', flags);
  sink.putInts('ARTMESH_EXTENDED_BLEND', doc.artMeshes.map((m) => m.extendedBlend));
  sink.putInts('ARTMESH_IS_VISIBLE', doc.artMeshes.map((m) => (m.isVisible ? 1 : 0)));
  sink.putInts('ARTMESH_IS_ENABLED', doc.artMeshes.map((m) => (m.isEnabled ? 1 : 0)));
  sink.putInts('ARTMESH_VERTEX_COUNT', doc.artMeshes.map((m) => m.vertexUvs.length / 2));
  sink.putInts('ARTMESH_INDEX_COUNT', doc.artMeshes.map((m) => m.triangleIndices.length));
  sink.putInts('ARTMESH_MASK_COUNT', doc.artMeshes.map((m) => m.maskDrawableIndices.length));
  sink.putInts('ARTMESH_PARENT_PART', doc.artMeshes.map((m) => m.parentPartIndex));
  sink.putInts('ARTMESH_PARENT_DEFORMER', doc.artMeshes.map((m) => m.parentDeformerIndex));
  sink.putInts('ARTMESH_KEYFORM_BINDING', doc.artMeshes.map((m) => m.keyformBindingIndex));
  sink.putInts(
    'ARTMESH_KEYFORM_COUNT',
    doc.artMeshes.map((m) => {
      const b = doc.keyformBindings.get(m.keyformBindingIndex);
      if (!b) return 1;
      let count = 1;
      for (const a of b.axes) count *= a.keyPositions.length;
      return count;
    }),
  );
  sink.putFloatConcat('ARTMESH_UV_DATA', doc.artMeshes, (m) => m.vertexUvs);
  sink.putShortConcat('ARTMESH_INDEX_DATA', doc.artMeshes, (m) => m.triangleIndices);

  // section 80：v6 Offscreen 遮罩在前缀，其后紧跟 ArtMesh 遮罩
  const maskValues: number[] = [];
  for (const o of doc.offscreens) {
    for (let i = 0; i < o.maskIndices.length; i++) maskValues.push(o.maskIndices[i]!);
  }
  for (const m of doc.artMeshes) {
    for (let i = 0; i < m.maskDrawableIndices.length; i++) maskValues.push(m.maskDrawableIndices[i]!);
  }
  sink.putInts('MASK_INDEX_DATA', maskValues);

  // Deformers 公共表与分型表
  sink.putIds('DEFORMER_ID', doc.deformers.map((d) => d.id));
  sink.putInts('DEFORMER_KEYFORM_BINDING', doc.deformers.map((d) => d.keyformBindingIndex));
  sink.putInts('DEFORMER_IS_VISIBLE', doc.deformers.map((d) => (d.isVisible ? 1 : 0)));
  sink.putInts('DEFORMER_IS_ENABLED', doc.deformers.map((d) => (d.isEnabled ? 1 : 0)));
  sink.putInts('DEFORMER_PARENT_PART', doc.deformers.map((d) => d.parentPartIndex));
  sink.putInts('DEFORMER_PARENT', doc.deformers.map((d) => d.parentDeformerIndex));
  sink.putInts('DEFORMER_TYPE', doc.deformers.map((d) => (d.kind === 'warp' ? 0 : 1)));
  let nextW = 0;
  let nextR = 0;
  sink.putInts(
    'DEFORMER_LOCAL_INDEX',
    doc.deformers.map((d) => (d.kind === 'warp' ? nextW++ : nextR++)),
  );
  sink.putInts('WARP_CONTROL_POINT_COUNT', ctx.warps.map((w) => (w.rows + 1) * (w.columns + 1)));
  sink.putInts('WARP_ROWS', ctx.warps.map((w) => w.rows));
  sink.putInts('WARP_COLUMNS', ctx.warps.map((w) => w.columns));
  sink.putInts('WARP_MODE', ctx.warps.map((w) => w.mode));
  sink.putInts('WARP_KEYFORM_BINDING', ctx.warps.map((w) => w.keyformBindingIndex));
  sink.putFloats('ROTATION_BASE_ANGLE', ctx.rotations.map((r) => r.baseAngle));
  sink.putInts('ROTATION_KEYFORM_BINDING', ctx.rotations.map((r) => r.keyformBindingIndex));

  // Glue 拓扑
  sink.putInts('GLUE_MESH_A', doc.glues.map((g) => g.meshAIndex));
  sink.putInts('GLUE_MESH_B', doc.glues.map((g) => g.meshBIndex));
  sink.putInts('GLUE_KEYFORM_BINDING', doc.glues.map((g) => g.keyformBindingIndex));
  return sink.toMap();
}

function padPosBlock(writer: LittleEndianWriter, floatCount: number): void {
  const padded = alignUp(floatCount, POS_VALUE_FLOAT_ALIGN);
  if (padded > floatCount) writer.zeroPad((padded - floatCount) * 4);
}

function valueTableSections(ctx: LoweringContext): Map<number, Uint8Array> {
  const { doc, warps, rotations } = ctx;
  const sink = new SectionSink(doc.version);
  const blendLayout = ctx.hasBlendShapes ? ctx.blendLayout : null;

  let totalFloats = 0;
  for (const w of warps) for (const k of w.keyforms) totalFloats += alignUp(k.controlPoints.length, POS_VALUE_FLOAT_ALIGN);
  for (const m of doc.artMeshes) for (const k of m.keyforms) totalFloats += alignUp(k.vertexPositions.length, POS_VALUE_FLOAT_ALIGN);
  if (blendLayout) {
    for (const r of blendLayout.warpRecords) {
      for (const k of r.keyforms) if (k.kind === 'warp') totalFloats += alignUp(k.form.controlPoints.length, POS_VALUE_FLOAT_ALIGN);
    }
    for (const r of blendLayout.meshRecords) {
      for (const k of r.keyforms) if (k.kind === 'mesh') totalFloats += alignUp(k.form.vertexPositions.length, POS_VALUE_FLOAT_ALIGN);
    }
  }

  const posWriter = new LittleEndianWriter(totalFloats * 4);
  const warpPosIdx: number[] = [];
  const warpKfBase: number[] = [];
  const warpOpacity: number[] = [];
  for (const w of warps) {
    warpKfBase.push(warpPosIdx.length);
    for (const k of w.keyforms) {
      warpPosIdx.push(posWriter.position / 4);
      posWriter.writeFloats(k.controlPoints);
      padPosBlock(posWriter, k.controlPoints.length);
      warpOpacity.push(k.opacity);
    }
  }

  const meshPosIdx: number[] = [];
  const meshKfBase: number[] = [];
  const meshOpacity: number[] = [];
  const meshDrawOrder: number[] = [];
  for (const m of doc.artMeshes) {
    meshKfBase.push(meshPosIdx.length);
    for (const k of m.keyforms) {
      meshPosIdx.push(posWriter.position / 4);
      posWriter.writeFloats(k.vertexPositions);
      padPosBlock(posWriter, k.vertexPositions.length);
      meshOpacity.push(Math.min(1, Math.max(0, k.opacity)));
      meshDrawOrder.push(Math.min(1000, Math.max(0, k.drawOrder)));
    }
  }

  if (blendLayout) {
    for (const r of blendLayout.warpRecords) {
      for (const k of r.keyforms) {
        if (k.kind !== 'warp') continue;
        warpPosIdx.push(posWriter.position / 4);
        posWriter.writeFloats(k.form.controlPoints);
        padPosBlock(posWriter, k.form.controlPoints.length);
        warpOpacity.push(k.form.opacity);
      }
    }
    for (const r of blendLayout.meshRecords) {
      for (const k of r.keyforms) {
        if (k.kind !== 'mesh') continue;
        meshPosIdx.push(posWriter.position / 4);
        posWriter.writeFloats(k.form.vertexPositions);
        padPosBlock(posWriter, k.form.vertexPositions.length);
        meshOpacity.push(k.form.opacity);
        meshDrawOrder.push(k.form.drawOrder);
      }
    }
  }

  sink.putInts('WARP_KEYFORM_BASE', warpKfBase);
  sink.putInts('ARTMESH_KEYFORM_BASE', meshKfBase);

  const rotKfBase: number[] = [];
  const rotAngle: number[] = [];
  const rotOx: number[] = [];
  const rotOy: number[] = [];
  const rotScale: number[] = [];
  const rotRefX: number[] = [];
  const rotRefY: number[] = [];
  const rotOpacity: number[] = [];
  for (const r of rotations) {
    rotKfBase.push(rotAngle.length);
    for (const k of r.keyforms) {
      rotAngle.push(k.angle);
      rotOx.push(k.originX);
      rotOy.push(k.originY);
      rotScale.push(k.scale);
      rotRefX.push(k.reflectX ? 1 : 0);
      rotRefY.push(k.reflectY ? 1 : 0);
      rotOpacity.push(k.opacity);
    }
  }
  sink.putInts('ROTATION_KEYFORM_BASE', rotKfBase);
  if (blendLayout) {
    for (const r of blendLayout.rotationRecords) {
      for (const k of r.keyforms) {
        if (k.kind !== 'rotation') continue;
        rotAngle.push(k.form.angle);
        rotOx.push(k.form.originX);
        rotOy.push(k.form.originY);
        rotScale.push(k.form.scale);
        rotRefX.push(k.form.reflectX ? 1 : 0);
        rotRefY.push(k.form.reflectY ? 1 : 0);
        rotOpacity.push(k.form.opacity);
      }
    }
  }

  sink.putBytes('KEYFORM_POSITION_VALUES', posWriter.toUint8Array());
  sink.putInts('WARP_KEYFORM_INDEX', warpPosIdx);
  sink.putFloats('WARP_OPACITY', warpOpacity);
  sink.putInts('KEYFORM_POSITION_INDEX', meshPosIdx);
  sink.putFloats('ARTMESH_OPACITY', meshOpacity);
  sink.putFloats('ARTMESH_DRAW_ORDER', meshDrawOrder);
  sink.putFloats('ROTATION_ANGLE', rotAngle);
  sink.putFloats('ROTATION_ORIGIN_X', rotOx);
  sink.putFloats('ROTATION_ORIGIN_Y', rotOy);
  sink.putFloats('ROTATION_SCALE', rotScale);
  sink.putInts('ROTATION_REFLECT_X', rotRefX);
  sink.putInts('ROTATION_REFLECT_Y', rotRefY);
  sink.putFloats('ROTATION_OPACITY', rotOpacity);

  const partDrawOrder: number[] = [];
  const partKfBase: number[] = [];
  for (const p of doc.parts) {
    partKfBase.push(partDrawOrder.length);
    for (let i = 0; i < p.drawOrderKeyforms.length; i++) {
      partDrawOrder.push(Math.min(1000, Math.max(0, p.drawOrderKeyforms[i]!)));
    }
  }
  if (blendLayout) {
    for (const r of blendLayout.partRecords) {
      for (const k of r.keyforms) {
        if (k.kind === 'part') partDrawOrder.push(k.drawOrderDelta);
      }
    }
  }
  sink.putInts('PART_KEYFORM_BASE', partKfBase);
  sink.putFloats('PART_DRAW_ORDER', partDrawOrder);
  return sink.toMap();
}

function colorSections(ctx: LoweringContext): Map<number, Uint8Array> {
  const { doc } = ctx;
  const sink = new SectionSink(doc.version);
  const offscreenTyped = doc.offscreens.every((o) => o.keyforms.length > 0);
  if (doc.version < MocVersion.V42 || !offscreenTyped) return sink.toMap();

  const mr: number[] = [];
  const mg: number[] = [];
  const mb: number[] = [];
  const sr: number[] = [];
  const sg: number[] = [];
  const sb: number[] = [];
  const push = (mul: MocRgb | null, scr: MocRgb | null, delta: boolean) => {
    const m = mul ?? (delta ? { r: 0, g: 0, b: 0 } : { r: 1, g: 1, b: 1 });
    const s = scr ?? { r: 0, g: 0, b: 0 };
    mr.push(m.r); mg.push(m.g); mb.push(m.b);
    sr.push(s.r); sg.push(s.g); sb.push(s.b);
  };

  for (const o of doc.offscreens) {
    for (const kf of o.keyforms) push(kf.multiplyColor, kf.screenColor, false);
  }

  const warpRefs: number[] = [];
  const rotRefs: number[] = [];
  const meshRefs: number[] = [];
  const warpBase: number[] = [];
  const rotBase: number[] = [];
  for (const d of doc.deformers) {
    if (d.kind === 'warp') {
      warpBase.push(mr.length);
      for (const kf of d.keyforms) {
        warpRefs.push(mr.length);
        push(kf.multiplyColor, kf.screenColor, false);
      }
    } else {
      rotBase.push(mr.length);
      for (const kf of d.keyforms) {
        rotRefs.push(mr.length);
        push(kf.multiplyColor, kf.screenColor, false);
      }
    }
  }
  const meshBase: number[] = [];
  for (const m of doc.artMeshes) {
    meshBase.push(mr.length);
    for (const kf of m.keyforms) {
      meshRefs.push(mr.length);
      push(kf.multiplyColor, kf.screenColor, false);
    }
  }

  if (ctx.hasBlendShapes && ctx.hasColorDeltaRows) {
    for (const r of ctx.blendLayout.recordsInFileOrder) {
      if (r.target === 'PART') continue;
      for (const kf of r.keyforms) {
        if (kf.kind === 'warp') {
          warpRefs.push(mr.length);
          push(kf.form.multiplyColor, kf.form.screenColor, true);
        } else if (kf.kind === 'mesh') {
          meshRefs.push(mr.length);
          push(kf.form.multiplyColor, kf.form.screenColor, true);
        } else if (kf.kind === 'rotation') {
          rotRefs.push(mr.length);
          push(kf.form.multiplyColor, kf.form.screenColor, true);
        }
      }
    }
  }

  sink.putInts('WARP_FORM_MULTIPLY_ROW', warpRefs);
  sink.putInts('WARP_FORM_SCREEN_ROW', warpRefs);
  sink.putInts('ROTATION_FORM_MULTIPLY_ROW', rotRefs);
  sink.putInts('ROTATION_FORM_SCREEN_ROW', rotRefs);
  sink.putInts('ARTMESH_FORM_MULTIPLY_ROW', meshRefs);
  sink.putInts('ARTMESH_FORM_SCREEN_ROW', meshRefs);
  sink.putInts('WARP_COLOR_BASE', warpBase);
  sink.putInts('ROTATION_COLOR_BASE', rotBase);
  sink.putInts('ARTMESH_COLOR_BASE', meshBase);
  sink.putFloats('COLOR_MULTIPLY_R', mr);
  sink.putFloats('COLOR_MULTIPLY_G', mg);
  sink.putFloats('COLOR_MULTIPLY_B', mb);
  sink.putFloats('COLOR_SCREEN_R', sr);
  sink.putFloats('COLOR_SCREEN_G', sg);
  sink.putFloats('COLOR_SCREEN_B', sb);
  return sink.toMap();
}

/** 将 MocDocument 完整降级为 `槽位号 -> 原始元素区字节` 映射，冲突立即报错。 */
export function lowerMocDocument(doc: MocDocument): Map<number, Uint8Array> {
  const ctx = buildContext(doc);
  const merged = new Map<number, Uint8Array>();
  const owner = new Map<number, string>();

  const merge = (producer: string, produced: Map<number, Uint8Array>) => {
    for (const [idx, bytes] of produced) {
      const prev = owner.get(idx);
      if (prev !== undefined) {
        const name = sectionByIndex(idx, doc.version)?.name ?? 'unmodeled';
        throw new Error(`section ${idx} (${name}) 同时被 ${prev} 与 ${producer} 认领`);
      }
      owner.set(idx, producer);
      merged.set(idx, bytes);
    }
  };

  merge('structural', structuralSections(ctx));
  merge('valueTables', valueTableSections(ctx));
  merge('color', colorSections(ctx));
  merge('auxiliary', auxiliarySections(ctx));
  merge('keyformGrid', keyformGridSections(ctx));
  merge('blendShapes', blendShapeSections(ctx));
  merge('runtimeSlots', runtimeSlotSections(doc));
  merge('derivedIndexes', derivedIndexSections(ctx));
  const ciMap = new Map<number, Uint8Array>();
  ciMap.set(sectionIndex('COUNT_INFO', doc.version), countInfoSection(ctx));
  merge('countInfo', ciMap);
  return merged;
}

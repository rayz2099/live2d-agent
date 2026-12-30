/**
 * Live2dProject -> MocDocument 全量语义降级管线。
 *
 * 严格遵循 Moc3Export.kt 的 intern 顺序（Parts -> Deformers -> ArtMeshes -> Glues）
 * 与坐标空间约定（originY 取反对齐官方 Core Y 朝向，根对象映射至模型单位，Warp/Rotation 子节点原样保留局部坐标）。
 */

import { expandCompositeMasks } from '../../core/evalState';
import type {
  ArtMesh,
  Channel,
  ChannelValue,
  Channels,
  KeyGrid,
  Live2dProject,
  Part,
  RenderGroup,
  Rgb,
} from '../../core/model';
import {
  densifySparseKeyGrid,
  NUMBER_ARRAY_SPARSE_OPS,
  PIVOT_SPARSE_OPS,
} from '../cmo3/sparse-grid';
import {
  CHANNEL_VALUE_INTERPOLATOR,
  Moc3KeyformPool,
  NUMBER_ARRAY_INTERPOLATOR,
  PIVOT_INTERPOLATOR,
  UNIT_INTERPOLATOR,
  buildKeyformBundle,
  type BundleCell,
  type KeyformBundle,
} from './keyform-bundle';
import { lowerBlendShapes } from './lowering-blend';
import {
  Moc3IdAllocator,
  buildIndexPlan,
  convertPointsToMoc,
  downgradeProjectForVersion,
  resolveEligibility,
  resolvePixelsPerUnit,
  rotationAncestorsById,
  rotationScaleFactor,
  spaceOfDeformerParent,
  type Moc3IndexPlan,
  type MocCanvasMapping,
} from './lowering-helpers';
import {
  ConstantFlag,
  exactLegacyBlendFlag,
  legacyBlendFlag,
  packBlendMode,
} from './sections';
import {
  MocVersion,
  ParameterType,
  runtimeTargetToMocVersion,
  type Moc3ExportLoss,
  type Moc3ExportOptions,
  type Moc3LoweredResult,
  type MocArtMesh,
  type MocDeformer,
  type MocDocument,
  type MocGlue,
  type MocKeyformBinding,
  type MocOffscreen,
  type MocParameter,
  type MocPart,
  type MocRenderOrderGroup,
  type MocRgb,
} from './types';

function pickChannels(channels: Channels, allowed: readonly Channel[]): Partial<Record<Channel, KeyGrid<ChannelValue>>> {
  const out: Partial<Record<Channel, KeyGrid<ChannelValue>>> = {};
  for (const ch of allowed) {
    const grid = channels[ch];
    if (grid) out[ch] = grid;
  }
  return out;
}

function scalarOf<T>(cell: BundleCell<T> | undefined, ch: Channel, fallback: number): number {
  const val = cell?.channels[ch];
  return val && val.kind === 'scalar' ? val.value : fallback;
}

function flagOf<T>(cell: BundleCell<T> | undefined, ch: Channel, fallback: boolean): boolean {
  const val = cell?.channels[ch];
  return val && val.kind === 'flag' ? val.value : fallback;
}

function colorOf<T>(
  cell: BundleCell<T> | undefined,
  ch: Channel,
  fallback: Rgb,
  enabled: boolean,
): MocRgb | null {
  if (!enabled) return null;
  const val = cell?.channels[ch];
  const rgb = val && val.kind === 'color' ? val.color : fallback;
  return { r: Math.fround(rgb.red), g: Math.fround(rgb.green), b: Math.fround(rgb.blue) };
}

function renderChannelList(colorsEnabled: boolean): Channel[] {
  return colorsEnabled ? ['OPACITY', 'MULTIPLY_COLOR', 'SCREEN_COLOR'] : ['OPACITY'];
}

function renderStatics(opacity: number, multiply: Rgb, screen: Rgb, colorsEnabled: boolean): Partial<Record<Channel, ChannelValue>> {
  if (!colorsEnabled) return { OPACITY: { kind: 'scalar', value: opacity } };
  return {
    OPACITY: { kind: 'scalar', value: opacity },
    MULTIPLY_COLOR: { kind: 'color', color: multiply },
    SCREEN_COLOR: { kind: 'color', color: screen },
  };
}

function reportDemotions(entityId: string, demoted: readonly Channel[], losses: Moc3ExportLoss[]): void {
  for (const ch of demoted) {
    losses.push({
      category: 'channelDemoted',
      entityId,
      handling: 'approximated',
      message: `通道 ${ch} 关键点区间未能覆盖合并轴，已降级为静态值`,
    });
  }
}

function lowerParameters(plan: Moc3IndexPlan, version: MocVersion, ids: Moc3IdAllocator): MocParameter[] {
  return plan.parameters.map((p) => ({
    id: ids.parameters.write(p.id),
    minimumValue: Math.fround(p.min),
    maximumValue: Math.fround(p.max),
    defaultValue: Math.fround(p.default),
    type: version < MocVersion.V42 ? null : (p.blend ? ParameterType.BLEND_SHAPE : ParameterType.NORMAL),
    repeats: p.repeat,
  }));
}

function lowerRenderOrder(renderRoot: RenderGroup, plan: Moc3IndexPlan): MocRenderOrderGroup[] {
  const groups: MocRenderOrderGroup[] = [];
  const allocate = (group: RenderGroup): number => {
    const recIdx = groups.length;
    groups.push({ children: [] });
    const children: MocRenderOrderGroup['children'] = [];
    for (const node of group.children) {
      if (node.kind === 'mesh') {
        const di = plan.drawableIndex(node.id);
        if (di >= 0) children.push({ kind: 0, index: di, groupIndex: 0 });
      } else {
        const pi = plan.partIndex(node.part);
        if (pi >= 0) {
          const childRec = allocate(node);
          children.push({ kind: 1, index: pi, groupIndex: childRec });
        }
      }
    }
    groups[recIdx] = { children };
    return recIdx;
  };
  allocate(renderRoot);
  return groups;
}

function lowerParts(
  plan: Moc3IndexPlan,
  partParentById: ReadonlyMap<string, string>,
  pool: Moc3KeyformPool,
  ids: Moc3IdAllocator,
  offscreensEnabled: boolean,
  colorsEnabled: boolean,
  losses: Moc3ExportLoss[],
): { parts: MocPart[]; bundlesByPartId: Map<string, KeyformBundle<null> | null> } {
  const bundlesByPartId = new Map<string, KeyformBundle<null> | null>();
  const parts: MocPart[] = [];
  for (const part of plan.parts) {
    const isolated = offscreensEnabled && part.groupMode === 'ISOLATED';
    const chList: Channel[] = isolated ? [...renderChannelList(colorsEnabled), 'DRAW_ORDER'] : ['DRAW_ORDER'];
    const statics: Partial<Record<Channel, ChannelValue>> = {
      ...(isolated ? renderStatics(part.composite.opacity, part.composite.multiply, part.composite.screen, colorsEnabled) : {}),
      DRAW_ORDER: { kind: 'scalar', value: part.drawOrder },
    };
    const bundle = buildKeyformBundle<null>(null, UNIT_INTERPOLATOR, pickChannels(part.channels, chList), statics, false);
    if (bundle) reportDemotions(part.id, bundle.demotedChannels, losses);
    bundlesByPartId.set(part.id, bundle);
    const cellCount = bundle?.cells.length ?? 0;
    const bindingIdx = cellCount > 1 && bundle ? pool.indexOf(bundle.axes) : 0;
    const drawOrders = new Float32Array(Math.max(cellCount, 1));
    for (let i = 0; i < drawOrders.length; i++) {
      drawOrders[i] = Math.fround(scalarOf(bundle?.cells[i], 'DRAW_ORDER', part.drawOrder));
    }
    parts.push({
      id: ids.parts.write(part.id),
      parentPartIndex: plan.partIndex(partParentById.get(part.id)),
      keyformBindingIndex: bindingIdx,
      drawOrderKeyforms: drawOrders,
      isVisible: part.visible,
    });
  }
  return { parts, bundlesByPartId };
}

function lowerDeformers(
  plan: Moc3IndexPlan,
  canvas: MocCanvasMapping,
  rotationAncestors: ReadonlyMap<string, boolean>,
  pool: Moc3KeyformPool,
  ids: Moc3IdAllocator,
  colorsEnabled: boolean,
  losses: Moc3ExportLoss[],
): MocDeformer[] {
  const out: MocDeformer[] = [];
  const defaultParams: Record<string, number> = {};
  for (const p of plan.parameters) defaultParams[p.id] = p.default;
  for (const d of plan.deformers) {
    const parentPartIndex = plan.partIndex(d.part);
    const parentDeformerIndex = plan.deformerIndex(d.parent);
    const space = spaceOfDeformerParent(plan, d.parent);
    const statics = renderStatics(d.opacity, d.multiply, d.screen, colorsEnabled);
    if (d.kind === 'warp') {
      const unwrapped = d.lattice
        ? densifySparseKeyGrid(
            {
              axes: d.lattice.axes,
              cells: d.lattice.cells.map((c) => ({ coordinate: c.coordinate, form: c.form.points })),
            },
            NUMBER_ARRAY_SPARSE_OPS,
            defaultParams,
          )
        : null;
      const bundle = buildKeyformBundle<number[]>(
        unwrapped,
        NUMBER_ARRAY_INTERPOLATOR,
        pickChannels(d.channels, renderChannelList(colorsEnabled)),
        statics,
        true,
      );
      if (bundle) reportDemotions(d.id, bundle.demotedChannels, losses);
      const bindingIdx = bundle ? pool.indexOf(bundle.axes) : 0;
      const cellCount = Math.max(bundle?.cells.length ?? 0, 1);
      const cpFloats = (d.rows + 1) * (d.columns + 1) * 2;
      const keyforms = [];
      for (let i = 0; i < cellCount; i++) {
        const cell = bundle?.cells[i];
        const rawPts = cell?.geometry ?? new Array<number>(cpFloats).fill(0);
        keyforms.push({
          controlPoints: convertPointsToMoc(space, rawPts, canvas),
          opacity: Math.fround(scalarOf(cell, 'OPACITY', d.opacity)),
          multiplyColor: colorOf(cell, 'MULTIPLY_COLOR', d.multiply, colorsEnabled),
          screenColor: colorOf(cell, 'SCREEN_COLOR', d.screen, colorsEnabled),
        });
      }
      out.push({
        kind: 'warp',
        id: ids.deformers.write(d.id),
        keyformBindingIndex: bindingIdx,
        isVisible: d.visible,
        isEnabled: d.enabled,
        parentPartIndex,
        parentDeformerIndex,
        rows: d.rows,
        columns: d.columns,
        mode: d.bilinear ? 1 : 0,
        keyforms,
      });
    } else {
      const chList: Channel[] = [...renderChannelList(colorsEnabled), 'FLIP_X', 'FLIP_Y'];
      const rotStatics: Partial<Record<Channel, ChannelValue>> = {
        ...statics,
        FLIP_X: { kind: 'flag', value: d.flipX },
        FLIP_Y: { kind: 'flag', value: d.flipY },
      };
      const densePivot = d.pivot ? densifySparseKeyGrid(d.pivot, PIVOT_SPARSE_OPS, defaultParams) : null;
      const bundle = buildKeyformBundle(
        densePivot,
        PIVOT_INTERPOLATOR,
        pickChannels(d.channels, chList),
        rotStatics,
        true,
      );
      if (bundle) reportDemotions(d.id, bundle.demotedChannels, losses);
      const bindingIdx = bundle ? pool.indexOf(bundle.axes) : 0;
      const cellCount = Math.max(bundle?.cells.length ?? 0, 1);
      const scaleFactor = rotationScaleFactor(rotationAncestors.get(d.id) ?? false, canvas);
      const keyforms = [];
      for (let i = 0; i < cellCount; i++) {
        const cell = bundle?.cells[i];
        const pivot = cell?.geometry ?? { x: 0, y: 0, angle: 0, scale: 1 };
        const origin = convertPointsToMoc(space, [pivot.x, pivot.y], canvas);
        keyforms.push({
          originX: origin[0]!,
          originY: origin[1]!,
          angle: Math.fround(pivot.angle),
          scale: Math.fround(pivot.scale / (scaleFactor !== 0 ? scaleFactor : 1)),
          reflectX: flagOf(cell, 'FLIP_X', d.flipX),
          reflectY: flagOf(cell, 'FLIP_Y', d.flipY),
          opacity: Math.fround(scalarOf(cell, 'OPACITY', d.opacity)),
          multiplyColor: colorOf(cell, 'MULTIPLY_COLOR', d.multiply, colorsEnabled),
          screenColor: colorOf(cell, 'SCREEN_COLOR', d.screen, colorsEnabled),
        });
      }
      out.push({
        kind: 'rotation',
        id: ids.deformers.write(d.id),
        keyformBindingIndex: bindingIdx,
        isVisible: d.visible,
        isEnabled: d.enabled,
        parentPartIndex,
        parentDeformerIndex,
        baseAngle: Math.fround(d.baseAngle),
        keyforms,
      });
    }
  }
  return out;
}

function constantFlagsOf(mesh: ArtMesh, extendedBlendEnabled: boolean): number {
  let flags = extendedBlendEnabled ? 0 : legacyBlendFlag(mesh.blend);
  if (!mesh.culling) flags |= ConstantFlag.IS_DOUBLE_SIDED;
  if (mesh.invertMask) flags |= ConstantFlag.IS_INVERTED_MASK;
  return flags;
}

function lowerArtMeshes(
  project: Live2dProject,
  plan: Moc3IndexPlan,
  partByDrawable: ReadonlyMap<string, string | null>,
  canvas: MocCanvasMapping,
  pool: Moc3KeyformPool,
  ids: Moc3IdAllocator,
  extendedBlendEnabled: boolean,
  colorsEnabled: boolean,
  losses: Moc3ExportLoss[],
): MocArtMesh[] {
  const out: MocArtMesh[] = [];
  for (const mesh of plan.drawables) {
    const geom = mesh.geometry!;
    const space = spaceOfDeformerParent(plan, mesh.parent);
    // 与 eval.ts / cmo3 统一约定：凡 mesh.parent !== null，geometry.positions 已是直接父局部坐标。
    const basePositions: readonly number[] = geom.positions;

    const defaultParamsMesh: Record<string, number> = {};
    for (const p of plan.parameters) defaultParamsMesh[p.id] = p.default;
    const unwrapped = mesh.offsets
      ? densifySparseKeyGrid(
          {
            axes: mesh.offsets.axes,
            cells: mesh.offsets.cells.map((c) => ({ coordinate: c.coordinate, form: c.form.deltas })),
          },
          NUMBER_ARRAY_SPARSE_OPS,
          defaultParamsMesh,
        )
      : null;
    const chList: Channel[] = [...renderChannelList(colorsEnabled), 'DRAW_ORDER'];
    const statics: Partial<Record<Channel, ChannelValue>> = {
      ...renderStatics(mesh.opacity, mesh.multiply, mesh.screen, colorsEnabled),
      DRAW_ORDER: { kind: 'scalar', value: mesh.drawOrder },
    };
    const bundle = buildKeyformBundle<number[]>(
      unwrapped,
      NUMBER_ARRAY_INTERPOLATOR,
      pickChannels(mesh.channels, chList),
      statics,
      false,
    );
    if (bundle) reportDemotions(mesh.id, bundle.demotedChannels, losses);
    const bindingIdx = bundle ? pool.indexOf(bundle.axes) : 0;
    const cellCount = Math.max(bundle?.cells.length ?? 0, 1);

    const texIdx = project.textures.bindings[mesh.id] ?? mesh.page;
    if (texIdx < 0) {
      losses.push({
        category: 'texturePage',
        entityId: mesh.id,
        handling: 'approximated',
        message: '网格未绑定贴图页，已钳制为页 0',
      });
    }

    const maskIndices: number[] = [];
    const unresolvedMasks: string[] = [];
    for (const maskId of mesh.maskedBy) {
      const mi = plan.drawableIndex(maskId);
      if (mi >= 0) maskIndices.push(mi);
      else unresolvedMasks.push(maskId);
    }
    if (unresolvedMasks.length > 0) {
      losses.push({
        category: 'maskDropped',
        entityId: mesh.id,
        handling: 'dropped',
        message: `遮罩网格不在导出集合中: ${unresolvedMasks.join(', ')}`,
      });
    }

    const keyforms = [];
    for (let i = 0; i < cellCount; i++) {
      const cell = bundle?.cells[i];
      const deltas = cell?.geometry;
      const absPos = new Float32Array(basePositions.length);
      for (let c = 0; c < basePositions.length; c++) {
        absPos[c] = Math.fround(basePositions[c]! + (deltas && c < deltas.length ? deltas[c]! : 0));
      }
      keyforms.push({
        vertexPositions: convertPointsToMoc(space, absPos, canvas),
        opacity: Math.fround(Math.min(1, Math.max(0, scalarOf(cell, 'OPACITY', mesh.opacity)))),
        drawOrder: Math.fround(Math.min(1000, Math.max(0, scalarOf(cell, 'DRAW_ORDER', mesh.drawOrder)))),
        multiplyColor: colorOf(cell, 'MULTIPLY_COLOR', mesh.multiply, colorsEnabled),
        screenColor: colorOf(cell, 'SCREEN_COLOR', mesh.screen, colorsEnabled),
      });
    }

    out.push({
      id: ids.drawables.write(mesh.id),
      textureIndex: Math.max(texIdx, 0),
      constantFlags: constantFlagsOf(mesh, extendedBlendEnabled),
      extendedBlend: extendedBlendEnabled ? packBlendMode(mesh.blend, mesh.alphaBlend) : 0,
      isVisible: mesh.visible,
      isEnabled: true,
      parentPartIndex: plan.partIndex(partByDrawable.get(mesh.id)),
      parentDeformerIndex: plan.deformerIndex(mesh.parent),
      vertexUvs: Float32Array.from(geom.uvs, Math.fround),
      triangleIndices: Uint16Array.from(geom.indices, (v) => v & 0xffff),
      maskDrawableIndices: Int32Array.from(maskIndices),
      keyformBindingIndex: bindingIdx,
      keyforms,
    });
  }
  return out;
}

function lowerGlues(
  project: Live2dProject,
  plan: Moc3IndexPlan,
  pool: Moc3KeyformPool,
  ids: Moc3IdAllocator,
  losses: Moc3ExportLoss[],
): MocGlue[] {
  const out: MocGlue[] = [];
  for (let gi = 0; gi < project.glues.length; gi++) {
    const g = project.glues[gi]!;
    const meshA = plan.drawableIndex(g.meshA);
    const meshB = plan.drawableIndex(g.meshB);
    if (meshA < 0 || meshB < 0) {
      losses.push({
        category: 'droppedObject',
        entityId: g.id ?? `Glue${gi}`,
        handling: 'dropped',
        message: 'Glue 引用的 ArtMesh 未参与导出，已跳过',
      });
      continue;
    }
    const glueId = g.id ?? `Glue_${meshA}_${meshB}_`;
    const bundle = buildKeyformBundle<null>(
      null,
      UNIT_INTERPOLATOR,
      pickChannels(g.channels, ['GLUE_INTENSITY']),
      { GLUE_INTENSITY: { kind: 'scalar', value: g.intensity } },
      false,
    );
    if (bundle) reportDemotions(glueId, bundle.demotedChannels, losses);
    const bindingIdx = bundle ? pool.indexOf(bundle.axes) : 0;
    const cellCount = Math.max(bundle?.cells.length ?? 0, 1);
    const intensities = new Float32Array(cellCount);
    for (let i = 0; i < cellCount; i++) {
      intensities[i] = Math.fround(scalarOf(bundle?.cells[i], 'GLUE_INTENSITY', g.intensity));
    }
    out.push({
      id: ids.glues.write(glueId),
      meshAIndex: meshA,
      meshBIndex: meshB,
      keyformBindingIndex: bindingIdx,
      pairs: g.pairs.map((p) => ({
        vertexA: p.a,
        vertexB: p.b,
        weightA: Math.fround(p.weightA),
        weightB: Math.fround(p.weightB),
      })),
      intensityKeyforms: intensities,
    });
  }
  return out;
}

function lowerOffscreens(
  project: Live2dProject,
  plan: Moc3IndexPlan,
  bundlesByPartId: ReadonlyMap<string, KeyformBundle<null> | null>,
  colorsEnabled: boolean,
  losses: Moc3ExportLoss[],
): MocOffscreen[] {
  const isolated = plan.parts.filter((p) => p.groupMode === 'ISOLATED');
  if (isolated.length === 0) return [];
  const partMap = new Map<string, Part>(project.parts.map((p) => [p.id, p]));
  return isolated
    .map((part) => {
      const comp = part.composite;
      const expanded = expandCompositeMasks(comp, partMap);
      const maskIndices: number[] = [];
      for (const maskId of expanded) {
        const mi = plan.drawableIndex(maskId);
        if (mi >= 0) maskIndices.push(mi);
      }
      if (maskIndices.length < expanded.length) {
        losses.push({
          category: 'maskDropped',
          entityId: part.id,
          handling: 'dropped',
          message: '离屏合成组引用的部分遮罩未参与导出，已忽略',
        });
      }
      const bundle = bundlesByPartId.get(part.id) ?? null;
      const cellCount = Math.max(bundle?.cells.length ?? 0, 1);
      const keyforms = [];
      for (let i = 0; i < cellCount; i++) {
        const cell = bundle?.cells[i];
        keyforms.push({
          opacity: Math.fround(scalarOf(cell, 'OPACITY', comp.opacity)),
          multiplyColor: colorOf(cell, 'MULTIPLY_COLOR', comp.multiply, colorsEnabled),
          screenColor: colorOf(cell, 'SCREEN_COLOR', comp.screen, colorsEnabled),
        });
      }
      return {
        ownerPartIndex: plan.partIndex(part.id),
        constantFlags: ConstantFlag.IS_DOUBLE_SIDED
          | exactLegacyBlendFlag(comp.blend)
          | (comp.invertMask ? ConstantFlag.IS_INVERTED_MASK : 0),
        blendMode: packBlendMode(comp.blend, comp.alphaBlend),
        maskCount: maskIndices.length,
        keyforms,
        maskIndices: Int32Array.from(maskIndices),
      };
    })
    .sort((a, b) => a.ownerPartIndex - b.ownerPartIndex);
}

/** 将 Live2dProject 完整降级为 MocDocument（不依赖 psd2live/JVM）。 */
export function projectToMocDocument(
  project: Live2dProject,
  opts: Moc3ExportOptions = {},
): Moc3LoweredResult {
  const version = opts.version ?? runtimeTargetToMocVersion(project.authoring.runtime);
  const { project: downgraded, losses } = downgradeProjectForVersion(project, version);
  const elig = resolveEligibility(downgraded, opts, losses);
  const plan = buildIndexPlan(downgraded, elig);
  const ids = new Moc3IdAllocator(plan, downgraded, losses);
  const pool = new Moc3KeyformPool((pid) => plan.parameterIndex(pid));

  const pixelsPerUnit = resolvePixelsPerUnit(downgraded, opts.pixelsPerUnit);
  // 兼容两种 originY 约定：cmo3-reader 写入负值（-H/2），createEmptyProject/PSD 写入正值（+H/2）；
  // Moc3 CanvasInfo.originY 与 Y-down 根顶点坐标均以正值 +H/2 为画布中心。
  const rawOriginY = downgraded.canvas.originY;
  const mocOriginY = Number.isFinite(rawOriginY)
    ? rawOriginY < 0
      ? Math.fround(-rawOriginY)
      : Math.fround(rawOriginY)
    : Math.fround(downgraded.canvas.height / 2);
  const canvas: MocCanvasMapping = {
    pixelsPerUnit,
    originX: Math.fround(downgraded.canvas.originX),
    originY: mocOriginY,
  };
  const colorsEnabled = version >= MocVersion.V42;
  const offscreensEnabled = version >= MocVersion.V53;
  const extendedBlendEnabled = version >= MocVersion.V53;
  const rotAncestors = rotationAncestorsById(plan.deformers);

  const parameters = lowerParameters(plan, version, ids);
  const renderOrderGroups = lowerRenderOrder(downgraded.renderRoot, plan);
  // 严格维持 Parts -> Deformers -> ArtMeshes -> Glues 的 intern 顺序。
  const { parts, bundlesByPartId } = lowerParts(plan, elig.partParentById, pool, ids, offscreensEnabled, colorsEnabled, losses);
  const deformers = lowerDeformers(plan, canvas, rotAncestors, pool, ids, colorsEnabled, losses);
  const artMeshes = lowerArtMeshes(downgraded, plan, elig.partByDrawable, canvas, pool, ids, extendedBlendEnabled, colorsEnabled, losses);
  const glues = lowerGlues(downgraded, plan, pool, ids, losses);
  const offscreens = offscreensEnabled
    ? lowerOffscreens(downgraded, plan, bundlesByPartId, colorsEnabled, losses)
    : [];
  const blendShapes = version >= MocVersion.V42
    ? lowerBlendShapes(plan, canvas, rotAncestors, colorsEnabled)
    : [];

  const bindings = new Map<number, MocKeyformBinding>();
  for (const b of pool.bindings) bindings.set(b.index, b);

  const document: MocDocument = {
    version,
    canvas: {
      pixelsPerUnit: Math.fround(pixelsPerUnit),
      originX: canvas.originX,
      originY: canvas.originY,
      width: Math.fround(downgraded.canvas.width),
      height: Math.fround(downgraded.canvas.height),
    },
    parameters,
    keyformBindings: bindings,
    parts,
    deformers,
    artMeshes,
    glues,
    renderOrderGroups,
    blendShapes,
    offscreens,
    keyPositionsHasParameterUnion: false,
  };

  return { document, losses, writtenIds: ids.frozen() };
}

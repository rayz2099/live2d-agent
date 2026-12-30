/**
 * `projectToMocDocument` 的辅助组件：版本降级、ID 截断消歧、坐标空间转换、导出筛选与索引规划。
 *
 * 严格对齐 vendor/psd2live/umamo/src/main/kotlin/org/umamo/interop/moc3/，
 * 确保降级、截断、剔除和近似行为均产出显式 Moc3ExportLoss，杜绝静默数据丢失。
 */

import { clonePlain } from '../../core/clone';
import type {
  Channels,
  ChildRef,
  Deformer,
  Live2dProject,
  Part,
  Rgb,
  RotationDeformer,
} from '../../core/model';
import { RGB_BLACK, RGB_WHITE } from '../../core/model';
import { ID_STRIDE, fitsIdRecord, fittedToIdRecord } from './binary';
import { isLegacyColorBlend, nearestLegacyBlend } from './sections';
import {
  MocVersion,
  type Moc3ExportLoss,
  type Moc3ExportOptions,
  type Moc3WrittenIds,
} from './types';

export type PointSpace = 'ModelRoot' | 'WarpLattice' | 'RotationLocal';

export interface MocCanvasMapping {
  pixelsPerUnit: number;
  originX: number;
  originY: number;
}

function effectiveScale(canvas: MocCanvasMapping): number {
  return canvas.pixelsPerUnit !== 0 ? canvas.pixelsPerUnit : 1;
}

/** 将编辑器坐标转换到 `.moc3` 目标父空间（仅根空间受画布原点与 ppu 缩放影响）。 */
export function convertPointsToMoc(
  space: PointSpace,
  points: ArrayLike<number>,
  canvas: MocCanvasMapping,
): Float32Array {
  const out = new Float32Array(points.length);
  const scale = effectiveScale(canvas);
  for (let i = 0; i + 1 < points.length; i += 2) {
    if (space === 'ModelRoot') {
      out[i] = Math.fround((points[i]! - canvas.originX) / scale);
      out[i + 1] = Math.fround((points[i + 1]! - canvas.originY) / scale);
    } else {
      out[i] = Math.fround(points[i]!);
      out[i + 1] = Math.fround(points[i + 1]!);
    }
  }
  return out;
}

/** 将编辑器增量坐标转换到 `.moc3` 目标父空间（平移原点抵消，仅按 ppu 缩放）。 */
export function convertDeltasToMoc(
  space: PointSpace,
  deltas: ArrayLike<number>,
  canvas: MocCanvasMapping,
): Float32Array {
  const out = new Float32Array(deltas.length);
  const scale = effectiveScale(canvas);
  for (let i = 0; i < deltas.length; i++) {
    out[i] = space === 'ModelRoot' ? Math.fround(deltas[i]! / scale) : Math.fround(deltas[i]!);
  }
  return out;
}

/** 每条根路径上的首个 RotationDeformer 承担 px->model 缩放，子孙 Rotation 不重复缩放。 */
export function rotationAncestorsById(deformers: readonly Deformer[]): Map<string, boolean> {
  const byId = new Map<string, Deformer>();
  for (const d of deformers) byId.set(d.id, d);
  const out = new Map<string, boolean>();
  for (const d of deformers) {
    let cur = d.parent !== null ? byId.get(d.parent) : undefined;
    let found = false;
    let steps = 0;
    while (cur && steps <= deformers.length) {
      if (cur.kind === 'rotation') {
        found = true;
        break;
      }
      cur = cur.parent !== null ? byId.get(cur.parent) : undefined;
      steps++;
    }
    out.set(d.id, found);
  }
  return out;
}

export function rotationScaleFactor(hasRotationAncestor: boolean, canvas: MocCanvasMapping): number {
  return hasRotationAncestor ? 1 : effectiveScale(canvas);
}

/** 解析 `.moc3` 使用的 pixelsPerUnit（遵循官方默认取画布宽度，兼容显式 1.0 缩放）。 */
export function resolvePixelsPerUnit(project: Live2dProject, override?: number): number {
  if (override !== undefined && override > 0) return override;
  if (project.canvas.pixelsPerUnit !== null && project.canvas.pixelsPerUnit > 0) {
    return project.canvas.pixelsPerUnit;
  }
  return project.canvas.width > 0 ? project.canvas.width : 1;
}

function rgbEq(a: Rgb, b: Rgb): boolean {
  return a.red === b.red && a.green === b.green && a.blue === b.blue;
}

function channelVariesColor(channels: Channels, key: 'MULTIPLY_COLOR' | 'SCREEN_COLOR', identity: Rgb): boolean {
  const grid = channels[key];
  if (!grid) return false;
  return grid.cells.some((c) => c.form.kind === 'color' && !rgbEq(c.form.color, identity));
}

function withoutChannel(channels: Channels, key: keyof Channels): Channels {
  if (!channels[key]) return channels;
  const copy: Channels = { ...channels };
  delete copy[key];
  return copy;
}

/**
 * 按目标 `.moc3` 版本与 SDK 能力矩阵裁切不支持的特性，并返回克隆后的项目及显式损失。
 * 不修改入参 project，确保编辑器状态与多次多版本导出相互隔离。
 */
export function downgradeProjectForVersion(
  project: Live2dProject,
  version: MocVersion,
): { project: Live2dProject; losses: Moc3ExportLoss[] } {
  const cloned = clonePlain(project);
  const losses: Moc3ExportLoss[] = [];
  const level = version === MocVersion.V30 ? 30
    : version === MocVersion.V33 ? 33
      : version === MocVersion.V40 ? 40
        : version === MocVersion.V42 ? 42
          : version === MocVersion.V50 ? 50
            : 53;

  // v1 无 WARP_MODE 槽
  if (version < MocVersion.V33) {
    for (const d of cloned.deformers) {
      if (d.kind === 'warp' && d.bilinear) {
        d.bilinear = false;
        losses.push({
          category: 'warpMode',
          entityId: d.id,
          handling: 'approximated',
          message: 'Cubism 3.0 不支持双线性 Warp，已降级为三角剖分模式',
        });
      }
    }
  }

  // ReversedMask 遵循官方 SDK 4.0+ 策略
  if (level < 40) {
    for (const m of cloned.meshes) {
      if (m.invertMask) {
        m.invertMask = false;
        losses.push({
          category: 'invertMask',
          entityId: m.id,
          handling: 'dropped',
          message: '目标版本低于 Cubism 4.0，已移除反向遮罩标记',
        });
      }
    }
    for (const p of cloned.parts) {
      if (p.groupMode === 'ISOLATED' && p.composite.invertMask) {
        p.composite.invertMask = false;
        losses.push({
          category: 'invertMask',
          entityId: p.id,
          handling: 'dropped',
          message: '目标版本低于 Cubism 4.0，已移除离屏反向遮罩标记',
        });
      }
    }
  }

  // v4 以前无颜色表、BlendShape 参数与基础 Mesh/Warp BlendShape
  if (version < MocVersion.V42) {
    for (const m of cloned.meshes) {
      if (m.shapes.length > 0) {
        m.shapes = [];
        losses.push({
          category: 'blendShape',
          entityId: m.id,
          handling: 'dropped',
          message: '目标版本低于 Cubism 4.2，已剔除 ArtMesh 加法混合形',
        });
      }
      if (!rgbEq(m.multiply, RGB_WHITE) || channelVariesColor(m.channels, 'MULTIPLY_COLOR', RGB_WHITE)) {
        m.multiply = { ...RGB_WHITE };
        m.channels = withoutChannel(m.channels, 'MULTIPLY_COLOR');
        losses.push({
          category: 'color',
          entityId: m.id,
          handling: 'dropped',
          message: '目标版本低于 Cubism 4.2，已清除正片叠底颜色',
        });
      }
      if (!rgbEq(m.screen, RGB_BLACK) || channelVariesColor(m.channels, 'SCREEN_COLOR', RGB_BLACK)) {
        m.screen = { ...RGB_BLACK };
        m.channels = withoutChannel(m.channels, 'SCREEN_COLOR');
        losses.push({
          category: 'color',
          entityId: m.id,
          handling: 'dropped',
          message: '目标版本低于 Cubism 4.2，已清除滤色颜色',
        });
      }
    }
    for (const d of cloned.deformers) {
      if (d.kind === 'warp' && d.shapes.length > 0) {
        d.shapes = [];
        losses.push({
          category: 'blendShape',
          entityId: d.id,
          handling: 'dropped',
          message: '目标版本低于 Cubism 4.2，已剔除 Warp 加法混合形',
        });
      }
      if (!rgbEq(d.multiply, RGB_WHITE) || channelVariesColor(d.channels, 'MULTIPLY_COLOR', RGB_WHITE)) {
        d.multiply = { ...RGB_WHITE };
        d.channels = withoutChannel(d.channels, 'MULTIPLY_COLOR');
        losses.push({
          category: 'color',
          entityId: d.id,
          handling: 'dropped',
          message: '目标版本低于 Cubism 4.2，已清除变形器正片叠底颜色',
        });
      }
      if (!rgbEq(d.screen, RGB_BLACK) || channelVariesColor(d.channels, 'SCREEN_COLOR', RGB_BLACK)) {
        d.screen = { ...RGB_BLACK };
        d.channels = withoutChannel(d.channels, 'SCREEN_COLOR');
        losses.push({
          category: 'color',
          entityId: d.id,
          handling: 'dropped',
          message: '目标版本低于 Cubism 4.2，已清除变形器滤色颜色',
        });
      }
    }
    for (const param of cloned.parameters) {
      if (param.blend) {
        param.blend = false;
        losses.push({
          category: 'blendShape',
          entityId: param.id,
          handling: 'approximated',
          message: '目标版本低于 Cubism 4.2，已将 BlendShape 参数降级为普通参数',
        });
      }
    }
  }

  // v5 以前无 Rotation / Part BlendShape
  if (version < MocVersion.V50) {
    for (const d of cloned.deformers) {
      if (d.kind === 'rotation' && d.shapes.length > 0) {
        d.shapes = [];
        losses.push({
          category: 'blendShape',
          entityId: d.id,
          handling: 'dropped',
          message: '目标版本低于 Cubism 5.0，已剔除 Rotation 加法混合形',
        });
      }
    }
    for (const p of cloned.parts) {
      if (p.shapes.length > 0) {
        p.shapes = [];
        losses.push({
          category: 'blendShape',
          entityId: p.id,
          handling: 'dropped',
          message: '目标版本低于 Cubism 5.0，已剔除 Part 加法混合形',
        });
      }
    }
  }

  // v6 以前无扩展混合模式、离屏合成组与参数 repeat（SDK 5.3 策略）
  if (version < MocVersion.V53) {
    for (const m of cloned.meshes) {
      if (!isLegacyColorBlend(m.blend) || m.alphaBlend !== 'OVER') {
        const nextBlend = nearestLegacyBlend(m.blend);
        const notes: string[] = [];
        if (!isLegacyColorBlend(m.blend)) notes.push(`${m.blend} -> ${nextBlend}`);
        if (m.alphaBlend !== 'OVER') notes.push(`${m.alphaBlend} -> OVER`);
        m.blend = nextBlend;
        m.alphaBlend = 'OVER';
        losses.push({
          category: 'blendMode',
          entityId: m.id,
          handling: 'approximated',
          message: `Cubism 5.3 之前不支持扩展混合模式: ${notes.join('; ')}`,
        });
      }
    }
    for (const p of cloned.parts) {
      if (p.groupMode === 'ISOLATED') {
        p.groupMode = 'GROUPED';
        losses.push({
          category: 'offscreen',
          entityId: p.id,
          handling: 'dropped',
          message: 'Cubism 5.3 之前不支持离屏合成组，已降级为 GROUPED',
        });
      }
    }
    for (const param of cloned.parameters) {
      if (param.repeat) {
        param.repeat = false;
        losses.push({
          category: 'parameterRepeat',
          entityId: param.id,
          handling: 'dropped',
          message: 'Cubism 5.3 之前不支持参数回绕标记，已清除 repeat',
        });
      }
    }
  }

  return { project: cloned, losses };
}

/** 单个 ID 命名空间的预占与截断消歧，确保截断名不会抢占后序对象的合法原名。 */
class Moc3IdSpace {
  private readonly claimed = new Set<string>();
  private readonly written = new Map<string, string>();

  constructor(
    private readonly kindLabel: string,
    rawIds: readonly string[],
    private readonly losses: Moc3ExportLoss[],
  ) {
    for (const id of rawIds) {
      if (fitsIdRecord(id)) this.claimed.add(id);
    }
  }

  write(modelId: string): string {
    const hit = this.written.get(modelId);
    if (hit !== undefined) return hit;
    let finalId = modelId;
    if (fitsIdRecord(modelId)) {
      this.claimed.add(modelId);
    } else {
      const truncated = fittedToIdRecord(modelId);
      finalId = truncated;
      let seq = 2;
      while (this.claimed.has(finalId)) {
        finalId = fittedToIdRecord(modelId, `-${seq++}`);
      }
      this.claimed.add(finalId);
      this.losses.push({
        category: 'idTruncated',
        entityId: modelId,
        handling: 'approximated',
        message: `${this.kindLabel} ID 超过 ${ID_STRIDE - 1} UTF-8 字节，已映射为 "${finalId}"`,
      });
    }
    this.written.set(modelId, finalId);
    return finalId;
  }

  snapshot(): ReadonlyMap<string, string> {
    return new Map(this.written);
  }
}

export class Moc3IdAllocator {
  readonly parameters: Moc3IdSpace;
  readonly parts: Moc3IdSpace;
  readonly deformers: Moc3IdSpace;
  readonly drawables: Moc3IdSpace;
  readonly glues: Moc3IdSpace;

  constructor(plan: Moc3IndexPlan, project: Live2dProject, losses: Moc3ExportLoss[]) {
    this.parameters = new Moc3IdSpace('Parameter', plan.parameters.map((p) => p.id), losses);
    this.parts = new Moc3IdSpace('Part', plan.parts.map((p) => p.id), losses);
    this.deformers = new Moc3IdSpace('Deformer', plan.deformers.map((d) => d.id), losses);
    this.drawables = new Moc3IdSpace('ArtMesh', plan.drawables.map((m) => m.id), losses);
    this.glues = new Moc3IdSpace(
      'Glue',
      project.glues.map((g) => g.id).filter((id): id is string => id !== null),
      losses,
    );
  }

  frozen(): Moc3WrittenIds {
    return {
      parameters: this.parameters.snapshot(),
      parts: this.parts.snapshot(),
      deformers: this.deformers.snapshot(),
      drawables: this.drawables.snapshot(),
      glues: this.glues.snapshot(),
    };
  }
}

export interface Moc3Eligibility {
  drawables: Live2dProject['meshes'];
  parts: Set<string>;
  partByDrawable: Map<string, string | null>;
  partParentById: Map<string, string>;
}

function collectPartSubtree(parts: readonly Part[], roots: readonly Part[]): Set<string> {
  const byId = new Map(parts.map((p) => [p.id, p]));
  const omitted = new Set<string>();
  const queue = roots.map((p) => p.id);
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (omitted.has(id)) continue;
    omitted.add(id);
    const p = byId.get(id);
    if (!p) continue;
    for (const ch of p.children) {
      if (ch.kind === 'part') queue.push(ch.id);
    }
  }
  return omitted;
}

/** 筛选真正写入 `.moc3` 的部件与网格（跳过草稿层、无几何网格、可选跳过隐藏对象但保留被引用的隐藏遮罩）。 */
export function resolveEligibility(
  project: Live2dProject,
  opts: Moc3ExportOptions,
  losses: Moc3ExportLoss[],
): Moc3Eligibility {
  const exportHiddenParts = opts.exportHiddenParts ?? true;
  const exportHiddenDrawables = opts.exportHiddenDrawables ?? true;
  const exportGuides = opts.exportGuideImageParts ?? false;

  const sketchParts = exportGuides
    ? new Set<string>()
    : collectPartSubtree(project.parts, project.parts.filter((p) => p.sketch));
  const hiddenParts = exportHiddenParts
    ? new Set<string>()
    : collectPartSubtree(project.parts, project.parts.filter((p) => !p.visible));

  const exportableParts = new Set<string>();
  for (const p of project.parts) {
    if (!sketchParts.has(p.id) && !hiddenParts.has(p.id)) exportableParts.add(p.id);
  }

  const partByDrawable = new Map<string, string | null>();
  const partParentById = new Map<string, string>();
  for (const p of project.parts) {
    for (const ch of p.children) {
      if (ch.kind === 'mesh') partByDrawable.set(ch.id, p.id);
      else partParentById.set(ch.id, p.id);
    }
  }

  const droppedReason = new Map<string, string>();
  for (const m of project.meshes) {
    const owner = partByDrawable.get(m.id) ?? null;
    if (owner !== null && sketchParts.has(owner)) {
      droppedReason.set(m.id, 'sketch');
    } else if (!m.geometry) {
      droppedReason.set(m.id, 'noGeometry');
    } else if (owner !== null && hiddenParts.has(owner)) {
      droppedReason.set(m.id, 'hiddenPart');
    } else if (!exportHiddenDrawables && !m.visible) {
      droppedReason.set(m.id, 'hiddenDrawable');
    }
  }

  // 存活网格引用的隐藏遮罩必须保留，否则会解除裁剪。
  if (droppedReason.size > 0) {
    const neededMasks = new Set<string>();
    for (const m of project.meshes) {
      if (!droppedReason.has(m.id)) {
        for (const maskId of m.maskedBy) neededMasks.add(maskId);
      }
    }
    for (const maskId of neededMasks) {
      if (droppedReason.get(maskId) === 'hiddenDrawable') droppedReason.delete(maskId);
    }
  }

  const drawables: Live2dProject['meshes'] = [];
  for (const m of project.meshes) {
    const reason = droppedReason.get(m.id);
    if (reason) {
      losses.push({
        category: 'droppedObject',
        entityId: m.id,
        handling: 'dropped',
        message: reason === 'sketch'
          ? '草稿/参考图部件不属于运行时内容，已跳过网格'
          : reason === 'noGeometry'
            ? '网格缺少几何数据，已跳过'
            : reason === 'hiddenPart'
              ? '所属部件已隐藏且导出选项排除隐藏部件，已跳过'
              : '网格已隐藏且导出选项排除隐藏网格，已跳过',
      });
      continue;
    }
    drawables.push(m);
  }
  return { drawables, parts: exportableParts, partByDrawable, partParentById };
}

/** 统一维护所有对象的文件下标序（Part 与 Deformer 强制父先于子）。 */
export interface Moc3IndexPlan {
  parts: Part[];
  deformers: Deformer[];
  drawables: Live2dProject['meshes'];
  parameters: Live2dProject['parameters'];
  partIndex(id: string | null | undefined): number;
  deformerIndex(id: string | null | undefined): number;
  drawableIndex(id: string | null | undefined): number;
  parameterIndex(id: string | null | undefined): number;
}

function orderPartsParentFirst(project: Live2dProject, exportable: Set<string>): Part[] {
  const byId = new Map(project.parts.map((p) => [p.id, p]));
  const ordered: Part[] = [];
  const visited = new Set<string>();
  const walk = (children: readonly ChildRef[]) => {
    for (const ch of children) {
      if (ch.kind !== 'part') continue;
      const p = byId.get(ch.id);
      if (!p || visited.has(p.id)) continue;
      visited.add(p.id);
      ordered.push(p);
      walk(p.children);
    }
  };
  walk(project.rootChildren);
  for (const p of project.parts) {
    if (!visited.has(p.id)) {
      visited.add(p.id);
      ordered.push(p);
    }
  }
  return ordered.filter((p) => exportable.has(p.id));
}

function orderDeformersParentFirst(deformers: readonly Deformer[]): Deformer[] {
  const byId = new Map(deformers.map((d) => [d.id, d]));
  const childrenByParent = new Map<string | null, Deformer[]>();
  for (const d of deformers) {
    const key = d.parent !== null && byId.has(d.parent) ? d.parent : null;
    let bucket = childrenByParent.get(key);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(key, bucket);
    }
    bucket.push(d);
  }
  const ordered: Deformer[] = [];
  const visited = new Set<string>();
  const walk = (d: Deformer) => {
    if (visited.has(d.id)) return;
    visited.add(d.id);
    ordered.push(d);
    const kids = childrenByParent.get(d.id);
    if (kids) for (const k of kids) walk(k);
  };
  const roots = childrenByParent.get(null) ?? [];
  for (const r of roots) walk(r);
  for (const d of deformers) walk(d);
  return ordered;
}

export function buildIndexPlan(project: Live2dProject, elig: Moc3Eligibility): Moc3IndexPlan {
  const parts = orderPartsParentFirst(project, elig.parts);
  const deformers = orderDeformersParentFirst(project.deformers);
  const partMap = new Map(parts.map((p, i) => [p.id, i]));
  const defMap = new Map(deformers.map((d, i) => [d.id, i]));
  const drawMap = new Map(elig.drawables.map((m, i) => [m.id, i]));
  const paramMap = new Map(project.parameters.map((p, i) => [p.id, i]));
  return {
    parts,
    deformers,
    drawables: elig.drawables,
    parameters: project.parameters,
    partIndex: (id) => (id ? (partMap.get(id) ?? -1) : -1),
    deformerIndex: (id) => (id ? (defMap.get(id) ?? -1) : -1),
    drawableIndex: (id) => (id ? (drawMap.get(id) ?? -1) : -1),
    parameterIndex: (id) => (id ? (paramMap.get(id) ?? -1) : -1),
  };
}

export function spaceOfDeformerParent(plan: Moc3IndexPlan, parentId: string | null): PointSpace {
  const idx = plan.deformerIndex(parentId);
  if (idx < 0) return 'ModelRoot';
  return plan.deformers[idx]!.kind === 'warp' ? 'WarpLattice' : 'RotationLocal';
}

export function isRotationDeformer(d: Deformer): d is RotationDeformer {
  return d.kind === 'rotation';
}

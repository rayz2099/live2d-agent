/**
 * evaluateProject 内部状态计算与类型定义。
 *
 * 从 eval.ts 拆分以控制单文件长度；eval.ts 统一 re-export 全部公开类型。
 */

import { evaluateChannelGrid, resolveKeyGridWeights } from './keyform';
import type {
  AlphaBlend,
  ArtMesh,
  Channels,
  ColorBlend,
  Composite,
  Deformer,
  KeyGrid,
  LatticePoints,
  MeshOffsets,
  Parameter,
  Part,
  Pivot,
  Rgb,
} from './model';
import { RGB_BLACK, RGB_WHITE } from './model';
import { rotationTransformPoint, rotationTransformPointsInPlace } from './rotation';
import type { ParentTransform } from './rotation';
import { warpTransformPoint, warpTransformPointsInPlace } from './warp';

export interface EvaluatedDeformer {
  id: string;
  kind: 'warp' | 'rotation';
  parent: string | null;
  part: string | null;
  opacity: number;
  multiply: Rgb;
  screen: Rgb;
  visible: boolean;
  enabled: boolean;
  /** Warp 世界控制点；Rotation 为 null。 */
  worldLattice: number[] | null;
  rows: number;
  columns: number;
  bilinear: boolean;
  /** Rotation 世界帧；Warp 为 null。 */
  worldPivot: [number, number] | null;
  angle: number;
  scale: number;
  reflectX: boolean;
  reflectY: boolean;
}

export interface EvaluatedMesh {
  id: string;
  part: string | null;
  positions: number[];
  uvs: readonly number[];
  indices: readonly number[];
  opacity: number;
  drawOrder: number;
  renderOrder: number;
  multiply: Rgb;
  screen: Rgb;
  blend: ColorBlend;
  alphaBlend: AlphaBlend;
  maskedBy: string[];
  invertMask: boolean;
  culling: boolean;
  visible: boolean;
  page: number;
  tile: string | null;
  textureSource: string | null;
}

export interface EvaluatedPart {
  id: string;
  drawOrder: number;
  opacity: number;
  multiply: Rgb;
  screen: Rgb;
  maskedBy: string[];
  invertMask: boolean;
  blend: ColorBlend;
  alphaBlend: AlphaBlend;
  groupMode: Part['groupMode'];
  visible: boolean;
}

export type RenderCommand =
  | { kind: 'mesh'; meshId: string }
  | { kind: 'openGroup'; partId: string }
  | { kind: 'closeGroup'; partId: string };

export interface EvaluatedScene {
  meshes: Record<string, EvaluatedMesh>;
  orderedMeshes: EvaluatedMesh[];
  deformers: Record<string, EvaluatedDeformer>;
  parts: Record<string, EvaluatedPart>;
  renderCommands: RenderCommand[];
  parameterValues: Record<string, number>;
}

export interface EvaluateOptions {
  /** 可选宿主级整体透明度（例如动作 ModelOpacity）。 */
  modelOpacity?: number;
  /** 可选宿主级部件透明度覆盖（例如 Pose 或动作 PartOpacity）。 */
  partOpacities?: Record<string, number>;
  /** 为 true 时跳过 WeakMap 结构缓存，适用于原地增量构建脚本。 */
  bypassCache?: boolean;
  /** 跳过 Glue 吸附（用于对比或诊断）。 */
  skipGlues?: boolean;
}

export interface ChannelState {
  drawOrder: number;
  opacity: number;
  multiply: Rgb;
  screen: Rgb;
  flipX: boolean;
  flipY: boolean;
  glueIntensity: number;
}

export function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

export function orderKey(v: number): number {
  return Math.floor(v + 0.001);
}

export function applyChannels(
  channels: Channels,
  values: Record<string, number>,
  paramMap: Map<string, Parameter>,
  state: ChannelState,
): void {
  for (const key in channels) {
    const ch = key as keyof Channels;
    const grid = channels[ch];
    if (!grid) continue;
    const defaultFlag = ch === 'FLIP_X' ? state.flipX : state.flipY;
    const val = evaluateChannelGrid(ch, grid, values, paramMap, defaultFlag);
    if (ch === 'DRAW_ORDER' && val.kind === 'scalar') state.drawOrder = val.value;
    else if (ch === 'OPACITY' && val.kind === 'scalar') state.opacity = val.value;
    else if (ch === 'GLUE_INTENSITY' && val.kind === 'scalar') state.glueIntensity = val.value;
    else if (ch === 'MULTIPLY_COLOR' && val.kind === 'color') state.multiply = { ...val.color };
    else if (ch === 'SCREEN_COLOR' && val.kind === 'color') state.screen = { ...val.color };
    else if (ch === 'FLIP_X' && val.kind === 'flag') state.flipX = val.value;
    else if (ch === 'FLIP_Y' && val.kind === 'flag') state.flipY = val.value;
  }
}

export function blendToward(
  state: ChannelState,
  base: ChannelState,
  opacity: number,
  drawOrder: number | null,
  multiply: Rgb,
  screen: Rgb,
  w: number,
): void {
  state.opacity += (opacity - base.opacity) * w;
  if (drawOrder !== null) state.drawOrder += (drawOrder - base.drawOrder) * w;
  state.multiply = {
    red: state.multiply.red + (multiply.red - base.multiply.red) * w,
    green: state.multiply.green + (multiply.green - base.multiply.green) * w,
    blue: state.multiply.blue + (multiply.blue - base.multiply.blue) * w,
  };
  state.screen = {
    red: state.screen.red + (screen.red - base.screen.red) * w,
    green: state.screen.green + (screen.green - base.screen.green) * w,
    blue: state.screen.blue + (screen.blue - base.screen.blue) * w,
  };
}

export function evalLatticeGrid(
  grid: KeyGrid<LatticePoints> | null,
  len: number,
  values: Record<string, number>,
  paramMap: Map<string, Parameter>,
): number[] {
  const out = new Array<number>(len).fill(0);
  if (!grid) return out;
  const weighted = resolveKeyGridWeights(grid, values, paramMap);
  for (let i = 0; i < weighted.length; i++) {
    const wc = weighted[i]!;
    const pts = wc.cell.form.points;
    const n = Math.min(len, pts.length);
    for (let k = 0; k < n; k++) out[k] = out[k]! + pts[k]! * wc.weight;
  }
  return out;
}

export function evalPivotGrid(
  grid: KeyGrid<Pivot> | null,
  values: Record<string, number>,
  paramMap: Map<string, Parameter>,
): Pivot {
  if (!grid) return { x: 0, y: 0, angle: 0, scale: 1 };
  const weighted = resolveKeyGridWeights(grid, values, paramMap);
  let x = 0;
  let y = 0;
  let angle = 0;
  let scale = 0;
  for (let i = 0; i < weighted.length; i++) {
    const wc = weighted[i]!;
    const f = wc.cell.form;
    x += f.x * wc.weight;
    y += f.y * wc.weight;
    angle += f.angle * wc.weight;
    scale += f.scale * wc.weight;
  }
  return { x, y, angle, scale };
}

export function evalMeshOffsets(
  grid: KeyGrid<MeshOffsets> | null,
  len: number,
  values: Record<string, number>,
  paramMap: Map<string, Parameter>,
): number[] {
  const out = new Array<number>(len).fill(0);
  if (!grid) return out;
  const weighted = resolveKeyGridWeights(grid, values, paramMap);
  for (let i = 0; i < weighted.length; i++) {
    const wc = weighted[i]!;
    const deltas = wc.cell.form.deltas;
    const n = Math.min(len, deltas.length);
    for (let k = 0; k < n; k++) out[k] = out[k]! + deltas[k]! * wc.weight;
  }
  return out;
}

export function topoSortDeformers(deformers: readonly Deformer[]): Deformer[] {
  const byId = new Map(deformers.map((d) => [d.id, d]));
  const state = new Map<string, number>();
  const ordered: Deformer[] = [];
  const visit = (d: Deformer): void => {
    const st = state.get(d.id) ?? 0;
    if (st === 2) return;
    if (st === 1) throw new Error(`Deformer 父子层级存在环: ${d.id}`);
    state.set(d.id, 1);
    if (d.parent !== null) {
      const parent = byId.get(d.parent);
      if (parent) visit(parent);
    }
    state.set(d.id, 2);
    ordered.push(d);
  };
  for (let i = 0; i < deformers.length; i++) visit(deformers[i]!);
  return ordered;
}

export function applyParentTransform(
  parent: ParentTransform,
  x: number,
  y: number,
): [number, number] {
  if (parent.kind === 'warp') {
    return warpTransformPoint(x, y, parent.points, parent.rows, parent.columns, parent.bilinear);
  }
  return rotationTransformPoint(x, y, parent);
}

/** 对整组 interleaved 顶点原地应用父级变形，消除热路径每顶点元组分配。 */
export function applyParentTransformInPlace(parent: ParentTransform, coords: number[]): void {
  if (parent.kind === 'warp') {
    warpTransformPointsInPlace(coords, parent.points, parent.rows, parent.columns, parent.bilinear);
    return;
  }
  rotationTransformPointsInPlace(coords, parent);
}

export function buildMeshPartMap(parts: readonly Part[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    for (let k = 0; k < part.children.length; k++) {
      const ref = part.children[k]!;
      if (ref.kind === 'mesh') out.set(ref.id, part.id);
    }
  }
  return out;
}

/** 建立 Part -> 父 Part ID 映射，供可见性与透明度级联复用。 */
export function buildPartParentMap(parts: readonly Part[]): Map<string, string> {
  const parentMap = new Map<string, string>();
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    for (let k = 0; k < p.children.length; k++) {
      const ref = p.children[k]!;
      if (ref.kind === 'part') parentMap.set(ref.id, p.id);
    }
  }
  return parentMap;
}

/** 计算每个 Part 叠加全部祖先可见性后的有效 visible（Cubism Part.visible 向下级联）。 */
export function computePartVisibilityMap(
  parts: readonly Part[],
  partParentMap: Map<string, string> = buildPartParentMap(parts),
): Map<string, boolean> {
  const partMap = new Map<string, Part>();
  for (let i = 0; i < parts.length; i++) partMap.set(parts[i]!.id, parts[i]!);
  const cache = new Map<string, boolean>();
  const visiting = new Set<string>();
  const resolve = (id: string): boolean => {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    if (visiting.has(id)) return true;
    const part = partMap.get(id);
    if (!part) return true;
    visiting.add(id);
    const parentId = partParentMap.get(id);
    const vis = part.visible && (parentId !== undefined ? resolve(parentId) : true);
    visiting.delete(id);
    cache.set(id, vis);
    return vis;
  };
  for (let i = 0; i < parts.length; i++) resolve(parts[i]!.id);
  return cache;
}

/** 沿祖先链累乘宿主级 PartOpacity 覆盖值，使父部件切换动画能级联隐藏子部件网格。 */
export function computePartOpacityMap(
  parts: readonly Part[],
  partParentMap: Map<string, string>,
  partOpacities: Record<string, number>,
): Map<string, number> {
  const cache = new Map<string, number>();
  const visiting = new Set<string>();
  const resolve = (id: string): number => {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    if (visiting.has(id)) return 1;
    visiting.add(id);
    const selfOp = partOpacities[id] !== undefined ? clamp01(partOpacities[id]!) : 1;
    const parentId = partParentMap.get(id);
    const effective = selfOp * (parentId !== undefined ? resolve(parentId) : 1);
    visiting.delete(id);
    cache.set(id, effective);
    return effective;
  };
  for (let i = 0; i < parts.length; i++) resolve(parts[i]!.id);
  return cache;
}

function collectPartMaskMeshes(
  part: Part,
  partMap: Map<string, Part>,
  seen = new Set<string>(),
): string[] {
  if (seen.has(part.id)) return [];
  seen.add(part.id);
  const out: string[] = [];
  for (let i = 0; i < part.children.length; i++) {
    const ch = part.children[i]!;
    if (ch.kind === 'mesh') out.push(ch.id);
    else {
      const sub = partMap.get(ch.id);
      if (sub) out.push(...collectPartMaskMeshes(sub, partMap, seen));
    }
  }
  return out;
}

export function expandCompositeMasks(comp: Composite, partMap: Map<string, Part>): string[] {
  const out = [...comp.maskedBy];
  for (let i = 0; i < comp.maskedByParts.length; i++) {
    const p = partMap.get(comp.maskedByParts[i]!);
    if (p) out.push(...collectPartMaskMeshes(p, partMap));
  }
  return out;
}

export function deformerState(
  d: Deformer,
  values: Record<string, number>,
  paramMap: Map<string, Parameter>,
): ChannelState {
  const st: ChannelState = {
    drawOrder: 0,
    opacity: d.opacity,
    multiply: { ...d.multiply },
    screen: { ...d.screen },
    flipX: d.kind === 'rotation' ? d.flipX : false,
    flipY: d.kind === 'rotation' ? d.flipY : false,
    glueIntensity: 1,
  };
  applyChannels(d.channels, values, paramMap, st);
  return st;
}

export function meshState(
  mesh: ArtMesh,
  values: Record<string, number>,
  paramMap: Map<string, Parameter>,
): ChannelState {
  const st: ChannelState = {
    drawOrder: mesh.drawOrder,
    opacity: mesh.opacity,
    multiply: { ...mesh.multiply },
    screen: { ...mesh.screen },
    flipX: false,
    flipY: false,
    glueIntensity: 1,
  };
  applyChannels(mesh.channels, values, paramMap, st);
  return st;
}

export function partState(
  part: Part,
  values: Record<string, number>,
  paramMap: Map<string, Parameter>,
): ChannelState {
  const st: ChannelState = {
    drawOrder: part.drawOrder,
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    flipX: false,
    flipY: false,
    glueIntensity: 1,
  };
  applyChannels(part.channels, values, paramMap, st);
  return st;
}

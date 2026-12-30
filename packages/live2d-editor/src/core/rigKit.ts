/**
 * 人机共用的商业级 Live2D 建模与动画构建器（纯 TS，浏览器/服务端通用）。
 *
 * 封装高表现力绑定原语：
 * - `generateDenseMeshForLayer`：支持 contour/ribbon/grid 三种密网格剖分，确保长飘带/广袖/裙摆大跨度弯曲不折纸。
 * - `createWarpGrid` / `deformWarpKeyform`：基于高阶变形函数生成无损 rest 姿态的弯曲变形器。
 * - `createRotationDeformer` / `setRotationKeyforms`：多级链式旋转变形器。
 * - `addMeshVertexKeyforms` / `addMeshBlendShape`：直绑 ArtMesh 顶点关键形与加法混合形。
 * - `setOpacityKeyforms`：统一配置 ArtMesh / Part 透明度差分关键形。
 * - `createProximityGlue`：按顶点邻近距离自动生成权重渐变 Glue 缝合。
 * - `buildSmoothLoopCurve`：生成 30fps 首尾无缝闭合的三次贝塞尔动作曲线。
 */

import { evaluateProject, worldToParentLocal } from './eval';
import { generateMeshFromAlpha, type UvRect } from './meshGen';
import type {
  ArtMesh,
  BlendBinding,
  ChannelValue,
  Curve,
  CurveSegment,
  Glue,
  GluePair,
  KeyAxis,
  KeyCell,
  LatticePoints,
  Live2dProject,
  MeshGeometry,
  MeshOffsets,
  MeshShape,
  Part,
  PhysicsGroup,
  PhysicsSource,
  Pivot,
  Rgb,
  RotationDeformer,
  WarpDeformer,
} from './model';
import { RGB_BLACK, RGB_WHITE } from './model';

export interface Rect2D {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DenseMeshOptions {
  mode?: 'contour' | 'ribbon' | 'grid';
  alphaThreshold?: number;
  cols?: number;
  rows?: number;
  offsetX?: number;
  offsetY?: number;
  uvRect?: UvRect;
  padding?: number;
}

/** 从 Straight RGBA 生成密细分三角网格；统一走 SDF+CDT 管线，杜绝规则方格阶梯边。 */
export function generateDenseMeshForLayer(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  opts: DenseMeshOptions = {},
): MeshGeometry {
  const mode = opts.mode ?? 'contour';
  const preset = mode === 'ribbon' ? 'ribbon' : mode === 'grid' ? 'standard' : 'auto';
  const stepX = opts.cols ? width / Math.max(2, opts.cols) : undefined;
  const stepY = opts.rows ? height / Math.max(2, opts.rows) : undefined;
  const hintStep =
    stepX !== undefined && stepY !== undefined
      ? Math.min(stepX, stepY)
      : stepX ?? stepY;
  return generateMeshFromAlpha(rgba, width, height, {
    alphaThreshold: opts.alphaThreshold ?? 12,
    preset,
    boundaryStep: hintStep !== undefined ? Math.max(4, hintStep) : undefined,
    interiorStep: hintStep !== undefined ? Math.max(5, hintStep * 1.15) : undefined,
    offsetX: opts.offsetX ?? 0,
    offsetY: opts.offsetY ?? 0,
    uvRect: opts.uvRect,
    outerMargin: opts.padding ?? 2,
  });
}

/** 生成规则矩形控制格点（行主序：(rows+1)*(cols+1) 个二维顶点）。 */
export function buildRegularLattice(rect: Rect2D, rows: number, cols: number): number[] {
  const pts: number[] = [];
  for (let r = 0; r <= rows; r++) {
    const v = r / rows;
    const y = rect.y + v * rect.height;
    for (let c = 0; c <= cols; c++) {
      const u = c / cols;
      pts.push(rect.x + u * rect.width, y);
    }
  }
  return pts;
}

/** 创建一个静止态精确对齐 rect 的弯曲变形器。 */
export function createWarpGrid(
  id: string,
  name: string,
  rect: Rect2D,
  rows: number,
  cols: number,
  parent: string | null = null,
  part: string | null = null,
): WarpDeformer {
  const r = Math.max(1, Math.round(rows));
  const c = Math.max(1, Math.round(cols));
  return {
    kind: 'warp',
    id,
    name,
    parent,
    part,
    rows: r,
    columns: c,
    bilinear: false,
    lattice: {
      axes: [],
      cells: [{ coordinate: [], form: { points: buildRegularLattice(rect, r, c) } }],
    },
    channels: {},
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: true,
    visible: true,
    enabled: true,
    shapes: [],
  };
}

function enumerateCoords(axes: readonly KeyAxis[]): number[][] {
  if (axes.length === 0) return [[]];
  const out: number[][] = [];
  const cur = new Array<number>(axes.length).fill(0);
  const walk = (depth: number) => {
    if (depth === axes.length) {
      out.push([...cur]);
      return;
    }
    const len = axes[depth]!.keys.length;
    for (let i = 0; i < len; i++) {
      cur[depth] = i;
      walk(depth + 1);
    }
  };
  walk(0);
  return out;
}

/** 用参数驱动位移函数填充弯曲变形器笛卡尔积关键形（最多 2 条轴以符合正交约束）。 */
export function deformWarpKeyform(
  warp: WarpDeformer,
  rect: Rect2D,
  axes: readonly KeyAxis[],
  evaluator: (u: number, v: number, x: number, y: number, params: Record<string, number>) => [number, number],
): void {
  if (axes.length > 2) {
    throw new Error(`弯曲变形器 "${warp.id}" 绑定超过 2 条参数轴（违反正交约束）`);
  }
  const coords = enumerateCoords(axes);
  const cells: KeyCell<LatticePoints>[] = coords.map((coord) => {
    const paramVals: Record<string, number> = {};
    for (let a = 0; a < axes.length; a++) {
      paramVals[axes[a]!.parameter] = axes[a]!.keys[coord[a]!]!;
    }
    const points: number[] = [];
    for (let r = 0; r <= warp.rows; r++) {
      const v = r / warp.rows;
      const y = rect.y + v * rect.height;
      for (let c = 0; c <= warp.columns; c++) {
        const u = c / warp.columns;
        const x = rect.x + u * rect.width;
        const [dx, dy] = evaluator(u, v, x, y, paramVals);
        points.push(x + dx, y + dy);
      }
    }
    return { coordinate: coord, form: { points } };
  });
  warp.lattice = { axes: axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })), cells };
}

/** 创建一个静止态固定在 (pivotX, pivotY) 的旋转变形器。 */
export function createRotationDeformer(
  id: string,
  name: string,
  pivotX: number,
  pivotY: number,
  parent: string | null = null,
  part: string | null = null,
  baseAngle = 0,
): RotationDeformer {
  return {
    kind: 'rotation',
    id,
    name,
    parent,
    part,
    baseAngle,
    pivot: {
      axes: [],
      cells: [{ coordinate: [], form: { x: pivotX, y: pivotY, angle: 0, scale: 1 } }],
    },
    flipX: false,
    flipY: false,
    channels: {},
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: true,
    visible: true,
    enabled: true,
    shapes: [],
  };
}

/** 用参数驱动函数批量设置旋转变形器关键形（最多 2 条轴）。 */
export function setRotationKeyforms(
  rot: RotationDeformer,
  axes: readonly KeyAxis[],
  evaluator: (params: Record<string, number>) => Pivot,
): void {
  if (axes.length > 2) {
    throw new Error(`旋转变形器 "${rot.id}" 绑定超过 2 条参数轴（违反正交约束）`);
  }
  const coords = enumerateCoords(axes);
  const cells: KeyCell<Pivot>[] = coords.map((coord) => {
    const paramVals: Record<string, number> = {};
    for (let a = 0; a < axes.length; a++) {
      paramVals[axes[a]!.parameter] = axes[a]!.keys[coord[a]!]!;
    }
    return { coordinate: coord, form: evaluator(paramVals) };
  });
  rot.pivot = { axes: axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })), cells };
}

/** 为 ArtMesh 直接写入精细顶点位移关键形（适用于眼睑压弯、口型塑形、眉弓变化）。 */
export function addMeshVertexKeyforms(
  mesh: ArtMesh,
  axes: readonly KeyAxis[],
  evaluator: (x: number, y: number, u: number, v: number, idx: number, params: Record<string, number>) => [number, number],
): void {
  if (!mesh.geometry) throw new Error(`网格 "${mesh.id}" 缺少 geometry`);
  if (axes.length > 2) {
    throw new Error(`网格 "${mesh.id}" 绑定超过 2 条参数轴（违反正交约束）`);
  }
  const pos = mesh.geometry.positions;
  const uvs = mesh.geometry.uvs;
  const vCount = pos.length / 2;
  const coords = enumerateCoords(axes);
  const cells: KeyCell<MeshOffsets>[] = coords.map((coord) => {
    const paramVals: Record<string, number> = {};
    for (let a = 0; a < axes.length; a++) {
      paramVals[axes[a]!.parameter] = axes[a]!.keys[coord[a]!]!;
    }
    const deltas = new Array<number>(pos.length);
    for (let i = 0; i < vCount; i++) {
      const [dx, dy] = evaluator(pos[i * 2]!, pos[i * 2 + 1]!, uvs[i * 2] ?? 0, uvs[i * 2 + 1] ?? 0, i, paramVals);
      deltas[i * 2] = dx;
      deltas[i * 2 + 1] = dy;
    }
    return { coordinate: coord, form: { deltas } };
  });
  mesh.offsets = { axes: axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })), cells };
}

/**
 * 为 ArtMesh 追加一个加法 BlendShape（中性键位处贡献恒为 0）。
 * 通道属性（opacity/drawOrder/multiply/screen）默认继承宿主网格基线，
 * 以对齐 eval.ts 的绝对目标值混合语义，避免激活 BlendShape 时网格变透明或变黑。
 */
export function addMeshBlendShape(
  mesh: ArtMesh,
  parameter: string,
  keys: readonly number[],
  neutralIndex: number,
  evaluator: (x: number, y: number, u: number, v: number, idx: number, value: number) => {
    dx: number;
    dy: number;
    opacity?: number;
    drawOrder?: number;
    multiply?: Rgb;
    screen?: Rgb;
  },
): void {
  if (!mesh.geometry) throw new Error(`网格 "${mesh.id}" 缺少 geometry`);
  const pos = mesh.geometry.positions;
  const uvs = mesh.geometry.uvs;
  const vCount = pos.length / 2;
  const shapes: (MeshShape | null)[] = keys.map((val, kIdx) => {
    if (kIdx === neutralIndex) return null;
    const deltas = new Array<number>(pos.length);
    let opacity = mesh.opacity;
    let drawOrder = mesh.drawOrder;
    let multiply: Rgb = { ...mesh.multiply };
    let screen: Rgb = { ...mesh.screen };
    for (let i = 0; i < vCount; i++) {
      const res = evaluator(pos[i * 2]!, pos[i * 2 + 1]!, uvs[i * 2] ?? 0, uvs[i * 2 + 1] ?? 0, i, val);
      deltas[i * 2] = res.dx;
      deltas[i * 2 + 1] = res.dy;
      if (i === 0) {
        if (res.opacity !== undefined) opacity = res.opacity;
        if (res.drawOrder !== undefined) drawOrder = res.drawOrder;
        if (res.multiply !== undefined) multiply = { ...res.multiply };
        if (res.screen !== undefined) screen = { ...res.screen };
      }
    }
    return {
      deltas,
      drawOrder,
      opacity,
      multiply,
      screen,
    };
  });
  const binding: BlendBinding<MeshShape> = {
    parameter,
    keys: [...keys],
    neutralIndex,
    shapes,
    limits: [],
  };
  mesh.shapes.push(binding);
}

/** 为 ArtMesh 或 Part 写入 OPACITY 通道关键形（用于闭眼差分、白气/泡泡/星光淡入淡出）。 */
export function setOpacityKeyforms(
  target: Pick<ArtMesh | Part, 'channels'>,
  parameter: string,
  keys: readonly number[],
  opacities: readonly number[],
): void {
  if (keys.length !== opacities.length || keys.length === 0) {
    throw new Error('setOpacityKeyforms 的 keys 与 opacities 长度必须一致且非空');
  }
  const cells: KeyCell<ChannelValue>[] = keys.map((_, i) => ({
    coordinate: [i],
    form: { kind: 'scalar', value: Math.max(0, Math.min(1, opacities[i]!)) },
  }));
  target.channels.OPACITY = {
    axes: [{ parameter, keys: [...keys] }],
    cells,
  };
}

/** 提取仅被单一三角形引用的边界环顶点下标，防止 Glue 强拽内部孤立顶点导致翻面。 */
function collectBoundaryVertices(indices: readonly number[], vertexCount: number): number[] {
  const edgeCounts = new Map<string, number>();
  const addEdge = (u: number, v: number) => {
    const a = u < v ? u : v;
    const b = u < v ? v : u;
    const key = `${a}:${b}`;
    edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
  };
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    addEdge(a, b);
    addEdge(b, c);
    addEdge(c, a);
  }
  const verts = new Set<number>();
  for (const [key, count] of edgeCounts.entries()) {
    if (count !== 1) continue;
    const sep = key.indexOf(':');
    verts.add(Number(key.slice(0, sep)));
    verts.add(Number(key.slice(sep + 1)));
  }
  if (verts.size === 0) {
    const all: number[] = [];
    for (let i = 0; i < vertexCount; i++) all.push(i);
    return all;
  }
  return [...verts];
}

export interface ProximityGlueOptions {
  /** 传入所属 project 后自动在默认姿态世界空间匹配跨 Deformer 顶点。 */
  project?: Live2dProject;
  /** 可选直接提供两块网格的世界像素坐标，优先于 project 求值。 */
  worldPosA?: readonly number[];
  worldPosB?: readonly number[];
  maxDistance?: number;
  maxPairs?: number;
  weightA?: number;
  weightB?: number;
  /** 默认 true：仅匹配边界环顶点以防重叠内部顶点被拉翻。 */
  boundaryOnly?: boolean;
  /** 可选关节中心过滤，仅保留距关节中心 <= jointRadius 的候选点。 */
  jointCenter?: readonly [number, number];
  jointRadius?: number;
}

/** 自动匹配两块网格边界邻近顶点并生成带距离衰减权重的 Glue 缝合对象。 */
export function createProximityGlue(
  id: string,
  meshA: ArtMesh,
  meshB: ArtMesh,
  opts: ProximityGlueOptions = {},
): Glue | null {
  if (!meshA.geometry || !meshB.geometry) return null;
  let posA: readonly number[] = opts.worldPosA ?? meshA.geometry.positions;
  let posB: readonly number[] = opts.worldPosB ?? meshB.geometry.positions;
  if (!opts.worldPosA && !opts.worldPosB && opts.project) {
    const scene = evaluateProject(opts.project, opts.project.restPose, { skipGlues: true, bypassCache: true });
    posA = scene.meshes[meshA.id]?.positions ?? posA;
    posB = scene.meshes[meshB.id]?.positions ?? posB;
  }
  const countA = Math.floor(posA.length / 2);
  const countB = Math.floor(posB.length / 2);
  const maxDist = opts.maxDistance ?? 32;
  const maxDistSq = maxDist * maxDist;
  const maxPairs = opts.maxPairs ?? 48;
  const baseWA = opts.weightA ?? 0.25;
  const baseWB = opts.weightB ?? 0.25;
  const boundaryOnly = opts.boundaryOnly !== false;
  const jc = opts.jointCenter;
  const jrSq = opts.jointRadius !== undefined ? opts.jointRadius * opts.jointRadius : Infinity;

  const listA = boundaryOnly ? collectBoundaryVertices(meshA.geometry.indices, countA) : Array.from({ length: countA }, (_, i) => i);
  const listB = boundaryOnly ? collectBoundaryVertices(meshB.geometry.indices, countB) : Array.from({ length: countB }, (_, i) => i);

  const candidates: Array<GluePair & { distSq: number }> = [];
  for (const a of listA) {
    const ax = posA[a * 2]!;
    const ay = posA[a * 2 + 1]!;
    if (jc) {
      const dj = (ax - jc[0]) * (ax - jc[0]) + (ay - jc[1]) * (ay - jc[1]);
      if (dj > jrSq) continue;
    }
    let bestB = -1;
    let bestD = maxDistSq;
    for (const b of listB) {
      const dx = ax - posB[b * 2]!;
      const dy = ay - posB[b * 2 + 1]!;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        bestB = b;
      }
    }
    if (bestB >= 0) {
      const falloff = Math.max(0.15, 1 - Math.sqrt(bestD) / maxDist);
      candidates.push({ a, b: bestB, weightA: baseWA * falloff, weightB: baseWB * falloff, distSq: bestD });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((x, y) => x.distSq - y.distSq);
  const pairs: GluePair[] = candidates.slice(0, maxPairs).map(({ a, b, weightA, weightB }) => ({ a, b, weightA, weightB }));
  return {
    id,
    meshA: meshA.id,
    meshB: meshB.id,
    pairs,
    channels: {},
    intensity: 1,
  };
}

export type PhysicsPresetKind =
  | 'hair'
  | 'hair_long'
  | 'ribbon'
  | 'sleeve'
  | 'cloth'
  | 'charm'
  | 'wing_feather'
  | 'elastic_bounce'
  | 'ear_bounce';

const PHYSICS_PRESET_TUNING: Record<
  PhysicsPresetKind,
  { scale: number; segments: Array<{ length: number; mobility: number; delay: number; acceleration: number }> }
> = {
  hair: {
    scale: 16,
    segments: [
      { length: 8, mobility: 0.92, delay: 0.78, acceleration: 1.15 },
      { length: 10, mobility: 0.88, delay: 0.88, acceleration: 1.35 },
    ],
  },
  hair_long: {
    scale: 20,
    segments: [
      { length: 9, mobility: 0.94, delay: 0.74, acceleration: 1.12 },
      { length: 11, mobility: 0.9, delay: 0.86, acceleration: 1.28 },
      { length: 13, mobility: 0.86, delay: 0.94, acceleration: 1.45 },
    ],
  },
  ribbon: {
    scale: 22,
    segments: [
      { length: 10, mobility: 0.95, delay: 0.72, acceleration: 1.2 },
      { length: 12, mobility: 0.92, delay: 0.86, acceleration: 1.4 },
      { length: 12, mobility: 0.88, delay: 0.95, acceleration: 1.5 },
    ],
  },
  sleeve: {
    scale: 18,
    segments: [
      { length: 9, mobility: 0.88, delay: 0.82, acceleration: 1.1 },
      { length: 11, mobility: 0.84, delay: 0.92, acceleration: 1.25 },
    ],
  },
  cloth: {
    scale: 14,
    segments: [
      { length: 10, mobility: 0.82, delay: 0.85, acceleration: 1.05 },
      { length: 12, mobility: 0.78, delay: 0.92, acceleration: 1.15 },
    ],
  },
  charm: {
    scale: 24,
    segments: [
      { length: 7, mobility: 0.96, delay: 0.65, acceleration: 1.35 },
      { length: 9, mobility: 0.93, delay: 0.78, acceleration: 1.55 },
    ],
  },
  wing_feather: {
    scale: 18,
    segments: [
      { length: 10, mobility: 0.84, delay: 0.8, acceleration: 1.08 },
      { length: 12, mobility: 0.88, delay: 0.9, acceleration: 1.22 },
      { length: 11, mobility: 0.92, delay: 0.96, acceleration: 1.32 },
    ],
  },
  elastic_bounce: {
    scale: 20,
    segments: [
      { length: 6, mobility: 0.98, delay: 0.58, acceleration: 1.65 },
      { length: 7, mobility: 0.94, delay: 0.7, acceleration: 1.45 },
    ],
  },
  ear_bounce: {
    scale: 19,
    segments: [
      { length: 7, mobility: 0.96, delay: 0.62, acceleration: 1.55 },
      { length: 8, mobility: 0.91, delay: 0.74, acceleration: 1.35 },
    ],
  },
};

/** 创建商业物理摆链预设；默认 X 输入 / ANGLE 输出保持零 `.cmo3` 导出损耗，按需支持 Y 轴回弹。 */
export function createPhysicsPreset(
  kind: PhysicsPresetKind,
  id: string,
  name: string,
  inputParams: readonly string[],
  outputParams: readonly string[],
  opts: { scale?: number; weight?: number; inputSource?: PhysicsSource; outputSource?: PhysicsSource } = {},
): PhysicsGroup {
  const tuning = PHYSICS_PRESET_TUNING[kind];
  const scale = opts.scale ?? tuning.scale;
  const weight = opts.weight ?? 100;
  const inputSource: PhysicsSource = opts.inputSource ?? 'X';
  const outputSource: PhysicsSource = opts.outputSource ?? 'ANGLE';
  const segCount = tuning.segments.length;
  return {
    id,
    name,
    normalization: {
      positionMin: -10,
      positionDefault: 0,
      positionMax: 10,
      angleMin: -10,
      angleDefault: 0,
      angleMax: 10,
    },
    inputs: inputParams.map((parameter) => ({
      parameter,
      source: inputSource,
      weight: Math.round(100 / Math.max(1, inputParams.length)),
      reflect: false,
    })),
    outputs: outputParams.map((parameter, idx) => ({
      parameter,
      source: outputSource,
      vertex: Math.min(segCount, Math.max(1, idx + 1)),
      scale,
      weight,
      reflect: false,
    })),
    segments: tuning.segments.map((s) => ({ ...s })),
  };
}

export interface LoopKeyframe {
  time: number;
  value: number;
  easing?: 'smooth' | 'linear' | 'overshoot' | 'snappy' | 'stepped';
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/**
 * 将关键帧序列编排为首尾无缝闭合的三次贝塞尔 `Curve`。
 * 支持 `smooth`、`overshoot`（过冲回弹）、`snappy`（利落眨眼/转折）、`linear` 与 `stepped`。
 */
export function buildSmoothLoopCurve(
  parameter: string,
  duration: number,
  keyframes: readonly LoopKeyframe[],
  opts: { clampMin?: number; clampMax?: number; loop?: boolean } = {},
): Curve {
  if (keyframes.length === 0) {
    return { parameter, startTime: 0, startValue: 0, segments: [], fadeIn: null, fadeOut: null };
  }
  const clampVal = (v: number) => {
    let out = v;
    if (opts.clampMin !== undefined && out < opts.clampMin) out = opts.clampMin;
    if (opts.clampMax !== undefined && out > opts.clampMax) out = opts.clampMax;
    return out;
  };
  const loop = opts.loop ?? true;
  const sorted = [...keyframes]
    .sort((a, b) => a.time - b.time)
    .map((k) => ({ time: Math.max(0, Math.min(duration, k.time)), value: clampVal(k.value), easing: k.easing ?? 'smooth' }));
  if (sorted[0]!.time > 1e-4) sorted.unshift({ time: 0, value: sorted[0]!.value, easing: sorted[0]!.easing });
  if (sorted[sorted.length - 1]!.time < duration - 1e-4) {
    sorted.push({ time: duration, value: loop ? sorted[0]!.value : sorted[sorted.length - 1]!.value, easing: 'smooth' });
  } else if (loop) {
    sorted[sorted.length - 1]!.value = sorted[0]!.value;
  }

  const segments: CurveSegment[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    const dt = b.time - a.time;
    if (dt <= 1e-5) continue;
    const mode = b.easing;
    if (mode === 'linear') {
      segments.push({ kind: 'linear', time: round4(b.time), value: round4(b.value) });
    } else if (mode === 'stepped') {
      segments.push({ kind: 'stepped', time: round4(b.time), value: round4(b.value) });
    } else if (mode === 'overshoot') {
      const dv = b.value - a.value;
      segments.push({
        kind: 'bezier',
        time: round4(b.time),
        value: round4(b.value),
        c1Time: round4(a.time + dt * 0.3),
        c1Value: round4(clampVal(a.value + dv * 0.25)),
        c2Time: round4(a.time + dt * 0.68),
        c2Value: round4(clampVal(b.value + dv * 0.22)),
      });
    } else if (mode === 'snappy') {
      segments.push({
        kind: 'bezier',
        time: round4(b.time),
        value: round4(b.value),
        c1Time: round4(a.time + dt * 0.12),
        c1Value: round4(a.value),
        c2Time: round4(a.time + dt * 0.35),
        c2Value: round4(b.value),
      });
    } else {
      segments.push({
        kind: 'bezier',
        time: round4(b.time),
        value: round4(b.value),
        c1Time: round4(a.time + dt / 3),
        c1Value: round4(a.value),
        c2Time: round4(a.time + (dt * 2) / 3),
        c2Value: round4(b.value),
      });
    }
  }

  return {
    parameter,
    startTime: round4(sorted[0]!.time),
    startValue: round4(sorted[0]!.value),
    segments,
    fadeIn: null,
    fadeOut: null,
  };
}

export interface BackdropOverscanOptions {
  /** 指定要放大的变形器 ID（优先级高于 meshIds）。 */
  deformerId?: string;
  /** 指定要放大的背景网格 ID 列表；省略时自动识别覆盖画布 >=92% 的满幅背景层。 */
  meshIds?: readonly string[];
  /** 显式安全放大倍率；省略时根据 maxTiltDeg/maxPanPct/marginPct/minZoom 自动推导。 */
  scale?: number;
  /** 预期最大镜头倾角（度），默认 4。 */
  maxTiltDeg?: number;
  /** 预期最大单向平移比例（占画布边长），默认 0.03。 */
  maxPanPct?: number;
  /** 额外安全余量比例，默认 0.02。 */
  marginPct?: number;
  /** 镜头最小缩放倍率（例如 0.875 表示拉远 12.5%），默认 1。 */
  minZoom?: number;
}

export interface BackdropOverscanResult {
  appliedScale: number;
  affectedDeformers: string[];
  affectedMeshes: string[];
}

/**
 * 为满幅背景或背景变形器施加安全留边放大（Overscan），防止镜头倾角/平移/拉远时露出画布底边。
 * 未指定 scale 时按旋转外接矩形包络公式计算最小安全倍率。
 */
export function applyBackdropOverscan(
  project: Live2dProject,
  opts: BackdropOverscanOptions = {},
): BackdropOverscanResult {
  const W = Math.max(1, project.canvas.width);
  const H = Math.max(1, project.canvas.height);
  const rad = ((opts.maxTiltDeg ?? 4) * Math.PI) / 180;
  const aspect = Math.max(H / W, W / H);
  const rotScale = Math.cos(rad) + aspect * Math.sin(rad);
  const minZoom = Math.max(0.25, opts.minZoom ?? 1);
  const computedScale = (rotScale + (opts.maxPanPct ?? 0.03) * 2 + (opts.marginPct ?? 0.02)) / minZoom;
  const scale = opts.scale !== undefined && Number.isFinite(opts.scale) ? opts.scale : round4(computedScale);

  const affectedDeformers: string[] = [];
  const affectedMeshes: string[] = [];

  if (opts.deformerId) {
    const def = project.deformers.find((d) => d.id === opts.deformerId);
    if (!def) {
      throw new Error(`未找到背景变形器: "${opts.deformerId}"`);
    }
    if (def.kind === 'rotation') {
      for (const cell of def.pivot?.cells ?? []) {
        cell.form.scale *= scale;
      }
    } else {
      for (const cell of def.lattice?.cells ?? []) {
        const pts = cell.form.points;
        const count = Math.floor(pts.length / 2);
        if (count === 0) continue;
        let mx = 0;
        let my = 0;
        for (let i = 0; i < count; i++) {
          mx += pts[i * 2]!;
          my += pts[i * 2 + 1]!;
        }
        mx /= count;
        my /= count;
        for (let i = 0; i < count; i++) {
          pts[i * 2] = mx + (pts[i * 2]! - mx) * scale;
          pts[i * 2 + 1] = my + (pts[i * 2 + 1]! - my) * scale;
        }
      }
    }
    affectedDeformers.push(def.id);
    return { appliedScale: scale, affectedDeformers, affectedMeshes };
  }

  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const targetIds = new Set<string>(opts.meshIds ?? []);
  if (targetIds.size === 0) {
    for (const rm of rest.orderedMeshes) {
      if (!rm.visible || rm.opacity <= 0.1 || rm.positions.length < 4) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i + 1 < rm.positions.length; i += 2) {
        const x = rm.positions[i]!;
        const y = rm.positions[i + 1]!;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      if ((maxX - minX) / W >= 0.92 && (maxY - minY) / H >= 0.92) {
        targetIds.add(rm.id);
      }
    }
  }

  const cx = W * 0.5;
  const cy = H * 0.5;
  for (const mesh of project.meshes) {
    if (!targetIds.has(mesh.id) || !mesh.geometry) continue;
    const worldPos = rest.meshes[mesh.id]?.positions ?? mesh.geometry.positions;
    const basePos = mesh.geometry.positions;
    const vCount = Math.floor(basePos.length / 2);
    for (let i = 0; i < vCount; i++) {
      const wx = worldPos[i * 2]!;
      const wy = worldPos[i * 2 + 1]!;
      const nwx = cx + (wx - cx) * scale;
      const nwy = cy + (wy - cy) * scale;
      if (mesh.parent) {
        const [lx, ly] = worldToParentLocal(project, rest, mesh.parent, nwx, nwy);
        basePos[i * 2] = lx;
        basePos[i * 2 + 1] = ly;
      } else {
        basePos[i * 2] = nwx;
        basePos[i * 2 + 1] = nwy;
      }
    }
    if (mesh.offsets) {
      for (const cell of mesh.offsets.cells) {
        const deltas = cell.form.deltas;
        for (let i = 0; i < deltas.length; i++) {
          deltas[i] = deltas[i]! * scale;
        }
      }
    }
    affectedMeshes.push(mesh.id);
  }

  return { appliedScale: scale, affectedDeformers, affectedMeshes };
}

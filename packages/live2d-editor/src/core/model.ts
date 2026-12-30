/**
 * Live2D 编辑器核心数据模型。
 *
 * 所有结构均为纯 JSON 可序列化、不可变友好的普通对象，直接兼容 Immer patch 与历史栈；
 * 枚举与字段命名对齐 vendor/psd2live 的 RigIR，便于无损往返转换。
 */

import type {
  AdvancedData,
  AssetEntry,
  Authoring,
  CanvasAnnotation,
  Clip,
  HitArea,
  Physics,
  Textures,
} from './modelExtras';

export * from './modelExtras';

export const DEFAULT_DRAW_ORDER = 500;

/** 颜色混合模式（18 种），顺序与 psd2live 及 WebGL 着色器常量严格一致。 */
export const COLOR_BLEND_VALUES = [
  'NORMAL', 'ADD_PREMULTIPLIED', 'MULTIPLY_PREMULTIPLIED',
  'ADD', 'ADD_GLOW', 'DARKEN', 'MULTIPLY', 'COLOR_BURN', 'LINEAR_BURN',
  'LIGHTEN', 'SCREEN', 'COLOR_DODGE', 'OVERLAY', 'SOFT_LIGHT',
  'HARD_LIGHT', 'LINEAR_LIGHT', 'HUE', 'COLOR',
] as const;

export type ColorBlend = (typeof COLOR_BLEND_VALUES)[number];

/** 透明度合成模式（5 种），对应 Porter-Duff 及其拓展覆盖模型。 */
export const ALPHA_BLEND_VALUES = ['OVER', 'ATOP', 'OUT', 'CONJOINT', 'DISJOINT'] as const;

export type AlphaBlend = (typeof ALPHA_BLEND_VALUES)[number];

export type GroupMode = 'PASS_THROUGH' | 'GROUPED' | 'ISOLATED';

export const CHANNEL_VALUES = [
  'DRAW_ORDER', 'OPACITY', 'MULTIPLY_COLOR', 'SCREEN_COLOR', 'FLIP_X', 'FLIP_Y', 'GLUE_INTENSITY',
] as const;

export type Channel = (typeof CHANNEL_VALUES)[number];

/** 线性 RGB 颜色，分量标称区间为 [0, 1]。 */
export interface Rgb {
  red: number;
  green: number;
  blue: number;
}

export const RGB_WHITE: Rgb = { red: 1, green: 1, blue: 1 };
export const RGB_BLACK: Rgb = { red: 0, green: 0, blue: 0 };

export function colorBlendIndex(mode: ColorBlend): number {
  const idx = COLOR_BLEND_VALUES.indexOf(mode);
  if (idx < 0) throw new Error(`未知颜色混合模式: ${String(mode)}`);
  return idx;
}

export function alphaBlendIndex(mode: AlphaBlend): number {
  const idx = ALPHA_BLEND_VALUES.indexOf(mode);
  if (idx < 0) throw new Error(`未知透明度混合模式: ${String(mode)}`);
  return idx;
}

export interface Canvas {
  width: number;
  height: number;
  originX: number;
  originY: number;
  pixelsPerUnit: number | null;
}

export interface Parameter {
  id: string;
  name: string;
  min: number;
  max: number;
  default: number;
  /** true 表示驱动加法混合形而非笛卡尔积关键形网格。 */
  blend: boolean;
  /** true 表示越界时按范围回绕而非钳制。 */
  repeat: boolean;
  /** 离散吸附键值；null 表示连续参数。 */
  keys: number[] | null;
}

export interface ParameterLink {
  horizontal: string;
  vertical: string;
}

export type GroupLabel =
  | { kind: 'none' }
  | { kind: 'preset'; name: string }
  | { kind: 'custom'; argb: number };

export type ParameterNode =
  | { kind: 'param'; id: string }
  | {
      kind: 'group';
      id: string;
      name: string;
      open: boolean;
      children: ParameterNode[];
      label: GroupLabel;
    };

export interface ParameterRole {
  role: string;
  parameters: string[];
}

export type ChildRef = { kind: 'part'; id: string } | { kind: 'mesh'; id: string };

/** 单条参数轴及其升序关键点。 */
export interface KeyAxis {
  parameter: string;
  keys: number[];
}

/** 网格上某一格点处的关键形载荷；coordinate 为各轴关键点下标。 */
export interface KeyCell<F> {
  coordinate: number[];
  form: F;
}

/** 多参数笛卡尔积关键形表；可稀疏存储，缺失格点在运行时视为零形变。 */
export interface KeyGrid<F> {
  axes: KeyAxis[];
  cells: KeyCell<F>[];
}

export interface MeshOffsets {
  deltas: number[];
}

export interface LatticePoints {
  points: number[];
}

export interface Pivot {
  x: number;
  y: number;
  angle: number;
  scale: number;
}

export type ChannelValue =
  | { kind: 'scalar'; value: number }
  | { kind: 'color'; color: Rgb }
  | { kind: 'flag'; value: boolean };

export type Channels = Partial<Record<Channel, KeyGrid<ChannelValue>>>;

export interface MeshShape {
  deltas: number[];
  drawOrder: number;
  opacity: number;
  multiply: Rgb;
  screen: Rgb;
}

export interface PartShape {
  drawOrder: number;
  opacity: number;
  multiply: Rgb;
  screen: Rgb;
}

export interface LatticeShape {
  points: number[];
  opacity: number;
  multiply: Rgb;
  screen: Rgb;
}

export interface PivotShape {
  x: number;
  y: number;
  angle: number;
  scale: number;
  flipX: boolean;
  flipY: boolean;
  opacity: number;
  multiply: Rgb;
  screen: Rgb;
}

export interface BlendLimitPoint {
  value: number;
  weight: number;
}

export interface BlendLimit {
  parameter: string;
  points: BlendLimitPoint[];
}

/** 单个参数的加法混合形绑定；neutralIndex 处贡献恒为零。 */
export interface BlendBinding<S> {
  parameter: string;
  keys: number[];
  neutralIndex: number;
  shapes: (S | null)[];
  limits: BlendLimit[];
}

export interface Composite {
  blend: ColorBlend;
  alphaBlend: AlphaBlend;
  maskedBy: string[];
  maskedByParts: string[];
  invertMask: boolean;
  opacity: number;
  multiply: Rgb;
  screen: Rgb;
}

export interface Part {
  id: string;
  name: string;
  children: ChildRef[];
  visible: boolean;
  sketch: boolean;
  selectable: boolean;
  groupMode: GroupMode;
  drawOrder: number;
  channels: Channels;
  composite: Composite;
  shapes: BlendBinding<PartShape>[];
}

interface DeformerBase {
  id: string;
  name: string;
  parent: string | null;
  part: string | null;
  channels: Channels;
  opacity: number;
  multiply: Rgb;
  screen: Rgb;
  selectable: boolean;
  visible: boolean;
  enabled: boolean;
}

export interface WarpDeformer extends DeformerBase {
  kind: 'warp';
  rows: number;
  columns: number;
  bilinear: boolean;
  lattice: KeyGrid<LatticePoints> | null;
  shapes: BlendBinding<LatticeShape>[];
  /** 编辑器专用的贝塞尔编辑手柄细分；运行时与导出只消费烘焙后的 lattice。 */
  bezierRows?: number;
  bezierCols?: number;
  bezierPoints?: KeyGrid<LatticePoints> | null;
}

export interface RotationDeformer extends DeformerBase {
  kind: 'rotation';
  baseAngle: number;
  pivot: KeyGrid<Pivot> | null;
  flipX: boolean;
  flipY: boolean;
  shapes: BlendBinding<PivotShape>[];
  handleLength?: number | null;
}

export type Deformer = WarpDeformer | RotationDeformer;

export interface MeshGeometry {
  positions: number[];
  uvs: number[];
  indices: number[];
}

export interface ArtMesh {
  id: string;
  name: string;
  parent: string | null;
  blend: ColorBlend;
  alphaBlend: AlphaBlend;
  maskedBy: string[];
  invertMask: boolean;
  geometry: MeshGeometry | null;
  offsets: KeyGrid<MeshOffsets> | null;
  channels: Channels;
  drawOrder: number;
  opacity: number;
  multiply: Rgb;
  screen: Rgb;
  culling: boolean;
  visible: boolean;
  selectable: boolean;
  textureSource: string | null;
  page: number;
  tile: string | null;
  shapes: BlendBinding<MeshShape>[];
  userData: string;
}

export interface GluePair {
  a: number;
  b: number;
  weightA: number;
  weightB: number;
}

export interface Glue {
  id: string | null;
  meshA: string;
  meshB: string;
  pairs: GluePair[];
  channels: Channels;
  intensity: number;
}

export interface RenderMesh {
  kind: 'mesh';
  id: string;
}

export interface RenderGroup {
  kind: 'group';
  part: string | null;
  drawOrder: number;
  children: RenderNode[];
  channels: Channels;
  composite: Composite | null;
}

export type RenderNode = RenderMesh | RenderGroup;

export interface Live2dProject {
  canvas: Canvas;
  parameters: Parameter[];
  parameterLinks: ParameterLink[];
  parameterTree: ParameterNode[];
  parameterRoles: ParameterRole[];
  parts: Part[];
  rootChildren: ChildRef[];
  rootPart: string | null;
  deformers: Deformer[];
  meshes: ArtMesh[];
  glues: Glue[];
  renderRoot: RenderGroup;
  textures: Textures;
  physics: Physics;
  clips: Clip[];
  restPose: Record<string, number>;
  authoring: Authoring;
  advanced: AdvancedData;
  hitAreas: HitArea[];
  annotations: CanvasAnnotation[];
  assets: AssetEntry[];
}

/** 构造仅包含默认画布与空集合的新项目，避免调用方手拼缺字段。 */
export function createEmptyProject(width = 2048, height = 2048): Live2dProject {
  return {
    canvas: {
      width,
      height,
      originX: width / 2,
      originY: height / 2,
      pixelsPerUnit: null,
    },
    parameters: [],
    parameterLinks: [],
    parameterTree: [],
    parameterRoles: [],
    parts: [],
    rootChildren: [],
    rootPart: null,
    deformers: [],
    meshes: [],
    glues: [],
    renderRoot: {
      kind: 'group',
      part: null,
      drawOrder: DEFAULT_DRAW_ORDER,
      children: [],
      channels: {},
      composite: null,
    },
    textures: {
      pages: [],
      bindings: {},
      tilePages: [],
      tiles: [],
      uvsAddressPages: true,
      alphaThreshold: 1,
      extrude: 2,
      tileArt: [],
    },
    physics: {
      groups: [],
      fps: null,
    },
    clips: [],
    restPose: {},
    authoring: {
      runtime: 'Cubism53',
      rendersFromSourceLayers: false,
      sources: [],
      paths: [],
      vertexGroups: [],
    },
    advanced: {
      virtualBones: [],
      simulations: [],
      colliders: [],
      expressions: [],
      hitAreas: [],
      pose: null,
    },
    hitAreas: [],
    annotations: [],
    assets: [],
  };
}

export function createDefaultComposite(): Composite {
  return {
    blend: 'NORMAL', alphaBlend: 'OVER', maskedBy: [], maskedByParts: [],
    invertMask: false, opacity: 1, multiply: { ...RGB_WHITE }, screen: { ...RGB_BLACK },
  };
}

export function createSingleGrid<F>(form: F): KeyGrid<F> {
  return { axes: [], cells: [{ coordinate: [], form }] };
}

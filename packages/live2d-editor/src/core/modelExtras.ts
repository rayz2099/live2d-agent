/**
 * Live2D 数据模型扩展定义：贴图图集、物理、动作片段、制作元数据、高级模式与画布标注。
 *
 * 从 model.ts 拆分以控制单文件长度；model.ts 统一 re-export 本文件全部类型。
 */

import type { RotationDeformer } from './model';

export type PhysicsSource = 'X' | 'ANGLE' | 'Y';

export type ExpressionBlend = 'ADD' | 'MULTIPLY' | 'OVERWRITE';

export interface TexturePage {
  width: number;
  height: number;
  pngFile?: string;
}

export interface PageSize {
  width: number;
  height: number;
}

export interface TilePlacement {
  page: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
}

export interface SourceRef {
  source: string;
  layer: string;
  stableKey: boolean;
}

export interface TextureTile {
  id: string;
  name: string;
  width: number;
  height: number;
  placement: TilePlacement | null;
  source: SourceRef | null;
  pinned: boolean;
  replaces: string | null;
}

export interface TileArtRef {
  tile: string;
  width: number;
  height: number;
  pngFile?: string;
}

export interface Textures {
  pages: TexturePage[];
  bindings: Record<string, number>;
  tilePages: PageSize[];
  tiles: TextureTile[];
  uvsAddressPages: boolean;
  alphaThreshold: number;
  extrude: number;
  tileArt: TileArtRef[];
}

export interface PhysicsInput {
  parameter: string;
  weight: number;
  source: PhysicsSource;
  reflect: boolean;
}

export interface PhysicsOutput {
  parameter: string;
  /** 1-based 粒子下标，0 为锚点。 */
  vertex: number;
  scale: number;
  weight: number;
  source: PhysicsSource;
  reflect: boolean;
}

export interface PhysicsSegment {
  length: number;
  mobility: number;
  delay: number;
  acceleration: number;
}

export interface PhysicsNormalization {
  positionMin: number;
  positionDefault: number;
  positionMax: number;
  angleMin: number;
  angleDefault: number;
  angleMax: number;
}

export interface PhysicsGroup {
  id: string;
  name: string;
  inputs: PhysicsInput[];
  outputs: PhysicsOutput[];
  segments: PhysicsSegment[];
  normalization: PhysicsNormalization;
}

export interface Physics {
  groups: PhysicsGroup[];
  fps: number | null;
}

export type CurveSegment =
  | { kind: 'linear'; time: number; value: number }
  | {
      kind: 'bezier';
      c1Time: number;
      c1Value: number;
      c2Time: number;
      c2Value: number;
      time: number;
      value: number;
    }
  | { kind: 'stepped'; time: number; value: number }
  | { kind: 'inverseStepped'; time: number; value: number };

export interface Curve {
  parameter: string;
  startTime: number;
  startValue: number;
  segments: CurveSegment[];
  fadeIn: number | null;
  fadeOut: number | null;
}

export type CurveTarget =
  | { kind: 'partOpacity'; part: string }
  | { kind: 'modelOpacity' }
  | { kind: 'eyeBlink' }
  | { kind: 'lipSync' };

export interface TargetCurve {
  target: CurveTarget;
  startTime: number;
  startValue: number;
  segments: CurveSegment[];
  fadeIn: number | null;
  fadeOut: number | null;
}

export interface ClipEvent {
  time: number;
  value: string;
}

export interface Clip {
  id: string;
  name: string;
  group: string;
  file: string;
  duration: number;
  fps: number;
  loop: boolean;
  fadeIn: number | null;
  fadeOut: number | null;
  curves: Curve[];
  events: ClipEvent[];
  targetCurves: TargetCurve[];
  /** true 时贝塞尔控制点时间按段长 1/3、2/3 约束求解。 */
  restrictedBeziers?: boolean;
  /** 可选非破坏动画分层；烘焙结果写回 curves，保持 Cubism 导出兼容。 */
  layers?: AnimationLayer[];
}

export type CameraEasing = 'linear' | 'easeInOut' | 'easeIn' | 'easeOut' | 'stepped';

export interface CameraKeyframe {
  time: number;
  x: number;
  y: number;
  zoom: number;
  rotation?: number;
  easing?: CameraEasing;
}

export interface CameraTrack {
  id: string;
  name: string;
  width: number;
  height: number;
  clipId?: string | null;
  keyframes: CameraKeyframe[];
}

export interface AnimationLayer {
  id: string;
  name: string;
  mode: 'override' | 'additive';
  weight: number;
  enabled: boolean;
  solo?: boolean;
  locked?: boolean;
  curves: Curve[];
}

export interface HitArea {
  id: string;
  name: string;
  meshes: string[];
}

export interface ExpressionParameter {
  parameter: string;
  blend: ExpressionBlend;
  value: number;
}

export interface ExpressionDef {
  id: string;
  name: string;
  fadeIn: number;
  fadeOut: number;
  parameters: ExpressionParameter[];
}

export interface PoseEntry {
  part: string;
  links: string[];
}

export interface PoseDef {
  fadeIn: number;
  groups: PoseEntry[][];
}

export interface SourceLayer {
  key: string;
  name: string;
  groupPath: string;
  left: number;
  top: number;
  width: number;
  height: number;
  visible: boolean;
  present: boolean;
  hash?: string | null;
  empty?: boolean;
  replaced?: boolean;
  ignored?: boolean;
}

export interface SourceFile {
  id: string;
  name: string;
  path: string | null;
  format: string;
  layers: SourceLayer[];
  hash?: string | null;
  lastModified?: number | null;
}

export interface PathPoint {
  a: number;
  b: number;
  c: number;
  wa: number;
  wb: number;
  wc: number;
  corner?: boolean;
}

export interface DeformPath {
  id: string;
  mesh: string;
  points: PathPoint[];
  width: number;
  hardness: number;
  closed: boolean;
  editLevel: number;
  /** 可选父级路径 ID，用于表达分支发束挂载关系。 */
  parentPathId?: string | null;
  /** 挂载到父路径的归一化位置 [0, 1]。 */
  attachT?: number;
  /** 根部锁死开关，避免塑形或跟随拉脱发根。 */
  rootLocked?: boolean;
  /** 各段刚度 [0, 1]（长度 = points.length - 1），越大越抗弯。 */
  segmentStiffness?: number[];
  /** 多网格共用该路径时记录的全部目标网格 ID；烘焙时逐个写入标准关键形。 */
  boundMeshes?: string[];
}

export type ParentInheritanceMode =
  | 'world_space_pin'
  | 'parent_motion_cancel'
  | 'partial_inherit'
  | 'inverse_follow'
  | 'relative_motion';

/** 父级运动部分继承与反向补偿规则，持久化以便重算；运行时结果已烘焙为标准 ArtMesh 关键形。 */
export interface ParentInheritanceRule {
  id: string;
  target: string;
  source: string;
  mode: ParentInheritanceMode;
  translationWeight: number;
  rotationWeight: number;
  translationWeightMap?: string;
  rotationWeightMap?: string;
  rootPinMap?: string;
  parameterIds?: string[];
  blendShapeParam?: string;
  preserveAttachment?: boolean;
  preserveLength?: boolean;
}

export type PhysicsBlendMode =
  | 'animation_only'
  | 'physics_only'
  | 'additive'
  | 'override'
  | 'weighted'
  | 'baked';

/** 物理组与手写动画曲线的混合覆盖策略；非 override/physics_only 模式导出 Cubism 时会显式提示近似损耗。 */
export interface PhysicsBlendOverride {
  groupId: string;
  clipId?: string | null;
  mode: PhysicsBlendMode;
  weight?: number;
  enabled?: boolean;
}

export interface VertexGroup {
  name: string;
  mesh: string;
  kind: string;
  weights: number[];
}

export interface Authoring {
  runtime: string;
  /** 源 .cmo3/.can3 导入时携带的 Cubism EditorEdition 枚举值；本编辑器新建工程为 null/undefined（导出写 10=UNKNOWN）。 */
  editorEdition?: number | null;
  rendersFromSourceLayers: boolean;
  sources: SourceFile[];
  paths: DeformPath[];
  vertexGroups: VertexGroup[];
  /** 可选独立摄影机运镜轨（导出 .can3 时同步首帧构图至 CImageCanvas / VisualDefault）。 */
  cameras?: CameraTrack[];
  /** 可选父级运动继承/抵消规则元数据，产物烘焙为标准 ArtMesh offsets/BlendShape。 */
  inheritanceRules?: ParentInheritanceRule[];
  /** 可选物理组混合覆盖策略（按物理组或片段隔离调优）。 */
  physicsBlendOverrides?: PhysicsBlendOverride[];
}

export interface AdvancedData {
  virtualBones: RotationDeformer[];
  simulations: Record<string, unknown>[];
  colliders: Record<string, unknown>[];
  expressions: ExpressionDef[];
  hitAreas: HitArea[];
  pose: PoseDef | null;
}

/** 画布上的 AI 红线标注（图钉/框选/涂鸦）。 */
export interface CanvasAnnotation {
  id: string;
  kind: 'pin' | 'rect' | 'stroke';
  x: number;
  y: number;
  width?: number;
  height?: number;
  points?: number[];
  text: string;
  targetId?: string;
  paramSnapshot?: Record<string, number>;
}

/** 工作区关联的图像素材元数据，通过 lyid 与 PSD 图层非破坏性同步对齐。 */
export interface AssetEntry {
  assetId: string;
  filename: string;
  lyid?: number;
  blobHash?: string;
  imageUrl?: string;
  width: number;
  height: number;
  left?: number;
  top?: number;
}

/** 将 Photoshop 混合模式映射为 Cubism 5.3 颜色混合枚举，并对无等价项返回显式近似标记。 */
export function mapPsdBlendToCubismBlend(blend: string | undefined): {
  colorBlend:
    | 'NORMAL'
    | 'ADD'
    | 'DARKEN'
    | 'MULTIPLY'
    | 'COLOR_BURN'
    | 'LINEAR_BURN'
    | 'LIGHTEN'
    | 'SCREEN'
    | 'COLOR_DODGE'
    | 'OVERLAY'
    | 'SOFT_LIGHT'
    | 'HARD_LIGHT'
    | 'LINEAR_LIGHT'
    | 'HUE'
    | 'COLOR';
  approximated: boolean;
} {
  switch (blend) {
    case undefined:
    case 'normal':
    case 'pass through':
      return { colorBlend: 'NORMAL', approximated: false };
    case 'multiply':
      return { colorBlend: 'MULTIPLY', approximated: false };
    case 'screen':
      return { colorBlend: 'SCREEN', approximated: false };
    case 'overlay':
      return { colorBlend: 'OVERLAY', approximated: false };
    case 'darken':
      return { colorBlend: 'DARKEN', approximated: false };
    case 'lighten':
      return { colorBlend: 'LIGHTEN', approximated: false };
    case 'color dodge':
      return { colorBlend: 'COLOR_DODGE', approximated: false };
    case 'color burn':
      return { colorBlend: 'COLOR_BURN', approximated: false };
    case 'hard light':
      return { colorBlend: 'HARD_LIGHT', approximated: false };
    case 'soft light':
      return { colorBlend: 'SOFT_LIGHT', approximated: false };
    case 'linear light':
      return { colorBlend: 'LINEAR_LIGHT', approximated: false };
    case 'linear dodge':
      return { colorBlend: 'ADD', approximated: false };
    case 'linear burn':
      return { colorBlend: 'LINEAR_BURN', approximated: false };
    case 'hue':
      return { colorBlend: 'HUE', approximated: false };
    case 'color':
      return { colorBlend: 'COLOR', approximated: false };
    case 'lighter color':
      return { colorBlend: 'LIGHTEN', approximated: true };
    case 'darker color':
      return { colorBlend: 'DARKEN', approximated: true };
    case 'vivid light':
    case 'pin light':
      return { colorBlend: 'HARD_LIGHT', approximated: true };
    default:
      return { colorBlend: 'NORMAL', approximated: true };
  }
}

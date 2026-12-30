/**
 * Live2D Cubism `.moc3` (v1..v6) 语义文档模型与导出契约类型。
 *
 * 与 vendor/psd2live/umamo 的 MocVersion / MocDocument / ExportNotice 严格对齐，
 * 所有数值字段在编码前统一按 IEEE-754 float32 语义处理。
 */

/** `.moc3` 文件头 offset 0x04 处的格式版本字节。 */
export enum MocVersion {
  /** Cubism 3.0–3.2 基础段表（101 槽）。 */
  V30 = 1,
  /** Cubism 3.3 新增 WARP_MODE 槽 101（102 槽）。 */
  V33 = 2,
  /** Cubism 4.0（102 槽）。 */
  V40 = 3,
  /** Cubism 4.2 新增颜色表、ParameterType 与基础 BlendShape（137 槽）。 */
  V42 = 4,
  /** Cubism 5.0 新增逐关键形颜色行索引、Rotation/Part/Glue BlendShape（152 槽）。 */
  V50 = 5,
  /** Cubism 5.3 新增扩展混合模式槽 153 与 Offscreen 离屏渲染槽 152/154..166（167 槽）。 */
  V53 = 6,
}

export const MOC_VERSION_LATEST = MocVersion.V53;

const MOC_VERSION_LABELS: Record<MocVersion, string> = {
  [MocVersion.V30]: 'moc3 v1 / Cubism 3.0-3.2',
  [MocVersion.V33]: 'moc3 v2 / Cubism 3.3',
  [MocVersion.V40]: 'moc3 v3 / Cubism 4.0',
  [MocVersion.V42]: 'moc3 v4 / Cubism 4.2',
  [MocVersion.V50]: 'moc3 v5 / Cubism 5.0',
  [MocVersion.V53]: 'moc3 v6 / Cubism 5.3',
};

/** 校验并还原文件头版本字节；越界直接报错以拒绝损坏文件。 */
export function mocVersionFromByte(byte: number): MocVersion {
  if (byte >= MocVersion.V30 && byte <= MocVersion.V53 && Number.isInteger(byte)) {
    return byte as MocVersion;
  }
  throw new Error(`不支持的 moc3 版本字节: ${byte}`);
}

export function mocVersionLabel(version: MocVersion): string {
  return MOC_VERSION_LABELS[version];
}

/** 将编辑器 runtimeTarget 字符串映射到对应 MocVersion，未知目标直接抛错避免静默降级。 */
export function runtimeTargetToMocVersion(target: string): MocVersion {
  switch (target) {
    case 'NoTarget':
    case 'Cubism53':
      return MocVersion.V53;
    case 'Ayagami':
    case 'Cubism50':
      return MocVersion.V50;
    case 'Cubism42':
      return MocVersion.V42;
    case 'Cubism40':
      return MocVersion.V40;
    case 'Cubism33':
      return MocVersion.V33;
    case 'Cubism30':
      return MocVersion.V30;
    default:
      throw new Error(`不支持的 Cubism 目标版本: ${target}`);
  }
}

/** section 元素类型；ID 为 64B 定长 UTF-8 NUL 填充记录，U64 为运行时零占位槽。 */
export type ElementType = 'U8' | 'I16' | 'I32' | 'U32' | 'U64' | 'F32' | 'ID';

/** section 长度规则；PER_* 按 CountInfo 字段取值，TABLE 按整段切片解释。 */
export type Sizing =
  | 'PER_PART'
  | 'PER_DEFORMER'
  | 'PER_WARP'
  | 'PER_ROTATION'
  | 'PER_DRAWABLE'
  | 'PER_PARAMETER'
  | 'PER_GLUE'
  | 'PER_RENDER_ORDER_GROUP'
  | 'PER_RENDER_ORDER_CHILD'
  | 'PER_OFFSCREEN'
  | 'PER_BLENDSHAPE_WARP'
  | 'PER_BLENDSHAPE_MESH'
  | 'PER_BLENDSHAPE_ROTATION'
  | 'PER_BLENDSHAPE_PART'
  | 'PER_BLENDSHAPE_GLUE'
  | 'PER_PART_FORM'
  | 'PER_WARP_FORM'
  | 'PER_ROTATION_FORM'
  | 'PER_ARTMESH_FORM'
  | 'PER_OFFSCREEN_FORM'
  | 'TABLE';

/** Parameter.Types（v4+ 槽 114）。 */
export enum ParameterType {
  NORMAL = 0,
  BLEND_SHAPE = 1,
}

export interface MocRgb {
  r: number;
  g: number;
  b: number;
}

export interface MocCanvasInfo {
  pixelsPerUnit: number;
  originX: number;
  originY: number;
  width: number;
  height: number;
}

export interface MocParameter {
  id: string;
  minimumValue: number;
  maximumValue: number;
  defaultValue: number;
  /** v4 以前无 Parameter.Types 节，语义上均为 null（视为 NORMAL）。 */
  type: ParameterType | null;
  repeats: boolean;
}

export interface MocKeyformAxis {
  parameterIndex: number;
  keyPositions: Float32Array;
}

export interface MocKeyformBinding {
  index: number;
  axes: MocKeyformAxis[];
}

export function keyformBindingGridSize(binding: MocKeyformBinding): number {
  let size = 1;
  for (let i = 0; i < binding.axes.length; i++) {
    size *= binding.axes[i]!.keyPositions.length;
  }
  return size;
}

export interface MocPart {
  id: string;
  parentPartIndex: number;
  /** 部件语义中 0 代表静态无绑定（固定 1 个关键形）。 */
  keyformBindingIndex: number;
  drawOrderKeyforms: Float32Array;
  isVisible: boolean;
}

export interface MocWarpKeyform {
  controlPoints: Float32Array;
  opacity: number;
  multiplyColor: MocRgb | null;
  screenColor: MocRgb | null;
}

export interface MocWarpDeformer {
  kind: 'warp';
  id: string;
  keyformBindingIndex: number;
  isVisible: boolean;
  isEnabled: boolean;
  parentPartIndex: number;
  parentDeformerIndex: number;
  rows: number;
  columns: number;
  /** 0 为三角剖分，非 0 为双线性四边形（v2+）。 */
  mode: number;
  keyforms: MocWarpKeyform[];
}

export interface MocRotationKeyform {
  originX: number;
  originY: number;
  angle: number;
  scale: number;
  reflectX: boolean;
  reflectY: boolean;
  opacity: number;
  multiplyColor: MocRgb | null;
  screenColor: MocRgb | null;
}

export interface MocRotationDeformer {
  kind: 'rotation';
  id: string;
  keyformBindingIndex: number;
  isVisible: boolean;
  isEnabled: boolean;
  parentPartIndex: number;
  parentDeformerIndex: number;
  baseAngle: number;
  keyforms: MocRotationKeyform[];
}

export type MocDeformer = MocWarpDeformer | MocRotationDeformer;

export interface MocArtMeshKeyform {
  vertexPositions: Float32Array;
  opacity: number;
  drawOrder: number;
  multiplyColor: MocRgb | null;
  screenColor: MocRgb | null;
}

export interface MocArtMesh {
  id: string;
  textureIndex: number;
  constantFlags: number;
  /** v6 槽 153 打包混合值：`colorMode | (alphaMode << 8)`；v5 及以下固定为 0。 */
  extendedBlend: number;
  isVisible: boolean;
  isEnabled: boolean;
  parentPartIndex: number;
  parentDeformerIndex: number;
  vertexUvs: Float32Array;
  triangleIndices: Uint16Array;
  maskDrawableIndices: Int32Array;
  keyformBindingIndex: number;
  keyforms: MocArtMeshKeyform[];
}

export interface MocGlueVertexPair {
  vertexA: number;
  vertexB: number;
  weightA: number;
  weightB: number;
}

export interface MocGlue {
  id: string;
  meshAIndex: number;
  meshBIndex: number;
  keyformBindingIndex: number;
  pairs: MocGlueVertexPair[];
  intensityKeyforms: Float32Array;
}

export interface MocRenderOrderChild {
  /** 0 为 ArtMesh 叶子，1 为子 RenderOrderGroup（index 指向 partIndex）。 */
  kind: number;
  index: number;
  groupIndex: number;
}

export interface MocRenderOrderGroup {
  children: MocRenderOrderChild[];
}

export interface MocOffscreenKeyform {
  opacity: number;
  multiplyColor: MocRgb | null;
  screenColor: MocRgb | null;
}

export interface MocOffscreen {
  ownerPartIndex: number;
  constantFlags: number;
  blendMode: number;
  maskCount: number;
  keyforms: MocOffscreenKeyform[];
  maskIndices: Int32Array;
}

export type MocBlendShapeTarget = 'WARP' | 'ART_MESH' | 'ROTATION' | 'PART';

export interface MocBlendShapeLimit {
  parameterIndex: number;
  keyPositions: Float32Array;
  weights: Float32Array;
}

export type MocBlendShapeKeyform =
  | { kind: 'warp'; form: MocWarpKeyform }
  | { kind: 'mesh'; form: MocArtMeshKeyform }
  | { kind: 'rotation'; form: MocRotationKeyform }
  | { kind: 'part'; drawOrderDelta: number };

export interface MocBlendShape {
  target: MocBlendShapeTarget;
  /** WARP/ROTATION 使用统一 deformers 下标；ART_MESH/PART 使用各自列表下标。 */
  targetIndex: number;
  parameterIndex: number;
  keyPositions: Float32Array;
  neutralKeyIndex: number;
  /** 仅记录解码值；lowering 会按各类型基础关键形之后的游标重算。 */
  recordBase: number;
  limits: MocBlendShapeLimit[];
  keyforms: MocBlendShapeKeyform[];
}

/** 完整的 `.moc3` 语义模型，供编码、解码、差分验证共用。 */
export interface MocDocument {
  version: MocVersion;
  canvas: MocCanvasInfo | null;
  parameters: MocParameter[];
  keyformBindings: Map<number, MocKeyformBinding>;
  parts: MocPart[];
  deformers: MocDeformer[];
  artMeshes: MocArtMesh[];
  glues: MocGlue[];
  renderOrderGroups: MocRenderOrderGroup[];
  blendShapes: MocBlendShape[];
  offscreens: MocOffscreen[];
  /** 标记低版本无 BlendShape 文件是否在 KEY_POSITIONS 尾部携带参数并集区。 */
  keyPositionsHasParameterUnion: boolean;
}

/** `decodeMoc3` 返回的完整解析快照，包含原始头、偏移表、CountInfo 与语义文档。 */
export interface DecodedMoc3 {
  header: Uint8Array;
  offsets: Uint32Array;
  countInfo: Uint32Array;
  sections: Uint8Array[];
  version: MocVersion;
  isBigEndian: boolean;
  document: MocDocument;
}

export type Moc3LossCategory =
  | 'blendMode'
  | 'offscreen'
  | 'blendShape'
  | 'color'
  | 'warpMode'
  | 'invertMask'
  | 'parameterRepeat'
  | 'idTruncated'
  | 'droppedObject'
  | 'channelDemoted'
  | 'maskDropped'
  | 'texturePage'
  | 'hitArea'
  | 'restMesh';

/** 导出降级、截断、剔除或近似时的显式损失记录。 */
export interface Moc3ExportLoss {
  category: Moc3LossCategory;
  entityId: string;
  message: string;
  handling: 'dropped' | 'approximated';
}

export interface Moc3ExportFile {
  /** 相对导出根目录的文件路径（例如 `model.moc3`、`model.4096/texture_00.png`）。 */
  name: string;
  bytes: Uint8Array;
}

export interface Moc3AtlasPage {
  fileName: string;
  bytes: Uint8Array;
}

export interface Moc3WrittenIds {
  parameters: ReadonlyMap<string, string>;
  parts: ReadonlyMap<string, string>;
  deformers: ReadonlyMap<string, string>;
  drawables: ReadonlyMap<string, string>;
  glues: ReadonlyMap<string, string>;
}

export interface Moc3ExportOptions {
  /** 指定目标版本；缺省按 `project.authoring.runtime` 解析。 */
  version?: MocVersion;
  /** 显式覆盖像素每单位缩放；缺省取 project.canvas.pixelsPerUnit 或画布宽度。 */
  pixelsPerUnit?: number;
  exportHiddenParts?: boolean;
  exportHiddenDrawables?: boolean;
  exportGuideImageParts?: boolean;
  includePhysics?: boolean;
  includeUserData?: boolean;
  includeDisplayInfo?: boolean;
  baseName?: string;
}

export interface Moc3LoweredResult {
  document: MocDocument;
  losses: Moc3ExportLoss[];
  writtenIds: Moc3WrittenIds;
}

export interface Moc3ExportBundle {
  mocFileName: string;
  files: Moc3ExportFile[];
  document: MocDocument;
  losses: Moc3ExportLoss[];
  writtenIds: Moc3WrittenIds;
}

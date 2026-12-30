/**
 * 编辑态 PSD 文档引擎的统一错误类型，用于阻断非法输入与不兼容语义，杜绝静默降级。
 */
export class PsdDocError extends Error {
  readonly code: string;

  constructor(message: string, code = "PSD_DOC_ERROR") {
    super(message);
    this.name = "PsdDocError";
    this.code = code;
  }
}

/**
 * 与 ag-psd 对齐的 PSD 混合模式集合，确保读写往返不丢失原稿混合语义。
 */
export type PsdBlendMode =
  | "pass through"
  | "normal"
  | "dissolve"
  | "darken"
  | "multiply"
  | "color burn"
  | "linear burn"
  | "darker color"
  | "lighten"
  | "screen"
  | "color dodge"
  | "linear dodge"
  | "lighter color"
  | "overlay"
  | "soft light"
  | "hard light"
  | "vivid light"
  | "linear light"
  | "pin light"
  | "hard mix"
  | "difference"
  | "exclusion"
  | "subtract"
  | "divide"
  | "hue"
  | "saturation"
  | "color"
  | "luminosity"
  | "linear height"
  | "height"
  | "subtraction";

/** 运行期混合模式白名单，防止未定义字符串污染清单并导致写回 PSD 异常。 */
export const VALID_PSD_BLEND_MODES: ReadonlySet<PsdBlendMode> = new Set<PsdBlendMode>([
  "pass through",
  "normal",
  "dissolve",
  "darken",
  "multiply",
  "color burn",
  "linear burn",
  "darker color",
  "lighten",
  "screen",
  "color dodge",
  "linear dodge",
  "lighter color",
  "overlay",
  "soft light",
  "hard light",
  "vivid light",
  "linear light",
  "pin light",
  "hard mix",
  "difference",
  "exclusion",
  "subtract",
  "divide",
  "hue",
  "saturation",
  "color",
  "luminosity",
  "linear height",
  "height",
  "subtraction",
]);

/** 合成器已实现精确数学公式的 2D 混合模式（含非分离式 RGB/HSL 与确定性 dissolve）；3D height 等模式仍显式报错。 */
export const SUPPORTED_COMPOSITE_BLENDS: ReadonlySet<PsdBlendMode> = new Set<PsdBlendMode>([
  "normal",
  "dissolve",
  "multiply",
  "screen",
  "linear dodge",
  "darken",
  "darker color",
  "lighten",
  "lighter color",
  "overlay",
  "hard light",
  "soft light",
  "vivid light",
  "linear light",
  "pin light",
  "hard mix",
  "color dodge",
  "color burn",
  "linear burn",
  "difference",
  "exclusion",
  "subtract",
  "subtraction",
  "divide",
  "hue",
  "saturation",
  "color",
  "luminosity",
]);

/** 图层在拆图与绑定工作流中的语义角色，便于下游 Spine / Live2D 区分底图、变体与参考层。 */
export type PsdLayerVariantRole = "base" | "variant" | "prop" | "reference";

/** 直通 Alpha（非预乘）RGBA 像素缓冲区，规避 Canvas/Skia 预乘导致的半透明色彩漂移。 */
export interface RgbaBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** 算子接受的像素载荷：直通 RGBA 缓冲或无损 PNG 字节流。 */
export type PixelPayload = RgbaBuffer | Uint8Array;

/** 裁切至非零 Alpha 紧致包围盒后的像素及其画布偏移。 */
export interface TrimmedRgba {
  left: number;
  top: number;
  width: number;
  height: number;
  rgba: RgbaBuffer;
}

/** 所有图层与分组节点共享的稳定标识与渲染属性。 */
export interface PsdDocNodeBase {
  lyid: number;
  name: string;
  hidden: boolean;
  opacity: number;
  blendMode: PsdBlendMode;
  clipping: boolean;
  tags?: string[];
  variantRole?: PsdLayerVariantRole;
}

/** 叶子像素图层节点，按内容寻址 blobHash 引用紧致裁剪直通 PNG。 */
export interface PsdDocLayerNode extends PsdDocNodeBase {
  kind: "layer";
  left: number;
  top: number;
  width: number;
  height: number;
  blobHash: string;
  /** 记录该层源自不可变 original.psd 时的稳定 ID，用于未改像素时零解码 rawData 透传。 */
  rawSourceLyid?: number;
}

/** 图层分组节点，与叶子层统一携带正整数 lyid 以彻底淘汰位置下标引用。 */
export interface PsdDocGroupNode extends PsdDocNodeBase {
  kind: "group";
  opened?: boolean;
  children: PsdDocNode[];
}

export type PsdDocNode = PsdDocLayerNode | PsdDocGroupNode;

/** 编辑态 PSD 清单，nodes 按 PSD 与 ag-psd 约定的自底向上（bottom-to-top）绘制顺序排列。 */
export interface PsdDocManifest {
  canvas: {
    width: number;
    height: number;
  };
  nextLyid: number;
  /** 记录画布相对初始底图是否处于水平镜像态，供 RSI 自检与参考底图保持朝向对齐。 */
  flippedHorizontal?: boolean;
  nodes: PsdDocNode[];
}

/** 不可变修订快照，支撑任意版本毫秒级切换、回滚与差异审计。 */
export interface PsdDocRevision {
  revId: string;
  parentRevId: string | null;
  createdAt: string;
  summary: string;
  manifest: PsdDocManifest;
}

/** 文档当前 HEAD 指针与来源元信息，保存在 head.json 中。 */
export interface PsdDocHead {
  headRevId: string;
  sourceKind: "psd" | "png";
  sourceFile: string;
  updatedAt: string;
}

/** 导入原始 PSD 时记录的单层透传元数据，避免物化时重复解码原始像素以比对哈希。 */
export interface RawSourceRecord {
  rawSourceLyid: number;
  blobHash: string;
  left: number;
  top: number;
  width: number;
  height: number;
  rawLeft: number;
  rawTop: number;
  rawRight: number;
  rawBottom: number;
  canPassthrough: boolean;
}

/** 作用于编辑态 PSD 文档的可组合原子编辑算子联合类型。 */
export type PsdDocEditOp =
  | {
      op: "add_layer";
      pixels: PixelPayload;
      left: number;
      top: number;
      name: string;
      parentGroupLyid?: number | null;
      index?: number;
      hidden?: boolean;
      opacity?: number;
      blendMode?: PsdBlendMode;
      clipping?: boolean;
      tags?: string[];
      variantRole?: PsdLayerVariantRole;
    }
  | {
      op: "replace_layer_pixels";
      lyid: number;
      pixels: PixelPayload;
      left: number;
      top: number;
    }
  | {
      op: "split_connected";
      lyid: number;
      minPixels?: number;
      groupName?: string;
    }
  | {
      op: "split_polygon";
      lyid: number;
      polygon: Array<[number, number]>;
      partName: string;
      remainderName?: string;
      overlapPx?: number;
    }
  | {
      op: "merge_layers";
      lyids: number[];
      name: string;
      parentGroupLyid?: number | null;
      index?: number;
    }
  | {
      op: "flatten_group";
      groupLyid: number;
      name?: string;
    }
  | {
      op: "create_group";
      name: string;
      parentGroupLyid?: number | null;
      index?: number;
      blendMode?: PsdBlendMode;
      hidden?: boolean;
      opacity?: number;
      clipping?: boolean;
      tags?: string[];
      variantRole?: PsdLayerVariantRole;
    }
  | {
      op: "delete_nodes";
      lyids: number[];
      keepChildren?: boolean;
    }
  | {
      op: "move_nodes";
      lyids: number[];
      targetGroupLyid: number | null;
      index?: number;
    }
  | {
      op: "duplicate_layer";
      lyid: number;
      newName?: string;
    }
  | {
      op: "set_layer_props";
      lyid: number;
      opacity?: number;
      blendMode?: PsdBlendMode;
      clipping?: boolean;
      hidden?: boolean;
      left?: number;
      top?: number;
      tags?: string[];
      variantRole?: PsdLayerVariantRole;
    }
  | {
      op: "rename_node";
      lyid: number;
      name: string;
    }
  | {
      op: "flip_canvas_horizontal";
    };

/** 算子执行结果：返回不可变新清单与受影响的节点 lyid 列表。 */
export interface PsdDocApplyResult {
  manifest: PsdDocManifest;
  changedLyids: number[];
}

/** 两次修订之间的结构、像素与属性差异摘要。 */
export interface PsdDocDiffSummary {
  addedLyids: number[];
  removedLyids: number[];
  modifiedPixelLyids: number[];
  modifiedPropLyids: number[];
  movedLyids: number[];
}

/** 扁平化叶子图层描述（自底向上顺序），供单源渲染、实时事件广播与清单 API 复用。 */
export interface PsdDocFlatLayer {
  lyid: number;
  name: string;
  blobHash: string;
  left: number;
  top: number;
  width: number;
  height: number;
  opacity: number;
  visible: boolean;
  blendMode: PsdBlendMode;
  groupPath: string[];
  orderIndex: number;
  imageUrl?: string;
}

/** HEAD 修订切换或提交新修订时发布的轻量变更事件。 */
export interface PsdDocHeadChangeEvent {
  revId: string;
  prevRevId: string | null;
  summary: string;
  canvas: { width: number; height: number };
  changedLyids: number[];
  addedLyids: number[];
  removedLyids: number[];
  layers: PsdDocFlatLayer[];
}

/** 合成器运行选项，支持显式包含隐藏变体层或限定子集以复用在合并与拍平算子中。 */
export interface CompositeOptions {
  includeHiddenLyids?: ReadonlySet<number>;
  onlyLyids?: ReadonlySet<number>;
  /** 拍平隐藏分组时允许临时视目标分组为可见，同时保持子层各自显隐语义不变。 */
  forceVisibleLyids?: ReadonlySet<number>;
}

/** 将编辑态文档物化为标准 8-bit RGBA PSD 后的结果与透传统计。 */
export interface MaterializeResult {
  outPath: string;
  bytes: number;
  passthroughLayers: number;
  encodedLayers: number;
}

/** 校验混合模式合法性，避免静默回退到 normal 掩盖上游输入错误。 */
export function assertValidBlendMode(mode: string): PsdBlendMode {
  const valid = VALID_PSD_BLEND_MODES.has(mode as PsdBlendMode);
  if (!valid) {
    throw new PsdDocError(`不支持的 PSD 混合模式: ${mode}`, "INVALID_BLEND_MODE");
  }
  return mode as PsdBlendMode;
}

/** 校验不透明度范围在 [0, 1] 内，避免非法数值写入清单或 PSD。 */
export function assertValidOpacity(opacity: number): number {
  if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
    throw new PsdDocError(`图层不透明度必须在 0..1 之间，当前值: ${opacity}`, "INVALID_OPACITY");
  }
  return opacity;
}

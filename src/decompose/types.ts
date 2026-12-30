/**
 * 拆图与视觉自检核心领域契约（引擎无关）。
 * 统一规范直通 Alpha 像素缓冲、拆层规划、材质剥离、RSI 门禁与外部 MCP 加速器端口，
 * 让 Live2D 与 Spine 上下游共享同一套可组合算子接口。
 */

/** 直通 Alpha（Straight-Alpha）RGBA 像素缓冲区。 */
export interface RgbaBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** 画布像素坐标系下的整数矩形。 */
export interface CanvasRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 已绑定网格因补底扩边时的裁剪告警明细，提醒上层重建网格或刷新贴图页。 */
export interface ExpandedMeshSyncNotice {
  slot: string;
  attachment: string;
  layerId: string;
  lyid?: number;
  prevBox: CanvasRect;
  nextBox: CanvasRect;
}

export type DecomposePartKind = "peel" | "cut" | "inpaint_base" | "variant" | "prop";
export type DecomposePartStatus = "planned" | "candidate_ready" | "approved";
export type CharacterFacing = "left" | "right" | "front";
export type PartDeformMode = "rigid" | "mesh_branch" | "mesh_axial" | "tucked_limb";

/** 结合参考视频动作包络推导的拆图前建模预算。 */
export interface DecomposeMotionBudget {
  sourceVideoId?: string;
  targetActionSummary?: string;
  headTiltDeg?: number;
  armSwingDeg?: number;
  legStrideDeg?: number;
  torsoLeanDeg?: number;
}

/** 单个拆图部件的语义规格与进度状态，用于渐进式拆层与遮挡依赖追踪。 */
export interface DecomposePartSpec {
  id: string;
  zhName: string;
  group?: string;
  zOrder: number;
  kind: DecomposePartKind;
  status: DecomposePartStatus;
  lyid?: number;
  occlusionBehind: string[];
  notes?: string;
  referenceImageId?: string;
  referenceCrop?: CanvasRect;
  maxSwingDeg?: number;
  tuckMarginPx?: number;
  deformMode?: PartDeformMode;
}

/** 角色拆图总体规划，记录朝向翻转意图与各部件的分层清单。 */
export interface DecomposePlan {
  version: 1;
  characterDesc: string;
  facing: CharacterFacing;
  targetFacing?: CharacterFacing;
  motionBudget?: DecomposeMotionBudget;
  parts: DecomposePartSpec[];
}

/** 材质剥离算子可选参数，与 psd2live WorkspaceMaterialPeel 参数语义一一对应。 */
export interface PeelOptions {
  /** 可选区域掩码（0..255），区域外像素在底图严格保持 100% 原始字节不变。 */
  regionMask?: Uint8Array;
  /** 可选连通域保留种子点（画布坐标），剔除生图模型在别处造成的离散误改。 */
  keepSeeds?: Array<[number, number]>;
  /** 是否执行边界环带 CIE Lab 色彩匹配，默认 true。 */
  colorMatch?: boolean;
  /** Lab 色彩匹配采样的外围环带宽度（像素），默认 24。 */
  colorMatchBand?: number;
  /** 对剥离前景与修改后底图边缘执行的 Color Bleed 深度，默认 24。 */
  bleedDepth?: number;
  /** 像素差分软阈值区间 [low, high]，默认 [8, 30]。 */
  diffThreshold?: [number, number];
  /** 允许掩码向外扩张半径（像素），默认 0。 */
  growPx?: number;
  /** 区域内核心强制保留半径（像素），默认 0。 */
  corePx?: number;
  /** 形态学闭运算半径（像素），默认 2。 */
  closePx?: number;
  /** 差分比较下采样倍率（1..8），消除生图放大引起的线条偏移误检。 */
  compareScale?: number;
}

export interface PeelInput {
  before: RgbaBuffer;
  revealed: RgbaBuffer;
  options?: PeelOptions;
}

/** 材质剥离定量指标，用于验证 source-over(part, base) 与原图的可逆还原精度。 */
export interface PeelMetrics {
  maxReconErr: number;
  rmseRecon: number;
  touchedPixels: number;
  medianShiftRgb: [number, number, number];
  labColorMatched: boolean;
  coverage: number;
}

export interface PeelResult {
  part: RgbaBuffer;
  base: RgbaBuffer;
  metrics: PeelMetrics;
}

export type RsiVariantRole = "base" | "variant" | "prop" | "reference";

/** RSI 视觉自检输入的单层快照，携带稳定 lyid 与变体角色以便过滤基础合图。 */
export interface RsiLayerInput {
  lyid: number;
  name: string;
  left: number;
  top: number;
  rgba: RgbaBuffer;
  hidden: boolean;
  variantRole?: RsiVariantRole;
}

/** RSI 视觉门禁量化指标，覆盖还原误差、遮罩外冻结漂移、半透明杂边与空层检测。 */
export interface RsiMetrics {
  compositeRmse: number;
  maxChannelDiff: number;
  outsideMaskDriftPct: number;
  alphaHaloPixels: number;
  emptyLayerLyids: number[];
  layerCount: number;
  visibleLayerCount: number;
}

export interface RsiArtifacts {
  compositePath: string;
  diffPath: string;
  checkerPath: string;
  contactPath: string;
}

export interface RsiReport {
  passed: boolean;
  issues: string[];
  metrics: RsiMetrics;
  artifacts: RsiArtifacts;
}

/** 外部拆图引擎能力分类，用于前端展示与 Agent 分阶段编排。 */
export type DecomposeEngineCategory =
  | "macro_layered"
  | "anatomy_slots"
  | "segment_cutout"
  | "inpaint_peel";

/** 远端拆图 MCP 声明的单个引擎能力元数据。 */
export interface AcceleratorEngineInfo {
  id: string;
  name: string;
  category: DecomposeEngineCategory;
  description: string;
  available: boolean;
  error?: string | null;
  supportsAsync?: boolean;
  supportsPrompt?: boolean;
  supportsLayerPlan?: boolean;
  supportsBbox?: boolean;
  resolutions?: number[];
  defaultResolution?: number | null;
  maxLayers?: number | null;
  presets?: string[];
  optionsSchema?: Record<string, unknown>;
}

/** 异步拆图执行期间的阶段进度快照。 */
export interface AcceleratorProgress {
  status: string;
  phase: string;
  elapsedSec?: number;
  queuePosition?: number;
  remoteJobId?: string;
}

/** 会话级异步拆图加速任务视图（用于前端轮询与取消）。 */
export interface AcceleratorJobView {
  jobId: string;
  sessionId: string;
  acceleratorName: string;
  engine?: string;
  targetLyid?: number;
  status: "queued" | "running" | "importing" | "done" | "error" | "cancelled";
  phase: string;
  elapsedSec: number;
  queuePosition?: number;
  remoteJobId?: string;
  revId?: string;
  error?: string;
  createdAt: string;
  finishedAt?: string;
}

/** 外部拆图加速器连接配置，统一通过标准 Streamable HTTP MCP 协议解耦。 */
export interface AcceleratorConfig {
  name: string;
  transport: "mcp-http";
  url: string;
  toolName?: string;
  /** 是否启用该拆图加速器；设为 false 时保留配置但从运行期排除，默认 true。 */
  enabled?: boolean;
  /** 可选默认引擎 ID（如 ming-image），未传时由服务端决定缺省引擎。 */
  engine?: string;
  category?: DecomposeEngineCategory;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface AcceleratorInput {
  imagePng: Buffer;
  width: number;
  height: number;
  engine?: string;
  prompt?: string;
  options?: Record<string, unknown>;
  signal?: AbortSignal;
  onProgress?: (progress: AcceleratorProgress) => void;
}

export interface AcceleratorLayerOutput {
  name: string;
  group?: string;
  left: number;
  top: number;
  png: Buffer;
  tags?: string[];
  hidden?: boolean;
}

export type AcceleratorOutput =
  | { kind: "psd"; psdBuffer: Buffer }
  | {
      kind: "layers";
      canvas: { width: number; height: number };
      layers: AcceleratorLayerOutput[];
    };

/** 拆图加速器本地全分辨率后处理选项（API 默认均为 false，前端可默认勾选推荐项）。 */
export interface AcceleratorPostProcessOptions {
  /** P0：在可见且不透明区域将模型重绘 RGB 回填为原画高清像素，遮挡区保留模型补全。 */
  preserveSourcePixels?: boolean;
  /** P0：仅使用模型输出的遮罩归属，RGB 100% 取自原画（与 preserveSourcePixels 互斥）。 */
  maskOnly?: boolean;
  /** P1：保护半透明蝶翼/薄纱的原始 Alpha，外轮廓 A=0 硬归零，重叠合成钳位 <= 原 Alpha。 */
  preserveSourceAlpha?: boolean;
  /** P0：检测并扣除被高层不透明前景完全复制覆盖的重复人物/重影像素。 */
  exclusiveOwnership?: boolean;
  /** P1：按 Live2D 语义分档自动校正底到顶前后层序（如翅膀自动移至人物后方）。 */
  autoOrderLayers?: boolean;
  /** 像素回填/仅遮罩后的边缘溢色深度（0..32，默认 8）。 */
  bleedDepth?: number;
}

/** 自动前后层级校正的单条移动审计记录。 */
export interface LayerOrderMove {
  name: string;
  fromIndex: number;
  toIndex: number;
  tier: number;
  reason: string;
}

/** 拆图后处理量化统计，用于 Agent 与 UI 直观判断原画保真度。 */
export interface AcceleratorPostProcessMetrics {
  sourceWidth: number;
  sourceHeight: number;
  layerCountIn: number;
  layerCountOut: number;
  restoredPixels: number;
  alphaProtectedPixels: number;
  dedupedPixels: number;
  reorderedCount: number;
  compositeRmseBefore: number;
  compositeRmseAfter: number;
}

import type { ColorFilterSpec } from "./color-matte";
export type { ColorChannel, ColorFilterSpec } from "./color-matte";

/** P0 多层遮罩归属修正请求：transfer（迁移像素）、subtract（扣除重叠）、deduplicate（排他去重）。 */
export interface ReassignMaskInput {
  mode: "transfer" | "subtract" | "deduplicate";
  fromLyid?: number;
  toLyid?: number;
  targetLyid?: number;
  maskLyids?: number[];
  layers?: number[];
  regionRect?: CanvasRect;
  bbox1000?: [number, number, number, number];
  polygon?: Array<[number, number]>;
  /** 可选画布空间矩形/画笔笔迹选区。 */
  maskStrokes?: CleanupMaskStroke[];
  /** 可选孤立连通岛编号（来自 decompose_inspect_artifacts），仅 transfer 模式可用。 */
  islandIds?: number[];
  /** 可选确定性色彩软遮罩，transfer 模式下按几何×颜色权重执行 Alpha 守恒互补拆分。 */
  colorFilter?: ColorFilterSpec;
  featherPx?: number;
  erodePx?: number;
  keepInSource?: boolean;
  preserveSourcePixels?: boolean;
}

/** P1 单层局部重拆请求：按原层包围盒裁切 ROI 推理并匹配原位替换，不重推整张角色。 */
export interface RegenerateLayerInput {
  targetLyid: number;
  acceleratorName: string;
  engine?: string;
  prompt?: string;
  sourceMode?: "original" | "composite" | "layer";
  padPx?: number;
  layerIndex?: number;
  options?: Record<string, unknown>;
  postProcess?: AcceleratorPostProcessOptions;
}

/** 离线确定性遮挡补底请求（零外网生图依赖，原位保留 lyid）。 */
export interface LocalBleedLayerInput {
  targetLyid: number;
  occluderLyids?: number[];
  fillRect?: CanvasRect;
  bbox1000?: [number, number, number, number];
  fillPolygon?: Array<[number, number]>;
  /** 可选画布空间矩形/画笔选区，供前端手涂污块直接修补复用。 */
  maskStrokes?: Array<{
    mode: "add" | "erase";
    shape: "rect" | "brush";
    points: number[];
    radius?: number;
  }>;
  expandPx?: number;
  erodeSourcePx?: number;
  tangentSlope?: number;
  smoothPasses?: number[];
  /** 为 true 时允许覆盖 fillMask 内既有的不透明脏污/涂抹像素。 */
  overwriteOpaque?: boolean;
  /** 可选从清洁源像素中排除命中的异色/描边污染色（如红发/暗线），防拉出长条拖影。 */
  excludeColor?: ColorFilterSpec;
  /** 新增填补像素外缘柔化像素（默认 0）。 */
  edgeFeatherPx?: number;
  /** 补底结束后自动仅填补封闭内孔（绝不封死开放羽缝）。 */
  fillHoles?: boolean;
}

/** 拆图清理阶段复用的画布像素笔迹/矩形选区契约。 */
export interface CleanupMaskStroke {
  mode: "add" | "erase";
  shape: "rect" | "brush";
  points: number[];
  radius?: number;
}

/** 魔棒容差擦除配置（seed 为画布像素坐标）。 */
export interface CleanupMagicWandOptions {
  seed: [number, number];
  tolerance?: number;
  contiguous?: boolean;
}

export type LayerIslandKind = "dust" | "suspicious" | "secondary_part";

/** 单个非主连通域（孤岛/微尘/碎片）的确定性统计摘要。 */
export interface LayerIslandSummary {
  id: number;
  kind: LayerIslandKind;
  area: number;
  maxAlpha: number;
  meanAlpha: number;
  score: number;
  /** 画布坐标包围盒 [x, y, width, height]。 */
  bbox: [number, number, number, number];
  /** 0..1000 归一化包围盒 [x1, y1, x2, y2]。 */
  bbox1000: [number, number, number, number];
  /** 孤岛包围盒到主连通域包围盒的最短像素距离。 */
  distanceToMainPx: number;
}

/** 外边缘色晕/白边聚合簇摘要。 */
export interface EdgeHaloClusterSummary {
  id: number;
  pixelCount: number;
  bbox: [number, number, number, number];
  bbox1000: [number, number, number, number];
}

/** 单层污点与色晕巡检请求。 */
export interface InspectArtifactsInput {
  targetLyid: number;
  alphaThreshold?: number;
  maxDustArea?: number;
  maxSuspiciousArea?: number;
  maxCrops?: number;
  regionRect?: CanvasRect;
  bbox1000?: [number, number, number, number];
}

/** 单层污点与色晕巡检结果（含放大棋盘格审视图落盘信息）。 */
export interface InspectArtifactsResult {
  revId: string;
  targetLyid: number;
  layerName: string;
  canvas: { width: number; height: number };
  layerBounds: CanvasRect;
  mainComponent: { area: number; bbox: [number, number, number, number] } | null;
  totalIslands: number;
  dustCount: number;
  suspiciousCount: number;
  secondaryPartCount: number;
  edgeHaloPixels: number;
  islands: LayerIslandSummary[];
  haloClusters: EdgeHaloClusterSummary[];
  artifactFile: string;
  artifactPath: string;
  previewUrl: string;
}

/** 智能橡皮擦请求（至少指定一种擦除目标）。 */
export interface EraseLayerRegionInput {
  targetLyid: number;
  autoDust?: boolean;
  alphaThreshold?: number;
  maxDustArea?: number;
  islandIds?: number[];
  regionRect?: CanvasRect;
  bbox1000?: [number, number, number, number];
  polygon?: Array<[number, number]>;
  maskStrokes?: CleanupMaskStroke[];
  magicWand?: CleanupMagicWandOptions;
  /** 可选色彩软遮罩：与选区相乘，仅擦除命中颜色的残余（如发缝里的蓝白残翼）。 */
  colorFilter?: ColorFilterSpec;
  featherPx?: number;
  opacity?: number;
}

/** 历史画笔原画还原请求（优先 original.png，PSD 工程无原图时从 rev-0001 或指定 fromRevId 刷回）。 */
export interface RestoreSourceRegionInput {
  targetLyid: number;
  fromRevId?: string;
  regionRect?: CanvasRect;
  bbox1000?: [number, number, number, number];
  polygon?: Array<[number, number]>;
  maskStrokes?: CleanupMaskStroke[];
  colorFilter?: ColorFilterSpec;
  featherPx?: number;
  strength?: number;
}

/** 单层高清带网格视觉自检请求。 */
export interface InspectLayerVisionInput {
  targetLyid: number;
  view: "rgba" | "alpha" | "overlap" | "composite_diff";
  compareLyids?: number[];
  regionRect?: CanvasRect;
  bbox1000?: [number, number, number, number];
  maxEdge?: number;
  gridStepPx?: number;
}

/** 单层高清带网格视觉自检返回结果。 */
export interface InspectLayerVisionResult {
  revId: string;
  targetLyid: number;
  layerName: string;
  view: "rgba" | "alpha" | "overlap" | "composite_diff";
  roi: CanvasRect;
  gridStepPx: number;
  layerBounds: CanvasRect;
  opaquePixels: number;
  semiTransparentPixels: number;
  enclosedHolePixels: number;
  rgbQuantiles: {
    p25: [number, number, number];
    p50: [number, number, number];
    p75: [number, number, number];
  } | null;
  overlapPixels?: number;
  overlapBbox?: [number, number, number, number] | null;
  overlapBbox1000?: [number, number, number, number] | null;
  overlappingLayers?: Array<{
    lyid: number;
    name: string;
    overlapPixels: number;
    bbox: [number, number, number, number];
    bbox1000: [number, number, number, number];
  }>;
  artifactFile: string;
  artifactPath: string;
  previewUrl: string;
}

/** 同层/跨层干净纹理仿射克隆补底请求（替代纯色拉丝涂抹）。 */
export interface ClonePatchLayerInput {
  targetLyid: number;
  sourceLyid?: number;
  sourceRect?: CanvasRect;
  sourceBbox1000?: [number, number, number, number];
  sourcePolygon?: Array<[number, number]>;
  destRect?: CanvasRect;
  destBbox1000?: [number, number, number, number];
  destPolygon?: Array<[number, number]>;
  destMaskStrokes?: CleanupMaskStroke[];
  offsetX?: number;
  offsetY?: number;
  rotationDeg?: number;
  scaleX?: number;
  scaleY?: number;
  flipX?: boolean;
  flipY?: boolean;
  featherPx?: number;
  erodeSourcePx?: number;
  onlyFillTransparent?: boolean;
  matchTone?: boolean;
  fillHoles?: boolean;
}

/** 边缘去色晕与收边请求（省略区域字段时作用于整层）。 */
export interface DefringeLayerEdgeInput {
  targetLyid: number;
  chokePx?: number;
  decontaminatePx?: number;
  alphaCutoff?: number;
  featherPx?: number;
  regionRect?: CanvasRect;
  bbox1000?: [number, number, number, number];
  polygon?: Array<[number, number]>;
  maskStrokes?: CleanupMaskStroke[];
}

/** PS 级像素清理算子的统一写回结果。 */
export interface CleanupEditResult {
  changed: boolean;
  revId: string;
  affectedPixels: number;
  removedIslandIds?: number[];
  defringedPixels?: number;
  chokedPixels?: number;
  remainingOpaquePixels?: number;
}

/** 外部拆图加速器抽象端口（Hexagonal Port），只做可插拔上游算子，禁止侵入核心流程。 */
export interface DecomposeAcceleratorPort {
  readonly name: string;
  decompose(input: AcceleratorInput): Promise<AcceleratorOutput>;
  probeHealth?(timeoutMs?: number): Promise<unknown>;
}

/** 回填前漂移审计项：捕获被 preserveSourcePixels 掩盖的生成式语义改画误差。 */
export interface PreBackfillDriftFinding {
  layerName: string;
  lyid?: number;
  coreRmse: number;
  shellRmse: number;
  driftedPixels: number;
  bbox: [number, number, number, number];
  severity: "warn" | "error";
  summary: string;
}

/** C 层确定性自愈记录，留痕每次自动修补的前后误差与影响像素数。 */
export interface SelfHealRecord {
  kind: "diff_matte_from_underlay" | "residual_rescue" | "outline_shell_suppress" | "conservative_dedup";
  layerName: string;
  beforeRmse?: number;
  afterRmse?: number;
  affectedPixels: number;
  rescuedComponents?: number;
  summary: string;
}

/** 现成沙箱运行时（@anthropic-ai/sandbox-runtime + .venv-decompose）就绪状态。 */
export interface SandboxDependencyStatus {
  ready: boolean;
  platform: string;
  errors: string[];
  warnings: string[];
  pythonReady: boolean;
  pythonPath: string | null;
  installHint?: string;
}

export type DecomposeScriptLang = "ts" | "py";

export interface RunDecomposeScriptInput {
  lang: DecomposeScriptLang;
  code: string;
  timeoutMs?: number;
}

export interface RunDecomposeScriptPreview {
  label: string;
  mimeType: "image/png";
  dataBase64: string;
  width: number;
  height: number;
}

export interface RunDecomposeScriptResult {
  lang: DecomposeScriptLang;
  committed: boolean;
  revId: string | null;
  summary?: string;
  actionsCount: number;
  elapsedMs: number;
  stdout: string;
  stderr: string;
  previews: RunDecomposeScriptPreview[];
}

export const LIVE2D_EDITOR_ENGINE = "live2d-editor" as const;

export type CubismRuntimeTarget = "Cubism50" | "Cubism53";

/** 交互式 Live2D 编辑器领域错误，携带 HTTP 状态码与机器可读错误码。 */
export class Live2dEditorError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.name = "Live2dEditorError";
    this.status = status;
    if (code) this.code = code;
  }
}

/** 独立图层资产索引条目，将工程资源与服务端 psd-doc 内容寻址 Blob（或旧版 images/）及稳定 lyid 关联。 */
export interface Live2dAssetEntry {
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

/** 服务端持久化的可读 Live2D 工程快照（<sessionRoot>/live2d-editor/project.json）。 */
export interface Live2dProjectSnapshot {
  format: "live2d-editor";
  version: 1;
  runtimeTarget: CubismRuntimeTarget;
  project: Record<string, unknown>;
  assetMap: Record<string, Live2dAssetEntry>;
  psdRevision?: string;
  updatedAt: string;
}

/** 上游 PsdDocStore 导出的单层同步清单条目。 */
export interface PsdSyncLayerInput {
  lyid: number;
  name: string;
  assetId: string;
  blobHash?: string;
  imageUrl: string;
  left: number;
  top: number;
  width: number;
  height: number;
  opacity?: number;
  visible?: boolean;
  blendMode?: string;
  groupPath?: string[];
}

/** 上游 PsdDocStore 同步至 Live2D 编辑器的完整图层清单。 */
export interface PsdSyncManifest {
  canvas: { width: number; height: number };
  revision: string;
  layers: PsdSyncLayerInput[];
}

/** 浏览器 Live2D 编辑器实时上报的画布上下文（模式、选区、当前参数快照与时间轴）。 */
export interface L2dCanvasContext {
  mode?: string;
  selectedPartIds?: string[];
  selectedPartNames?: string[];
  selectedDeformerIds?: string[];
  selectedDeformerNames?: string[];
  selectedMeshIds?: string[];
  selectedMeshNames?: string[];
  selectedParameterId?: string | null;
  selectedParameterName?: string | null;
  selectedClipId?: string | null;
  selectedClipName?: string | null;
  parameterValues?: Record<string, number>;
  time?: number;
  fps?: number;
  playing?: boolean;
  activeTool?: string;
  viewport?: { zoom?: number; panX?: number; panY?: number; width?: number; height?: number };
  agentLock?: boolean;
  updatedAt?: string;
  [key: string]: unknown;
}

/** 不可变检查点元数据摘要。 */
export interface L2dCheckpointMeta {
  revId: string;
  label: string;
  createdAt: string;
  updatedAt: string;
  psdRevision?: string;
  partCount: number;
  deformerCount: number;
  meshCount: number;
  parameterCount: number;
  clipCount: number;
}

/** 单工程单写租约当前状态。 */
export interface L2dLeaseInfo {
  projectId: string;
  activeLeaseId: string | null;
  holderClientId: string | null;
  grantedAt: string | null;
  reason?: string;
}

/** WS-RPC 携带的渲染图片载荷（供渲染与多姿态自检转为标准 ImageContent）。 */
export interface L2dRpcImage {
  mimeType: string;
  data: string;
}

/** 服务端下发给持租约浏览器标签页的 RPC 请求帧。 */
export interface L2dRpcRequestMessage {
  type: "l2d_rpc_req";
  callId: string;
  op: string;
  args: Record<string, unknown>;
  label?: string;
  lock: boolean;
}

/** 浏览器标签页回传给服务端的 RPC 响应帧。 */
export interface L2dRpcResponseMessage {
  type: "l2d_rpc_res";
  callId: string;
  ok: boolean;
  result?: unknown;
  images?: L2dRpcImage[];
  error?: string;
}

/** 服务端在收到 AbortSignal 或超时时向浏览器下发的中止通知帧。 */
export interface L2dRpcAbortMessage {
  type: "l2d_rpc_abort";
  callId: string;
}

/** 租约状态变更广播帧。 */
export interface L2dLeaseEvent {
  type: "l2d_lease";
  holderClientId: string | null;
  leaseId: string | null;
  activeLeaseId: string | null;
  reason?: string;
}

/** bridge.invoke 调用选项。 */
export interface L2dRpcInvokeOptions {
  label?: string;
  lock?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** bridge.invoke 返回结果。 */
export interface L2dRpcResult {
  result: unknown;
  images: L2dRpcImage[];
}

/** psd2live ir-export 产出的单文件摘要条目。 */
export interface ExportSummaryFile {
  path: string;
  kind?: string;
  bytes?: number;
}

/** psd2live ir-export 显式报告的特性降级或有损转换条目（与 IrCli.kt export-summary.json 1:1 对齐）。 */
export interface ExportSummaryLoss {
  target: string;
  object: string;
  feature: string;
  handling: string;
  error?: string | null;
  note?: string;
}

/** psd2live ir-export 产出的 <base>.export-summary.json 摘要结构。 */
export interface CubismExportSummary {
  baseName: string;
  runtime: string;
  cmo3FileFormatVersion?: string | null;
  moc3Version?: number | null;
  files: Array<string | ExportSummaryFile>;
  losses: Array<string | ExportSummaryLoss>;
  compiler?: string;
  [key: string]: unknown;
}

/** POST /api/live2d-editor/projects/:id/exports/cubism53 请求体。 */
export interface CompileCubism53Request {
  stem?: string;
  runtime?: CubismRuntimeTarget;
  targets?: string[];
  rigIr?: Record<string, unknown>;
  settings?: Record<string, string>;
  outputDir?: string;
  openInFinder?: boolean;
}

/** Cubism 5.3 编译与 ZIP 打包成功返回体。 */
export interface CompileCubism53Result {
  ok: true;
  downloadUrl: string;
  filename: string;
  filePath: string;
  outputDir: string;
  runtime: CubismRuntimeTarget;
  cmo3FileFormatVersion: string | null;
  moc3Version: number | null;
  files: Array<{ path: string; bytes: number }>;
  losses: Array<string | ExportSummaryLoss>;
  summary: CubismExportSummary;
}

/** psd2live ir-import 解包导入结果。 */
export interface IrImportResult {
  rigIr: Record<string, unknown>;
  rigIrPath: string;
  imagesDir: string;
  imageFiles: string[];
  stdoutSummary: unknown;
}

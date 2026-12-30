import type { Live2dProject } from "../../../packages/live2d-editor/src/core/model";
import type { RigIrJson } from "../../../packages/live2d-editor/src/core/rigIr";

export type Live2dEditorStageMode = "decompose" | "editor";

/** 工程资源索引条目，与服务端 psd-doc 内容寻址 Blob（或旧版 images/）及稳定 lyid 对齐。 */
export interface Live2dAssetMapEntry {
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

/** 服务端持久化的 Live2D 工程快照。 */
export interface Live2dProjectSnapshot {
  format: "live2d-editor";
  version: 1;
  runtimeTarget: "Cubism50" | "Cubism53";
  project: Live2dProject;
  assetMap: Record<string, Live2dAssetMapEntry>;
  psdRevision?: string;
  updatedAt: string;
}

/** 服务端 PsdDocStore 同步清单结构。 */
export interface BackendPsdSyncLayer {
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

export interface BackendPsdSyncManifest {
  canvas: { width: number; height: number };
  revision: string;
  layers: BackendPsdSyncLayer[];
}

/** 浏览器实时上报给服务端与 Agent 的 Live2D 画布上下文。 */
export interface L2dCanvasContext {
  stageMode: Live2dEditorStageMode;
  mode: "modeling" | "animation";
  activeTool: string;
  editLevel: 1 | 2 | 3;
  selectedPartIds: string[];
  selectedPartNames: string[];
  selectedDeformerIds: string[];
  selectedDeformerNames: string[];
  selectedMeshIds: string[];
  selectedMeshNames: string[];
  selectedParameterId: string | null;
  selectedParameterName: string | null;
  selectedParameterValue: number | null;
  selectedParameterOnKey: boolean;
  selectedClipId: string | null;
  selectedClipName: string | null;
  parameterValues: Record<string, number>;
  time: number;
  fps: number;
  playing: boolean;
  viewport: { zoom: number; panX: number; panY: number; width: number; height: number };
  annotationCount: number;
  counts: {
    partCount: number;
    deformerCount: number;
    meshCount: number;
    parameterCount: number;
    clipCount: number;
    glueCount: number;
  };
  revision: number;
  documentRevision: number;
  revisions?: {
    documentRevision: number;
    saveRevision: number;
    viewRevision: number;
    selectionRevision: number;
  };
  canUndo: boolean;
  canRedo: boolean;
  agentLock: boolean;
  updatedAt: string;
}

/** 单工程单写租约在浏览器侧的镜像状态。 */
export interface EditorLeaseState {
  activeLeaseId: string | null;
  holderClientId: string | null;
  clientId: string;
  hasLease: boolean;
  reason?: string;
}

/** Agent 占用画布执行写操作时的锁提示状态。 */
export interface AgentLockState {
  locked: boolean;
  callId?: string;
  op?: string;
  label?: string;
  startedAt?: number;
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

/** GET /api/live2d-editor/projects/:id/state 返回体。 */
export interface L2dEditorStateResponse {
  snapshot: Live2dProjectSnapshot | null;
  imagesBaseUrl: string;
  checkpoints: L2dCheckpointMeta[];
  psdSyncAvailable: boolean;
  hasPendingImport: boolean;
  activeLeaseId: string | null;
  holderClientId: string | null;
  canvasContext: Record<string, unknown> | null;
}

export interface L2dRpcImage {
  mimeType: string;
  data: string;
}

export interface L2dRpcRequest {
  type: "l2d_rpc_req";
  callId: string;
  op: string;
  args?: Record<string, unknown>;
  label?: string;
  lock?: boolean;
}

export interface L2dRpcOutput {
  result: unknown;
  images?: L2dRpcImage[];
}

export interface ImportFileResponse {
  ok: true;
  importedKind?: "project" | "image";
  stageMode?: Live2dEditorStageMode;
  psdRevision?: string;
  rigIr?: RigIrJson;
  assetMap?: Record<string, Live2dAssetMapEntry>;
  images: string[];
  imagesBaseUrl: string;
  summary: unknown;
}

export interface ExportSummaryLoss {
  target?: string;
  object?: string;
  feature?: string;
  handling?: string;
  error?: string;
  note?: string;
}

export interface ExportCubism53Response {
  ok: true;
  downloadUrl: string;
  filename: string;
  filePath: string;
  outputDir: string;
  runtime: "Cubism50" | "Cubism53";
  cmo3FileFormatVersion: string | null;
  moc3Version: number | null;
  files: Array<{ path: string; bytes: number }>;
  losses: Array<string | ExportSummaryLoss>;
  summary: Record<string, unknown>;
}

export interface AtlasRepackStatsSummary {
  oldPages: number;
  newPages: number;
  oldPixels: number;
  newPixels: number;
  savedPct: number;
  rotatedSlots: number;
  meshCount: number;
  uniqueCrops: number;
}

export interface OptimizeAtlasesResponse {
  ok: true;
  changed: boolean;
  stats: AtlasRepackStatsSummary;
  snapshot?: Live2dProjectSnapshot;
  checkpoint?: L2dCheckpointMeta;
  checkpoints?: L2dCheckpointMeta[];
  imagesBaseUrl?: string;
}

export interface HotRefreshAtlasesResponse {
  ok: true;
  repacked?: boolean;
  revision: string;
  updatedPageIndices: number[];
  matchedMeshes: Array<{ meshId: string; name: string; lyid: number; pageIdx: number; exactCopy: boolean; maxResidualPx: number; clampedVertices?: number; updatedPixels: number }>;
  unmatchedMeshes: string[];
  ambiguousMeshes: string[];
  skippedMeshes: Array<{ meshId: string; name: string; reason: string }>;
  clippedMeshes?: Array<{
    meshId: string;
    name: string;
    lyid: number;
    pageIdx: number;
    clippedPixels: number;
    layerBox: { x: number; y: number; width: number; height: number };
    coveredBox: { x: number; y: number; width: number; height: number };
  }>;
  expandedMeshes?: Array<{
    meshId: string;
    name: string;
    lyid: number;
    layerBox: { x: number; y: number; width: number; height: number };
    geometryRegenerated: boolean;
  }>;
  addedMeshes?: string[];
  project?: Live2dProject;
  assetMap: Record<string, Live2dAssetMapEntry>;
  imagesBaseUrl: string;
}

export type Live2dVideoFormat = "webm" | "mov" | "mp4";

/** Live2D 编辑器动作视频（WebM 透明预览 / MOV 透明母版 / MP4 分享）导出响应，用于触发浏览器下载与展示重下横幅。 */
export interface ExportVideoResponse {
  exportedAt: string;
  target: Live2dVideoFormat;
  motion: string;
  outputDir: string;
  fileName: string;
  filePath: string;
  downloadUrl: string;
  files: Array<{ path: string; bytes: number }>;
  assets: string[];
  report?: unknown;
}

export interface L2dCommandDeps {
  projectId: string;
  signal: AbortSignal;
  stageMode: Live2dEditorStageMode;
  imagesBaseUrl: string;
  getAssetMap: () => Record<string, Live2dAssetMapEntry>;
  setAssetMap: (next: Record<string, Live2dAssetMapEntry>) => void;
  getPsdRevision: () => string | undefined;
  setPsdRevision: (rev: string | undefined) => void;
  setStageMode: (mode: Live2dEditorStageMode) => void;
  flushSnapshot: (checkpointLabel?: string) => Promise<boolean>;
  getLeaseId: () => string | null;
  getAgentLock: () => boolean;
  rpcCallId?: string;
  optimizeAtlases?: (opts?: { allowRotate?: boolean; force?: boolean; maxPageSize?: number; rpcCallId?: string }) => Promise<OptimizeAtlasesResponse>;
  hotRefreshAtlases?: (
    targetLyids?: number[],
    rpcCallId?: string,
    opts?: { repackIfExpanded?: boolean; createMeshesForNew?: boolean; includeHidden?: boolean },
  ) => Promise<HotRefreshAtlasesResponse>;
}

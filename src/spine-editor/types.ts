import type { Project } from "../../packages/bone2d/src/core/model";

export const SPINE_EDITOR_ENGINE = "spine-editor" as const;

/** 骨骼编辑器模块领域错误，携带 HTTP 状态码与可选机器可读错误码。 */
export class SpineEditorError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.name = "SpineEditorError";
    this.status = status;
    if (code) this.code = code;
  }
}

/** 独立图层资产索引条目，将工程内 ImageRef 与服务端 psd-doc Blob（或旧版 images/）及稳定 lyid 关联。 */
export interface SpineEditorAssetEntry {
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

/** 服务端持久化的可读骨骼工程快照（<sessionRoot>/spine-editor/project.json）。 */
export interface ExternalProjectSnapshot {
  format: "spine-editor";
  version: 1;
  spineTarget: "4.2";
  project: Project;
  assetMap: Record<string, SpineEditorAssetEntry>;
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

/** 上游 PsdDocStore 同步至骨骼编辑器的完整图层清单。 */
export interface PsdSyncManifest {
  canvas: { width: number; height: number };
  revision: string;
  layers: PsdSyncLayerInput[];
}

/** 浏览器骨骼编辑器实时上报的画布上下文（编辑模式、选区、当前动画与播放头）。 */
export interface EditorCanvasContext {
  mode?: string;
  skeletonId?: string;
  skeletonName?: string;
  selectedBoneIds?: string[];
  selectedBoneNames?: string[];
  selectedSlotIds?: string[];
  selectedSlotNames?: string[];
  selectedAttachment?: { slotId?: string; slotName?: string; name: string } | null;
  selectedConstraintIds?: string[];
  selectedConstraintNames?: string[];
  animationId?: string | null;
  animationName?: string | null;
  time?: number;
  fps?: number;
  playing?: boolean;
  skinId?: string;
  skinName?: string;
  activeTool?: string;
  viewport?: { zoom?: number; panX?: number; panY?: number; width?: number; height?: number };
  agentLock?: boolean;
  updatedAt?: string;
  [key: string]: unknown;
}

/** 骨骼工程检查点元数据摘要。 */
export interface SpineEditorCheckpointMeta {
  revId: string;
  label: string;
  createdAt: string;
  updatedAt: string;
  psdRevision?: string;
  boneCount: number;
  slotCount: number;
  animationCount: number;
}

/** 单工程单写租约当前状态。 */
export interface SpineEditorLeaseInfo {
  projectId: string;
  activeLeaseId: string | null;
  holderClientId: string | null;
  grantedAt: string | null;
  reason?: string;
}

/** WS-RPC 携带的渲染图片载荷（供 editor_render_frame 转为标准 ImageContent）。 */
export interface EditorRpcImage {
  mimeType: string;
  data: string;
}

/** 服务端下发给持租约浏览器标签页的 RPC 请求。 */
export interface EditorRpcRequestMessage {
  type: "editor_rpc_req";
  callId: string;
  op: string;
  args: Record<string, unknown>;
  label?: string;
  lock: boolean;
}

/** 浏览器标签页回传给服务端的 RPC 结果。 */
export interface EditorRpcResponseMessage {
  type: "editor_rpc_res";
  callId: string;
  ok: boolean;
  result?: unknown;
  images?: EditorRpcImage[];
  error?: string;
}

/** 服务端在收到 AbortSignal 时向浏览器下发的中止通知。 */
export interface EditorRpcAbortMessage {
  type: "editor_rpc_abort";
  callId: string;
}

/** 租约状态变更广播帧。 */
export interface EditorLeaseEvent {
  type: "editor_lease";
  holderClientId: string | null;
  leaseId: string | null;
  activeLeaseId: string | null;
  reason?: string;
}

/** bridge.invoke 调用选项。 */
export interface EditorRpcInvokeOptions {
  label?: string;
  lock?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** bridge.invoke 返回结果。 */
export interface EditorRpcResult {
  result: unknown;
  images: EditorRpcImage[];
}

/** 前端上传 Spine 4.2 导出校验的单页图集图片。 */
export interface Spine42ExportPageInput {
  filename: string;
  pngBase64: string;
}

/** POST /api/spine-editor/projects/:id/exports/spine42 请求载荷。 */
export interface Spine42ExportRequest {
  stem?: string;
  jsonText: string;
  atlasText: string;
  pages: Spine42ExportPageInput[];
  outputDir?: string;
  openInFinder?: boolean;
}

/** POST /api/spine-editor/projects/:id/exports/spine42 成功返回体。 */
export interface Spine42ExportResult {
  ok: true;
  downloadUrl: string;
  filename: string;
  warnings: string[];
  filePath: string;
  outputDir: string;
}

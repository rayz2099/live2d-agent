export type SpineEditorStageMode = "decompose" | "editor";

export interface EditorCanvasContext {
  /** 当前工作台所在主视图：拆图/补图 或 骨骼编辑器。 */
  stageMode: SpineEditorStageMode;
  /** 编辑器内模式：setup（装配）或 animate（动画）。 */
  mode: "setup" | "animate";
  /** 当前激活工具。 */
  tool: string;
  /** 当前骨架信息。 */
  skeleton: {
    id: string;
    name: string;
    boneCount: number;
    slotCount: number;
    constraintCount: number;
    animationCount: number;
    meshCount: number;
  };
  /** 当前动画与播放头状态。 */
  animation: {
    id: string | null;
    name: string | null;
    time: number;
    duration: number;
    fps: number;
    playing: boolean;
  };
  /** 当前画布选区。 */
  selection: {
    bones: Array<{ id: string; name: string }>;
    slot: { id: string; name: string } | null;
    attachment: string | null;
    constraint: { id: string; name: string; type: string } | null;
    vertices: number[];
  };
  /** 视口相机参数。 */
  camera: {
    x: number;
    y: number;
    zoom: number;
    flip: boolean;
  };
  /** LoongBones 快捷矩阵与可见性摘要。 */
  visibility: {
    bones: boolean;
    images: boolean;
    meshes: boolean;
    constraints: boolean;
    hiddenBoneCount: number;
    hiddenSlotCount: number;
    lockedBoneCount: number;
    lockedSlotCount: number;
  };
  /** 当前文档版本号（用于并发感知）。 */
  revision: number;
  /** 可用贴图资源数量。 */
  assetCount: number;
}

export interface EditorLeaseState {
  activeLeaseId: string | null;
  holderClientId: string | null;
  clientId: string;
  hasLease: boolean;
  reason?: string;
}

export interface AgentLockState {
  locked: boolean;
  callId?: string;
  op?: string;
  label?: string;
  startedAt?: number;
}

export interface EditorRpcRequest {
  type: "editor_rpc_req";
  callId: string;
  op: string;
  args?: Record<string, unknown>;
  label?: string;
  lock?: boolean;
}

export interface EditorRpcImageResult {
  mimeType: string;
  data: string;
}

export interface EditorRpcResponse {
  type: "editor_rpc_res";
  callId: string;
  ok: boolean;
  result?: unknown;
  images?: EditorRpcImageResult[];
  error?: string;
}

export interface ProjectCheckpointInfo {
  revId: string;
  label: string;
  createdAt: string;
}

export interface SpineEditorStateResponse {
  snapshot: import("../../../packages/bone2d/src/core/projectSnapshot.ts").ExternalProjectSnapshot | null;
  imagesBaseUrl: string;
  checkpoints: ProjectCheckpointInfo[];
  psdSyncAvailable: boolean;
  activeLeaseId: string | null;
}

export interface EditorCommandDeps {
  projectId: string;
  signal: AbortSignal;
  getAssetMap: () => Record<string, { assetId: string; filename: string; lyid?: number; width: number; height: number; left?: number; top?: number }>;
  setAssetMap: (next: Record<string, { assetId: string; filename: string; lyid?: number; width: number; height: number; left?: number; top?: number }>) => void;
  getPsdRevision: () => string | undefined;
  setPsdRevision: (rev: string | undefined) => void;
  setStageMode?: (mode: SpineEditorStageMode) => void;
  flushSnapshot?: () => Promise<void>;
  onProgress?: (label: string) => void;
}

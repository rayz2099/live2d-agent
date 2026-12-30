/** 检查器前后端共享的最小类型；只描述 2D 建模各工序需要查看的结构，不承载编辑能力。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export interface Bounds { x: number; y: number; width: number; height: number }

/** 素材工序：PSD 图层。id 为树内下标路径（如 `1/0`），同名图层也不会混淆。 */
export interface PsdLayer {
  id: string;
  name: string;
  kind: "group" | "pixel";
  bounds: Bounds;
  visible: boolean;
  opacity: number;
  blend: string;
  /** 存在时表示该层含当前无法正确重合成的 Photoshop 语义，单层像素与重合成都会拒绝。 */
  issue?: string;
  props: Record<string, JsonValue>;
  children: PsdLayer[];
}
export interface PsdDoc { width: number; height: number; layers: PsdLayer[]; issues: string[] }

/** 结构 / 参数工序：运行包由官方 runtime 求值后得到的只读快照。 */
export type RuntimeKind = "part" | "deformer" | "drawable" | "bone" | "slot" | "attachment" | "constraint" | "animation";
export interface RuntimeNode {
  id: string;
  parentId: string | null;
  kind: RuntimeKind;
  name: string;
  props: Record<string, JsonValue>;
}
export interface RuntimeMesh { nodeId: string; vertices: number[]; triangles: number[]; uvs: number[]; texture: number }
export interface RuntimeParam { index: number; id: string; name?: string; group?: string; bindings?: number; value: number; min: number; max: number; default: number }
export interface RuntimeSnapshot {
  format: "live2d" | "spine";
  nodes: RuntimeNode[];
  meshes: RuntimeMesh[];
  params: RuntimeParam[];
  /** 纹理 URL，按 RuntimeMesh.texture 下标对应，用于网格 UV 详情预览。 */
  textures: string[];
  notes: string[];
}

/** 播放器与检查面板之间的桥：面板只能选择节点或临时改参数预览，不写任何文件。 */
export interface InspectBridge {
  publish(snapshot: RuntimeSnapshot): void;
  select(id: string | null): void;
}
/** 播放器当前播放态快照：用于在工具栏与画布间同步暂停、时间轴与选中动作。 */
export interface PlaybackState {
  paused: boolean;
  timeSec: number;
  durationSec: number;
  motionKey: string | null;
  motionLabel: string | null;
}
/** 从播放器当前画面截取的关键帧上下文：用于在暂停定格后附加到对话让 AI 定位修复。 */
export interface KeyframeCapture {
  blob: Blob;
  motionKey: string | null;
  motionLabel: string | null;
  timeSec: number;
  durationSec: number;
  activeParams: Record<string, number>;
  summaryText: string;
}
export interface InspectView { selected: string | null; mesh: boolean; bones: boolean }
export interface InspectHandle {
  update(view: InspectView): void;
  setParam?(index: number, value: number): void;
  resetParams?(): void;
  setPartOpacity?(index: number, value: number): void;
  exportMotionVideo?(): Promise<void>;
  getSelectedMotion?(): { key: string; label: string; duration: number } | null;
  togglePause?(): boolean;
  setPaused?(paused: boolean): boolean;
  seekMotion?(timeSec: number): number;
  getPlaybackState?(): PlaybackState;
  captureKeyframe?(): Promise<KeyframeCapture>;
  /** 仅改变检查器的临时姿态，不写工程或跳过基础绑定确认。 */
  setBoneRotation?(name: string, degrees: number): void;
  resetBonePose?(): void;
  destroy(): void;
}

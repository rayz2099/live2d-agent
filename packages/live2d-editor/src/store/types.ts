import type { EditorTool } from '../editor/tools';

export type { EditorTool };

/** 编辑器主模式：建模 / 动画。 */
export type EditorMode = 'modeling' | 'animation';

/** Cubism 5.3 编辑层级：1=精细，2=标准，3=粗略。 */
export type EditLevel = 1 | 2 | 3;

/** 视口背景风格。 */
export type BackdropMode = 'dark' | 'checker' | 'light';

/** 视口相机（世界坐标原点在画布中心或自定义，zoom 为 CSS 像素/画布单位）。 */
export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

/** 编辑器当前选中集合。 */
export interface Selection {
  meshIds: string[];
  deformerIds: string[];
  partIds: string[];
  glueId: string | null;
  parameterId: string | null;
  /** 选中 ArtMesh 的顶点下标（按 meshId 记录）。 */
  vertices: Record<string, number[]>;
  /** 选中 Warp 变形器的控制点下标（按 deformerId 记录）。 */
  latticeIndices: Record<string, number[]>;
  /** `Ctrl+Shift+D` 高亮的子级对象 ID 列表。 */
  highlightedIds: string[];
}

/** 视口叠加显示与调试开关。 */
export interface ViewFlags {
  mesh: boolean;
  warpCage: boolean;
  rotationArm: boolean;
  clipping: boolean;
  physics: boolean;
  grid: boolean;
  origin: boolean;
  backdrop: BackdropMode;
  annotations: boolean;
  /** 动画播放时自动隐藏网格线框、弯曲笼、旋转臂与绿框，呈现无遮挡预览。 */
  hideGizmosWhilePlaying: boolean;
}

/** Cubism 5.3 导出选项（传递给宿主 onExport）。 */
export interface ExportCubism53Options {
  runtime: 'Cubism53' | 'Cubism50';
  exportCmo3: boolean;
  exportMoc3: boolean;
  includeCan3: boolean;
  outputName: string;
}

/** 导出损耗条目（与 IrCli export-summary.json 对齐）。 */
export interface ExportDialogLoss {
  target: string;
  object: string;
  feature: string;
  handling: string;
  note?: string;
}

/** 导出弹窗结果展示信息。 */
export interface ExportDialogResult {
  filename: string;
  downloadUrl: string;
  cmo3FileFormatVersion: string | null;
  moc3Version: number | null;
  losses: ExportDialogLoss[];
}

/** 由宿主回传给 ExportCubism53Dialog 的异步导出状态。 */
export interface ExportDialogStatus {
  busy: boolean;
  error?: string | null;
  result?: ExportDialogResult | null;
}

export interface ToastItem {
  id: number;
  message: string;
  level: 'info' | 'warn' | 'error';
}

import type { CanvasAnnotation, Live2dProject } from '../core/model';
import { createStore, useStore } from './store';
import type { Camera, EditLevel, EditorMode, EditorTool, Selection, ToastItem, ViewFlags } from './types';

/** 编辑器瞬态 UI 状态，不写入 undo/redo 历史栈。 */
export interface UiState {
  mode: EditorMode;
  tool: EditorTool;
  editLevel: EditLevel;
  independentBox: boolean;
  camera: Camera;
  selection: Selection;
  paramValues: Record<string, number>;
  activeClipId: string | null;
  time: number;
  playing: boolean;
  physicsEnabled: boolean;
  physicsWind: number;
  brushRadius: number;
  ghostProject: Live2dProject | null;
  annotations: CanvasAnnotation[];
  view: ViewFlags;
  exportDialogOpen: boolean;
  shortcutsOpen: boolean;
  readOnly: boolean;
  agentLocked: boolean;
  lockMessage: string | null;
  leftTab: 'parts' | 'deformers';
  timelineOpen: boolean;
  selectedKeyframe: { curveIndex: number; segIndex: number } | null;
  keyClipboard: unknown | null;
  toasts: ToastItem[];
}

export function createEmptySelection(): Selection {
  return {
    meshIds: [],
    deformerIds: [],
    partIds: [],
    glueId: null,
    parameterId: null,
    vertices: {},
    latticeIndices: {},
    highlightedIds: [],
  };
}

export const DEFAULT_VIEW_FLAGS: ViewFlags = {
  mesh: false,
  warpCage: false,
  rotationArm: false,
  clipping: true,
  physics: false,
  grid: false,
  origin: false,
  backdrop: 'checker',
  annotations: true,
  hideGizmosWhilePlaying: true,
};

const initialUiState: UiState = {
  mode: 'modeling',
  tool: 'select',
  editLevel: 2,
  independentBox: false,
  camera: { x: 0, y: 0, zoom: 0.45 },
  selection: createEmptySelection(),
  paramValues: {},
  activeClipId: null,
  time: 0,
  playing: false,
  physicsEnabled: true,
  physicsWind: 0,
  brushRadius: 64,
  ghostProject: null,
  annotations: [],
  view: DEFAULT_VIEW_FLAGS,
  exportDialogOpen: false,
  shortcutsOpen: false,
  readOnly: false,
  agentLocked: false,
  lockMessage: null,
  leftTab: 'parts',
  timelineOpen: false,
  selectedKeyframe: null,
  keyClipboard: null,
  toasts: [],
};

export const uiStore = createStore<UiState>(initialUiState);

let viewRevision = 0;
let selectionRevision = 0;
let prevUiForRev = uiStore.get();
uiStore.subscribe(() => {
  const next = uiStore.get();
  if (
    next.camera !== prevUiForRev.camera ||
    next.view !== prevUiForRev.view ||
    next.mode !== prevUiForRev.mode ||
    next.activeClipId !== prevUiForRev.activeClipId ||
    next.playing !== prevUiForRev.playing ||
    next.ghostProject !== prevUiForRev.ghostProject ||
    next.annotations !== prevUiForRev.annotations
  ) {
    viewRevision++;
  }
  if (
    next.selection !== prevUiForRev.selection ||
    next.tool !== prevUiForRev.tool ||
    next.editLevel !== prevUiForRev.editLevel ||
    next.paramValues !== prevUiForRev.paramValues
  ) {
    selectionRevision++;
  }
  prevUiForRev = next;
});

/** 读取与文档内容版本解耦的视图/选择状态修订号，供上下文汇报与诊断使用。 */
export function getUiRevisions(): { viewRevision: number; selectionRevision: number } {
  return { viewRevision, selectionRevision };
}

let toastSeq = 0;
// 初值取负无穷，避免页面或测试启动后 1.2 秒内首次锁态提示被误节流吞掉。
let lastLockHintAt = -Infinity;

/** 推送一条自动消失的底部状态提示。 */
export function toast(message: string, level: ToastItem['level'] = 'info', durationMs = 2800): void {
  const id = ++toastSeq;
  const next = [...uiStore.get().toasts.slice(-3), { id, message, level }];
  uiStore.patch({ toasts: next });
  if (typeof window !== 'undefined') {
    window.setTimeout(() => {
      const filtered = uiStore.get().toasts.filter((item) => item.id !== id);
      uiStore.patch({ toasts: filtered });
    }, durationMs);
  }
}

/** AI 或只读锁期间误触发编辑动作时给出节流轻提示，避免阻断弹窗或刷屏。 */
export function notifyLockedHint(customMessage?: string): void {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (now - lastLockHintAt < 1200) return;
  lastLockHintAt = now;
  const ui = uiStore.get();
  const msg =
    customMessage ??
    (ui.agentLocked
      ? ui.lockMessage || 'AI 正在修改，已暂时锁定编辑；点顶部状态栏「停止并接管」或按 Shift+Esc 可中止'
      : '当前为只读视图，请先接管编辑权');
  toast(msg, 'warn', 2400);
}

export function patchSelection(partial: Partial<Selection>): void {
  const current = uiStore.get().selection;
  uiStore.patch({ selection: { ...current, ...partial } });
}

export function clearSelection(): void {
  uiStore.patch({ selection: createEmptySelection() });
}

export function toggleViewFlag<K extends keyof ViewFlags>(key: K, value?: ViewFlags[K]): void {
  const current = uiStore.get().view;
  const nextVal = value !== undefined ? value : (typeof current[key] === 'boolean' ? !current[key] : current[key]);
  uiStore.patch({ view: { ...current, [key]: nextVal } });
}

export function setParamValue(id: string, value: number): void {
  const current = uiStore.get().paramValues;
  if (Object.is(current[id], value)) return;
  uiStore.patch({ paramValues: { ...current, [id]: value } });
}

export function useUi<S>(selector: (state: UiState) => S, equals?: (a: S, b: S) => boolean): S {
  return useStore(uiStore, selector, equals);
}

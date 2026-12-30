import {
  Box,
  ChevronLeft,
  ChevronRight,
  Download,
  GitBranch,
  HelpCircle,
  Lasso,
  Link2,
  Maximize2,
  MessageSquareWarning,
  Minimize2,
  MousePointer2,
  PanelLeft,
  PanelRight,
  Redo2,
  RotateCw,
  Scissors,
  SquareDashedMousePointer,
  Undo2,
  Waypoints,
  Brush,
} from 'lucide-react';
import { type PointerEvent as ReactPointerEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { createParentRotation, createParentWarp } from '../store/actions/deformer';
import {
  copySelectedKeyform,
  pasteSelectedKeyform,
  reflectSelectedKeyform,
  resetSelectedKeyform,
  synthesizeSelectedCorners,
} from '../store/actions/keyform';
import { docStore } from '../store/doc';
import { useSettings } from '../store/settings';
import type { EditLevel, EditorTool, ExportCubism53Options, ExportDialogStatus } from '../store/types';
import { patchSelection, uiStore, useUi } from '../store/ui';
import {
  registerContextMenuProvider,
  shouldAllowNativeContextMenu,
  type ContextMenuProvider,
} from './contextMenu';
import { ExportCubism53Dialog } from './ExportCubism53Dialog';
import { getEditLevelHelp, getToolbarHelp, getToolHelp } from './helpCatalog';
import type { ExtraHotkeyGroup } from './hotkeys';
import { dispatchEditorKey } from './keyDispatch';
import { EditorStatusLine } from './StatusLine';
import { DeformerPanel } from './panels/DeformerPanel';
import { InspectorPanel } from './panels/InspectorPanel';
import { ParameterPanel } from './panels/ParameterPanel';
import { PartsPanel } from './panels/PartsPanel';
import { TimelinePanel } from './panels/TimelinePanel';
import { ToolDetailsPanel } from './panels/ToolDetailsPanel';
import { ShortcutsDialog } from './ShortcutsDialog';
import { ContextMenuOverlay } from './ui/ContextMenu';
import { EditorTooltip } from './ui/Tooltip';
import { Viewport, viewportApi } from './viewport/Viewport';

export interface Live2dEditorHostProps {
  topBarRightSlot?: ReactNode;
  topBarLeftSlot?: ReactNode;
  statusLineLeftSlot?: ReactNode;
  viewportOverlaySlot?: ReactNode;
  extraHotkeyGroups?: ExtraHotkeyGroup[];
  extraHotkeyOwner?: (combo: string) => string | null;
  extraContextMenuProviders?: ContextMenuProvider[];
  stageMode?: 'decompose' | 'editor';
  onStageModeChange?: (mode: 'decompose' | 'editor') => void;
  stageKeyLabel?: string;
  onSave?: () => void;
  onExport?: (opts: ExportCubism53Options) => void;
  onExportVideo?: (format?: 'webm' | 'mov' | 'mp4') => void;
  exportingVideo?: boolean;
  onOptimizeAtlases?: () => Promise<void> | void;
  optimizingAtlases?: boolean;
  exportStatus?: ExportDialogStatus;
  projectName?: string;
  onCaptureAnnotate?: () => void;
  onOpenDecompose?: () => void;
  readOnly?: boolean;
  agentLocked?: boolean;
  lockMessage?: string | null;
}

const LEFT_OPEN_KEY = 'live2d-editor.dock-left-open';
const RIGHT_OPEN_KEY = 'live2d-editor.dock-right-open';
const LEFT_WIDTH_KEY = 'live2d-editor.dock-left-width';
const RIGHT_WIDTH_KEY = 'live2d-editor.dock-right-width';
const DEFAULT_LEFT_WIDTH = 244;
const DEFAULT_RIGHT_WIDTH = 240;
const MIN_DOCK_WIDTH = 180;
const MAX_DOCK_WIDTH = 420;

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function readStoredWidth(key: string, fallback: number): number {
  try {
    const n = Number(localStorage.getItem(key) ?? NaN);
    return Number.isFinite(n) ? Math.max(MIN_DOCK_WIDTH, Math.min(MAX_DOCK_WIDTH, n)) : fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key: string, val: string): void {
  try { localStorage.setItem(key, val); } catch { /* 忽略受限存储 */ }
}

const TOOL_ICONS: Record<EditorTool, ReactNode> = {
  select: <MousePointer2 size={14} />,
  lasso: <Lasso size={14} />,
  brushSelect: <Brush size={14} />,
  deformPath: <Waypoints size={14} />,
  meshEdit: <Scissors size={14} />,
  glue: <Link2 size={14} />,
  annotate: <MessageSquareWarning size={14} />,
};

/**
 * Live2D Cubism Editor 5.3 风格主宿主组件。
 * 默认收起右侧检查器并将左右侧栏设计为可折叠/调宽，最大化画布可用面积。
 */
export function Live2dEditorHost({
  topBarRightSlot,
  topBarLeftSlot,
  statusLineLeftSlot,
  viewportOverlaySlot,
  extraHotkeyGroups,
  extraHotkeyOwner,
  extraContextMenuProviders,
  stageMode = 'editor',
  onStageModeChange,
  stageKeyLabel,
  onSave,
  onExport,
  onExportVideo,
  exportingVideo = false,
  onOptimizeAtlases,
  optimizingAtlases,
  exportStatus,
  projectName,
  onCaptureAnnotate,
  readOnly = false,
  agentLocked = false,
  lockMessage = null,
}: Live2dEditorHostProps) {
  const mode = useUi((s) => s.mode);
  useSettings((s) => s.keyMap);
  const tool = useUi((s) => s.tool);
  const editLevel = useUi((s) => s.editLevel);
  const independentBox = useUi((s) => s.independentBox);
  const leftTab = useUi((s) => s.leftTab);
  const exportDialogOpen = useUi((s) => s.exportDialogOpen);
  const shortcutsOpen = useUi((s) => s.shortcutsOpen);
  const toasts = useUi((s) => s.toasts);
  const [, forceDocTick] = useState(0);

  const [leftOpen, setLeftOpen] = useState<boolean>(() => readStoredBool(LEFT_OPEN_KEY, true));
  const [rightOpen, setRightOpen] = useState<boolean>(() => readStoredBool(RIGHT_OPEN_KEY, false));
  const [leftWidth, setLeftWidth] = useState<number>(() => readStoredWidth(LEFT_WIDTH_KEY, DEFAULT_LEFT_WIDTH));
  const [rightWidth, setRightWidth] = useState<number>(() => readStoredWidth(RIGHT_WIDTH_KEY, DEFAULT_RIGHT_WIDTH));
  const [leftSplitPct, setLeftSplitPct] = useState(46);
  const [rightSplitPct, setRightSplitPct] = useState(56);
  // 记录进入专注画布前的侧栏状态，再次按 Tab 时精准恢复。
  const focusSnapshotRef = useRef<{ leftOpen: boolean; rightOpen: boolean }>({ leftOpen: true, rightOpen: false });
  const isFocusMode = !leftOpen && !rightOpen;

  useEffect(() => {
    uiStore.patch({ readOnly, agentLocked, lockMessage });
  }, [readOnly, agentLocked, lockMessage]);

  useEffect(() => {
    if (!extraContextMenuProviders || extraContextMenuProviders.length === 0) return;
    const unsubs = extraContextMenuProviders.map((provider) => registerContextMenuProvider(provider));
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [extraContextMenuProviders]);

  useEffect(() => docStore.subscribe(() => forceDocTick((n) => n + 1)), []);

  const updateLeftOpen = useCallback((next: boolean) => {
    setLeftOpen(next);
    writeStored(LEFT_OPEN_KEY, String(next));
  }, []);

  const updateRightOpen = useCallback((next: boolean) => {
    setRightOpen(next);
    writeStored(RIGHT_OPEN_KEY, String(next));
  }, []);

  const toggleFocusMode = useCallback(() => {
    if (leftOpen || rightOpen) {
      focusSnapshotRef.current = { leftOpen, rightOpen };
      updateLeftOpen(false);
      updateRightOpen(false);
      return;
    }
    const prev = focusSnapshotRef.current;
    const restoreLeft = prev.leftOpen || !prev.rightOpen;
    updateLeftOpen(restoreLeft);
    updateRightOpen(prev.rightOpen);
  }, [leftOpen, rightOpen, updateLeftOpen, updateRightOpen]);

  // 注册 1:1 对齐 Live2D Cubism Editor 5.3 的全局物理键位分发器（含 Tab 专注画布）；切到图层(PS)阶段时让出全局键位
  useEffect(() => {
    if (stageMode !== 'editor') return;
    const onKeyDown = (e: KeyboardEvent) =>
      dispatchEditorKey(e, { onSave, onCaptureAnnotate, onToggleFocusMode: toggleFocusMode });
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space' && viewportApi.controller) viewportApi.controller.spaceDown = false;
      if (e.code === 'KeyB' && viewportApi.controller) viewportApi.controller.bKeyDown = false;
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [stageMode, onSave, onCaptureAnnotate, toggleFocusMode]);

  const startResizeX = (
    e: ReactPointerEvent,
    initial: number,
    dir: 1 | -1,
    storageKey: string,
    apply: (next: number) => void,
  ) => {
    e.preventDefault();
    const startX = e.clientX;
    let latest = initial;
    const onMove = (ev: PointerEvent) => {
      latest = Math.max(MIN_DOCK_WIDTH, Math.min(MAX_DOCK_WIDTH, initial + (ev.clientX - startX) * dir));
      apply(latest);
    };
    const onUp = () => {
      writeStored(storageKey, String(Math.round(latest)));
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const startResizeY = (e: ReactPointerEvent, parentEl: HTMLElement | null, apply: (pct: number) => void) => {
    e.preventDefault();
    if (!parentEl) return;
    const rect = parentEl.getBoundingClientRect();
    const onMove = (ev: PointerEvent) => {
      const pct = Math.max(20, Math.min(80, ((ev.clientY - rect.top) / Math.max(1, rect.height)) * 100));
      apply(pct);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleQuickWarp = () => {
    if (readOnly) return;
    const { selection } = uiStore.get();
    const id = createParentWarp(selection.meshIds, selection.deformerIds);
    patchSelection({ deformerIds: [id], meshIds: [], partIds: [] });
  };

  const handleQuickRotation = () => {
    if (readOnly) return;
    const { selection } = uiStore.get();
    const id = createParentRotation(selection.meshIds, selection.deformerIds);
    patchSelection({ deformerIds: [id], meshIds: [], partIds: [] });
  };

  const mergedOverlaySlot = (
    <>
      {!leftOpen && (
        <EditorTooltip {...getToolbarHelp('leftDock')} status="当前：已隐藏">
          <button
            type="button"
            className="l2d-dock-reveal-btn is-left"
            aria-label="展开左侧面板"
            onClick={() => updateLeftOpen(true)}
          >
            <ChevronRight size={13} />
          </button>
        </EditorTooltip>
      )}
      {!rightOpen && (
        <EditorTooltip {...getToolbarHelp('rightDock')} status="当前：已隐藏">
          <button
            type="button"
            className="l2d-dock-reveal-btn is-right"
            aria-label="展开右侧属性面板"
            onClick={() => updateRightOpen(true)}
          >
            <ChevronLeft size={13} />
          </button>
        </EditorTooltip>
      )}
      {viewportOverlaySlot}
    </>
  );

  return (
    <div
      className="l2d-editor-root"
      onContextMenu={(e) => {
        if (!shouldAllowNativeContextMenu(e.target)) {
          e.preventDefault();
        }
      }}
    >
      <header className="l2d-topbar">
        {topBarLeftSlot}

        <div className="l2d-segmented" role="tablist" aria-label="工作模式">
          {onStageModeChange && (
            <EditorTooltip
              {...getToolbarHelp('stageDecompose', {
                shortcut: stageKeyLabel,
                detail: agentLocked
                  ? 'AI 运行期间可切换至图层工作区只读查看（图层编辑与写入已锁定）。'
                  : '切换至图层拆修、擦除污渍与补底工作区（与建模/动画实时直连）。',
              })}
            >
              <button
                type="button"
                role="tab"
                aria-selected={stageMode === 'decompose'}
                className={stageMode === 'decompose' ? 'is-active' : ''}
                onClick={() => onStageModeChange('decompose')}
              >
                图层
              </button>
            </EditorTooltip>
          )}
          <EditorTooltip {...getToolbarHelp('modeModeling')}>
            <button
              type="button"
              role="tab"
              aria-selected={stageMode === 'editor' && mode === 'modeling'}
              className={stageMode === 'editor' && mode === 'modeling' ? 'is-active' : ''}
              onClick={() => {
                onStageModeChange?.('editor');
                uiStore.patch({ mode: 'modeling', playing: false });
              }}
            >
              建模
            </button>
          </EditorTooltip>
          <EditorTooltip {...getToolbarHelp('modeAnimation')}>
            <button
              type="button"
              role="tab"
              aria-selected={stageMode === 'editor' && mode === 'animation'}
              className={stageMode === 'editor' && mode === 'animation' ? 'is-active' : ''}
              onClick={() => {
                onStageModeChange?.('editor');
                uiStore.patch({ mode: 'animation', timelineOpen: true });
              }}
            >
              动画
            </button>
          </EditorTooltip>
        </div>

        <div className="l2d-topbar-sep" />

        <div className="l2d-topbar-group">
          {(['select', 'lasso', 'brushSelect', 'deformPath', 'meshEdit', 'glue', 'annotate'] as EditorTool[]).map(
            (id) => (
              <EditorTooltip key={id} {...getToolHelp(id)} status={tool === id ? '当前工具' : undefined}>
                <button
                  type="button"
                  className={`l2d-btn l2d-btn-icon${tool === id ? (id === 'annotate' ? ' is-active-red' : ' is-active') : ''}`}
                  aria-pressed={tool === id}
                  onClick={() => uiStore.patch({ tool: id })}
                >
                  {TOOL_ICONS[id]}
                </button>
              </EditorTooltip>
            ),
          )}
        </div>

        <div className="l2d-topbar-sep" />

        <div className="l2d-segmented" role="group" aria-label="编辑层级">
          {([1, 2, 3] as EditLevel[]).map((lvl) => (
            <EditorTooltip key={lvl} {...getEditLevelHelp(lvl)} status={editLevel === lvl ? '当前层级' : undefined}>
              <button
                type="button"
                className={editLevel === lvl ? 'is-active' : ''}
                aria-pressed={editLevel === lvl}
                onClick={() => uiStore.patch({ editLevel: lvl })}
              >
                {lvl}
              </button>
            </EditorTooltip>
          ))}
        </div>

        <EditorTooltip
          {...getToolbarHelp('independentBox')}
          status={independentBox ? '当前：已开启' : '当前：已关闭'}
        >
          <button
            type="button"
            className={`l2d-btn l2d-btn-icon${independentBox ? ' is-active-green' : ''}`}
            aria-pressed={independentBox}
            onClick={() => uiStore.patch({ independentBox: !independentBox })}
          >
            <SquareDashedMousePointer size={14} />
          </button>
        </EditorTooltip>

        <div className="l2d-topbar-sep" />

        <div className="l2d-topbar-group">
          <EditorTooltip {...getToolbarHelp('undo', { detail: docStore.undoLabel ?? undefined })}>
            <button
              type="button"
              className="l2d-btn l2d-btn-icon"
              disabled={readOnly || !docStore.canUndo}
              onClick={() => docStore.undo()}
            >
              <Undo2 size={14} />
            </button>
          </EditorTooltip>
          <EditorTooltip {...getToolbarHelp('redo', { detail: docStore.redoLabel ?? undefined })}>
            <button
              type="button"
              className="l2d-btn l2d-btn-icon"
              disabled={readOnly || !docStore.canRedo}
              onClick={() => docStore.redo()}
            >
              <Redo2 size={14} />
            </button>
          </EditorTooltip>
        </div>

        <div className="l2d-topbar-sep" />

        <div className="l2d-topbar-group">
          <EditorTooltip {...getToolbarHelp('quickWarp')}>
            <button
              type="button"
              className="l2d-btn l2d-btn-sm"
              disabled={readOnly}
              onClick={handleQuickWarp}
            >
              <Box size={12} color="var(--l2d-warp-purple)" /> 弯曲
            </button>
          </EditorTooltip>
          <EditorTooltip {...getToolbarHelp('quickRotation')}>
            <button
              type="button"
              className="l2d-btn l2d-btn-sm"
              disabled={readOnly}
              onClick={handleQuickRotation}
            >
              <RotateCw size={12} color="var(--l2d-accent-cyan)" /> 旋转
            </button>
          </EditorTooltip>
        </div>

        <div className="l2d-topbar-spacer" />

        <div className="l2d-topbar-group">
          <EditorTooltip {...getToolbarHelp('leftDock')} status={leftOpen ? '当前：已展开' : '当前：已隐藏'}>
            <button
              type="button"
              className={`l2d-btn l2d-btn-icon${leftOpen ? ' is-active' : ''}`}
              aria-label="左侧面板"
              onClick={() => updateLeftOpen(!leftOpen)}
            >
              <PanelLeft size={14} />
            </button>
          </EditorTooltip>
          <EditorTooltip {...getToolbarHelp('rightDock')} status={rightOpen ? '当前：已展开' : '当前：已隐藏'}>
            <button
              type="button"
              className={`l2d-btn l2d-btn-icon${rightOpen ? ' is-active' : ''}`}
              aria-label="属性面板"
              onClick={() => updateRightOpen(!rightOpen)}
            >
              <PanelRight size={14} />
            </button>
          </EditorTooltip>
          <EditorTooltip {...getToolbarHelp('focusMode')} status={isFocusMode ? '当前：专注画布' : '当前：常规布局'}>
            <button
              type="button"
              className={`l2d-btn l2d-btn-icon${isFocusMode ? ' is-active' : ''}`}
              aria-label="专注画布"
              onClick={toggleFocusMode}
            >
              {isFocusMode ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          </EditorTooltip>
          <div className="l2d-topbar-sep" />
          <EditorTooltip {...getToolbarHelp('shortcuts')}>
            <button
              type="button"
              className="l2d-btn l2d-btn-sm"
              onClick={() => uiStore.patch({ shortcutsOpen: true })}
            >
              <HelpCircle size={13} />
            </button>
          </EditorTooltip>
          <EditorTooltip {...getToolbarHelp('export')}>
            <button
              type="button"
              className="l2d-btn l2d-btn-sm"
              onClick={() => uiStore.patch({ exportDialogOpen: true })}
            >
              <Download size={13} /> 导出
            </button>
          </EditorTooltip>
          {topBarRightSlot}
        </div>
      </header>

      <EditorStatusLine leftSlot={statusLineLeftSlot} />

      <div className="l2d-workspace">
        {leftOpen && (
          <>
            <aside className="l2d-side-col is-left" style={{ width: leftWidth }}>
              <div className="l2d-panel" style={{ height: `${leftSplitPct}%` }}>
                <div className="l2d-panel-header">
                  <div className="l2d-panel-tabs">
                    <button
                      type="button"
                      className={`l2d-panel-tab${leftTab === 'parts' ? ' is-active' : ''}`}
                      onClick={() => uiStore.patch({ leftTab: 'parts' })}
                    >
                      部件
                    </button>
                    <button
                      type="button"
                      className={`l2d-panel-tab${leftTab === 'deformers' ? ' is-active' : ''}`}
                      onClick={() => uiStore.patch({ leftTab: 'deformers' })}
                    >
                      <GitBranch size={11} /> 变形器
                    </button>
                  </div>
                  <button
                    type="button"
                    className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-panel-collapse-btn"
                    title="收起左侧面板"
                    aria-label="收起左侧面板"
                    onClick={() => updateLeftOpen(false)}
                  >
                    <ChevronLeft size={13} />
                  </button>
                </div>
                <div className="l2d-panel-body">
                  {leftTab === 'parts' ? <PartsPanel /> : <DeformerPanel />}
                </div>
              </div>

              <div
                className="l2d-splitter-h"
                onPointerDown={(e) => startResizeY(e, e.currentTarget.parentElement, setLeftSplitPct)}
              />

              <div className="l2d-panel" style={{ flex: 1 }}>
                <div className="l2d-panel-header">
                  <span className="l2d-panel-title">参数</span>
                </div>
                <div className="l2d-panel-body">
                  <ParameterPanel />
                </div>
              </div>
            </aside>

            <div
              className="l2d-splitter-v"
              onPointerDown={(e) => startResizeX(e, leftWidth, 1, LEFT_WIDTH_KEY, setLeftWidth)}
            />
          </>
        )}

        <main className="l2d-center-col">
          <Viewport viewportOverlaySlot={mergedOverlaySlot} />
          {mode === 'animation' && <TimelinePanel />}
        </main>

        {rightOpen && (
          <>
            <div
              className="l2d-splitter-v"
              onPointerDown={(e) => startResizeX(e, rightWidth, -1, RIGHT_WIDTH_KEY, setRightWidth)}
            />

            <aside className="l2d-side-col is-right" style={{ width: rightWidth }}>
              <div className="l2d-panel" style={{ height: `${rightSplitPct}%` }}>
                <div className="l2d-panel-header">
                  <span className="l2d-panel-title">检查器</span>
                  <button
                    type="button"
                    className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-panel-collapse-btn"
                    title="收起属性面板"
                    aria-label="收起属性面板"
                    onClick={() => updateRightOpen(false)}
                  >
                    <ChevronRight size={13} />
                  </button>
                </div>
                <div className="l2d-panel-body">
                  <InspectorPanel />
                </div>
              </div>

              <div
                className="l2d-splitter-h"
                onPointerDown={(e) => startResizeY(e, e.currentTarget.parentElement, setRightSplitPct)}
              />

              <div className="l2d-panel" style={{ flex: 1 }}>
                <div className="l2d-panel-header">
                  <span className="l2d-panel-title">工具详情</span>
                </div>
                <div className="l2d-panel-body">
                  <ToolDetailsPanel
                    onCopyKeyform={() => !readOnly && copySelectedKeyform()}
                    onPasteKeyform={() => !readOnly && pasteSelectedKeyform()}
                    onResetKeyform={() => !readOnly && resetSelectedKeyform()}
                    onReflectKeyform={() => !readOnly && reflectSelectedKeyform()}
                    onSynthesizeCorners={() => !readOnly && synthesizeSelectedCorners()}
                  />
                </div>
              </div>
            </aside>
          </>
        )}
      </div>

      {exportDialogOpen && (
        <ExportCubism53Dialog
          defaultOutputName={projectName}
          exportStatus={exportStatus}
          optimizingAtlases={optimizingAtlases}
          onOptimizeAtlases={onOptimizeAtlases}
          onClose={() => uiStore.patch({ exportDialogOpen: false })}
          onExport={onExport}
          onExportVideo={onExportVideo}
          exportingVideo={exportingVideo}
        />
      )}

      {shortcutsOpen && (
        <ShortcutsDialog
          extraGroups={extraHotkeyGroups}
          extraOwner={extraHotkeyOwner}
          onClose={() => uiStore.patch({ shortcutsOpen: false })}
        />
      )}

      <ContextMenuOverlay />

      {toasts.length > 0 && (
        <div className="l2d-toast-stack">
          {toasts.map((item) => (
            <div
              key={item.id}
              className={`l2d-toast${item.level === 'error' ? ' is-error' : item.level === 'warn' ? ' is-warn' : ''}`}
            >
              {item.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

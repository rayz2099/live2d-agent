import { Box, Contrast, Eye, EyeOff, Grid3x3, Layers, Moon, RotateCw, Scan, Scissors, Sparkles, Sun, Target } from 'lucide-react';
import type { ReactNode } from 'react';
import { useProject } from '../store/doc';
import { useSettings } from '../store/settings';
import { toggleViewFlag, uiStore, useUi } from '../store/ui';
import { getStatusHelp, type HelpEntry } from './helpCatalog';
import { BACKDROP_LABELS } from './i18n';
import { toolHint } from './tools';
import { EditorTooltip } from './ui/Tooltip';
import { useViewportTelemetry } from './viewport/telemetry';
import { viewportApi } from './viewport/Viewport';

/** 独立订阅高频坐标遥测，避免鼠标移动导致整条状态栏重渲染。 */
function TelemetryCursor() {
  const cursor = useViewportTelemetry((s) => s.cursor);
  return (
    <span data-testid="l2d-status-cursor" style={{ minWidth: 74, textAlign: 'center' }}>
      {cursor ? `${cursor[0]}, ${cursor[1]}` : '—'}
    </span>
  );
}

/** 独立订阅 FPS 遥测；按需待机态显示“待机”，避免鼠标移动触发假帧率跳变。 */
function TelemetryFps() {
  const fps = useViewportTelemetry((s) => s.fps);
  return (
    <EditorTooltip
      {...getStatusHelp('fps')}
      status={fps === null ? '当前：按需渲染待机中' : `当前：连续刷新 ${fps} 帧/秒`}
    >
      <span data-testid="l2d-status-fps" tabIndex={0}>
        {fps === null ? '待机' : `${fps} 帧/秒`}
      </span>
    </EditorTooltip>
  );
}

/** 生成当前选区的紧凑摘要文本，方便画师与协作排障确认操作目标。 */
function useSelectionSummary(): string {
  const project = useProject();
  const selection = useUi((s) => s.selection);

  if (selection.meshIds.length > 0) {
    const first = project.meshes.find((m) => m.id === selection.meshIds[0]);
    const vCount = selection.meshIds.reduce((sum, id) => sum + (selection.vertices[id]?.length ?? 0), 0);
    const label = selection.meshIds.length === 1 ? first?.name || selection.meshIds[0] : `${selection.meshIds.length} 个网格`;
    return vCount > 0 ? `网格: ${label} · ${vCount} 顶点` : `网格: ${label}`;
  }
  if (selection.deformerIds.length > 0) {
    const first = project.deformers.find((d) => d.id === selection.deformerIds[0]);
    const kind = first?.kind === 'rotation' ? '旋转' : '弯曲';
    const label =
      selection.deformerIds.length === 1 ? first?.name || selection.deformerIds[0] : `${selection.deformerIds.length} 个变形器`;
    return `${kind}: ${label}`;
  }
  if (selection.partIds.length > 0) {
    const first = project.parts.find((p) => p.id === selection.partIds[0]);
    const label = selection.partIds.length === 1 ? first?.name || selection.partIds[0] : `${selection.partIds.length} 个部件`;
    return `部件: ${label}`;
  }
  return '未选中对象';
}

/**
 * 固定在主顶栏正下方的全局全宽 Status Line：
 * 左侧呈现协作锁态与保存状态，中间呈现缩放/画布内有效坐标/选区与提示，右侧保留视口开关与 FPS。
 */
export function EditorStatusLine({ leftSlot }: { leftSlot?: ReactNode }) {
  useSettings((s) => s.keyMap);
  const camera = useUi((s) => s.camera);
  const view = useUi((s) => s.view);
  const physicsEnabled = useUi((s) => s.physicsEnabled);
  const tool = useUi((s) => s.tool);
  const agentLocked = useUi((s) => s.agentLocked);
  const lockMessage = useUi((s) => s.lockMessage);
  const readOnly = useUi((s) => s.readOnly);
  const selSummary = useSelectionSummary();

  const hintText = agentLocked
    ? lockMessage || 'AI 修改期间已锁定编辑（保留缩放/查看/红线标注）'
    : readOnly
      ? '只读视图（请先接管编辑权）'
      : toolHint(tool);

  return (
    <div
      role="status"
      data-testid="l2d-top-status-line"
      className={`l2d-statusline${agentLocked ? ' is-locked' : readOnly ? ' is-readonly' : ''}`}
    >
      <div className="l2d-status-group">{leftSlot}</div>

      <div className="l2d-status-group" style={{ minWidth: 0, flex: '1 1 auto', justifyContent: 'center' }}>
        <span>{Math.round(camera.zoom * 100)}%</span>
        <span className="l2d-muted">|</span>
        <TelemetryCursor />
        <span className="l2d-muted">|</span>
        <span
          style={{
            fontFamily: 'var(--l2d-font)',
            maxWidth: 180,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
          title={selSummary}
        >
          {selSummary}
        </span>
        <span className="l2d-muted">|</span>
        <span
          style={{
            fontFamily: 'var(--l2d-font)',
            maxWidth: 280,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            color: agentLocked ? 'var(--l2d-warn-amber)' : undefined,
          }}
          title={hintText}
        >
          {hintText}
        </span>
      </div>

      <div className="l2d-status-group">
        <StatusToggle
          active={view.mesh}
          help={getStatusHelp('mesh')}
          status={view.mesh ? '当前：已显示全部线框' : '当前：仅显示选中对象'}
          onClick={() => toggleViewFlag('mesh')}
        >
          <Layers size={11} />
        </StatusToggle>
        <StatusToggle
          active={view.warpCage}
          help={getStatusHelp('warpCage')}
          status={view.warpCage ? '当前：已显示全部弯曲笼' : '当前：仅显示选中对象'}
          onClick={() => toggleViewFlag('warpCage')}
        >
          <Box size={11} />
        </StatusToggle>
        <StatusToggle
          active={view.rotationArm}
          help={getStatusHelp('rotationArm')}
          status={view.rotationArm ? '当前：已显示全部旋转臂' : '当前：仅显示选中对象'}
          onClick={() => toggleViewFlag('rotationArm')}
        >
          <RotateCw size={11} />
        </StatusToggle>
        <StatusToggle
          active={!view.clipping}
          warn={!view.clipping}
          help={getStatusHelp('clipping')}
          status={view.clipping ? '当前：已开启裁剪蒙版' : '当前：已关闭调试中'}
          onClick={() => toggleViewFlag('clipping')}
        >
          <Scissors size={11} />
        </StatusToggle>
        {(() => {
          const physicsLive = view.physics && physicsEnabled;
          return (
            <StatusToggle
              active={physicsLive}
              help={getStatusHelp('physics')}
              status={
                physicsLive
                  ? '当前：建模态实时物理运行中'
                  : physicsEnabled
                    ? '当前：待机（仅播放动画时启用）'
                    : '当前：物理总开关已暂停'
              }
              onClick={() => {
                // 从 store 读取最新合成运行态，避免未 flush 或连点时的闭包陈旧值导致要点两次。
                const cur = uiStore.get();
                const next = !(cur.view.physics && cur.physicsEnabled);
                toggleViewFlag('physics', next);
                if (next && !cur.physicsEnabled) {
                  uiStore.patch({ physicsEnabled: true });
                }
              }}
            >
              <Sparkles size={11} />
            </StatusToggle>
          );
        })()}
        <StatusToggle
          active={!view.hideGizmosWhilePlaying}
          help={getStatusHelp('hideGizmosWhilePlaying')}
          status={view.hideGizmosWhilePlaying ? '当前：播放时自动隐藏' : '当前：播放时始终显示'}
          onClick={() => toggleViewFlag('hideGizmosWhilePlaying')}
        >
          {view.hideGizmosWhilePlaying ? <EyeOff size={11} /> : <Eye size={11} />}
        </StatusToggle>
        <EditorTooltip {...getStatusHelp('fitCanvas')}>
          <button
            type="button"
            className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
            style={{ width: 20, height: 20 }}
            onClick={() => viewportApi.frame()}
          >
            <Scan size={11} />
          </button>
        </EditorTooltip>
        <StatusToggle
          active={view.grid}
          help={getStatusHelp('grid')}
          status={view.grid ? '当前：已显示' : '当前：已隐藏'}
          onClick={() => toggleViewFlag('grid')}
        >
          <Grid3x3 size={11} />
        </StatusToggle>
        <StatusToggle
          active={view.origin}
          help={getStatusHelp('origin')}
          status={view.origin ? '当前：已显示' : '当前：已隐藏'}
          onClick={() => toggleViewFlag('origin')}
        >
          <Target size={11} />
        </StatusToggle>
        <EditorTooltip {...getStatusHelp('backdrop')} status={`当前：${BACKDROP_LABELS[view.backdrop]}`}>
          <button
            type="button"
            className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
            style={{ width: 20, height: 20 }}
            onClick={() => {
              const next = view.backdrop === 'dark' ? 'checker' : view.backdrop === 'checker' ? 'light' : 'dark';
              toggleViewFlag('backdrop', next);
            }}
          >
            {view.backdrop === 'light' ? <Sun size={11} /> : view.backdrop === 'dark' ? <Moon size={11} /> : <Contrast size={11} />}
          </button>
        </EditorTooltip>
        <span className="l2d-muted">|</span>
        <TelemetryFps />
      </div>
    </div>
  );
}

function StatusToggle({
  active,
  warn,
  help,
  status,
  onClick,
  children,
}: {
  active: boolean;
  warn?: boolean;
  help: HelpEntry;
  status?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <EditorTooltip {...help} status={status}>
      <button
        type="button"
        className={`l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon${active ? (warn ? ' is-warn' : ' is-active') : ''}`}
        style={{ width: 20, height: 20 }}
        aria-pressed={active}
        onClick={onClick}
      >
        {children}
      </button>
    </EditorTooltip>
  );
}

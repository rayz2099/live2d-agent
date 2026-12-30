import { Check, ChevronDown, ChevronUp, Copy, Pause, Play, Pencil, Plus, Repeat, Trash2, Wind, X } from 'lucide-react';
import { type PointerEvent as ReactPointerEvent, memo, useEffect, useMemo, useRef, useState } from 'react';
import type { Clip, Curve, Parameter } from '../../core/model';
import { evaluateCurve, isClipBezierRestricted } from '../../core/motion';
import type { EasingMode } from '../../store/actions/motion';
import {
  bakeActiveClipPhysics,
  createClip,
  deleteClip,
  deleteCurve,
  deleteKeyframe,
  duplicateClip,
  findEnclosingSegmentIndex,
  moveKeyframe,
  setKeyframeEasing,
  updateClipMeta,
  upsertKeyframe,
} from '../../store/actions/motion';
import { docStore, useProject } from '../../store/doc';
import { resolveActiveParameters } from '../../store/scene';
import { notifyLockedHint, toast, uiStore, useUi } from '../../store/ui';
import { EASING_LABELS } from '../i18n';

const PIXELS_PER_SECOND = 160;
const ROW_HEIGHT = 28;
const CURVE_PAD_Y = 4;
const TIMELINE_HEIGHT_KEY = 'live2d-editor.timeline-height';
const TIMELINE_COLLAPSED_KEY = 'live2d-editor.timeline-collapsed';
const DEFAULT_TIMELINE_HEIGHT = 184;
const MIN_TIMELINE_HEIGHT = 130;
const MAX_TIMELINE_HEIGHT = 420;
const EASING_MODES: readonly EasingMode[] = ['linear', 'bezier', 'stepped', 'inverseStepped'];

function readTimelineHeight(): number {
  try {
    const raw = Number(localStorage.getItem(TIMELINE_HEIGHT_KEY) ?? NaN);
    return Number.isFinite(raw) ? Math.max(MIN_TIMELINE_HEIGHT, Math.min(MAX_TIMELINE_HEIGHT, raw)) : DEFAULT_TIMELINE_HEIGHT;
  } catch {
    return DEFAULT_TIMELINE_HEIGHT;
  }
}

function readTimelineCollapsed(): boolean {
  try {
    return localStorage.getItem(TIMELINE_COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

function resolveCurveRange(curve: Curve, param: Parameter | undefined): [number, number] {
  if (param && param.max - param.min > 1e-6) return [param.min, param.max];
  let minV = curve.startValue;
  let maxV = curve.startValue;
  for (const seg of curve.segments) {
    if (seg.value < minV) minV = seg.value;
    if (seg.value > maxV) maxV = seg.value;
    if (seg.kind === 'bezier') {
      if (seg.c1Value < minV) minV = seg.c1Value;
      if (seg.c1Value > maxV) maxV = seg.c1Value;
      if (seg.c2Value < minV) minV = seg.c2Value;
      if (seg.c2Value > maxV) maxV = seg.c2Value;
    }
  }
  return [minV, maxV];
}

function valueToY(value: number, minV: number, maxV: number, rowHeight: number): number {
  const span = maxV - minV;
  if (span <= 1e-6) return rowHeight / 2;
  const usable = Math.max(1, rowHeight - CURVE_PAD_Y * 2);
  const ratio = Math.max(0, Math.min(1, (value - minV) / span));
  return rowHeight - CURVE_PAD_Y - ratio * usable;
}

/** 为单条曲线生成 SVG path，直观呈现线性、贝塞尔、阶跃与反向阶跃的形态差异。 */
export function buildCurveSvgPath(
  curve: Curve,
  minV: number,
  maxV: number,
  rowHeight: number,
  pxPerSec: number,
  restricted: boolean,
): string {
  const parts: string[] = [];
  let t0 = curve.startTime;
  let v0 = curve.startValue;
  parts.push(`M ${(t0 * pxPerSec).toFixed(1)} ${valueToY(v0, minV, maxV, rowHeight).toFixed(1)}`);

  for (let i = 0; i < curve.segments.length; i++) {
    const seg = curve.segments[i]!;
    const t1 = seg.time;
    const v1 = seg.value;
    const x1 = t1 * pxPerSec;
    const y0 = valueToY(v0, minV, maxV, rowHeight);
    const y1 = valueToY(v1, minV, maxV, rowHeight);
    if (seg.kind === 'linear') {
      parts.push(`L ${x1.toFixed(1)} ${y1.toFixed(1)}`);
    } else if (seg.kind === 'stepped') {
      parts.push(`L ${x1.toFixed(1)} ${y0.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)}`);
    } else if (seg.kind === 'inverseStepped') {
      const x0 = t0 * pxPerSec;
      parts.push(`L ${x0.toFixed(1)} ${y1.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)}`);
    } else {
      const subCurve = { startTime: t0, startValue: v0, segments: [seg] };
      const steps = 8;
      for (let s = 1; s <= steps; s++) {
        const ts = t0 + ((t1 - t0) * s) / steps;
        const vs = evaluateCurve(subCurve, ts, restricted);
        parts.push(`L ${(ts * pxPerSec).toFixed(1)} ${valueToY(vs, minV, maxV, rowHeight).toFixed(1)}`);
      }
    }
    t0 = t1;
    v0 = v1;
  }
  return parts.join(' ');
}

/** 仅订阅 time 的时间读数组件，避免 60fps 播放重渲染整个时间轴轨道与 SVG 曲线。 */
function TimelineClock({ duration }: { duration: number }) {
  const time = useUi((s) => s.time);
  return (
    <span className="l2d-mono l2d-muted" style={{ fontSize: 11 }}>
      {time.toFixed(2)}s / {duration.toFixed(2)}s
    </span>
  );
}

/** 仅订阅 time 的播放头红线，播放期间只触发单元素 left 位移更新。 */
function TimelinePlayhead() {
  const time = useUi((s) => s.time);
  return <div className="l2d-timeline-playhead" style={{ left: time * PIXELS_PER_SECOND }} />;
}

const TimelineRulerAndCurves = memo(function TimelineRulerAndCurves({
  clip,
  paramMap,
  selectedParamId,
  trackWidth,
  selectedKf,
  readOnly,
  onStartScrub,
  onStartDragKf,
}: {
  clip: Clip | null;
  paramMap: Map<string, Parameter>;
  selectedParamId: string | null;
  trackWidth: number;
  selectedKf: { curveIndex: number; segIndex: number } | null;
  readOnly: boolean;
  onStartScrub: (clientX: number, rect: DOMRect) => void;
  onStartDragKf: (curveIndex: number, segIndex: number) => void;
}) {
  const restricted = isClipBezierRestricted(clip);
  return (
    <div style={{ width: trackWidth, position: 'relative', minHeight: '100%' }}>
      <div
        className="l2d-timeline-row"
        style={{ cursor: 'pointer', background: 'var(--l2d-bg-panel-alt)' }}
        onMouseDown={(e) => onStartScrub(e.clientX, e.currentTarget.getBoundingClientRect())}
      >
        {buildRulerTicks(clip?.duration ?? 4).map((sec) => (
          <span
            key={sec}
            className="l2d-mono l2d-muted"
            style={{
              position: 'absolute',
              left: sec * PIXELS_PER_SECOND + 3,
              top: 6,
              fontSize: 9,
            }}
          >
            {sec}s
          </span>
        ))}
      </div>

      {clip?.curves.map((curve, cIdx) => {
        const param = paramMap.get(curve.parameter);
        const [minV, maxV] = resolveCurveRange(curve, param);
        const isParamActive = selectedParamId === curve.parameter;
        const pathD = buildCurveSvgPath(curve, minV, maxV, ROW_HEIGHT, PIXELS_PER_SECOND, restricted);
        const startY = valueToY(curve.startValue, minV, maxV, ROW_HEIGHT);
        const startSelected = selectedKf?.curveIndex === cIdx && selectedKf.segIndex === -1;

        return (
          <div
            key={`${curve.parameter}:${cIdx}`}
            className={`l2d-timeline-row${isParamActive ? ' is-active' : ''}`}
            onMouseDown={(e) => {
              uiStore.patch({ selection: { ...uiStore.get().selection, parameterId: curve.parameter } });
              onStartScrub(e.clientX, e.currentTarget.getBoundingClientRect());
            }}
          >
            <svg
              className="l2d-timeline-curve-svg"
              width={trackWidth}
              height={ROW_HEIGHT}
              viewBox={`0 0 ${trackWidth} ${ROW_HEIGHT}`}
              preserveAspectRatio="none"
            >
              <path
                d={pathD}
                className={`l2d-timeline-curve-path${isParamActive ? ' is-active' : ''}`}
              />
            </svg>
            <span
              className={`l2d-timeline-diamond${startSelected ? ' is-selected' : ''}`}
              style={{ left: curve.startTime * PIXELS_PER_SECOND, top: startY }}
              title={`${param?.name ?? curve.parameter}（起始帧）@ ${curve.startTime.toFixed(2)}s = ${curve.startValue.toFixed(2)}`}
              onMouseDown={(e) => {
                e.stopPropagation();
                uiStore.patch({
                  selection: { ...uiStore.get().selection, parameterId: curve.parameter },
                  selectedKeyframe: { curveIndex: cIdx, segIndex: -1 },
                });
                if (!readOnly) onStartDragKf(cIdx, -1);
              }}
            />
            {curve.segments.map((seg, sIdx) => {
              const isSel = selectedKf?.curveIndex === cIdx && selectedKf.segIndex === sIdx;
              const y = valueToY(seg.value, minV, maxV, ROW_HEIGHT);
              return (
                <span
                  key={sIdx}
                  className={`l2d-timeline-diamond${isSel ? ' is-selected' : ''}`}
                  style={{ left: seg.time * PIXELS_PER_SECOND, top: y }}
                  title={`${EASING_LABELS[seg.kind]} @ ${seg.time.toFixed(2)}s = ${seg.value.toFixed(2)}`}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    uiStore.patch({
                      selection: { ...uiStore.get().selection, parameterId: curve.parameter },
                      selectedKeyframe: { curveIndex: cIdx, segIndex: sIdx },
                    });
                    if (!readOnly) onStartDragKf(cIdx, sIdx);
                  }}
                />
              );
            })}
          </div>
        );
      })}

      <TimelinePlayhead />
    </div>
  );
});

/** 动画时间轴面板：支持 SVG 曲线、双向关键帧拖拽、缓动切换、折叠与高度调节。 */
export function TimelinePanel() {
  const project = useProject();
  const activeClipId = useUi((s) => s.activeClipId);
  const playing = useUi((s) => s.playing);
  const readOnly = useUi((s) => s.readOnly);
  const agentLocked = useUi((s) => s.agentLocked);
  const locked = readOnly || agentLocked;
  const selectedParamId = useUi((s) => s.selection.parameterId);
  const selectedKf = useUi((s) => s.selectedKeyframe);
  const [easing, setEasing] = useState<EasingMode>('bezier');
  const [height, setHeight] = useState<number>(readTimelineHeight);
  const [collapsed, setCollapsed] = useState<boolean>(readTimelineCollapsed);
  const [renamingClipId, setRenamingClipId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const draggingRef = useRef<{ curveIndex: number; segIndex: number } | null>(null);
  const scrubbingRef = useRef(false);
  const labelsRef = useRef<HTMLDivElement>(null);
  const tracksRef = useRef<HTMLDivElement>(null);
  const syncingScrollRef = useRef(false);

  const clip = project.clips.find((item) => item.id === activeClipId) ?? project.clips[0] ?? null;
  const paramMap = useMemo(() => new Map(project.parameters.map((p) => [p.id, p])), [project.parameters]);
  const trackWidth = Math.max(480, (clip?.duration ?? 4) * PIXELS_PER_SECOND + 40);

  // 通过 window 监听释放鼠标，防止拖拽拖出轨道区域后无法结束手势或残留拖动状态。
  useEffect(() => {
    const finishPointer = () => {
      if (draggingRef.current) {
        draggingRef.current = null;
        docStore.endGesture();
      }
      scrubbingRef.current = false;
    };
    const onMove = (e: MouseEvent) => {
      const tracksEl = tracksRef.current;
      if (!tracksEl) return;
      const curClip = docStore.get().clips.find((item) => item.id === uiStore.get().activeClipId) ?? docStore.get().clips[0];
      if (!curClip) return;
      if (scrubbingRef.current) {
        const rect = tracksEl.getBoundingClientRect();
        const nextT = Math.max(0, Math.min(curClip.duration, (e.clientX - rect.left + tracksEl.scrollLeft) / PIXELS_PER_SECOND));
        uiStore.patch({ time: nextT });
        return;
      }
      if (!draggingRef.current || uiStore.get().readOnly || uiStore.get().agentLocked) return;
      const rect = tracksEl.getBoundingClientRect();
      const nextT = (e.clientX - rect.left + tracksEl.scrollLeft) / PIXELS_PER_SECOND;
      moveKeyframe(curClip.id, draggingRef.current.curveIndex, draggingRef.current.segIndex, nextT);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', finishPointer);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', finishPointer);
    };
  }, []);

  const syncScroll = (source: 'labels' | 'tracks') => {
    if (syncingScrollRef.current) return;
    const from = source === 'labels' ? labelsRef.current : tracksRef.current;
    const to = source === 'labels' ? tracksRef.current : labelsRef.current;
    if (!from || !to) return;
    syncingScrollRef.current = true;
    to.scrollTop = from.scrollTop;
    requestAnimationFrame(() => {
      syncingScrollRef.current = false;
    });
  };

  const handleTrackSeek = (clientX: number, rect: DOMRect) => {
    if (!clip) return;
    const t = Math.max(0, Math.min(clip.duration, (clientX - rect.left) / PIXELS_PER_SECOND));
    uiStore.patch({ time: t });
  };

  const handleTogglePlay = () => {
    if (!clip) return;
    const curTime = uiStore.get().time;
    if (!playing && curTime >= clip.duration - 1e-4) {
      uiStore.patch({ time: 0, playing: true });
      return;
    }
    uiStore.patch({ playing: !playing });
  };

  const handleAddKey = () => {
    if (locked || !clip) {
      if (locked) notifyLockedHint();
      return;
    }
    const paramId = selectedParamId ?? project.parameters[0]?.id;
    if (!paramId) return;
    const param = paramMap.get(paramId);
    // 读取播放头当前时刻的实时求值结果，避免未动过的参数滑块始终写入冻结初始值。
    const evaluated = resolveActiveParameters(project).params;
    const val = evaluated[paramId] ?? param?.default ?? 0;
    upsertKeyframe(clip.id, paramId, uiStore.get().time, val, easing);
  };

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem(TIMELINE_COLLAPSED_KEY, String(next)); } catch { /* 忽略受限存储 */ }
      return next;
    });
  };

  const startResizeHeight = (e: ReactPointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const initial = height;
    let latest = initial;
    const onMove = (ev: PointerEvent) => {
      latest = Math.max(MIN_TIMELINE_HEIGHT, Math.min(MAX_TIMELINE_HEIGHT, initial - (ev.clientY - startY)));
      setHeight(latest);
    };
    const onUp = () => {
      try { localStorage.setItem(TIMELINE_HEIGHT_KEY, String(Math.round(latest))); } catch { /* 忽略受限存储 */ }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const selectedSeg =
    clip && selectedKf && selectedKf.segIndex >= 0
      ? clip.curves[selectedKf.curveIndex]?.segments[selectedKf.segIndex] ?? null
      : null;

  const canDeleteSelected = Boolean(clip && selectedKf && selectedKf.segIndex >= 0 && !locked);

  // 加锁瞬间主动关闭已打开的重命名输入框，堵住锁前打开→锁后 Enter 写入 docStore 的漏口。
  useEffect(() => {
    if (locked) setRenamingClipId(null);
  }, [locked]);

  const commitRename = () => {
    if (!renamingClipId) return;
    if (locked) {
      notifyLockedHint();
      setRenamingClipId(null);
      return;
    }
    const next = renameDraft.trim();
    if (next) updateClipMeta(renamingClipId, { name: next });
    setRenamingClipId(null);
  };

  const handleDeleteActiveClip = () => {
    if (!clip || locked) {
      if (locked) notifyLockedHint();
      return;
    }
    if (!window.confirm(`确认删除整段动画「${clip.name}」？（删除后可按 Ctrl+Z 恢复）`)) return;
    const nextId = deleteClip(clip.id);
    uiStore.patch({ activeClipId: nextId, time: 0, playing: false, selectedKeyframe: null });
    setRenamingClipId(null);
    toast(`已删除动画「${clip.name}」`);
  };

  return (
    <div
      className={`l2d-timeline-dock${collapsed ? ' is-collapsed' : ''}`}
      style={collapsed ? undefined : { height }}
    >
      {!collapsed && (
        <div
          className="l2d-splitter-h l2d-timeline-splitter"
          title="拖拽调整时间轴高度"
          onPointerDown={startResizeHeight}
        />
      )}
      <div className="l2d-timeline-toolbar">
        {renamingClipId && clip?.id === renamingClipId ? (
          <div className="l2d-row" style={{ gap: 4 }}>
            <input
              autoFocus
              className="l2d-input"
              aria-label="重命名动画片段"
              style={{ width: 148, height: 22 }}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitRename();
                else if (e.key === 'Escape') setRenamingClipId(null);
              }}
            />
            <button type="button" className="l2d-btn l2d-btn-sm l2d-btn-icon" title="确认改名" onClick={commitRename}>
              <Check size={11} />
            </button>
            <button
              type="button"
              className="l2d-btn l2d-btn-sm l2d-btn-icon"
              title="取消"
              onClick={() => setRenamingClipId(null)}
            >
              <X size={11} />
            </button>
          </div>
        ) : (
          <select
            className="l2d-select"
            style={{ minWidth: 140, maxWidth: 210 }}
            value={clip?.id ?? ''}
            onChange={(e) => uiStore.patch({ activeClipId: e.target.value || null, time: 0, playing: false, selectedKeyframe: null })}
          >
            {project.clips.length === 0 && <option value="">无动画片段</option>}
            {project.clips.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        )}
        {project.clips.length > 0 && (
          <span className="l2d-mono l2d-muted" style={{ fontSize: 10 }}>
            {project.clips.length} 段
          </span>
        )}
        <button
          type="button"
          className="l2d-btn l2d-btn-sm"
          disabled={locked}
          title="新建片段"
          onClick={() => {
            const id = createClip(`动作_${project.clips.length + 1}`);
            uiStore.patch({ activeClipId: id, time: 0, selectedKeyframe: null });
          }}
        >
          <Plus size={12} /> 新建
        </button>
        <button
          type="button"
          className="l2d-btn l2d-btn-sm l2d-btn-icon"
          disabled={!clip || locked}
          title="重命名当前片段"
          onClick={() => {
            if (!clip) return;
            setRenameDraft(clip.name);
            setRenamingClipId(clip.id);
          }}
        >
          <Pencil size={11} />
        </button>
        <button
          type="button"
          className="l2d-btn l2d-btn-sm l2d-btn-icon"
          data-testid="l2d-clip-duplicate-btn"
          disabled={!clip || locked}
          title="复制当前片段"
          onClick={() => {
            if (!clip) return;
            const nextId = duplicateClip(clip.id);
            if (nextId) {
              uiStore.patch({ activeClipId: nextId, time: 0, playing: false, selectedKeyframe: null });
              toast('已复制动画片段');
            }
          }}
        >
          <Copy size={11} />
        </button>
        <button
          type="button"
          className="l2d-btn l2d-btn-sm l2d-btn-icon"
          data-testid="l2d-clip-delete-btn"
          disabled={!clip || locked}
          title="删除当前动画片段"
          onClick={handleDeleteActiveClip}
        >
          <Trash2 size={11} color={!clip || locked ? undefined : 'var(--l2d-danger-red)'} />
        </button>

        <div className="l2d-topbar-sep" />

        <button
          type="button"
          className={`l2d-btn l2d-btn-sm l2d-btn-icon${playing ? ' is-active' : ''}`}
          disabled={!clip}
          title={playing ? '暂停 (Space)' : '播放 (Space)'}
          onClick={handleTogglePlay}
        >
          {playing ? <Pause size={12} /> : <Play size={12} />}
        </button>
        <button
          type="button"
          className={`l2d-btn l2d-btn-sm l2d-btn-icon${clip?.loop ? ' is-active' : ''}`}
          disabled={!clip || locked}
          title="循环播放"
          onClick={() => clip && updateClipMeta(clip.id, { loop: !clip.loop })}
        >
          <Repeat size={12} />
        </button>

        <TimelineClock duration={clip?.duration ?? 0} />

        {clip && (
          <>
            <label className="l2d-row l2d-muted" style={{ fontSize: 10 }}>
              时长
              <input
                type="number"
                className="l2d-param-val"
                aria-label="动画时长"
                value={clip.duration}
                min={0.1}
                max={300}
                step={0.5}
                disabled={locked}
                onChange={(e) => {
                  const duration = Number(e.target.value);
                  if (Number.isFinite(duration) && duration >= 0.1) updateClipMeta(clip.id, { duration });
                }}
              />
            </label>
            <label className="l2d-row l2d-muted" style={{ fontSize: 10 }}>
              帧率
              <input
                type="number"
                className="l2d-param-val"
                value={clip.fps}
                min={1}
                max={120}
                disabled={locked}
                onChange={(e) => {
                  const fps = Number(e.target.value);
                  if (Number.isFinite(fps) && fps >= 1) updateClipMeta(clip.id, { fps });
                }}
              />
            </label>
          </>
        )}

        <div className="l2d-topbar-sep" />

        <button
          type="button"
          className="l2d-btn l2d-btn-sm"
          disabled={!clip || locked}
          onClick={handleAddKey}
        >
          + 关键帧
        </button>
        <button
          type="button"
          className="l2d-btn l2d-btn-sm l2d-btn-icon"
          disabled={!canDeleteSelected}
          title="删除选中关键帧"
          onClick={() => {
            if (!clip || !selectedKf || selectedKf.segIndex < 0) return;
            deleteKeyframe(clip.id, selectedKf.curveIndex, selectedKf.segIndex);
            uiStore.patch({ selectedKeyframe: null });
          }}
        >
          <Trash2 size={12} />
        </button>

        <select
          className="l2d-select"
          aria-label="缓动类型"
          style={{ width: 96 }}
          value={selectedSeg?.kind ?? easing}
          disabled={locked}
          onChange={(e) => {
            const nextMode = e.target.value as EasingMode;
            setEasing(nextMode);
            if (!clip) return;
            if (selectedKf && selectedKf.segIndex >= 0) {
              setKeyframeEasing(clip.id, selectedKf.curveIndex, selectedKf.segIndex, nextMode);
              return;
            }
            if (!selectedParamId) return;
            const cIdx = clip.curves.findIndex((c) => c.parameter === selectedParamId);
            if (cIdx < 0) return;
            const sIdx = findEnclosingSegmentIndex(clip.curves[cIdx]!, uiStore.get().time);
            if (sIdx >= 0) setKeyframeEasing(clip.id, cIdx, sIdx, nextMode);
          }}
        >
          {EASING_MODES.map((m) => (
            <option key={m} value={m}>
              {EASING_LABELS[m]}
            </option>
          ))}
        </select>

        <button
          type="button"
          className="l2d-btn l2d-btn-sm"
          disabled={!clip || locked || project.physics.groups.length === 0}
          title="将物理摆动仿真烘焙为平滑贝塞尔关键帧（默认保留已编排曲线）"
          onClick={() => {
            if (!clip) return;
            const windX = uiStore.get().physicsWind;
            const baked = bakeActiveClipPhysics(clip.id, { wind: { x: windX, y: 0 } });
            toast(
              baked.length > 0 ? `已烘焙 ${baked.length} 条物理参数曲线到当前动画` : '没有可烘焙的未编排物理输出参数',
              baked.length > 0 ? 'info' : 'warn',
            );
          }}
        >
          <Wind size={12} /> 烘焙物理
        </button>

        <div className="l2d-topbar-spacer" />

        <button
          type="button"
          className="l2d-btn l2d-btn-sm l2d-btn-ghost"
          title={collapsed ? '展开时间轴' : '收起为精简播放条'}
          onClick={toggleCollapsed}
        >
          {collapsed ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          <span>{collapsed ? '展开' : '收起'}</span>
        </button>
      </div>

      {!collapsed && (
        <div className="l2d-timeline-body">
          <div
            ref={labelsRef}
            className="l2d-timeline-labels"
            onScroll={() => syncScroll('labels')}
          >
            <div className="l2d-timeline-row l2d-muted" style={{ padding: '5px 8px', fontSize: 10 }}>
              参数轨道
            </div>
            {clip?.curves.map((curve, idx) => {
              const param = paramMap.get(curve.parameter);
              const label = param?.name || curve.parameter;
              const isActive = selectedParamId === curve.parameter;
              return (
                <div
                  key={`${curve.parameter}:${idx}`}
                  className={`l2d-timeline-row${isActive ? ' is-active' : ''}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    padding: '0 8px',
                    fontSize: 11,
                    cursor: 'pointer',
                  }}
                  title={`${label} (${curve.parameter})`}
                  onClick={() => uiStore.patch({ selection: { ...uiStore.get().selection, parameterId: curve.parameter } })}
                >
                  <span className="l2d-tree-name" style={{ flex: 1 }}>
                    {label}
                  </span>
                  <button
                    type="button"
                    className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
                    style={{ width: 18, height: 18, flexShrink: 0 }}
                    disabled={locked}
                    title={`删除轨道 ${label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!clip) return;
                      deleteCurve(clip.id, curve.parameter);
                      uiStore.patch({ selectedKeyframe: null });
                    }}
                  >
                    <Trash2 size={10} />
                  </button>
                </div>
              );
            })}
          </div>

          <div
            ref={tracksRef}
            className="l2d-timeline-tracks"
            onScroll={() => syncScroll('tracks')}
          >
            <TimelineRulerAndCurves
              clip={clip}
              paramMap={paramMap}
              selectedParamId={selectedParamId}
              trackWidth={trackWidth}
              selectedKf={selectedKf}
              readOnly={locked}
              onStartScrub={(clientX, rect) => {
                scrubbingRef.current = true;
                handleTrackSeek(clientX, rect);
              }}
              onStartDragKf={(cIdx, sIdx) => {
                if (draggingRef.current) return;
                docStore.beginGesture('移动关键帧');
                draggingRef.current = { curveIndex: cIdx, segIndex: sIdx };
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function buildRulerTicks(duration: number): number[] {
  const ticks: number[] = [];
  const end = Math.ceil(Math.max(1, duration));
  for (let s = 0; s <= end; s++) ticks.push(s);
  return ticks;
}

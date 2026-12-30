import { ChevronDown, ChevronRight, FlipHorizontal2, Grid2x2, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { isValidCubismId } from '../../core/cubismId';
import type { Clip, Live2dProject, Parameter, ParameterNode } from '../../core/model';
import { evaluateClip } from '../../core/motion';
import { reflectSelectedKeyform, synthesizeSelectedCorners } from '../../store/actions/keyform';
import { upsertKeyframe } from '../../store/actions/motion';
import {
  addParameter,
  addStandardKeysToSelection,
  deleteParameter,
  removeParamAxisFromSelection,
  resolveActiveKeysForSelection,
  resolveGroupLabelColor,
  toggleParameterGroupOpen,
  updateParameter,
} from '../../store/actions/parameter';
import { docStore, useProject } from '../../store/doc';
import { notifyLockedHint, patchSelection, setParamValue, toast, uiStore, useUi } from '../../store/ui';
import { EditorTooltip } from '../ui/Tooltip';

const EMPTY_BOUND_SET = new Set<string>();
const PLAYBACK_UI_THROTTLE_MS = 66;

/**
 * 动画模式下按节流节奏（~15fps）同步播放头求值参数，
 * 暂停或拖动时间轴时零延迟同步，兼顾滑块随动与 WebGL2 60fps 播放性能。
 */
function useDisplayParamValues(
  project: Live2dProject,
  mode: 'modeling' | 'animation',
  activeClipId: string | null,
  baseParamValues: Record<string, number>,
): { values: Record<string, number>; boundParamIds: Set<string>; activeClip: Clip | null } {
  const activeClip = useMemo(() => {
    if (mode !== 'animation' || project.clips.length === 0) return null;
    return project.clips.find((item) => item.id === activeClipId) ?? project.clips[0] ?? null;
  }, [mode, project.clips, activeClipId]);

  const [displayTime, setDisplayTime] = useState(() => uiStore.get().time);

  useEffect(() => {
    if (!activeClip) return;
    setDisplayTime(uiStore.get().time);
    let lastEmit = 0;
    let prevPlaying = uiStore.get().playing;
    let prevTime = uiStore.get().time;
    return uiStore.subscribe(() => {
      const { time, playing } = uiStore.get();
      const stoppedNow = prevPlaying && !playing;
      prevPlaying = playing;
      if (time === prevTime && !stoppedNow) return;
      prevTime = time;
      if (!playing || stoppedNow) {
        lastEmit = performance.now();
        setDisplayTime(time);
        return;
      }
      const now = performance.now();
      if (now - lastEmit >= PLAYBACK_UI_THROTTLE_MS) {
        lastEmit = now;
        setDisplayTime(time);
      }
    });
  }, [activeClip]);

  const boundParamIds = useMemo(() => {
    if (!activeClip) return EMPTY_BOUND_SET;
    const set = new Set<string>();
    for (const c of activeClip.curves) set.add(c.parameter);
    return set;
  }, [activeClip]);

  const values = useMemo(() => {
    if (!activeClip) return baseParamValues;
    const base: Record<string, number> = {};
    for (const p of project.parameters) {
      base[p.id] = baseParamValues[p.id] ?? p.default;
    }
    return evaluateClip(activeClip, displayTime, base, 1, { roles: project.parameterRoles }).parameters;
  }, [activeClip, project.parameters, project.parameterRoles, baseParamValues, displayTime]);

  return { values, boundParamIds, activeClip };
}

/** Cubism 5.3 参数面板：折叠分组色标、动画曲线绑定圆点、双向联动编辑与 XY 控制器。 */
export function ParameterPanel() {
  const project = useProject();
  const mode = useUi((s) => s.mode);
  const activeClipId = useUi((s) => s.activeClipId);
  const baseParamValues = useUi((s) => s.paramValues);
  const selection = useUi((s) => s.selection);
  const readOnly = useUi((s) => s.readOnly);
  const agentLocked = useUi((s) => s.agentLocked);
  const writeLocked = readOnly || agentLocked;
  const sliderLocked = agentLocked;
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [xyOpen, setXyOpen] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [newParamId, setNewParamId] = useState('ParamCustom');
  const [newParamName, setNewParamName] = useState('自定义参数');
  const [newMin, setNewMin] = useState(-30);
  const [newDef, setNewDef] = useState(0);
  const [newMax, setNewMax] = useState(30);
  const [newRepeat, setNewRepeat] = useState(false);
  const [newBlend, setNewBlend] = useState(false);
  const [editingParamId, setEditingParamId] = useState<string | null>(null);
  const gestureActiveRef = useRef(false);

  const { values: displayValues, boundParamIds, activeClip } = useDisplayParamValues(
    project,
    mode,
    activeClipId,
    baseParamValues,
  );

  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const linkPair = resolveXyPair(project.parameterLinks, paramMap);

  const beginAnimGesture = () => {
    if (writeLocked || !activeClip || gestureActiveRef.current) return;
    if (uiStore.get().playing) uiStore.patch({ playing: false });
    docStore.beginGesture('编辑动画关键帧');
    gestureActiveRef.current = true;
  };

  const endAnimGesture = () => {
    if (!gestureActiveRef.current) return;
    docStore.endGesture();
    gestureActiveRef.current = false;
  };

  const commitParamChange = (paramId: string, nextVal: number) => {
    if (agentLocked) {
      notifyLockedHint();
      return;
    }
    setParamValue(paramId, nextVal);
    if (mode === 'animation' && !writeLocked && activeClip) {
      upsertKeyframe(activeClip.id, paramId, uiStore.get().time, nextVal, 'bezier');
    }
  };

  const handleCreateParam = () => {
    if (writeLocked) return;
    const id = newParamId.trim();
    if (!isValidCubismId(id)) {
      toast('参数 ID 需符合字母开头、1-64 位 ASCII/数字/下划线规则', 'error');
      return;
    }
    if (newMin >= newMax) {
      toast('参数最小值必须小于最大值', 'error');
      return;
    }
    const defVal = Math.max(newMin, Math.min(newMax, newDef));
    const ok = addParameter({
      id,
      name: newParamName.trim() || id,
      min: newMin,
      max: newMax,
      default: defVal,
      repeat: newRepeat,
      blend: newBlend,
      keys: [newMin, defVal, newMax],
    });
    if (!ok) {
      toast(`参数 ${id} 已存在`, 'error');
      return;
    }
    patchSelection({ parameterId: id });
    setCreateOpen(false);
    toast(`已创建参数 ${id}`);
  };

  const handleDeleteParam = (param: Parameter) => {
    if (writeLocked) return;
    const isBound =
      project.meshes.some((m) => m.offsets?.axes.some((a) => a.parameter === param.id)) ||
      project.deformers.some((d) =>
        d.kind === 'warp'
          ? d.lattice?.axes.some((a) => a.parameter === param.id)
          : d.pivot?.axes.some((a) => a.parameter === param.id),
      ) ||
      project.clips.some((c) => c.curves.some((cv) => cv.parameter === param.id));
    if (isBound && !window.confirm(`参数「${param.name || param.id}」已绑定关键形或动画曲线，确认删除？`)) {
      return;
    }
    deleteParameter(param.id);
    if (selection.parameterId === param.id) patchSelection({ parameterId: null });
    if (editingParamId === param.id) setEditingParamId(null);
    toast(`已删除参数 ${param.id}`);
  };

  const nodes: ParameterNode[] =
    project.parameterTree.length > 0
      ? project.parameterTree
      : project.parameters.map((p) => ({ kind: 'param', id: p.id }));

  const renderNode = (node: ParameterNode, depth: number) => {
    if (node.kind === 'group') {
      const color = resolveGroupLabelColor(node.label);
      return (
        <div key={node.id} className="l2d-param-group">
          <div
            className={`l2d-param-group-head${node.open ? ' is-open' : ''}`}
            style={{ paddingLeft: 8 + depth * 10 }}
            onClick={() => toggleParameterGroupOpen(node.id)}
          >
            {node.open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span className="l2d-param-group-dot" style={{ background: color }} />
            <span className="l2d-tree-name">{node.name}</span>
            <span className="l2d-param-group-count">{node.children.length}</span>
          </div>
          {node.open && node.children.map((child) => renderNode(child, depth + 1))}
        </div>
      );
    }

    const param = paramMap.get(node.id);
    if (!param) return null;
    const val = displayValues[param.id] ?? param.default;
    const activeKeys = resolveActiveKeysForSelection(project, param.id, selection.meshIds, selection.deformerIds);
    const isActiveParam = selection.parameterId === param.id;

    return (
      <ParameterRow
        key={param.id}
        param={param}
        value={val}
        keys={activeKeys}
        isActive={isActiveParam}
        isBoundToCurve={boundParamIds.has(param.id)}
        snapEnabled={snapEnabled}
        writeLocked={writeLocked}
        sliderLocked={sliderLocked}
        isEditing={editingParamId === param.id}
        onToggleEdit={() => setEditingParamId((prev) => (prev === param.id ? null : param.id))}
        onUpdateMeta={(patch) => updateParameter(param.id, patch)}
        onDeleteParam={() => handleDeleteParam(param)}
        onSelect={() => patchSelection({ parameterId: param.id })}
        onDragStart={beginAnimGesture}
        onDragEnd={endAnimGesture}
        onChange={(next) => commitParamChange(param.id, next)}
        onAddKeys={(count) =>
          addStandardKeysToSelection(param.id, count, selection.meshIds, selection.deformerIds)
        }
        onDeleteKeys={() =>
          removeParamAxisFromSelection(param.id, selection.meshIds, selection.deformerIds)
        }
      />
    );
  };

  const xyKeysX = linkPair
    ? resolveActiveKeysForSelection(project, linkPair.x.id, selection.meshIds, selection.deformerIds)
    : [];
  const xyKeysY = linkPair
    ? resolveActiveKeysForSelection(project, linkPair.y.id, selection.meshIds, selection.deformerIds)
    : [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="l2d-param-toolbar">
        <EditorTooltip
          title="关键点吸附"
          description="拖动滑块时自动吸附到已存在的关键点。"
          status={snapEnabled ? '当前：已开启' : '当前：已关闭'}
        >
          <button
            type="button"
            className={`l2d-btn l2d-btn-sm${snapEnabled ? ' is-active' : ''}`}
            aria-pressed={snapEnabled}
            onClick={() => setSnapEnabled((v) => !v)}
          >
            吸附
          </button>
        </EditorTooltip>
        <EditorTooltip title="镜像关键形" shortcut="Ctrl+Shift+R" description="反转或镜像当前选中的关键形变形。">
          <button
            type="button"
            className="l2d-btn l2d-btn-sm"
            disabled={writeLocked}
            onClick={() => !writeLocked && reflectSelectedKeyform()}
          >
            <FlipHorizontal2 size={10} /> 镜像
          </button>
        </EditorTooltip>
        <EditorTooltip title="生成四角" shortcut="Ctrl+Shift+K" description="根据十字键自动合成四角关键形。">
          <button
            type="button"
            className="l2d-btn l2d-btn-sm"
            disabled={writeLocked}
            onClick={() => !writeLocked && synthesizeSelectedCorners()}
          >
            <Grid2x2 size={10} /> 四角
          </button>
        </EditorTooltip>
        <EditorTooltip title="新建参数" description="添加自定义参数与范围设置。">
          <button
            type="button"
            className={`l2d-btn l2d-btn-sm${createOpen ? ' is-active' : ''}`}
            data-testid="l2d-param-create-toggle"
            disabled={writeLocked}
            onClick={() => !writeLocked && setCreateOpen((v) => !v)}
          >
            <Plus size={10} /> 参数
          </button>
        </EditorTooltip>
        <EditorTooltip title="归零" description="将全部参数恢复为默认值。">
          <button
            type="button"
            className="l2d-btn l2d-btn-sm"
            disabled={sliderLocked}
            onClick={() => {
              if (sliderLocked) {
                notifyLockedHint();
                return;
              }
              const reset: Record<string, number> = {};
              for (const p of project.parameters) reset[p.id] = p.default;
              uiStore.patch({ paramValues: reset });
              if (mode === 'animation' && boundParamIds.size > 0) {
                toast('已重置未绑定参数（曲线参数由时间轴驱动）');
              }
            }}
          >
            归零
          </button>
        </EditorTooltip>
      </div>

      {createOpen && !writeLocked && (
        <div className="l2d-param-create-card">
          <div className="l2d-row" style={{ gap: 4 }}>
            <input
              className="l2d-input l2d-mono"
              aria-label="新参数 ID"
              placeholder="ParamId"
              value={newParamId}
              onChange={(e) => setNewParamId(e.target.value)}
            />
            <input
              className="l2d-input"
              aria-label="新参数名称"
              placeholder="名称"
              value={newParamName}
              onChange={(e) => setNewParamName(e.target.value)}
            />
          </div>
          <div className="l2d-row" style={{ gap: 4, fontSize: 10 }}>
            <label className="l2d-row" style={{ flex: 1, gap: 2 }}>
              最小
              <input type="number" className="l2d-input l2d-mono" value={newMin} onChange={(e) => setNewMin(Number(e.target.value))} />
            </label>
            <label className="l2d-row" style={{ flex: 1, gap: 2 }}>
              默认
              <input type="number" className="l2d-input l2d-mono" value={newDef} onChange={(e) => setNewDef(Number(e.target.value))} />
            </label>
            <label className="l2d-row" style={{ flex: 1, gap: 2 }}>
              最大
              <input type="number" className="l2d-input l2d-mono" value={newMax} onChange={(e) => setNewMax(Number(e.target.value))} />
            </label>
          </div>
          <div className="l2d-row" style={{ justifyContent: 'space-between', fontSize: 10 }}>
            <div className="l2d-row" style={{ gap: 8 }}>
              <label className="l2d-row" style={{ gap: 3 }}>
                <input type="checkbox" checked={newRepeat} onChange={(e) => setNewRepeat(e.target.checked)} />
                循环
              </label>
              <label className="l2d-row" style={{ gap: 3 }}>
                <input type="checkbox" checked={newBlend} onChange={(e) => setNewBlend(e.target.checked)} />
                混合形
              </label>
            </div>
            <div className="l2d-row" style={{ gap: 4 }}>
              <button type="button" className="l2d-btn l2d-btn-sm l2d-btn-ghost" onClick={() => setCreateOpen(false)}>
                取消
              </button>
              <button type="button" className="l2d-btn l2d-btn-sm l2d-btn-primary" onClick={handleCreateParam}>
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {linkPair && (
        <XyPad
          paramX={linkPair.x}
          paramY={linkPair.y}
          keysX={xyKeysX}
          keysY={xyKeysY}
          valueX={displayValues[linkPair.x.id] ?? linkPair.x.default}
          valueY={displayValues[linkPair.y.id] ?? linkPair.y.default}
          open={xyOpen}
          onToggleOpen={() => setXyOpen((v) => !v)}
          disabled={sliderLocked}
          onDragStart={beginAnimGesture}
          onDragEnd={endAnimGesture}
          onChange={(x, y) => {
            if (sliderLocked) {
              notifyLockedHint();
              return;
            }
            const cur = uiStore.get().paramValues;
            uiStore.patch({ paramValues: { ...cur, [linkPair.x.id]: x, [linkPair.y.id]: y } });
            if (mode === 'animation' && !writeLocked && activeClip) {
              const t = uiStore.get().time;
              upsertKeyframe(activeClip.id, linkPair.x.id, t, x, 'bezier');
              upsertKeyframe(activeClip.id, linkPair.y.id, t, y, 'bezier');
            }
          }}
        />
      )}

      <div className="l2d-param-list">
        {nodes.map((node) => renderNode(node, 0))}
        {nodes.length === 0 && <div className="l2d-muted" style={{ padding: 8 }}>暂无参数</div>}
      </div>
    </div>
  );
}

function ParameterRow({
  param,
  value,
  keys,
  isActive,
  isBoundToCurve,
  snapEnabled,
  writeLocked,
  sliderLocked,
  isEditing,
  onToggleEdit,
  onUpdateMeta,
  onDeleteParam,
  onSelect,
  onDragStart,
  onDragEnd,
  onChange,
  onAddKeys,
  onDeleteKeys,
}: {
  param: Parameter;
  value: number;
  keys: number[];
  isActive: boolean;
  isBoundToCurve: boolean;
  snapEnabled: boolean;
  writeLocked: boolean;
  sliderLocked: boolean;
  isEditing: boolean;
  onToggleEdit: () => void;
  onUpdateMeta: (patch: Partial<Pick<Parameter, 'name' | 'min' | 'max' | 'default' | 'blend' | 'repeat'>>) => void;
  onDeleteParam: () => void;
  onSelect: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onChange: (next: number) => void;
  onAddKeys: (count: 2 | 3) => void;
  onDeleteKeys: () => void;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const span = param.max - param.min || 1;
  const ratioOf = (v: number) => Math.max(0, Math.min(1, (v - param.min) / span));
  const pct = (v: number) => `${ratioOf(v) * 100}%`;
  const valRatio = ratioOf(value);
  const defRatio = ratioOf(param.default);
  const fillLeftPct = `${Math.min(valRatio, defRatio) * 100}%`;
  const fillWidthPct = `${Math.abs(valRatio - defRatio) * 100}%`;
  const isModified = Math.abs(value - param.default) > span * 0.002;
  const isOnKey = keys.some((k) => Math.abs(k - value) <= span * 0.01);

  const applyClientX = (clientX: number) => {
    const rect = railRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    let next = param.min + ratio * span;
    if (snapEnabled && keys.length > 0) {
      const tol = span * 0.035;
      for (const k of keys) {
        if (Math.abs(k - next) <= tol) {
          next = k;
          break;
        }
      }
    }
    onChange(Math.round(next * 1000) / 1000);
  };

  return (
    <div className={`l2d-param-row${isActive ? ' is-active' : ''}`} onMouseDown={onSelect}>
      <div className="l2d-param-head">
        {isBoundToCurve && (
          <span className="l2d-param-bound-dot" title="已绑定当前动画曲线" />
        )}
        <span className="l2d-param-name" title={`${param.name} (${param.id})`}>
          {param.name || param.id}
        </span>
        {keys.length > 0 && (
          <span className="l2d-param-keycount" title={`当前对象在此参数上有 ${keys.length} 个关键点`}>
            {keys.length}键
          </span>
        )}
        {param.repeat && (
          <span className="l2d-param-repeat" title="超出范围时循环回绕">
            循环
          </span>
        )}
        <input
          type="number"
          className={`l2d-param-val${isModified ? ' is-modified' : ''}`}
          step={(param.max - param.min) / 100}
          disabled={sliderLocked}
          value={Number(value.toFixed(2))}
          onChange={(e) => {
            const parsed = Number(e.target.value);
            if (Number.isFinite(parsed)) onChange(parsed);
          }}
        />
      </div>
      {isEditing && !writeLocked && (
        <div className="l2d-param-edit-card">
          <input
            className="l2d-input"
            style={{ width: 88 }}
            aria-label="编辑参数名称"
            value={param.name}
            onChange={(e) => onUpdateMeta({ name: e.target.value })}
          />
          <input
            type="number"
            className="l2d-param-val"
            style={{ width: 42 }}
            title="最小值"
            value={param.min}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v) && v < param.max) onUpdateMeta({ min: v });
            }}
          />
          <input
            type="number"
            className="l2d-param-val"
            style={{ width: 42 }}
            title="默认值"
            value={param.default}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v)) onUpdateMeta({ default: v });
            }}
          />
          <input
            type="number"
            className="l2d-param-val"
            style={{ width: 42 }}
            title="最大值"
            value={param.max}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v) && v > param.min) onUpdateMeta({ max: v });
            }}
          />
          <label className="l2d-row" style={{ gap: 2 }}>
            <input type="checkbox" checked={param.repeat} onChange={(e) => onUpdateMeta({ repeat: e.target.checked })} />
            循环
          </label>
          <label className="l2d-row" style={{ gap: 2 }}>
            <input type="checkbox" checked={param.blend} onChange={(e) => onUpdateMeta({ blend: e.target.checked })} />
            混
          </label>
        </div>
      )}
      <div
        className="l2d-param-track"
        style={sliderLocked ? { opacity: 0.6, cursor: 'not-allowed' } : undefined}
        onDoubleClick={(e) => {
          e.stopPropagation();
          if (sliderLocked) {
            notifyLockedHint();
            return;
          }
          onDragStart();
          onChange(param.default);
          onDragEnd();
        }}
        onMouseDown={(e) => {
          if (sliderLocked) {
            notifyLockedHint();
            return;
          }
          onDragStart();
          applyClientX(e.clientX);
          const onMove = (ev: MouseEvent) => applyClientX(ev.clientX);
          const onUp = () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            onDragEnd();
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        }}
      >
        {/* 将 0%~100% 映射限制在留白内层容器，避免极值关键点与推子贴边裁切。 */}
        <div ref={railRef} className="l2d-param-rail-wrap">
          <div className="l2d-param-rail">
            {isModified && (
              <div className="l2d-param-fill" style={{ left: fillLeftPct, width: fillWidthPct }} />
            )}
          </div>
          <span className="l2d-param-default-tick" style={{ left: pct(param.default) }} />
          {keys.map((keyVal) => {
            const hit = Math.abs(keyVal - value) <= span * 0.01;
            return (
              <span
                key={keyVal}
                className={`l2d-param-keydot${hit ? ' is-active' : ''}`}
                style={{ left: pct(keyVal) }}
                title={`关键点 ${keyVal}`}
                onMouseDown={(e) => {
                  e.stopPropagation();
                  if (sliderLocked) {
                    notifyLockedHint();
                    return;
                  }
                  onDragStart();
                  onChange(keyVal);
                  onDragEnd();
                }}
              />
            );
          })}
          <span className={`l2d-param-thumb${isOnKey ? ' is-on-key' : ''}`} style={{ left: pct(value) }} />
        </div>
      </div>
      <div className="l2d-param-foot">
        <span className="l2d-param-range">
          {isActive ? `${param.min} · 默认 ${param.default} · ${param.max}` : `${param.min} ~ ${param.max}`}
        </span>
        <div className="l2d-param-actions">
          <button
            type="button"
            className="l2d-btn l2d-btn-sm l2d-btn-ghost"
            style={{ height: 18, padding: '0 3px', fontSize: 9 }}
            disabled={writeLocked}
            title="添加 2 点关键帧"
            onClick={(e) => {
              e.stopPropagation();
              if (!writeLocked) onAddKeys(2);
            }}
          >
            +2
          </button>
          <button
            type="button"
            className="l2d-btn l2d-btn-sm l2d-btn-ghost"
            style={{ height: 18, padding: '0 3px', fontSize: 9 }}
            disabled={writeLocked}
            title="添加 3 点关键帧"
            onClick={(e) => {
              e.stopPropagation();
              if (!writeLocked) onAddKeys(3);
            }}
          >
            +3
          </button>
          <button
            type="button"
            className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
            style={{ width: 18, height: 18 }}
            disabled={writeLocked}
            title="编辑参数元数据"
            onClick={(e) => {
              e.stopPropagation();
              if (!writeLocked) onToggleEdit();
            }}
          >
            <Pencil size={10} />
          </button>
          <button
            type="button"
            className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
            style={{ width: 18, height: 18 }}
            disabled={writeLocked}
            title="删除当前对象在该参数上的关键帧轴"
            onClick={(e) => {
              e.stopPropagation();
              if (!writeLocked) onDeleteKeys();
            }}
          >
            <span style={{ fontSize: 9 }}>-轴</span>
          </button>
          <button
            type="button"
            className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon l2d-param-action-del"
            style={{ width: 18, height: 18 }}
            disabled={writeLocked}
            title={`删除参数 ${param.id}`}
            onClick={(e) => {
              e.stopPropagation();
              if (!writeLocked) onDeleteParam();
            }}
          >
            <Trash2 size={10} />
          </button>
        </div>
      </div>
    </div>
  );
}

function XyPad({
  paramX,
  paramY,
  keysX,
  keysY,
  valueX,
  valueY,
  open,
  onToggleOpen,
  disabled,
  onDragStart,
  onDragEnd,
  onChange,
}: {
  paramX: Parameter;
  paramY: Parameter;
  keysX: number[];
  keysY: number[];
  valueX: number;
  valueY: number;
  open: boolean;
  onToggleOpen: () => void;
  disabled: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onChange: (x: number, y: number) => void;
}) {
  const innerRef = useRef<HTMLDivElement>(null);
  const spanX = paramX.max - paramX.min || 1;
  const spanY = paramY.max - paramY.min || 1;
  const xPct = (v: number) => `${Math.max(0, Math.min(100, ((v - paramX.min) / spanX) * 100))}%`;
  const yPct = (v: number) => `${Math.max(0, Math.min(100, (1 - (v - paramY.min) / spanY) * 100))}%`;
  const left = xPct(valueX);
  const top = yPct(valueY);
  const defLeft = xPct(paramX.default);
  const defTop = yPct(paramY.default);

  const applyPointer = (clientX: number, clientY: number) => {
    const rect = innerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const rx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ry = Math.max(0, Math.min(1, 1 - (clientY - rect.top) / rect.height));
    onChange(paramX.min + rx * spanX, paramY.min + ry * spanY);
  };

  return (
    <div className="l2d-xy-card">
      <button
        type="button"
        className={`l2d-xy-head${open ? ' is-open' : ''}`}
        aria-expanded={open}
        onClick={onToggleOpen}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span className="l2d-xy-head-title">
          2D XY · {paramX.name} × {paramY.name}
        </span>
        <span className="l2d-xy-readout">
          {valueX.toFixed(1)}, {valueY.toFixed(1)}
        </span>
      </button>
      {open && (
        <div
          className="l2d-xy-pad"
          title="拖动联动调节，双击恢复默认坐标"
          style={disabled ? { opacity: 0.6, cursor: 'not-allowed' } : undefined}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (disabled) {
              notifyLockedHint();
              return;
            }
            onDragStart();
            onChange(paramX.default, paramY.default);
            onDragEnd();
          }}
          onMouseDown={(e) => {
            if (disabled) {
              notifyLockedHint();
              return;
            }
            onDragStart();
            applyPointer(e.clientX, e.clientY);
            const onMove = (ev: MouseEvent) => applyPointer(ev.clientX, ev.clientY);
            const onUp = () => {
              window.removeEventListener('mousemove', onMove);
              window.removeEventListener('mouseup', onUp);
              onDragEnd();
            };
            window.addEventListener('mousemove', onMove);
            window.addEventListener('mouseup', onUp);
          }}
        >
          <div ref={innerRef} className="l2d-xy-pad-inner">
            <span className="l2d-xy-axis-x" style={{ top: defTop }} />
            <span className="l2d-xy-axis-y" style={{ left: defLeft }} />
            <span className="l2d-xy-guide-x" style={{ top }} />
            <span className="l2d-xy-guide-y" style={{ left }} />
            {keysX.map((kx) =>
              keysY.map((ky) => (
                <span
                  key={`${kx}:${ky}`}
                  className="l2d-xy-keydot"
                  style={{ left: xPct(kx), top: yPct(ky) }}
                />
              )),
            )}
            <div className="l2d-xy-puck" style={{ left, top }} />
          </div>
        </div>
      )}
    </div>
  );
}

function resolveXyPair(
  links: { horizontal: string; vertical: string }[],
  paramMap: Map<string, Parameter>,
): { x: Parameter; y: Parameter } | null {
  for (const link of links) {
    const px = paramMap.get(link.horizontal);
    const py = paramMap.get(link.vertical);
    if (px && py) return { x: px, y: py };
  }
  const ax = paramMap.get('ParamAngleX');
  const ay = paramMap.get('ParamAngleY');
  if (ax && ay) return { x: ax, y: ay };
  return null;
}

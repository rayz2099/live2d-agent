import { Activity, Link2, MessageSquareWarning, Trash2 } from 'lucide-react';
import { updateGlueIntensity } from '../../store/actions/mesh';
import { deleteGlue } from '../../store/actions/meshTopology';
import { addPhysicsGroup, deletePhysicsGroup } from '../../store/actions/physics';
import { useProject } from '../../store/doc';
import { patchSelection, uiStore, useUi } from '../../store/ui';
import { formatAnnotationKind } from '../i18n';
import { FieldRow, Section } from '../ui/Primitives';

/** 右下工具详情面板：承载笔刷半径、物理实时预览与红线标注列表。 */
export function ToolDetailsPanel({
  onCopyKeyform,
  onPasteKeyform,
  onResetKeyform,
  onReflectKeyform,
  onSynthesizeCorners,
}: {
  onCopyKeyform: () => void;
  onPasteKeyform: () => void;
  onResetKeyform: () => void;
  onReflectKeyform: () => void;
  onSynthesizeCorners: () => void;
}) {
  const project = useProject();
  const tool = useUi((s) => s.tool);
  const selection = useUi((s) => s.selection);
  const brushRadius = useUi((s) => s.brushRadius);
  const physicsEnabled = useUi((s) => s.physicsEnabled);
  const physicsWind = useUi((s) => s.physicsWind);
  const annotations = useUi((s) => s.annotations);
  const readOnly = useUi((s) => s.readOnly);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <Section title="关键形快捷操作">
        <div className="l2d-row-wrap">
          <button type="button" className="l2d-btn l2d-btn-sm" disabled={readOnly} onClick={onCopyKeyform} title="Ctrl+Shift+C">
            复制
          </button>
          <button type="button" className="l2d-btn l2d-btn-sm" disabled={readOnly} onClick={onPasteKeyform} title="Ctrl+Shift+V">
            粘贴
          </button>
          <button type="button" className="l2d-btn l2d-btn-sm" disabled={readOnly} onClick={onResetKeyform} title="Ctrl+Shift+X">
            重置
          </button>
          <button type="button" className="l2d-btn l2d-btn-sm" disabled={readOnly} onClick={onReflectKeyform} title="Ctrl+Shift+R">
            反转镜像
          </button>
          <button type="button" className="l2d-btn l2d-btn-sm" disabled={readOnly} onClick={onSynthesizeCorners} title="Ctrl+Shift+K">
            生成四角
          </button>
        </div>
      </Section>

      {tool === 'brushSelect' && (
        <Section title="笔刷选择设置">
          <FieldRow label="半径">
            <input
              type="range"
              min={8}
              max={240}
              value={brushRadius}
              onChange={(e) => uiStore.patch({ brushRadius: Number(e.target.value) })}
              style={{ flex: 1, minWidth: 0 }}
            />
            <span className="l2d-mono" style={{ width: 32, flexShrink: 0, textAlign: 'right', fontSize: 10 }}>
              {brushRadius}
            </span>
          </FieldRow>
          <div className="l2d-muted" style={{ fontSize: 10 }}>
            按住左键连续涂抹顶点/Warp 格点；Shift 加选，Alt 减选，按住 B 拖动调半径。
          </div>
        </Section>
      )}

      {tool === 'meshEdit' && (
        <Section title="网格编辑操作">
          <div className="l2d-muted" style={{ fontSize: 11, lineHeight: 1.5 }}>
            {selection.meshIds.length === 1 ? (
              <>
                当前网格已选顶点：<strong className="l2d-mono">{selection.vertices[selection.meshIds[0]!]?.length ?? 0}</strong>。
                单击三角形内部 1→3 拆面加点，单击外侧吸附边界边；Delete 删除选中顶点并重剖分。
              </>
            ) : (
              '先点击选中单个 ArtMesh，再单击增点、拖拽调整或按 Delete 删除选中顶点。'
            )}
          </div>
        </Section>
      )}

      {tool === 'glue' && (
        <Section title={`胶水绑定 (${project.glues.length})`}>
          <div className="l2d-muted" style={{ fontSize: 10, marginBottom: 4 }}>
            在画布依次点击两个相邻网格（自动配对 ≤ 24px 接缝顶点）。
          </div>
          {project.glues.length === 0 ? (
            <div className="l2d-muted" style={{ fontSize: 11 }}>暂无胶水绑定。</div>
          ) : (
            project.glues.map((g, idx) => {
              const gid = g.id ?? `glue_${idx}`;
              const isSelected = selection.glueId === gid;
              return (
                <div
                  key={gid}
                  style={{
                    padding: '4px 6px',
                    marginBottom: 4,
                    borderRadius: 4,
                    border: `1px solid ${isSelected ? 'var(--l2d-accent-cyan)' : 'var(--l2d-border-subtle)'}`,
                    background: isSelected ? 'var(--l2d-accent-cyan-bg)' : 'transparent',
                    cursor: 'pointer',
                  }}
                  onClick={() => patchSelection({ meshIds: [g.meshA, g.meshB], deformerIds: [], partIds: [], glueId: g.id ?? null })}
                >
                  <div className="l2d-row" style={{ justifyContent: 'space-between', gap: 4 }}>
                    <Link2 size={11} color="var(--l2d-accent-cyan)" style={{ flexShrink: 0 }} />
                    <span className="l2d-tree-name" style={{ fontSize: 11 }} title={`${g.meshA} ↔ ${g.meshB}`}>
                      {gid} ({g.pairs.length}对)
                    </span>
                    <button
                      type="button"
                      className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
                      disabled={readOnly || !g.id}
                      aria-label={`删除胶水 ${gid}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!g.id) return;
                        deleteGlue(g.id);
                        if (selection.glueId === g.id) patchSelection({ glueId: null });
                      }}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                  <div className="l2d-row" style={{ marginTop: 3 }}>
                    <span className="l2d-muted" style={{ fontSize: 10 }}>权重</span>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      disabled={readOnly || !g.id}
                      value={g.intensity}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => g.id && updateGlueIntensity(g.id, Number(e.target.value))}
                      style={{ flex: 1, minWidth: 0 }}
                    />
                    <span className="l2d-mono" style={{ fontSize: 10, width: 28, textAlign: 'right' }}>
                      {g.intensity.toFixed(2)}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </Section>
      )}

      <Section
        title="物理实时预览"
        right={
          <button
            type="button"
            className={`l2d-btn l2d-btn-sm${physicsEnabled ? ' is-active-green' : ''}`}
            onClick={() => uiStore.patch({ physicsEnabled: !physicsEnabled })}
          >
            <Activity size={11} /> {physicsEnabled ? '运行中' : '已暂停'}
          </button>
        }
      >
        <FieldRow label="风力">
          <input
            type="range"
            min={-1}
            max={1}
            step={0.05}
            value={physicsWind}
            onChange={(e) => uiStore.patch({ physicsWind: Number(e.target.value) })}
            style={{ flex: 1, minWidth: 0 }}
          />
          <span className="l2d-mono" style={{ width: 36, flexShrink: 0, textAlign: 'right', fontSize: 10 }}>
            {physicsWind.toFixed(2)}
          </span>
        </FieldRow>
        <div className="l2d-row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
          <span className="l2d-muted" style={{ fontSize: 10 }}>
            物理组：{project.physics.groups.length}
          </span>
          <button
            type="button"
            className="l2d-btn l2d-btn-sm"
            disabled={readOnly}
            onClick={() => addPhysicsGroup(`摆动组_${project.physics.groups.length + 1}`)}
          >
            + 物理组
          </button>
        </div>
        {project.physics.groups.map((group) => (
          <div key={group.id} className="l2d-row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
            <span className="l2d-tree-name" style={{ fontSize: 11 }}>{group.name}</span>
            <span className="l2d-muted l2d-mono" style={{ fontSize: 10 }}>
              {group.segments.length}段
            </span>
            <button
              type="button"
              className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
              disabled={readOnly}
              onClick={() => deletePhysicsGroup(group.id)}
            >
              <Trash2 size={11} />
            </button>
          </div>
        ))}
      </Section>

      <Section
        title={`AI 红线标注 (${annotations.length})`}
        right={
          annotations.length > 0 ? (
            <button
              type="button"
              className="l2d-btn l2d-btn-sm l2d-btn-ghost"
              onClick={() => uiStore.patch({ annotations: [] })}
            >
              清空
            </button>
          ) : undefined
        }
      >
        {annotations.length === 0 ? (
          <div className="l2d-muted" style={{ fontSize: 11 }}>
            切换到标注工具 (M) 在画布圈选需 AI 调整的位置。
          </div>
        ) : (
          annotations.map((item) => (
            <div
              key={item.id}
              className="l2d-row"
              style={{
                padding: '4px 6px',
                borderRadius: 3,
                background: 'var(--l2d-danger-soft)',
                border: '1px solid color-mix(in srgb, var(--l2d-danger-red) 35%, transparent)',
                marginBottom: 4,
              }}
            >
              <MessageSquareWarning size={12} color="var(--l2d-danger-red)" style={{ flexShrink: 0 }} />
              <span className="l2d-tree-name" style={{ fontSize: 11 }}>
                {item.text || `${formatAnnotationKind(item.kind)} @ (${Math.round(item.x)}, ${Math.round(item.y)})`}
              </span>
              <button
                type="button"
                className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
                onClick={() => uiStore.patch({ annotations: annotations.filter((a) => a.id !== item.id) })}
              >
                <Trash2 size={11} />
              </button>
            </div>
          ))
        )}
      </Section>
    </div>
  );
}

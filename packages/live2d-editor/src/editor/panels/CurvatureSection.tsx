import React, { useEffect, useState } from 'react';
import type { ArtMesh, Deformer, DeformPath } from '../../core/model';
import {
  applySwayPreset,
  deleteDeformPath,
  removeBlendShapeBinding,
  updateDeformPath,
} from '../../store/actions/deformPath';
import { docStore } from '../../store/doc';
import { toast, uiStore } from '../../store/ui';
import { FieldRow, Section } from '../ui/Primitives';

const MATERIAL_OPTIONS: ReadonlyArray<{ id: 'hair' | 'veil' | 'skirt' | 'silk' | 'ribbon'; label: string }> = [
  { id: 'hair', label: '发丝 / 刘海 / 卷发' },
  { id: 'veil', label: '头纱 / 薄纱' },
  { id: 'skirt', label: '裙摆 / 衣摆' },
  { id: 'silk', label: '丝绸 / 广袖' },
  { id: 'ribbon', label: '飘带 / 细丝' },
];

/** 束内曲率形变、多段摇摆（Auto-Sway + 物理摆链）与 BlendShape 管理面板。 */
export function CurvatureSection({
  targetKind,
  target,
  paths,
  readOnly,
}: {
  targetKind: 'mesh' | 'warp' | 'rotation';
  target: ArtMesh | Deformer;
  paths: readonly DeformPath[];
  readOnly: boolean;
}) {
  const [material, setMaterial] = useState<'hair' | 'veil' | 'skirt' | 'silk' | 'ribbon'>('hair');
  const [segments, setSegments] = useState<1 | 2 | 3>(3);
  const [parallel, setParallel] = useState(0.72);
  const [createPhysics, setCreatePhysics] = useState(true);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    setStatus(null);
  }, [target.id]);

  const canSway = targetKind === 'mesh' || targetKind === 'warp';
  const meshPaths = targetKind === 'mesh' ? paths.filter((p) => p.mesh === target.id) : [];

  const handleApplySway = () => {
    try {
      const res = applySwayPreset({
        targetId: target.id,
        segments,
        material,
        parallel,
        createPhysics,
        writeMode: 'blendshape',
      });
      if (res) {
        const msg = `已生成 ${res.parameterIds.length} 段 BlendShape 摇摆${res.physicsGroupId ? ` + 物理组 ${res.physicsGroupId}` : ''}`;
        setStatus(msg);
        toast(msg, 'info');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus(`错误：${msg}`);
      toast(msg, 'error');
    }
  };

  return (
    <>
      {canSway && (
        <Section title="束内曲率与多段摇摆（Auto-Sway）">
          <FieldRow label="材质预设">
            <select
              className="l2d-select"
              disabled={readOnly}
              value={material}
              onChange={(e) => setMaterial(e.target.value as typeof material)}
            >
              {MATERIAL_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </FieldRow>
          <FieldRow label="分段滞后">
            <select
              className="l2d-select"
              disabled={readOnly}
              value={segments}
              onChange={(e) => setSegments(Number(e.target.value) as 1 | 2 | 3)}
            >
              <option value={1}>1 段（整体柔和弯曲）</option>
              <option value={2}>2 段（发根稳 + 末梢滞后）</option>
              <option value={3}>3 段（发根 / 卷曲 / 反弯回弹）</option>
            </select>
          </FieldRow>
          <FieldRow label={`底部平行 ${Math.round(parallel * 100)}%`}>
            <input
              type="range"
              min={0}
              max={1}
              step={0.02}
              disabled={readOnly}
              value={parallel}
              onChange={(e) => setParallel(Number(e.target.value))}
            />
          </FieldRow>
          <FieldRow label="物理摆链">
            <label className="l2d-row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                disabled={readOnly}
                checked={createPhysics}
                onChange={(e) => setCreatePhysics(e.target.checked)}
              />
              <span>自动生成多节 Physics3 摆锤（X/ANGLE）</span>
            </label>
          </FieldRow>
          <div className="l2d-row-wrap" style={{ gap: 6, marginTop: 6 }}>
            <button
              type="button"
              className="l2d-btn l2d-btn-sm l2d-btn-primary"
              disabled={readOnly}
              onClick={handleApplySway}
            >
              生成多段摇摆
            </button>
            {targetKind === 'mesh' && (
              <button
                type="button"
                className="l2d-btn l2d-btn-sm"
                disabled={readOnly}
                onClick={() => uiStore.patch({ tool: 'deformPath' })}
              >
                绘制变形路径 (P)
              </button>
            )}
          </div>
          {status && (
            <div className="l2d-muted" style={{ fontSize: 10, marginTop: 6 }}>
              {status}
            </div>
          )}
        </Section>
      )}

      {targetKind === 'mesh' && meshPaths.length > 0 && (
        <Section title={`变形路径（${meshPaths.length}）`}>
          {meshPaths.map((p) => (
            <div key={p.id} style={{ borderTop: '1px solid var(--l2d-border)', paddingTop: 6, marginTop: 6 }}>
              <div className="l2d-row" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
                <span className="l2d-mono" style={{ fontSize: 11 }}>{p.id}（{p.points.length} 点）</span>
                <button
                  type="button"
                  className="l2d-btn l2d-btn-sm"
                  disabled={readOnly}
                  onClick={() => deleteDeformPath(p.id)}
                >
                  删除
                </button>
              </div>
              <FieldRow label={`作用宽度 ${Math.round(p.width)}`}>
                <input
                  type="range"
                  min={8}
                  max={600}
                  step={4}
                  disabled={readOnly}
                  value={p.width}
                  onPointerDown={() => docStore.beginGesture('调整变形路径作用宽度')}
                  onPointerUp={() => docStore.endGesture()}
                  onPointerCancel={() => docStore.endGesture()}
                  onBlur={() => docStore.endGesture()}
                  onChange={(e) => updateDeformPath(p.id, { width: Number(e.target.value) })}
                />
              </FieldRow>
              <FieldRow label={`边缘硬度 ${Math.round(p.hardness)}%`}>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={2}
                  disabled={readOnly}
                  value={p.hardness}
                  onPointerDown={() => docStore.beginGesture('调整变形路径硬度')}
                  onPointerUp={() => docStore.endGesture()}
                  onPointerCancel={() => docStore.endGesture()}
                  onBlur={() => docStore.endGesture()}
                  onChange={(e) => updateDeformPath(p.id, { hardness: Number(e.target.value) })}
                />
              </FieldRow>
            </div>
          ))}
        </Section>
      )}

      <Section title={`BlendShape 绑定（${target.shapes.length}）`}>
        {target.shapes.length === 0 ? (
          <div className="l2d-muted" style={{ fontSize: 11 }}>
            暂无 BlendShape 绑定（可用上方「生成多段摇摆」或 AI 工具写入）。
          </div>
        ) : (
          target.shapes.map((b) => (
            <div
              key={b.parameter}
              className="l2d-row"
              style={{ justifyContent: 'space-between', padding: '3px 0', borderBottom: '1px solid var(--l2d-border)' }}
            >
              <span className="l2d-mono" style={{ fontSize: 11 }}>
                {b.parameter}（[{b.keys.join(', ')}]）
              </span>
              <button
                type="button"
                className="l2d-btn l2d-btn-sm"
                disabled={readOnly}
                onClick={() => removeBlendShapeBinding(targetKind, target.id, b.parameter)}
              >
                移除
              </button>
            </div>
          ))
        )}
      </Section>
    </>
  );
}

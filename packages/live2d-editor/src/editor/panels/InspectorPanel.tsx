import { useEffect, useMemo, useState } from 'react';
import {
  analyzeMeshQuality,
  inferMeshPresetByName,
  type MeshPreset,
} from '../../core/meshGen';
import { ALPHA_BLEND_VALUES, COLOR_BLEND_VALUES, RGB_BLACK, RGB_WHITE } from '../../core/model';
import type { AlphaBlend, ColorBlend } from '../../core/model';
import { renameDeformerId, updateDeformer, updateRotationProps, updateWarpProps } from '../../store/actions/deformer';
import { renameMeshId, updateGlueIntensity, updateMesh } from '../../store/actions/mesh';
import { autoRemeshMeshes } from '../../store/actions/remesh';
import { useProject } from '../../store/doc';
import { patchSelection, toast, useUi } from '../../store/ui';
import {
  ALPHA_BLEND_LABELS,
  COLOR_BLEND_LABELS,
  DEFORMER_KIND_LABELS,
} from '../i18n';
import { ColorField, FieldRow, Section } from '../ui/Primitives';
import { CurvatureSection } from './CurvatureSection';
import { CubismIdField, PartInspector } from './PartInspector';

/** 属性检查器：实时 ADR-0009 Cubism ID 校验、18 颜色/5 透明混合、离屏隔离分组、蒙版与变形器属性。 */
export function InspectorPanel() {
  const project = useProject();
  const selection = useUi((s) => s.selection);
  const readOnly = useUi((s) => s.readOnly || s.agentLocked);

  const selectedMesh = selection.meshIds[0]
    ? project.meshes.find((item) => item.id === selection.meshIds[0]) ?? null
    : null;
  const selectedDeformer = selection.deformerIds[0]
    ? project.deformers.find((item) => item.id === selection.deformerIds[0]) ?? null
    : null;
  const selectedPart = selection.partIds[0]
    ? project.parts.find((item) => item.id === selection.partIds[0]) ?? null
    : null;
  const selectedGlue = selection.glueId
    ? project.glues.find((item) => item.id === selection.glueId) ?? null
    : null;

  if (selectedMesh) {
    return (
      <MeshInspector
        mesh={selectedMesh}
        deformers={project.deformers}
        allMeshIds={project.meshes.map((m) => m.id)}
        paths={project.authoring.paths}
        readOnly={readOnly}
      />
    );
  }
  if (selectedDeformer) {
    return (
      <DeformerInspector
        deformer={selectedDeformer}
        deformers={project.deformers}
        parts={project.parts}
        readOnly={readOnly}
      />
    );
  }
  if (selectedPart) {
    return <PartInspector part={selectedPart} allMeshIds={project.meshes.map((m) => m.id)} readOnly={readOnly} />;
  }
  if (selectedGlue) {
    return (
      <Section title="胶水绑定">
        <FieldRow label="ID">
          <span className="l2d-mono">{selectedGlue.id ?? '未命名'}</span>
        </FieldRow>
        <FieldRow label="关联网格">
          <span className="l2d-mono" style={{ fontSize: 10 }}>
            {selectedGlue.meshA} ⇄ {selectedGlue.meshB}
          </span>
        </FieldRow>
        <FieldRow label="配对顶点数">
          <span className="l2d-mono">{selectedGlue.pairs.length}</span>
        </FieldRow>
        <FieldRow label="强度">
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            disabled={readOnly}
            value={selectedGlue.intensity}
            onChange={(e) => selectedGlue.id && updateGlueIntensity(selectedGlue.id, Number(e.target.value))}
            style={{ flex: 1, minWidth: 0 }}
          />
          <span className="l2d-mono" style={{ width: 32, flexShrink: 0, textAlign: 'right', fontSize: 10 }}>
            {selectedGlue.intensity.toFixed(2)}
          </span>
        </FieldRow>
      </Section>
    );
  }

  return (
    <div className="l2d-muted" style={{ padding: 10 }}>
      在左侧面板或画布中选择网格、变形器或部件以查看属性。
    </div>
  );
}

const MESH_PRESET_LABELS: Record<MeshPreset, string> = {
  auto: '智能自动（按部位推断）',
  light: '轻度 · 指节/硬物',
  standard: '标准 · 通用身体',
  heavy: '重度 · 裙摆/广袖',
  ribbon: '丝带/发丝（条带优先）',
  facial: '五官精细（双环轮廓）',
};

function parseOptionalNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function MeshInspector({
  mesh,
  deformers,
  allMeshIds,
  paths,
  readOnly,
}: {
  mesh: ReturnType<typeof useProject>['meshes'][number];
  deformers: ReturnType<typeof useProject>['deformers'];
  allMeshIds: string[];
  paths: ReturnType<typeof useProject>['authoring']['paths'];
  readOnly: boolean;
}) {
  const maskText = mesh.maskedBy.join(', ');
  const [maskDraft, setMaskDraft] = useState(maskText);
  const [preset, setPreset] = useState<MeshPreset>('auto');
  const [outerMarginRaw, setOuterMarginRaw] = useState('');
  const [boundaryStepRaw, setBoundaryStepRaw] = useState('');
  const [interiorStepRaw, setInteriorStepRaw] = useState('');
  const [innerRing, setInnerRing] = useState(false);
  const [remeshBusy, setRemeshBusy] = useState(false);
  useEffect(() => setMaskDraft(maskText), [maskText]);
  useEffect(() => {
    setPreset('auto');
    setInnerRing(inferMeshPresetByName(mesh.name) === 'heavy' || inferMeshPresetByName(mesh.name) === 'facial');
  }, [mesh.id, mesh.name]);

  const quality = useMemo(() => analyzeMeshQuality(mesh.geometry), [mesh.geometry]);
  const qualityWarn = quality.axisAlignedEdgePct >= 45 || quality.avgMinAngleDeg < 36;

  const runRemesh = (scope: 'single' | 'all') => {
    if (readOnly || remeshBusy) return;
    if (
      scope === 'all' &&
      !window.confirm('将按部位语义对全模型所有可见/有效网格执行 SDF+CDT 智能重布点（保留现有关键形，支持单步撤销），是否继续？')
    ) {
      return;
    }
    setRemeshBusy(true);
    try {
      if (scope === 'single') {
        const res = autoRemeshMeshes([mesh.id], {
          preset,
          outerMargin: parseOptionalNumber(outerMarginRaw),
          boundaryStep: parseOptionalNumber(boundaryStepRaw),
          interiorStep: parseOptionalNumber(interiorStepRaw),
          innerRing,
          preserveKeyforms: true,
        });
        const item = res.results[0]!;
        toast(
          `已重布点「${mesh.name}」：顶点 ${item.before.vertices}→${item.after.vertices}，横竖边 ${item.before.axisAlignedEdgePct}%→${item.after.axisAlignedEdgePct}%，最小角 ${item.before.avgMinAngleDeg}°→${item.after.avgMinAngleDeg}°`,
          'info',
          3600,
        );
      } else {
        const res = autoRemeshMeshes('all', { preset: 'auto', preserveKeyforms: true });
        const s = res.summary;
        toast(
          `全模型重布点完成（${s.remeshed} 网格，跳过 ${s.skipped}）：三角 ${s.beforeTotalTriangles}→${s.afterTotalTriangles}，横竖边 ${s.beforeAvgAxisPct}%→${s.afterAvgAxisPct}%，最小角 ${s.beforeAvgMinAngleDeg}°→${s.afterAvgMinAngleDeg}°`,
          'info',
          4200,
        );
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : '自动重布点失败', 'error', 4000);
    } finally {
      setRemeshBusy(false);
    }
  };

  return (
    <>
      <Section title="网格基础">
        <FieldRow label="名称">
          <input
            className="l2d-input"
            value={mesh.name}
            disabled={readOnly}
            onChange={(e) => updateMesh(mesh.id, { name: e.target.value })}
          />
        </FieldRow>
        <CubismIdField
          value={mesh.id}
          fallbackPrefix="ArtMesh"
          disabled={readOnly}
          onCommit={(nextId) => {
            const ok = renameMeshId(mesh.id, nextId);
            if (ok) patchSelection({ meshIds: [nextId] });
            return ok;
          }}
        />
        <FieldRow label="父变形器">
          <select
            className="l2d-select"
            disabled={readOnly}
            value={mesh.parent ?? ''}
            onChange={(e) => updateMesh(mesh.id, { parent: e.target.value || null })}
          >
            <option value="">（无 / 根级）</option>
            {deformers.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} ({DEFORMER_KIND_LABELS[d.kind]})
              </option>
            ))}
          </select>
        </FieldRow>
        <FieldRow label="绘制顺序">
          <input
            type="number"
            className="l2d-input l2d-mono"
            disabled={readOnly}
            value={mesh.drawOrder}
            onChange={(e) => updateMesh(mesh.id, { drawOrder: Number(e.target.value) })}
          />
        </FieldRow>
        <FieldRow label="不透明度">
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            disabled={readOnly}
            value={mesh.opacity}
            onChange={(e) => updateMesh(mesh.id, { opacity: Number(e.target.value) })}
            style={{ flex: 1, minWidth: 0 }}
          />
          <span className="l2d-mono" style={{ width: 32, flexShrink: 0, textAlign: 'right', fontSize: 10 }}>
            {mesh.opacity.toFixed(2)}
          </span>
        </FieldRow>
        <FieldRow label="双面裁剪">
          <label className="l2d-row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              disabled={readOnly}
              checked={!mesh.culling}
              onChange={(e) => updateMesh(mesh.id, { culling: !e.target.checked })}
            />
            <span>双面可见（关闭背面剔除）</span>
          </label>
        </FieldRow>
      </Section>

      <Section title="Cubism 5.3 混合与染色">
        <FieldRow label="颜色混合">
          <select
            className="l2d-select"
            disabled={readOnly}
            value={mesh.blend}
            onChange={(e) => updateMesh(mesh.id, { blend: e.target.value as ColorBlend })}
          >
            {COLOR_BLEND_VALUES.map((mode) => (
              <option key={mode} value={mode}>
                {COLOR_BLEND_LABELS[mode]}
              </option>
            ))}
          </select>
        </FieldRow>
        <FieldRow label="透明混合">
          <select
            className="l2d-select"
            disabled={readOnly}
            value={mesh.alphaBlend}
            onChange={(e) => updateMesh(mesh.id, { alphaBlend: e.target.value as AlphaBlend })}
          >
            {ALPHA_BLEND_VALUES.map((mode) => (
              <option key={mode} value={mode}>
                {ALPHA_BLEND_LABELS[mode]}
              </option>
            ))}
          </select>
        </FieldRow>
        <FieldRow label="正片叠底色">
          <ColorField
            value={mesh.multiply}
            disabled={readOnly}
            onChange={(next) => updateMesh(mesh.id, { multiply: next })}
            onReset={() => updateMesh(mesh.id, { multiply: { ...RGB_WHITE } })}
          />
        </FieldRow>
        <FieldRow label="滤色">
          <ColorField
            value={mesh.screen}
            disabled={readOnly}
            onChange={(next) => updateMesh(mesh.id, { screen: next })}
            onReset={() => updateMesh(mesh.id, { screen: { ...RGB_BLACK } })}
          />
        </FieldRow>
      </Section>

      <Section title="裁剪蒙版">
        <FieldRow label="蒙版列表">
          <input
            className="l2d-input l2d-mono"
            placeholder="以逗号分隔"
            disabled={readOnly}
            value={maskDraft}
            onChange={(e) => setMaskDraft(e.target.value)}
            onBlur={() => {
              const ids = maskDraft
                .split(',')
                .map((s) => s.trim())
                .filter((id) => id.length > 0 && allMeshIds.includes(id));
              updateMesh(mesh.id, { maskedBy: ids });
            }}
          />
        </FieldRow>
        <FieldRow label="反转蒙版">
          <label className="l2d-row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              disabled={readOnly}
              checked={mesh.invertMask}
              onChange={(e) => updateMesh(mesh.id, { invertMask: e.target.checked })}
            />
            <span>反转裁剪蒙版</span>
          </label>
        </FieldRow>
      </Section>

      <Section title="自动布点与拓扑（CDT）">
        <div
          className="l2d-row-wrap"
          data-testid="l2d-mesh-quality-badges"
          style={{ marginBottom: 6, gap: 4 }}
        >
          <span className="l2d-chip">顶点 {quality.vertices}</span>
          <span className="l2d-chip">三角 {quality.triangles}</span>
          <span className={`l2d-chip${quality.avgMinAngleDeg < 36 ? ' is-warn' : ' is-ok'}`}>
            最小内角 {quality.avgMinAngleDeg}°
          </span>
          <span className={`l2d-chip${quality.axisAlignedEdgePct >= 45 ? ' is-warn' : ' is-ok'}`}>
            横竖边 {quality.axisAlignedEdgePct}%
          </span>
        </div>
        {qualityWarn && (
          <div className="l2d-muted" style={{ fontSize: 10, color: 'var(--l2d-warn-amber)', marginBottom: 6 }}>
            检测到方格化或细长三角形偏多，建议一键重构为轮廓贴合 CDT 拓扑。
          </div>
        )}
        <FieldRow label="密度预设">
          <select
            className="l2d-select"
            disabled={readOnly || remeshBusy}
            value={preset}
            onChange={(e) => setPreset(e.target.value as MeshPreset)}
          >
            {(Object.keys(MESH_PRESET_LABELS) as MeshPreset[]).map((key) => (
              <option key={key} value={key}>
                {MESH_PRESET_LABELS[key]}
              </option>
            ))}
          </select>
        </FieldRow>
        <FieldRow label="轮廓外扩">
          <input
            type="number"
            min={0.5}
            max={24}
            step={0.5}
            placeholder="随预设"
            className="l2d-input l2d-mono"
            disabled={readOnly || remeshBusy}
            value={outerMarginRaw}
            onChange={(e) => setOuterMarginRaw(e.target.value)}
          />
        </FieldRow>
        <FieldRow label="边界点距">
          <input
            type="number"
            min={4}
            max={160}
            step={1}
            placeholder="随预设"
            className="l2d-input l2d-mono"
            disabled={readOnly || remeshBusy}
            value={boundaryStepRaw}
            onChange={(e) => setBoundaryStepRaw(e.target.value)}
          />
        </FieldRow>
        <FieldRow label="内部点距">
          <input
            type="number"
            min={5}
            max={200}
            step={1}
            placeholder="随预设"
            className="l2d-input l2d-mono"
            disabled={readOnly || remeshBusy}
            value={interiorStepRaw}
            onChange={(e) => setInteriorStepRaw(e.target.value)}
          />
        </FieldRow>
        <FieldRow label="双环轮廓">
          <label className="l2d-row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              disabled={readOnly || remeshBusy}
              checked={innerRing}
              onChange={(e) => setInnerRing(e.target.checked)}
            />
            <span>在厚实区域增加内圈约束环</span>
          </label>
        </FieldRow>
        <div className="l2d-row-wrap" style={{ marginTop: 6, gap: 6 }}>
          <button
            type="button"
            data-testid="l2d-mesh-remesh-btn"
            className="l2d-btn l2d-btn-sm l2d-btn-primary"
            disabled={readOnly || remeshBusy}
            onClick={() => runRemesh('single')}
          >
            重生成当前网格
          </button>
          <button
            type="button"
            data-testid="l2d-mesh-remesh-all-btn"
            className="l2d-btn l2d-btn-sm"
            disabled={readOnly || remeshBusy}
            onClick={() => runRemesh('all')}
          >
            全模型智能重布点
          </button>
        </div>
      </Section>
      <CurvatureSection
        targetKind="mesh"
        target={mesh}
        paths={paths}
        readOnly={readOnly}
      />
    </>
  );
}

function DeformerInspector({
  deformer,
  deformers,
  parts,
  readOnly,
}: {
  deformer: ReturnType<typeof useProject>['deformers'][number];
  deformers: ReturnType<typeof useProject>['deformers'];
  parts: ReturnType<typeof useProject>['parts'];
  readOnly: boolean;
}) {
  return (
    <>
      <Section title={deformer.kind === 'warp' ? '弯曲变形器' : '旋转变形器'}>
        <FieldRow label="名称">
          <input
            className="l2d-input"
            disabled={readOnly}
            value={deformer.name}
            onChange={(e) => updateDeformer(deformer.id, { name: e.target.value })}
          />
        </FieldRow>
        <CubismIdField
          value={deformer.id}
          fallbackPrefix={deformer.kind === 'warp' ? 'Warp' : 'Rot'}
          disabled={readOnly}
          onCommit={(nextId) => {
            const ok = renameDeformerId(deformer.id, nextId);
            if (ok) patchSelection({ deformerIds: [nextId] });
            return ok;
          }}
        />
        <FieldRow label="父变形器">
          <select
            className="l2d-select"
            disabled={readOnly}
            value={deformer.parent ?? ''}
            onChange={(e) => updateDeformer(deformer.id, { parent: e.target.value || null })}
          >
            <option value="">（无 / 根级）</option>
            {deformers
              .filter((item) => item.id !== deformer.id)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ({DEFORMER_KIND_LABELS[item.kind]})
                </option>
              ))}
          </select>
        </FieldRow>
        <FieldRow label="所属部件">
          <select
            className="l2d-select"
            disabled={readOnly}
            value={deformer.part ?? ''}
            onChange={(e) => updateDeformer(deformer.id, { part: e.target.value || null })}
          >
            <option value="">（无）</option>
            {parts.map((part) => (
              <option key={part.id} value={part.id}>
                {part.name}
              </option>
            ))}
          </select>
        </FieldRow>
        <FieldRow label="不透明度">
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            disabled={readOnly}
            value={deformer.opacity}
            onChange={(e) => updateDeformer(deformer.id, { opacity: Number(e.target.value) })}
            style={{ flex: 1, minWidth: 0 }}
          />
          <span className="l2d-mono" style={{ width: 32, flexShrink: 0, textAlign: 'right', fontSize: 10 }}>
            {deformer.opacity.toFixed(2)}
          </span>
        </FieldRow>
        <FieldRow label="正片叠底色">
          <ColorField
            value={deformer.multiply}
            disabled={readOnly}
            onChange={(next) => updateDeformer(deformer.id, { multiply: next })}
            onReset={() => updateDeformer(deformer.id, { multiply: { ...RGB_WHITE } })}
          />
        </FieldRow>
        <FieldRow label="滤色">
          <ColorField
            value={deformer.screen}
            disabled={readOnly}
            onChange={(next) => updateDeformer(deformer.id, { screen: next })}
            onReset={() => updateDeformer(deformer.id, { screen: { ...RGB_BLACK } })}
          />
        </FieldRow>
      </Section>

      {deformer.kind === 'warp' ? (
        <Section title="晶格参数">
          <FieldRow label="行数">
            <input
              type="number"
              min={1}
              max={16}
              className="l2d-input l2d-mono"
              disabled={readOnly}
              value={deformer.rows}
              onChange={(e) => updateWarpProps(deformer.id, { rows: Math.max(1, Number(e.target.value)) })}
            />
          </FieldRow>
          <FieldRow label="列数">
            <input
              type="number"
              min={1}
              max={16}
              className="l2d-input l2d-mono"
              disabled={readOnly}
              value={deformer.columns}
              onChange={(e) => updateWarpProps(deformer.id, { columns: Math.max(1, Number(e.target.value)) })}
            />
          </FieldRow>
          <FieldRow label="四边形插值">
            <label className="l2d-row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                disabled={readOnly}
                checked={deformer.bilinear}
                onChange={(e) => updateWarpProps(deformer.id, { bilinear: e.target.checked })}
              />
              <span>双线性四边形插值（关闭为三角剖分）</span>
            </label>
          </FieldRow>
        </Section>
      ) : (
        <Section title="旋转参数">
          <FieldRow label="基准角">
            <input
              type="number"
              step={1}
              className="l2d-input l2d-mono"
              disabled={readOnly}
              value={deformer.baseAngle}
              onChange={(e) => updateRotationProps(deformer.id, { baseAngle: Number(e.target.value) })}
            />
          </FieldRow>
          <FieldRow label="水平翻转">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={deformer.flipX}
              onChange={(e) => updateRotationProps(deformer.id, { flipX: e.target.checked })}
            />
          </FieldRow>
          <FieldRow label="垂直翻转">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={deformer.flipY}
              onChange={(e) => updateRotationProps(deformer.id, { flipY: e.target.checked })}
            />
          </FieldRow>
        </Section>
      )}
      <CurvatureSection
        targetKind={deformer.kind}
        target={deformer}
        paths={[]}
        readOnly={readOnly}
      />
    </>
  );
}


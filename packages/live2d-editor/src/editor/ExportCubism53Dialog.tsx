import { AlertTriangle, CheckCircle2, Download, Film, Layers, Loader2, XCircle } from 'lucide-react';
import { useMemo, useState } from 'react';
import { auditShowcaseQuality } from '../core/showcaseAudit';
import { validateProject } from '../core/validate';
import { useProject } from '../store/doc';
import { useUi } from '../store/ui';
import type { ExportCubism53Options, ExportDialogStatus } from '../store/types';
import { formatExportLossHandling } from './i18n';
import { FieldRow, Modal, Section } from './ui/Primitives';

/** Live2D Cubism 5.3 / 5.0 导出弹窗，保持打开以反馈进度、报错、实际版本与损耗报告。 */
export function ExportCubism53Dialog({
  defaultOutputName,
  exportStatus,
  optimizingAtlases = false,
  onOptimizeAtlases,
  exportingVideo = false,
  onExportVideo,
  onClose,
  onExport,
}: {
  defaultOutputName?: string;
  exportStatus?: ExportDialogStatus;
  optimizingAtlases?: boolean;
  onOptimizeAtlases?: () => Promise<void> | void;
  exportingVideo?: boolean;
  onExportVideo?: (format?: 'webm' | 'mov' | 'mp4') => void;
  onClose: () => void;
  onExport?: (opts: ExportCubism53Options) => void;
}) {
  const project = useProject();
  const readOnly = useUi((s) => s.readOnly);
  const fallbackStem = (defaultOutputName ?? '').trim() || 'model';
  const [runtime, setRuntime] = useState<'Cubism53' | 'Cubism50'>('Cubism53');
  const [exportCmo3, setExportCmo3] = useState(true);
  const [exportMoc3, setExportMoc3] = useState(true);
  const [includeCan3, setIncludeCan3] = useState(true);
  const [outputName, setOutputName] = useState(fallbackStem);

  const report = useMemo(
    () =>
      validateProject(project, {
        runtime,
        exportCmo3,
        includeCan3: exportCmo3 && includeCan3,
        exportMoc3,
      }),
    [project, runtime, exportCmo3, includeCan3, exportMoc3],
  );
  const showcase = useMemo(() => auditShowcaseQuality(project, { sampleSteps: 12 }), [project]);
  const atlasSummary = useMemo(() => {
    const pages = project.textures.pages;
    const totalPx = pages.reduce((acc, p) => acc + p.width * p.height, 0);
    return { pages: pages.length, totalMP: (totalPx / 1_000_000).toFixed(1) };
  }, [project.textures.pages]);
  const gradeLabel =
    showcase.grade === 'commercial'
      ? '商业宣传级'
      : showcase.grade === 'lively'
        ? '灵动展示级'
        : showcase.grade === 'cautious'
          ? '偏保守'
          : '近似静态';
  const errorCount = report.issues.filter((i) => i.severity === 'error').length;
  const warnCount = report.issues.filter((i) => i.severity === 'warning').length;
  const busy = Boolean(exportStatus?.busy);
  const result = exportStatus?.result ?? null;
  const exportError = exportStatus?.error ?? null;

  return (
    <Modal
      title="导出 Live2D Cubism 5.3 工程与运行包"
      width={720}
      onClose={onClose}
      footer={
        <>
          {onExportVideo && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginRight: 'auto', flexWrap: 'wrap' }}>
              <button
                type="button"
                data-testid="l2d-dialog-export-webm-btn"
                className="l2d-btn"
                disabled={busy || exportingVideo}
                title="录制当前动作并导出 VP9 Alpha 透明 WebM（体积小，浏览器直接透明预览）"
                onClick={() => {
                  onClose();
                  onExportVideo('webm');
                }}
              >
                {exportingVideo ? <Loader2 size={13} className="animate-spin" /> : <Film size={13} />}
                {exportingVideo ? '录制中…' : '导出 WebM 透明'}
              </button>
              <button
                type="button"
                data-testid="l2d-dialog-export-mov-btn"
                className="l2d-btn"
                disabled={busy || exportingVideo}
                title="录制当前动作并导出 Apple ProRes 4444 16-bit Alpha 透明母版（适配 AE / PR / 剪映 / Final Cut）"
                onClick={() => {
                  onClose();
                  onExportVideo('mov');
                }}
              >
                {exportingVideo ? <Loader2 size={13} className="animate-spin" /> : <Film size={13} />}
                {exportingVideo ? '录制中…' : '导出 MOV (AE)'}
              </button>
              <button
                type="button"
                data-testid="l2d-dialog-export-video-btn"
                className="l2d-btn"
                disabled={busy || exportingVideo}
                title="录制当前动作并导出 BT.709 H.264 不透明 MP4（适合发微信 / 飞书 / 手机给别人预览）"
                onClick={() => {
                  onClose();
                  onExportVideo('mp4');
                }}
              >
                {exportingVideo ? <Loader2 size={13} className="animate-spin" /> : <Film size={13} />}
                {exportingVideo ? '录制中…' : '导出 MP4 (分享)'}
              </button>
            </div>
          )}
          <button type="button" className="l2d-btn" onClick={onClose}>
            {result ? '完成' : '取消'}
          </button>
          <button
            type="button"
            className="l2d-btn l2d-btn-primary"
            disabled={busy || (!exportCmo3 && !exportMoc3)}
            onClick={() => {
              onExport?.({
                runtime,
                exportCmo3,
                exportMoc3,
                includeCan3: exportCmo3 && includeCan3,
                outputName: outputName.trim() || fallbackStem,
              });
            }}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
            {busy ? '导出中…' : '立即导出'}
          </button>
        </>
      }
    >
      <Section title="目标版本与产物">
        <FieldRow label="目标运行时">
          <select
            className="l2d-select"
            disabled={busy}
            value={runtime}
            onChange={(e) => setRuntime(e.target.value as 'Cubism53' | 'Cubism50')}
          >
            <option value="Cubism53">Cubism 5.3（格式版本 503000005 / MOC3 v6）</option>
            <option value="Cubism50">Cubism 5.0（兼容旧版 SDK）</option>
          </select>
        </FieldRow>
        <FieldRow label="产物基名">
          <input
            className="l2d-input l2d-mono"
            disabled={busy}
            value={outputName}
            onChange={(e) => setOutputName(e.target.value)}
          />
        </FieldRow>
        <div className="l2d-row-wrap" style={{ gap: 14, marginTop: 6 }}>
          <label className="l2d-row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              disabled={busy}
              checked={exportCmo3}
              onChange={(e) => setExportCmo3(e.target.checked)}
            />
            <span>源工程 .cmo3</span>
          </label>
          <label className="l2d-row" style={{ cursor: 'pointer', opacity: exportCmo3 ? 1 : 0.45 }}>
            <input
              type="checkbox"
              disabled={busy || !exportCmo3}
              checked={includeCan3}
              onChange={(e) => setIncludeCan3(e.target.checked)}
            />
            <span>附带动画工程 .can3（随 .cmo3 写出）</span>
          </label>
          <label className="l2d-row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              disabled={busy}
              checked={exportMoc3}
              onChange={(e) => setExportMoc3(e.target.checked)}
            />
            <span>运行包 .moc3 + model3.json</span>
          </label>
        </div>
      </Section>

      {(busy || exportError || result) && (
        <Section title="导出状态与结果">
          {busy && (
            <div className="l2d-row l2d-muted" style={{ fontSize: 11, gap: 6 }}>
              <Loader2 size={12} className="animate-spin" />
              正在编译 Cubism 工程与运行包，请稍候…
            </div>
          )}
          {exportError && (
            <div
              className="l2d-row"
              style={{
                padding: '6px 8px',
                borderRadius: 4,
                background: 'var(--l2d-danger-soft)',
                border: '1px solid color-mix(in srgb, var(--l2d-danger-red) 45%, transparent)',
                color: 'var(--l2d-danger-red)',
                fontSize: 11,
                alignItems: 'flex-start',
              }}
            >
              <XCircle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{exportError}</span>
            </div>
          )}
          {result && !busy && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div
                className="l2d-row"
                style={{
                  justifyContent: 'space-between',
                  padding: '6px 8px',
                  borderRadius: 4,
                  background: 'var(--l2d-success-soft)',
                  border: '1px solid color-mix(in srgb, var(--l2d-key-green) 40%, transparent)',
                  fontSize: 11,
                }}
              >
                <div className="l2d-row" style={{ gap: 6 }}>
                  <CheckCircle2 size={13} color="var(--l2d-key-green)" />
                  <span className="l2d-mono">{result.filename}</span>
                </div>
                <a
                  href={result.downloadUrl}
                  download={result.filename}
                  className="l2d-btn l2d-btn-sm l2d-btn-primary"
                  style={{ textDecoration: 'none' }}
                >
                  <Download size={11} /> 下载导出包
                </a>
              </div>
              <div className="l2d-row-wrap l2d-muted l2d-mono" style={{ gap: 10, fontSize: 10 }}>
                <span>cmo3: {result.cmo3FileFormatVersion ?? '未生成'}</span>
                <span>moc3: {result.moc3Version !== null ? `v${result.moc3Version}` : '未生成'}</span>
                <span>损耗条目：{result.losses.length}</span>
              </div>
              {result.losses.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 120, overflowY: 'auto' }}>
                  {result.losses.map((loss, idx) => (
                    <div
                      key={`${loss.target}:${loss.object}:${idx}`}
                      className="l2d-row"
                      style={{
                        padding: '3px 6px',
                        borderRadius: 3,
                        background: 'var(--l2d-warn-soft)',
                        fontSize: 10,
                      }}
                    >
                      <span className="l2d-mono l2d-muted">
                        [{loss.target}/{loss.feature}/{formatExportLossHandling(loss.handling)}]
                      </span>
                      <span>
                        {loss.object}
                        {loss.note ? ` — ${loss.note}` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </Section>
      )}

      <Section
        title="正交绑骨校验"
        right={
          <div className="l2d-row">
            {errorCount === 0 && warnCount === 0 ? (
              <span className="l2d-chip is-ok">
                <CheckCircle2 size={11} /> 检查通过
              </span>
            ) : (
              <>
                {errorCount > 0 && (
                  <span className="l2d-chip is-error">
                    <XCircle size={11} /> {errorCount} 错误
                  </span>
                )}
                {warnCount > 0 && (
                  <span className="l2d-chip is-warn">
                    <AlertTriangle size={11} /> {warnCount} 警告
                  </span>
                )}
              </>
            )}
          </div>
        }
      >
        {report.issues.length === 0 ? (
          <div className="l2d-muted" style={{ fontSize: 11 }}>
            未发现结构环、退化三角形、非法 Cubism ID 或正交绑骨风险。
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 190, overflowY: 'auto' }}>
            {report.issues.map((issue, idx) => (
              <div
                key={`${issue.code}:${idx}`}
                className="l2d-row"
                style={{
                  padding: '4px 6px',
                  borderRadius: 3,
                  background:
                    issue.severity === 'error'
                      ? 'var(--l2d-danger-soft)'
                      : issue.severity === 'warning'
                        ? 'var(--l2d-warn-soft)'
                        : 'var(--l2d-accent-cyan-bg)',
                  fontSize: 11,
                }}
              >
                <span className="l2d-mono l2d-muted" style={{ fontSize: 10 }}>
                  [{issue.code}]
                </span>
                <span>{issue.message}</span>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section
        title="商业动感体检"
        right={
          <div className="l2d-row" style={{ gap: 6 }}>
            {onOptimizeAtlases && (
              <button
                type="button"
                className="l2d-btn l2d-btn-sm"
                disabled={busy || optimizingAtlases || readOnly || atlasSummary.pages === 0}
                title="使用 MaxRects-BSSF + 90° 旋转无损压缩图集页数与显存占用"
                onClick={() => void onOptimizeAtlases()}
              >
                {optimizingAtlases ? <Loader2 size={11} className="animate-spin" /> : <Layers size={11} />}
                {optimizingAtlases ? '优化中…' : '优化图集 (MaxRects)'}
              </button>
            )}
            <span
              className={`l2d-chip ${showcase.score >= 78 ? 'is-ok' : showcase.score >= 58 ? 'is-warn' : 'is-error'}`}
            >
              {showcase.score} 分 · {gradeLabel}
            </span>
          </div>
        }
      >
        <div className="l2d-row-wrap l2d-muted l2d-mono" style={{ gap: 10, fontSize: 10 }}>
          <span>图集：{atlasSummary.pages} 页 · {atlasSummary.totalMP} MP</span>
          <span>直绑网格：{showcase.directOffsetMeshes}</span>
          <span>BlendShape：{showcase.blendShapeTargets}</span>
          <span>Glue：{showcase.glues}</span>
          <span>物理组：{showcase.physicsGroups}</span>
          <span>差分激活：{showcase.hiddenActivatedCount}/{showcase.hiddenMeshes}</span>
        </div>
        <div className="l2d-row-wrap l2d-muted l2d-mono" style={{ gap: 10, fontSize: 10, marginTop: 4 }}>
          <span>关节脱臼：{showcase.jointDislocations.length}</span>
          <span>接缝撕裂：{showcase.maxSeamTearPct.toFixed(1)}%</span>
          <span>边拉伸：{showcase.maxEdgeStretch.toFixed(2)}×</span>
          <span>孤儿层：{showcase.orphanVisibleMeshes}</span>
          <span>
            内部弯曲度：{showcase.flexibleNonRigidPct > 0 || showcase.rigidCardboardCount > 0 ? `${showcase.flexibleNonRigidPct.toFixed(2)}%` : '无柔性层'}
          </span>
          <span style={showcase.rigidCardboardCount >= 3 ? { color: 'var(--l2d-warn-amber)', fontWeight: 600 } : undefined}>
            刚体木板层：{showcase.rigidCardboardCount}
          </span>
        </div>
        {showcase.rigidCardboardCount >= 3 && (
          <div
            className="l2d-row"
            style={{
              marginTop: 6,
              padding: '4px 6px',
              borderRadius: 3,
              background: 'var(--l2d-warn-soft)',
              color: 'var(--l2d-warn-amber)',
              fontSize: 11,
              alignItems: 'flex-start',
            }}
          >
            <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>
              检测到 {showcase.rigidCardboardCount} 层柔性材质像刚体木板整体移动（
              {showcase.rigidCardboardMeshes.slice(0, 4).map((m) => m.name).join('、')}
              {showcase.rigidCardboardCount > 4 ? ' 等' : ''}
              ），建议改用 DeformPath 或多段摇摆补充束内曲率。
            </span>
          </div>
        )}
        {(showcase.jointDislocations.length > 0 || showcase.maxSeamTearPct > 3.5) && (
          <div
            className="l2d-row"
            style={{
              marginTop: 6,
              padding: '4px 6px',
              borderRadius: 3,
              background: 'var(--l2d-danger-soft)',
              color: 'var(--l2d-danger-red)',
              fontSize: 11,
              alignItems: 'flex-start',
            }}
          >
            <XCircle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>
              {showcase.jointDislocations.length > 0
                ? `铰链关节脱臼 ${showcase.jointDislocations.length} 处（${showcase.jointDislocations.slice(0, 3).map((j) => j.name).join('、')}）`
                : ''}
              {showcase.jointDislocations.length > 0 && showcase.maxSeamTearPct > 3.5 ? '；' : ''}
              {showcase.maxSeamTearPct > 3.5 ? `跨变形器接缝撕裂 ${showcase.maxSeamTearPct.toFixed(1)}%（阈值 ≤3.5%）` : ''}
            </span>
          </div>
        )}
        {showcase.canvasEdgeBleedCount > 0 && (
          <div
            className="l2d-row"
            style={{
              marginTop: 6,
              padding: '4px 6px',
              borderRadius: 3,
              background: 'var(--l2d-warn-soft)',
              color: 'var(--l2d-warn-amber)',
              fontSize: 11,
            }}
          >
            <AlertTriangle size={12} style={{ flexShrink: 0 }} />
            <span>检测到满幅背景漏边 {showcase.canvasEdgeBleedCount} 帧，建议施加安全留边放大（applyBackdropOverscan）。</span>
          </div>
        )}
        {showcase.recommendations.length > 0 && (
          <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 11, color: 'var(--l2d-text-dim)' }}>
            {showcase.recommendations.slice(0, 4).map((tip, idx) => (
              <li key={idx}>{tip}</li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="导出损耗预览">
        {report.lossPreview.length === 0 ? (
          <div className="l2d-muted" style={{ fontSize: 11 }}>
            无预期特性损耗。
          </div>
        ) : (
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 11, color: 'var(--l2d-warn-amber)' }}>
            {report.lossPreview.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
        )}
      </Section>
    </Modal>
  );
}

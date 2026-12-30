import { useEffect, useState } from 'react';
import { isValidCubismId, sanitizeCubismId } from '../../core/cubismId';
import { ALPHA_BLEND_VALUES, COLOR_BLEND_VALUES, RGB_BLACK, RGB_WHITE } from '../../core/model';
import type { AlphaBlend, ColorBlend, GroupMode } from '../../core/model';
import { renamePartId, setPartGroupMode, updatePart, updatePartComposite } from '../../store/actions/part';
import type { useProject } from '../../store/doc';
import { patchSelection, toast } from '../../store/ui';
import { ALPHA_BLEND_LABELS, COLOR_BLEND_LABELS, GROUP_MODE_LABELS } from '../i18n';
import { ColorField, FieldRow, Section } from '../ui/Primitives';

/** ADR-0009 实时校验输入框，提交前检查合法性与唯一性。 */
export function CubismIdField({
  value,
  fallbackPrefix,
  disabled,
  onCommit,
}: {
  value: string;
  fallbackPrefix: string;
  disabled: boolean;
  onCommit: (nextId: string) => boolean;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => {
    setDraft(value);
  }, [value]);

  const valid = isValidCubismId(draft);
  const commit = () => {
    if (draft === value) return;
    if (!valid) {
      toast('ID 不符合 ADR-0009 规则（字母开头，1-64 位 ASCII/数字/下划线）', 'error');
      return;
    }
    if (!onCommit(draft)) {
      toast('ID 已存在或无法重命名', 'error');
      setDraft(value);
    }
  };

  return (
    <FieldRow
      label="Cubism ID"
      error={!valid ? `非法 ID，建议: ${sanitizeCubismId(draft, fallbackPrefix)}` : null}
    >
      <input
        className={`l2d-input l2d-mono${valid ? '' : ' is-error'}`}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
      />
    </FieldRow>
  );
}

/** 部件属性检查分区（含 Cubism 5.3 离屏隔离分组与蒙版）。 */
export function PartInspector({
  part,
  allMeshIds,
  readOnly,
}: {
  part: ReturnType<typeof useProject>['parts'][number];
  allMeshIds: string[];
  readOnly: boolean;
}) {
  const maskText = part.composite.maskedBy.join(', ');
  const [maskDraft, setMaskDraft] = useState(maskText);
  useEffect(() => setMaskDraft(maskText), [maskText]);

  return (
    <>
      <Section title="部件属性">
        <FieldRow label="名称">
          <input
            className="l2d-input"
            disabled={readOnly}
            value={part.name}
            onChange={(e) => updatePart(part.id, { name: e.target.value })}
          />
        </FieldRow>
        <CubismIdField
          value={part.id}
          fallbackPrefix="Part"
          disabled={readOnly}
          onCommit={(nextId) => {
            const ok = renamePartId(part.id, nextId);
            if (ok) patchSelection({ partIds: [nextId] });
            return ok;
          }}
        />
        <FieldRow label="绘制顺序">
          <input
            type="number"
            className="l2d-input l2d-mono"
            disabled={readOnly}
            value={part.drawOrder}
            onChange={(e) => updatePart(part.id, { drawOrder: Number(e.target.value) })}
          />
        </FieldRow>
        <FieldRow label="分组模式">
          <select
            className="l2d-select"
            disabled={readOnly}
            value={part.groupMode}
            onChange={(e) => setPartGroupMode(part.id, e.target.value as GroupMode)}
          >
            {(['PASS_THROUGH', 'GROUPED', 'ISOLATED'] as const).map((mode) => (
              <option key={mode} value={mode}>
                {GROUP_MODE_LABELS[mode]}
              </option>
            ))}
          </select>
        </FieldRow>
      </Section>

      <Section title="离屏合成属性">
        <FieldRow label="颜色混合">
          <select
            className="l2d-select"
            disabled={readOnly}
            value={part.composite.blend}
            onChange={(e) => updatePartComposite(part.id, { blend: e.target.value as ColorBlend })}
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
            value={part.composite.alphaBlend}
            onChange={(e) => updatePartComposite(part.id, { alphaBlend: e.target.value as AlphaBlend })}
          >
            {ALPHA_BLEND_VALUES.map((mode) => (
              <option key={mode} value={mode}>
                {ALPHA_BLEND_LABELS[mode]}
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
            value={part.composite.opacity}
            onChange={(e) => updatePartComposite(part.id, { opacity: Number(e.target.value) })}
            style={{ flex: 1, minWidth: 0 }}
          />
          <span className="l2d-mono" style={{ width: 32, flexShrink: 0, textAlign: 'right', fontSize: 10 }}>
            {part.composite.opacity.toFixed(2)}
          </span>
        </FieldRow>
        <FieldRow label="正片叠底色">
          <ColorField
            value={part.composite.multiply}
            disabled={readOnly}
            onChange={(next) => updatePartComposite(part.id, { multiply: next })}
            onReset={() => updatePartComposite(part.id, { multiply: { ...RGB_WHITE } })}
          />
        </FieldRow>
        <FieldRow label="滤色">
          <ColorField
            value={part.composite.screen}
            disabled={readOnly}
            onChange={(next) => updatePartComposite(part.id, { screen: next })}
            onReset={() => updatePartComposite(part.id, { screen: { ...RGB_BLACK } })}
          />
        </FieldRow>
        <FieldRow label="蒙版列表">
          <input
            className="l2d-input l2d-mono"
            disabled={readOnly}
            value={maskDraft}
            onChange={(e) => setMaskDraft(e.target.value)}
            onBlur={() => {
              const ids = maskDraft
                .split(',')
                .map((s) => s.trim())
                .filter((id) => id.length > 0 && allMeshIds.includes(id));
              updatePartComposite(part.id, { maskedBy: ids });
            }}
          />
        </FieldRow>
        <FieldRow label="反转蒙版">
          <input
            type="checkbox"
            disabled={readOnly}
            checked={part.composite.invertMask}
            onChange={(e) => updatePartComposite(part.id, { invertMask: e.target.checked })}
          />
        </FieldRow>
      </Section>
    </>
  );
}

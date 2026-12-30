import { RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { resetAllKeyBindings, useSettings } from '../store/settings';
import { toast } from '../store/ui';
import {
  comboOf,
  hotkeyGroups,
  isDefaultBinding,
  resetBinding,
  setBinding,
  type ExtraHotkeyGroup,
  type ExtraHotkeyItem,
  type KeyId,
} from './hotkeys';
import { Modal } from './ui/Primitives';

/** Live2D Cubism Editor 5.3 快捷键查看与重绑窗口，同时展示宿主注入的 AI 快捷键分组。 */
export function ShortcutsDialog({
  extraGroups = [],
  extraOwner,
  onClose,
}: {
  extraGroups?: ExtraHotkeyGroup[];
  extraOwner?: (combo: string) => string | null;
  onClose: () => void;
}) {
  useSettings((s) => s.keyMap);
  const groups = hotkeyGroups();

  return (
    <Modal
      title="快捷键（Live2D Cubism Editor 5.3 默认）"
      width={680}
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            className="l2d-btn"
            onClick={() => {
              resetAllKeyBindings();
              toast('已恢复全部默认快捷键');
            }}
          >
            <RotateCcw size={12} /> 恢复全部默认
          </button>
          <button type="button" className="l2d-btn l2d-btn-primary" onClick={onClose}>
            完成
          </button>
        </>
      }
    >
      {groups.map((group) => (
        <div key={group.title} className="l2d-section">
          <div className="l2d-section-title">{group.title}</div>
          {group.rows.map((row) => (
            <div
              key={`${group.title}:${row.label}`}
              className="l2d-row"
              style={{ justifyContent: 'space-between', padding: '4px 2px' }}
            >
              <span>{row.label}</span>
              <div className="l2d-row">
                {row.id ? (
                  <EditableKeycap id={row.id} combo={row.keys[0] ?? ''} extraOwner={extraOwner} />
                ) : (
                  <span className="l2d-keycap">{row.keys[0]}</span>
                )}
                {row.keys.slice(1).map((alias) => (
                  <span key={alias} className="l2d-keycap l2d-muted">
                    {alias}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      ))}

      {extraGroups.map((group) => (
        <div key={group.title} className="l2d-section">
          <div className="l2d-section-title">{group.title}</div>
          {group.items.map((item) => (
            <ExtraKeyRow key={item.id} item={item} />
          ))}
        </div>
      ))}

      <div className="l2d-section">
        <div className="l2d-section-title">画布与右键交互</div>
        {[
          ['平移画布', 'Space + 拖动 / 鼠标中键'],
          ['缩放画布', '滚轮（以光标为中心）'],
          ['上下文菜单（已禁用浏览器原生右键）', '画布 / 部件 / 变形器上右键'],
          ['网格编辑（增点 / 删点）', '单击加点 / Delete 删除选中顶点'],
          ['胶水绑定（两点缝合）', 'G 切换到胶水后依次点击两个相邻网格'],
          ['变形路径提交 / 取消', '双击或 Enter 提交 / 右键或 Esc 取消'],
        ].map(([label, keys]) => (
          <div key={label} className="l2d-row" style={{ justifyContent: 'space-between', padding: '4px 2px' }}>
            <span>{label}</span>
            <span className="l2d-keycap">{keys}</span>
          </div>
        ))}
      </div>
    </Modal>
  );
}

function EditableKeycap({
  id,
  combo,
  extraOwner,
}: {
  id: KeyId;
  combo: string;
  extraOwner?: (combo: string) => string | null;
}) {
  const [listening, setListening] = useState(false);
  const changed = !isDefaultBinding(id);

  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setListening(false);
        return;
      }
      const next = comboOf(e);
      if (!next) return;
      const clash = setBinding(id, next, extraOwner);
      if (clash) toast(`快捷键 ${next} 已被「${clash}」占用`, 'error');
      setListening(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listening, id, extraOwner]);

  return (
    <>
      <button
        type="button"
        className={`l2d-keycap${listening ? ' is-listening' : ''}${changed ? ' is-changed' : ''}`}
        onClick={() => setListening((prev) => !prev)}
        title="点击后按下新按键，Esc 取消"
      >
        {listening ? '请按键…' : combo}
      </button>
      {changed && (
        <button
          type="button"
          className="l2d-btn l2d-btn-sm l2d-btn-ghost"
          onClick={() => resetBinding(id)}
        >
          重置
        </button>
      )}
    </>
  );
}

function ExtraKeyRow({ item }: { item: ExtraHotkeyItem }) {
  const [listening, setListening] = useState(false);
  const changed = item.combo !== item.defaultCombo;

  useEffect(() => {
    if (!listening || !item.onChange) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setListening(false);
        return;
      }
      const next = comboOf(e);
      if (!next) return;
      const clash = item.onChange?.(next);
      if (clash) toast(`快捷键 ${next} 已被「${clash}」占用`, 'error');
      setListening(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listening, item]);

  return (
    <div className="l2d-row" style={{ justifyContent: 'space-between', padding: '4px 2px' }}>
      <span>{item.label}</span>
      <div className="l2d-row">
        {item.fixed || !item.onChange ? (
          <span className="l2d-keycap">{item.combo}</span>
        ) : (
          <button
            type="button"
            className={`l2d-keycap${listening ? ' is-listening' : ''}${changed ? ' is-changed' : ''}`}
            onClick={() => setListening((prev) => !prev)}
          >
            {listening ? '请按键…' : item.combo}
          </button>
        )}
        {changed && item.onReset && (
          <button type="button" className="l2d-btn l2d-btn-sm l2d-btn-ghost" onClick={item.onReset}>
            重置
          </button>
        )}
      </div>
    </div>
  );
}

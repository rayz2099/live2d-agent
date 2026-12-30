import { settingsStore, setSettings } from '../store/settings';
import type { EditorTool } from '../store/types';

/** 宿主工作台注入的额外快捷键项（例如 AI 面板切换），用于冲突检测与统一展示。 */
export interface ExtraHotkeyItem {
  id: string;
  label: string;
  combo: string;
  defaultCombo: string;
  aliases?: string[];
  fixed?: boolean;
  onChange?: (combo: string) => string | null;
  onReset?: () => void;
}

export interface ExtraHotkeyGroup {
  title: string;
  items: ExtraHotkeyItem[];
}

export type KeyId =
  | 'toolSelect'
  | 'toolLasso'
  | 'toolBrush'
  | 'toolDeformPath'
  | 'toolMeshEdit'
  | 'toolGlue'
  | 'toolAnnotate'
  | 'level1'
  | 'level2'
  | 'level3'
  | 'toggleIndependentBox'
  | 'selectParentDeformer'
  | 'selectChildrenDeformer'
  | 'highlightChildren'
  | 'deselect'
  | 'copyKeyform'
  | 'pasteKeyform'
  | 'resetKeyform'
  | 'reflectKeyform'
  | 'synthesizeCorners'
  | 'prevKey'
  | 'nextKey'
  | 'focusSelected'
  | 'fitCanvas'
  | 'toggleFocusMode'
  | 'zoomIn'
  | 'zoomOut'
  | 'togglePlay'
  | 'undo'
  | 'redo'
  | 'save'
  | 'shortcuts';

export interface Binding {
  id: KeyId;
  group: '工具' | '编辑层级' | '选择' | '关键帧' | '视图与播放' | '工程';
  label: string;
  combo: string;
  fixed?: boolean;
  aliases?: string[];
  /** 浏览器会劫持的组合键，触发时必须 preventDefault。 */
  preventBrowser?: boolean;
}

/** 1:1 对齐 Live2D Cubism Editor 5.3 默认快捷键，不包含 psd2live/PS 预设。 */
export const BINDINGS: readonly Binding[] = [
  { id: 'toolSelect', group: '工具', label: '箭头 / 选择工具', combo: 'A' },
  { id: 'toolLasso', group: '工具', label: '套索选择', combo: 'L' },
  { id: 'toolBrush', group: '工具', label: '笔刷选择', combo: 'B' },
  { id: 'toolDeformPath', group: '工具', label: '变形路径', combo: 'P' },
  { id: 'toolMeshEdit', group: '工具', label: '切换网格编辑', combo: 'Ctrl+E', preventBrowser: true },
  { id: 'toolGlue', group: '工具', label: '胶水工具', combo: 'G' },
  { id: 'toolAnnotate', group: '工具', label: 'AI 红线标注', combo: 'M' },

  { id: 'level1', group: '编辑层级', label: '编辑层级 1（精细）', combo: '1' },
  { id: 'level2', group: '编辑层级', label: '编辑层级 2（标准）', combo: '2' },
  { id: 'level3', group: '编辑层级', label: '编辑层级 3（粗略）', combo: '3' },
  { id: 'toggleIndependentBox', group: '编辑层级', label: '独立绿色变换框开关', combo: 'X' },

  { id: 'selectParentDeformer', group: '选择', label: '选择父级变形器', combo: 'Ctrl+D', preventBrowser: true },
  { id: 'selectChildrenDeformer', group: '选择', label: '选择子级对象', combo: 'Ctrl+Alt+D', preventBrowser: true },
  { id: 'highlightChildren', group: '选择', label: '高亮子级对象', combo: 'Ctrl+Shift+D', preventBrowser: true },
  { id: 'deselect', group: '选择', label: '取消选择', combo: 'Esc', fixed: true },

  { id: 'copyKeyform', group: '关键帧', label: '复制当前关键形', combo: 'Ctrl+Shift+C', preventBrowser: true },
  { id: 'pasteKeyform', group: '关键帧', label: '粘贴关键形', combo: 'Ctrl+Shift+V', preventBrowser: true },
  { id: 'resetKeyform', group: '关键帧', label: '重置关键形至默认', combo: 'Ctrl+Shift+X', preventBrowser: true },
  { id: 'reflectKeyform', group: '关键帧', label: '反转/镜像关键形', combo: 'Ctrl+Shift+R', preventBrowser: true },
  { id: 'synthesizeCorners', group: '关键帧', label: '自动生成四角关键形', combo: 'Ctrl+Shift+K', preventBrowser: true },
  { id: 'prevKey', group: '关键帧', label: '跳转到上一个关键点', combo: 'Alt+ArrowLeft', preventBrowser: true },
  { id: 'nextKey', group: '关键帧', label: '跳转到下一个关键点', combo: 'Alt+ArrowRight', preventBrowser: true },

  { id: 'focusSelected', group: '视图与播放', label: '聚焦选中对象', combo: 'F' },
  { id: 'fitCanvas', group: '视图与播放', label: '适配整张画布', combo: 'Shift+F', aliases: ['0'] },
  { id: 'toggleFocusMode', group: '视图与播放', label: '专注画布（隐藏/恢复侧栏）', combo: 'Tab', preventBrowser: true },
  { id: 'zoomIn', group: '视图与播放', label: '放大视图', combo: 'Ctrl+=', aliases: ['Ctrl++'], preventBrowser: true },
  { id: 'zoomOut', group: '视图与播放', label: '缩小视图', combo: 'Ctrl+-', preventBrowser: true },
  { id: 'togglePlay', group: '视图与播放', label: '动画播放 / 暂停（动画模式）', combo: 'Space' },

  { id: 'undo', group: '工程', label: '撤销', combo: 'Ctrl+Z', preventBrowser: true },
  { id: 'redo', group: '工程', label: '重做', combo: 'Ctrl+Shift+Z', aliases: ['Ctrl+Y'], preventBrowser: true },
  { id: 'save', group: '工程', label: '保存工程', combo: 'Ctrl+S', preventBrowser: true },
  { id: 'shortcuts', group: '工程', label: '快捷键表', combo: '?' },
];

const BIND_MAP = new Map<KeyId, Binding>(BINDINGS.map((b) => [b.id, b]));

export const TOOL_KEY_ID: Record<EditorTool, KeyId> = {
  select: 'toolSelect',
  lasso: 'toolLasso',
  brushSelect: 'toolBrush',
  deformPath: 'toolDeformPath',
  meshEdit: 'toolMeshEdit',
  glue: 'toolGlue',
  annotate: 'toolAnnotate',
};

const CODE_CHARS: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
};

/**
 * 物理键位解析：在中文输入法或非拉丁布局下，`e.key` 会变成 `Process`/全角字符，
 * 此时回退读取 `e.code` 映射回美式键盘位置，保证 Cubism 快捷键稳定可用。
 */
export function latinKey(e: { key: string; code?: string }): string {
  const needsCode =
    e.key === 'Dead' ||
    e.key === 'Process' ||
    e.key === 'Unidentified' ||
    (e.key.length === 1 && e.key.charCodeAt(0) >= 128);
  if (!needsCode) return e.key;
  const code = e.code ?? '';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return CODE_CHARS[code] ?? e.key;
}

/** 将 KeyboardEvent 归一化为标准组合串（如 `Ctrl+Shift+R`、`Alt+ArrowLeft`）。 */
export function comboOf(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'> & { code?: string },
): string | null {
  const typed = latinKey(e);
  let key: string;
  if (typed === ' ') key = 'Space';
  else if (typed === 'Escape') key = 'Esc';
  else if (typed === 'ArrowLeft' || typed === 'ArrowRight' || typed === 'ArrowUp' || typed === 'ArrowDown') key = typed;
  else if (typed === 'Tab' || /^F\d{1,2}$/.test(typed)) key = typed;
  else if (typed.length === 1) key = typed.toUpperCase();
  else return null;

  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  // 符号键 `?` 自身已携带 Shift 语义，仅对字母/导航/功能键保留 Shift 前缀
  const namedShift = /^[A-Z]$/.test(key) || key === 'Space' || key === 'Tab' || key.length > 1;
  if (e.shiftKey && namedShift) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

/** 读取某个命令当前生效的组合键。 */
export function bindingOf(id: KeyId): string {
  const spec = BIND_MAP.get(id);
  if (!spec) throw new Error(`未知快捷键 ID: ${id}`);
  if (spec.fixed) return spec.combo;
  return settingsStore.get().keyMap[id] ?? spec.combo;
}

export function keyIdOf(combo: string): KeyId | null {
  for (const spec of BINDINGS) {
    if (bindingOf(spec.id) === combo) return spec.id;
    if (spec.aliases?.includes(combo)) return spec.id;
  }
  return null;
}

export function shouldPreventBrowser(id: KeyId): boolean {
  return Boolean(BIND_MAP.get(id)?.preventBrowser);
}

/** 浏览器不可可靠拦截的组合键。 */
const BROWSER_RESERVED = new Set([
  'Ctrl+W',
  'Ctrl+T',
  'Ctrl+N',
  'Ctrl+Shift+N',
  'Ctrl+Shift+T',
  'Ctrl+R',
  'Ctrl+Shift+R',
  'Ctrl+Q',
  'Ctrl+L',
  'Ctrl+Tab',
  'F5',
  'F11',
]);

/** 查找占用某组合键的命令名；优先检查宿主传入的 extraHotkeyOwner。 */
export function findHotkeyOwner(
  combo: string,
  except?: KeyId,
  extraOwner?: (combo: string) => string | null,
): string | null {
  if (BROWSER_RESERVED.has(combo)) return '浏览器';
  const ext = extraOwner?.(combo);
  if (ext) return ext;
  for (const spec of BINDINGS) {
    if (spec.id === except) continue;
    if (bindingOf(spec.id) === combo || spec.aliases?.includes(combo)) return spec.label;
  }
  return null;
}

/** 修改快捷键绑定，返回冲突占用者名称；成功返回 null。 */
export function setBinding(
  id: KeyId,
  combo: string,
  extraOwner?: (combo: string) => string | null,
): string | null {
  const spec = BIND_MAP.get(id);
  if (!spec) return null;
  if (spec.fixed) return spec.label;
  const clash = findHotkeyOwner(combo, id, extraOwner);
  if (clash) return clash;
  const keyMap = { ...settingsStore.get().keyMap };
  if (combo === spec.combo) delete keyMap[id];
  else keyMap[id] = combo;
  setSettings({ keyMap });
  return null;
}

export function resetBinding(id: KeyId): void {
  const keyMap = { ...settingsStore.get().keyMap };
  delete keyMap[id];
  setSettings({ keyMap });
}

export function isDefaultBinding(id: KeyId): boolean {
  const spec = BIND_MAP.get(id);
  if (!spec) return true;
  return bindingOf(id) === spec.combo;
}

/** 判断事件目标是否为可编辑输入框，避免单键热键误吞打字。 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export interface HotkeyRow {
  id?: KeyId;
  label: string;
  keys: string[];
  fixed?: boolean;
}

export interface HotkeyGroup {
  title: string;
  rows: HotkeyRow[];
}

/** 构造 ShortcutsDialog 使用的分组表。 */
export function hotkeyGroups(): HotkeyGroup[] {
  const order: Binding['group'][] = ['工具', '编辑层级', '选择', '关键帧', '视图与播放', '工程'];
  return order.map((title) => ({
    title,
    rows: BINDINGS.filter((b) => b.group === title).map((b) => ({
      id: b.fixed ? undefined : b.id,
      label: b.label,
      keys: [bindingOf(b.id), ...(b.aliases ?? [])],
      fixed: b.fixed,
    })),
  }));
}

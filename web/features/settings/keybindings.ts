import { useSyncExternalStore } from "react";
import { setSettings, settingsStore } from "../../../packages/live2d-editor/src/store/settings";
import type { KeyId } from "../../../packages/live2d-editor/src/editor/hotkeys";

/** 快捷键持久化存储键，版本化以便后续平滑演进。 */
export const KEYBINDINGS_STORAGE_KEY = "sekilive:keybindings:v1";
/** 兼容早期版本已保存的用户快捷键，避免升级后丢配置。 */
const LEGACY_KEYBINDINGS_STORAGE_KEY = "live2d-agent:keybindings:v1";

/** 快捷键作用域：同作用域内禁止重复绑定，跨作用域允许复用同一按键。 */
export type KeybindingScope = "live2d" | "decompose" | "general";

export type KeybindingActionId =
  // Live2D 建模
  | "live2d.toolSelect"
  | "live2d.toolLasso"
  | "live2d.toolBrush"
  | "live2d.toolDeformPath"
  | "live2d.toolMeshEdit"
  | "live2d.toolGlue"
  | "live2d.toolAnnotate"
  | "live2d.focusSelected"
  | "live2d.fitCanvas"
  | "live2d.toggleFocusMode"
  | "live2d.zoomIn"
  | "live2d.zoomOut"
  | "live2d.togglePlay"
  | "live2d.undo"
  | "live2d.redo"
  | "live2d.agentToggle"
  | "live2d.agentCapture"
  | "live2d.agentStage"
  // 拆图与修图
  | "decompose.toolHand"
  | "decompose.toolRect"
  | "decompose.toolPolygon"
  | "decompose.toolWand"
  | "decompose.toolBrush"
  | "decompose.toolEraser"
  | "decompose.toolRestore"
  | "decompose.brushSmaller"
  | "decompose.brushLarger"
  | "decompose.deselect"
  | "decompose.eraseSelection"
  | "decompose.smartInpaint"
  | "decompose.extractSelection"
  | "decompose.fitCanvas"
  | "decompose.toggleAllChrome"
  | "decompose.toggleLayersPanel"
  | "decompose.cycleScreenMode"
  | "decompose.toggleStageMode"
  | "decompose.undo"
  | "decompose.redo"
  // 通用
  | "general.quickSwitch"
  | "general.openSettings"
  | "general.save";

export interface KeybindingDefinition {
  id: KeybindingActionId;
  scope: KeybindingScope;
  label: string;
  defaultBinding: string;
  /** 默认键未改写时附带生效的兼容别名（如 Ctrl+Y 重做、Delete 擦除）。 */
  aliases?: readonly string[];
  /** 对应 Live2D Cubism 内核的 KeyId，改键时自动同步到内核 settingsStore。 */
  cubismKeyId?: KeyId;
}

export type KeybindingOverrides = Partial<Record<KeybindingActionId, string>>;

export interface KeybindingGroupSpec {
  scope: KeybindingScope;
  title: string;
}

export const KEYBINDING_GROUPS: readonly KeybindingGroupSpec[] = [
  { scope: "live2d", title: "Live2D 建模" },
  { scope: "decompose", title: "拆图与修图" },
  { scope: "general", title: "通用" },
];

/**
 * 全局快捷键注册表：
 * 默认键位 100% 沿用 Live2D Cubism 5.3 与 Photoshop 拆图工作区现有习惯，避免破坏肌肉记忆。
 */
export const KEYBINDING_DEFINITIONS: readonly KeybindingDefinition[] = [
  // ── Live2D 建模 ──
  { id: "live2d.toolSelect", scope: "live2d", label: "选择工具", defaultBinding: "A", cubismKeyId: "toolSelect" },
  { id: "live2d.toolLasso", scope: "live2d", label: "套索选择", defaultBinding: "L", cubismKeyId: "toolLasso" },
  { id: "live2d.toolBrush", scope: "live2d", label: "笔刷选择", defaultBinding: "B", cubismKeyId: "toolBrush" },
  { id: "live2d.toolDeformPath", scope: "live2d", label: "变形路径", defaultBinding: "P", cubismKeyId: "toolDeformPath" },
  { id: "live2d.toolMeshEdit", scope: "live2d", label: "网格编辑", defaultBinding: "Mod+E", cubismKeyId: "toolMeshEdit" },
  { id: "live2d.toolGlue", scope: "live2d", label: "胶水工具", defaultBinding: "G", cubismKeyId: "toolGlue" },
  { id: "live2d.toolAnnotate", scope: "live2d", label: "AI 红线标注", defaultBinding: "M", cubismKeyId: "toolAnnotate" },
  { id: "live2d.focusSelected", scope: "live2d", label: "聚焦选中对象", defaultBinding: "F", cubismKeyId: "focusSelected" },
  { id: "live2d.fitCanvas", scope: "live2d", label: "适配画布", defaultBinding: "Shift+F", aliases: ["0"], cubismKeyId: "fitCanvas" },
  { id: "live2d.toggleFocusMode", scope: "live2d", label: "专注画布（隐藏侧栏）", defaultBinding: "Tab", cubismKeyId: "toggleFocusMode" },
  { id: "live2d.zoomIn", scope: "live2d", label: "放大视图", defaultBinding: "Mod+=", aliases: ["Mod++"], cubismKeyId: "zoomIn" },
  { id: "live2d.zoomOut", scope: "live2d", label: "缩小视图", defaultBinding: "Mod+-", cubismKeyId: "zoomOut" },
  { id: "live2d.togglePlay", scope: "live2d", label: "播放 / 暂停动画", defaultBinding: "Space", cubismKeyId: "togglePlay" },
  { id: "live2d.undo", scope: "live2d", label: "撤销", defaultBinding: "Mod+Z", cubismKeyId: "undo" },
  { id: "live2d.redo", scope: "live2d", label: "重做", defaultBinding: "Mod+Shift+Z", aliases: ["Mod+Y"], cubismKeyId: "redo" },
  { id: "live2d.agentToggle", scope: "live2d", label: "唤出 / 收起助手", defaultBinding: "Mod+/", aliases: ["Mod+J"] },
  { id: "live2d.agentCapture", scope: "live2d", label: "截屏与标注发给助手", defaultBinding: "Alt+/" },
  { id: "live2d.agentStage", scope: "live2d", label: "切换图层 / 建模阶段", defaultBinding: "Mod+\\" },

  // ── 拆图与修图 ──
  { id: "decompose.toolHand", scope: "decompose", label: "抓手", defaultBinding: "H" },
  { id: "decompose.toolRect", scope: "decompose", label: "矩形选区", defaultBinding: "M" },
  { id: "decompose.toolPolygon", scope: "decompose", label: "多边形套索", defaultBinding: "L" },
  { id: "decompose.toolWand", scope: "decompose", label: "魔棒", defaultBinding: "W" },
  { id: "decompose.toolBrush", scope: "decompose", label: "画笔选区", defaultBinding: "B" },
  { id: "decompose.toolEraser", scope: "decompose", label: "橡皮擦", defaultBinding: "E" },
  { id: "decompose.toolRestore", scope: "decompose", label: "原画还原刷", defaultBinding: "Y" },
  { id: "decompose.brushSmaller", scope: "decompose", label: "缩小笔刷", defaultBinding: "[" },
  { id: "decompose.brushLarger", scope: "decompose", label: "放大笔刷", defaultBinding: "]" },
  { id: "decompose.deselect", scope: "decompose", label: "取消选区", defaultBinding: "Mod+D" },
  { id: "decompose.eraseSelection", scope: "decompose", label: "擦除选区像素", defaultBinding: "Backspace", aliases: ["Delete"] },
  { id: "decompose.smartInpaint", scope: "decompose", label: "智能补图", defaultBinding: "Shift+Backspace", aliases: ["Shift+F5"] },
  { id: "decompose.extractSelection", scope: "decompose", label: "选区提取为新层", defaultBinding: "Mod+J" },
  { id: "decompose.fitCanvas", scope: "decompose", label: "适应屏幕", defaultBinding: "Mod+0" },
  { id: "decompose.toggleAllChrome", scope: "decompose", label: "隐藏 / 恢复全部工具栏", defaultBinding: "Tab" },
  { id: "decompose.toggleLayersPanel", scope: "decompose", label: "隐藏 / 恢复图层面板", defaultBinding: "Shift+Tab", aliases: ["F7"] },
  { id: "decompose.cycleScreenMode", scope: "decompose", label: "切换屏幕模式", defaultBinding: "F" },
  { id: "decompose.toggleStageMode", scope: "decompose", label: "单层检视 / 合成还原", defaultBinding: "\\" },
  { id: "decompose.undo", scope: "decompose", label: "撤销笔迹 / 修订", defaultBinding: "Mod+Z" },
  { id: "decompose.redo", scope: "decompose", label: "重做修订", defaultBinding: "Mod+Shift+Z", aliases: ["Mod+Y"] },

  // ── 通用 ──
  { id: "general.quickSwitch", scope: "general", label: "快速切换项目", defaultBinding: "Mod+K" },
  { id: "general.openSettings", scope: "general", label: "打开设置", defaultBinding: "Mod+," },
  { id: "general.save", scope: "general", label: "保存工程", defaultBinding: "Mod+S", cubismKeyId: "save" },
];

const DEF_MAP = new Map<KeybindingActionId, KeybindingDefinition>(
  KEYBINDING_DEFINITIONS.map((def) => [def.id, def]),
);

const CODE_TO_KEY: Record<string, string> = {
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Space: "Space",
};

const MODIFIER_KEYS = new Set(["Control", "Meta", "Shift", "Alt", "AltGraph", "CapsLock", "OS"]);

export type KeyboardEventLike = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"> & {
  code?: string;
};

/** 检测当前运行平台是否为 macOS，用于键帽符号展示。 */
export function isMacOsPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(`${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`);
}

/**
 * 将浏览器键盘事件归一化为标准绑定串（如 `Mod+Shift+Z`、`Alt+/`、`A`）。
 * 优先兼容中文输入法与物理键位回退，纯修饰键返回 null。
 */
export function eventToBinding(e: KeyboardEventLike): string | null {
  if (!e || typeof e.key !== "string") return null;
  if (MODIFIER_KEYS.has(e.key)) return null;

  const hasMod = Boolean(e.ctrlKey || e.metaKey);
  const hasAlt = Boolean(e.altKey);
  const hasShift = Boolean(e.shiftKey);
  const code = e.code ?? "";

  let rawKey = e.key;
  const needsCodeFallback =
    rawKey === "Dead" ||
    rawKey === "Process" ||
    rawKey === "Unidentified" ||
    (rawKey.length === 1 && rawKey.charCodeAt(0) >= 128);

  if (needsCodeFallback) {
    if (/^Key[A-Z]$/.test(code)) rawKey = code.slice(3);
    else if (/^Digit[0-9]$/.test(code)) rawKey = code.slice(5);
    else if (CODE_TO_KEY[code]) rawKey = CODE_TO_KEY[code]!;
  } else if ((hasMod || hasAlt) && hasShift && CODE_TO_KEY[code]) {
    // 组合键按住 Shift 时用物理键位避免把 `Mod+Shift+,` 误识别成 `Mod+Shift+<`。
    rawKey = CODE_TO_KEY[code]!;
  }

  let key: string;
  if (rawKey === " " || rawKey === "Spacebar" || rawKey === "Space") key = "Space";
  else if (rawKey === "Escape" || rawKey === "Esc") key = "Escape";
  else if (
    rawKey === "Backspace" ||
    rawKey === "Delete" ||
    rawKey === "Enter" ||
    rawKey === "Tab" ||
    rawKey === "ArrowUp" ||
    rawKey === "ArrowDown" ||
    rawKey === "ArrowLeft" ||
    rawKey === "ArrowRight" ||
    /^F\d{1,2}$/.test(rawKey)
  ) {
    key = rawKey;
  } else if (rawKey.length === 1) {
    key = /^[a-z]$/.test(rawKey) ? rawKey.toUpperCase() : rawKey;
  } else {
    return null;
  }

  const parts: string[] = [];
  if (hasMod) parts.push("Mod");
  // 单独按下需要 Shift 打出的符号（如 `?`）不叠加 Shift 前缀，但字母、功能键或组合键保留 Shift。
  const keepShift = hasShift && (hasMod || hasAlt || /^[A-Z]$/.test(key) || key.length > 1);
  if (keepShift) parts.push("Shift");
  if (hasAlt) parts.push("Alt");
  parts.push(key);
  return parts.join("+");
}

/** 拆分标准绑定串为修饰键与主按键；兼容末尾为 `+` 的组合键（如 `Mod++`），防止 split("+") 吞掉按键本身。 */
function splitBinding(binding: string): { mods: string[]; key: string } {
  if (binding.endsWith("++")) {
    return { mods: binding.slice(0, -2).split("+").filter(Boolean), key: "+" };
  }
  const parts = binding.split("+");
  return { mods: parts.slice(0, -1), key: parts[parts.length - 1] ?? "" };
}

/**
 * 将标准绑定串格式化为平台习惯的键帽文本：
 * macOS 显示 `⌘⇧⌥` 紧凑符号，Windows/Linux 显示 `Ctrl+Shift+Alt`。
 */
export function formatKeybinding(binding: string, isMac = isMacOsPlatform()): string {
  if (!binding) return "";

  const { mods, key } = splitBinding(binding);

  if (isMac) {
    const modText = mods
      .map((m) => (m === "Mod" || m === "Ctrl" ? "⌘" : m === "Shift" ? "⇧" : m === "Alt" ? "⌥" : m))
      .join("");
    const prettyKey =
      key === "Backspace"
        ? "⌫"
        : key === "Delete"
          ? "⌦"
          : key === "Enter"
            ? "↵"
            : key === "Tab"
              ? "⇥"
              : key === "Escape"
                ? "Esc"
                : key === "ArrowUp"
                  ? "↑"
                  : key === "ArrowDown"
                    ? "↓"
                    : key === "ArrowLeft"
                      ? "←"
                      : key === "ArrowRight"
                        ? "→"
                        : key;
    return `${modText}${prettyKey}`;
  }

  const modLabels = mods.map((m) => (m === "Mod" ? "Ctrl" : m));
  const winKey = key === "Escape" ? "Esc" : key;
  return modLabels.length > 0 ? `${modLabels.join("+")}+${winKey}` : winKey;
}

/** 将统一注册表格式（Mod+Shift+Alt）转为 Cubism 内核热键格式（Ctrl+Alt+Shift）。 */
function toCubismCombo(binding: string): string {
  const { mods, key } = splitBinding(binding);
  const ordered: string[] = [];
  if (mods.includes("Mod") || mods.includes("Ctrl")) ordered.push("Ctrl");
  if (mods.includes("Alt")) ordered.push("Alt");
  if (mods.includes("Shift")) ordered.push("Shift");
  ordered.push(key === "Escape" ? "Esc" : key);
  return ordered.join("+");
}

function readStoredOverrides(): KeybindingOverrides {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw =
      localStorage.getItem(KEYBINDINGS_STORAGE_KEY) ??
      localStorage.getItem(LEGACY_KEYBINDINGS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const next: KeybindingOverrides = {};
    for (const def of KEYBINDING_DEFINITIONS) {
      const val = parsed[def.id];
      if (typeof val === "string" && val.length > 0 && val !== def.defaultBinding) {
        next[def.id] = val;
      }
    }
    return next;
  } catch {
    return {};
  }
}

function writeStoredOverrides(overrides: KeybindingOverrides): void {
  if (typeof localStorage === "undefined") return;
  try {
    const keys = Object.keys(overrides);
    if (keys.length === 0) {
      localStorage.removeItem(KEYBINDINGS_STORAGE_KEY);
      localStorage.removeItem(LEGACY_KEYBINDINGS_STORAGE_KEY);
    } else {
      localStorage.setItem(KEYBINDINGS_STORAGE_KEY, JSON.stringify(overrides));
    }
  } catch {
    // 隐私模式或受限存储下保留内存态即可
  }
}

/** 将 Live2D 相关覆盖键实时同步到 packages/live2d-editor 的 settingsStore，改键零刷新生效。 */
function syncCubismKeyMap(overrides: KeybindingOverrides): void {
  const prevMap = settingsStore.get().keyMap;
  const nextMap: Record<string, string> = { ...prevMap };
  let changed = false;
  for (const def of KEYBINDING_DEFINITIONS) {
    if (!def.cubismKeyId) continue;
    const custom = overrides[def.id];
    if (custom) {
      const combo = toCubismCombo(custom);
      if (nextMap[def.cubismKeyId] !== combo) {
        nextMap[def.cubismKeyId] = combo;
        changed = true;
      }
    } else if (Object.hasOwn(nextMap, def.cubismKeyId)) {
      delete nextMap[def.cubismKeyId];
      changed = true;
    }
  }
  if (changed) {
    setSettings({ keyMap: nextMap });
  }
}

interface KeybindingsStoreState {
  overrides: KeybindingOverrides;
  listeners: Set<() => void>;
}

const g = globalThis as typeof globalThis & { __l2dKeybindingsState?: KeybindingsStoreState };
const storeState: KeybindingsStoreState = (g.__l2dKeybindingsState ??= {
  overrides: readStoredOverrides(),
  listeners: new Set(),
});
syncCubismKeyMap(storeState.overrides);

function emit(): void {
  storeState.listeners.forEach((fn) => fn());
}

export function subscribeKeybindings(listener: () => void): () => void {
  storeState.listeners.add(listener);
  return () => {
    storeState.listeners.delete(listener);
  };
}

export function getKeybindingOverrides(): KeybindingOverrides {
  return storeState.overrides;
}

export function useKeybindings(): KeybindingOverrides {
  return useSyncExternalStore(subscribeKeybindings, getKeybindingOverrides, getKeybindingOverrides);
}

/** 读取某动作当前生效的绑定串（优先用户覆盖，否则返回默认值）。 */
export function getKeybinding(
  actionId: KeybindingActionId,
  overrides: KeybindingOverrides = storeState.overrides,
): string {
  const def = DEF_MAP.get(actionId);
  if (!def) throw new Error(`未知快捷键动作: ${actionId}`);
  return overrides[actionId] ?? def.defaultBinding;
}

export function isKeybindingCustomized(
  actionId: KeybindingActionId,
  overrides: KeybindingOverrides = storeState.overrides,
): boolean {
  const def = DEF_MAP.get(actionId);
  if (!def) return false;
  const cur = overrides[actionId];
  return Boolean(cur && cur !== def.defaultBinding);
}

/** 检查同作用域内是否存在与目标绑定冲突的动作。 */
export function findKeybindingConflicts(
  actionId: KeybindingActionId,
  binding: string,
  overrides: KeybindingOverrides = storeState.overrides,
): KeybindingDefinition[] {
  const target = DEF_MAP.get(actionId);
  if (!target || !binding) return [];
  const conflicts: KeybindingDefinition[] = [];
  for (const def of KEYBINDING_DEFINITIONS) {
    if (def.id === actionId || def.scope !== target.scope) continue;
    const active = overrides[def.id] ?? def.defaultBinding;
    if (active === binding) {
      conflicts.push(def);
    }
  }
  return conflicts;
}

/** 判断键盘事件是否命中指定动作（含未改写时的默认别名）。 */
export function matchesKeybinding(
  event: KeyboardEventLike,
  actionId: KeybindingActionId,
  overrides: KeybindingOverrides = storeState.overrides,
): boolean {
  const def = DEF_MAP.get(actionId);
  if (!def) return false;
  const pressed = eventToBinding(event);
  if (!pressed) return false;
  const active = overrides[actionId] ?? def.defaultBinding;
  if (pressed === active) return true;
  if (!overrides[actionId] && def.aliases?.includes(pressed)) {
    // 若同作用域已有其他动作显式绑定到该别名，则不再按旧别名兜底。
    return findKeybindingConflicts(actionId, pressed, overrides).length === 0;
  }
  return false;
}

/** 修改单个动作快捷键；若同作用域冲突则拒绝写入并返回冲突列表。 */
export function setKeybinding(
  actionId: KeybindingActionId,
  binding: string,
): { ok: true } | { ok: false; conflicts: KeybindingDefinition[] } {
  const def = DEF_MAP.get(actionId);
  if (!def || !binding) return { ok: false, conflicts: [] };
  const conflicts = findKeybindingConflicts(actionId, binding, storeState.overrides);
  if (conflicts.length > 0) return { ok: false, conflicts };

  const next: KeybindingOverrides = { ...storeState.overrides };
  if (binding === def.defaultBinding) delete next[actionId];
  else next[actionId] = binding;

  storeState.overrides = next;
  writeStoredOverrides(next);
  syncCubismKeyMap(next);
  emit();
  return { ok: true };
}

export function resetKeybinding(actionId: KeybindingActionId): void {
  if (!Object.hasOwn(storeState.overrides, actionId)) return;
  const next: KeybindingOverrides = { ...storeState.overrides };
  delete next[actionId];
  storeState.overrides = next;
  writeStoredOverrides(next);
  syncCubismKeyMap(next);
  emit();
}

export function resetAllKeybindings(): void {
  if (Object.keys(storeState.overrides).length === 0) {
    writeStoredOverrides({});
    syncCubismKeyMap({});
    return;
  }
  storeState.overrides = {};
  writeStoredOverrides({});
  syncCubismKeyMap({});
  emit();
}

/** 从 localStorage 重新同步快捷键覆盖表（主要用于测试或外部存储变更后刷新）。 */
export function reloadKeybindingsFromStorage(): void {
  storeState.overrides = readStoredOverrides();
  syncCubismKeyMap(storeState.overrides);
  emit();
}

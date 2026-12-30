import { createStore, useStore } from './store';

/** 编辑器本地持久化设置，当前承载 Cubism 5.3 快捷键覆盖表。 */
export interface EditorSettings {
  keyMap: Record<string, string>;
}

const STORAGE_KEY = 'live2d-editor:settings:v1';

const DEFAULT_SETTINGS: EditorSettings = {
  keyMap: {},
};

function loadInitialSettings(): EditorSettings {
  if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_SETTINGS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<EditorSettings>;
    const keyMap = parsed.keyMap && typeof parsed.keyMap === 'object' ? { ...parsed.keyMap } : {};
    return { keyMap };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export const settingsStore = createStore<EditorSettings>(loadInitialSettings());

/** 更新设置并写入 localStorage（若处于浏览器环境）。 */
export function setSettings(partial: Partial<EditorSettings>): void {
  settingsStore.patch(partial);
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settingsStore.get()));
  } catch {
    // 浏览器隐私模式配额受限时保留内存状态即可
  }
}

/** 还原全部快捷键为 Cubism 5.3 默认值。 */
export function resetAllKeyBindings(): void {
  setSettings({ keyMap: {} });
}

export function useSettings<S>(selector: (state: EditorSettings) => S): S {
  return useStore(settingsStore, selector);
}

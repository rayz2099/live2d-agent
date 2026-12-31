import { useSyncExternalStore } from "react";
import { findHotkeyOwner, type HotkeyGroup } from "../../../packages/bone2d/src/editor/hotkeys";
import type { ExtraHotkeyGroup } from "../../../packages/bone2d/src/editor/Settings";
import { tr } from "../../../packages/bone2d/src/i18n";

export type AgentHotkeyId = "agentToggle" | "agentCapture" | "agentStage";
export type AgentHotkeyMap = Record<AgentHotkeyId, string>;

interface AgentHotkeySpec {
  id: AgentHotkeyId;
  label: string;
  defaultCombo: string;
  aliases?: readonly string[];
}

export const AGENT_HOTKEY_SPECS: readonly AgentHotkeySpec[] = [
  { id: "agentToggle", label: "唤出 / 收起助手", defaultCombo: "Ctrl+/", aliases: ["Ctrl+J"] },
  { id: "agentCapture", label: "视口截屏发给助手", defaultCombo: "Alt+/" },
  { id: "agentStage", label: "切换图层 / 骨骼阶段", defaultCombo: "Ctrl+\\" },
];

export const AGENT_FIXED_HOTKEYS: readonly { id: string; label: string; combo: string; aliases?: string[] }[] = [
  { id: "agentDrawerEsc", label: "中止或收起助手抽屉", combo: "Esc" },
  { id: "agentGlobalAbort", label: "全局紧急中止任务", combo: "Shift+Esc" },
];

export const DEFAULT_AGENT_HOTKEYS: AgentHotkeyMap = {
  agentToggle: "Ctrl+/",
  agentCapture: "Alt+/",
  agentStage: "Ctrl+\\",
};

const STORAGE_KEY = "spine-editor.agent-hotkeys";
const COMBO_RE = /^(Ctrl\+)?(Alt\+)?(Shift\+)?(F\d{1,2}|Tab|Space|[^\s+])$/;

function isValidCombo(v: unknown): v is string {
  return typeof v === "string" && COMBO_RE.test(v);
}

function readStoredAgentHotkeys(): AgentHotkeyMap {
  const next: AgentHotkeyMap = { ...DEFAULT_AGENT_HOTKEYS };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return next;
    const parsed = JSON.parse(raw) as Partial<Record<AgentHotkeyId, unknown>>;
    if (!parsed || typeof parsed !== "object") return next;
    for (const spec of AGENT_HOTKEY_SPECS) {
      const candidate = parsed[spec.id];
      if (isValidCombo(candidate)) {
        next[spec.id] = candidate;
      }
    }
  } catch {
    /* 忽略受限存储或损坏数据 */
  }
  return next;
}

function persistAgentHotkeys(map: AgentHotkeyMap): void {
  try {
    const diff: Partial<AgentHotkeyMap> = {};
    for (const spec of AGENT_HOTKEY_SPECS) {
      if (map[spec.id] !== spec.defaultCombo) {
        diff[spec.id] = map[spec.id];
      }
    }
    if (Object.keys(diff).length === 0) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(diff));
    }
  } catch {
    /* 忽略受限存储 */
  }
}

interface AgentHotkeyStoreState {
  snapshot: AgentHotkeyMap;
  listeners: Set<() => void>;
}

const globalState = globalThis as typeof globalThis & { __spineAgentHotkeysState?: AgentHotkeyStoreState };
const storeState: AgentHotkeyStoreState = (globalState.__spineAgentHotkeysState ??= {
  snapshot: readStoredAgentHotkeys(),
  listeners: new Set(),
});

function emit(): void {
  storeState.listeners.forEach(fn => fn());
}

function subscribe(listener: () => void): () => void {
  storeState.listeners.add(listener);
  return () => {
    storeState.listeners.delete(listener);
  };
}

export function getAgentHotkeys(): AgentHotkeyMap {
  return storeState.snapshot;
}

export function useAgentHotkeys(): AgentHotkeyMap {
  return useSyncExternalStore(subscribe, getAgentHotkeys, getAgentHotkeys);
}

/** 校验某个组合键是否已被「智能助手」热键（含别名）占用，供自身防重及骨骼编辑器防冲突调用。 */
export function findAgentHotkeyOwner(combo: string, except?: AgentHotkeyId): string | null {
  const cur = storeState.snapshot;
  for (const spec of AGENT_HOTKEY_SPECS) {
    if (spec.id === except) continue;
    if (cur[spec.id] === combo || spec.aliases?.includes(combo)) {
      return `智能助手：${spec.label}`;
    }
  }
  for (const fixed of AGENT_FIXED_HOTKEYS) {
    if (fixed.combo === combo || fixed.aliases?.includes(combo)) {
      return `智能助手：${fixed.label}`;
    }
  }
  return null;
}

export function setAgentHotkey(id: AgentHotkeyId, combo: string): string | null {
  if (!isValidCombo(combo)) return "无效按键";
  const agentClash = findAgentHotkeyOwner(combo, id);
  if (agentClash) return agentClash;
  const editorClash = findHotkeyOwner(combo);
  if (editorClash) return tr(editorClash);
  if (storeState.snapshot[id] === combo) return null;
  storeState.snapshot = { ...storeState.snapshot, [id]: combo };
  persistAgentHotkeys(storeState.snapshot);
  emit();
  return null;
}

export function resetAgentHotkey(id: AgentHotkeyId): void {
  const def = DEFAULT_AGENT_HOTKEYS[id];
  if (storeState.snapshot[id] === def) return;
  storeState.snapshot = { ...storeState.snapshot, [id]: def };
  persistAgentHotkeys(storeState.snapshot);
  emit();
}

export function resetAllAgentHotkeys(): void {
  storeState.snapshot = { ...DEFAULT_AGENT_HOTKEYS };
  persistAgentHotkeys(storeState.snapshot);
  emit();
}

export function matchAgentHotkey(combo: string, map: AgentHotkeyMap = storeState.snapshot): AgentHotkeyId | null {
  for (const spec of AGENT_HOTKEY_SPECS) {
    if (map[spec.id] === combo) return spec.id;
  }
  for (const spec of AGENT_HOTKEY_SPECS) {
    if (spec.aliases?.includes(combo)) return spec.id;
  }
  return null;
}

export function isGlobalEditableSafeCombo(combo: string): boolean {
  return combo.includes("Ctrl+") || combo.includes("Alt+") || /^F\d{1,2}$/.test(combo);
}

export function buildAgentHelpGroups(map: AgentHotkeyMap = storeState.snapshot): HotkeyGroup[] {
  return [
    {
      title: "智能助手",
      rows: [
        ...AGENT_HOTKEY_SPECS.map(spec => {
          const primary = map[spec.id];
          const keys = [primary, ...(spec.aliases ?? []).filter(a => a !== primary)];
          return { label: spec.label, keys };
        }),
        ...AGENT_FIXED_HOTKEYS.map(fixed => ({
          label: fixed.label,
          keys: [fixed.combo, ...(fixed.aliases ?? [])],
        })),
      ],
    },
  ];
}

export function buildAgentSettingsGroups(map: AgentHotkeyMap = storeState.snapshot): ExtraHotkeyGroup[] {
  return [
    {
      title: "智能助手",
      items: [
        ...AGENT_HOTKEY_SPECS.map(spec => {
          const combo = map[spec.id];
          const aliases = spec.aliases?.filter(a => a !== combo);
          return {
            id: spec.id,
            label: spec.label,
            combo,
            defaultCombo: spec.defaultCombo,
            aliases: aliases && aliases.length > 0 ? aliases : undefined,
            onChange: (nextCombo: string) => setAgentHotkey(spec.id, nextCombo),
            onReset: () => resetAgentHotkey(spec.id),
          };
        }),
        ...AGENT_FIXED_HOTKEYS.map(fixed => ({
          id: fixed.id,
          label: fixed.label,
          combo: fixed.combo,
          defaultCombo: fixed.combo,
          aliases: fixed.aliases,
          fixed: true,
        })),
      ],
    },
  ];
}

export function isMacPlatform(): boolean {
  // 桌面端优先采信原生注入的 desktopPlatform，防止 Windows 渲染进程受 UA 干扰误显 ⌘。
  const dp = typeof document !== "undefined" ? document.documentElement?.dataset?.desktopPlatform : undefined;
  if (dp) return dp === "darwin";
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(`${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`);
}

export function formatShortcut(combo: string, mac = isMacPlatform()): string {
  if (!mac) return combo;
  const parts = combo.split("+");
  const key = parts[parts.length - 1] ?? "";
  const mods = parts.slice(0, -1).map(m => (m === "Ctrl" ? "⌘" : m === "Alt" ? "⌥" : m === "Shift" ? "⇧" : m));
  const prettyKey = key === "Space" ? "␣" : key === "Backslash" ? "\\" : key;
  return `${mods.join("")}${prettyKey}`;
}

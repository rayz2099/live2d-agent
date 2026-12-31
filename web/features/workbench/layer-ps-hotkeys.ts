/**
 * Photoshop 风格图层工作区的快捷键单一真源与工具栏显隐状态模型。
 * 供 LayerToolRail、LayerStageChrome 与 LayerPsWorkspace 共享，避免键位与帮助文案漂移。
 */
import type { ComponentType } from "react";
import { Brush, Eraser, Hand, Lasso, RotateCcw, SquareDashed, Wand2 } from "lucide-react";
import {
  matchesKeybinding,
  type KeybindingActionId,
  type KeyboardEventLike,
} from "../settings/keybindings";
import type { DecomposeLayerItem, DecomposePsdOp } from "./decompose-api";
import type { DecomposeMaskTool, FlatDecomposeLayer } from "./decompose-controller";

/** 图层工作区交互模式：默认 readonly 仅本地预览显隐，切至 edit 后才写入修订并同步建模。 */
export type LayerWorkspaceMode = "readonly" | "edit";

export interface PsToolSpec {
  id: DecomposeMaskTool;
  actionId: KeybindingActionId;
  key: string;
  label: string;
  hint: string;
  icon: ComponentType<{ size?: number }>;
}

/** 与 Adobe Photoshop 对齐的单键工具表（原画还原刷对齐历史记录画笔 Y）。 */
export const PS_TOOL_SPECS: readonly PsToolSpec[] = [
  { id: "none", actionId: "decompose.toolHand", key: "H", label: "抓手", hint: "拖拽平移画布 / 滚轮缩放（也可按住 Space 临时平移）", icon: Hand },
  { id: "rect", actionId: "decompose.toolRect", key: "M", label: "矩形选区", hint: "拖拽框选区域", icon: SquareDashed },
  { id: "polygon", actionId: "decompose.toolPolygon", key: "L", label: "多边形套索", hint: "点击加点，点击起点 / 双击 / Enter 闭合", icon: Lasso },
  { id: "wand", actionId: "decompose.toolWand", key: "W", label: "魔棒", hint: "点击按相近色擦除区域", icon: Wand2 },
  { id: "brush", actionId: "decompose.toolBrush", key: "B", label: "画笔选区", hint: "涂抹标记待补图 / 提取区域", icon: Brush },
  { id: "eraser", actionId: "decompose.toolEraser", key: "E", label: "橡皮擦", hint: "松手立即擦除所涂像素", icon: Eraser },
  { id: "restore", actionId: "decompose.toolRestore", key: "Y", label: "原画还原刷", hint: "松手从 original.png 刷回像素（PS 历史画笔）", icon: RotateCcw },
];

/** 按全局快捷键注册表匹配当前按键对应的拆图修图工具，用户改键后即时生效。 */
export function matchPsToolEvent(e: KeyboardEventLike): DecomposeMaskTool | null {
  for (const spec of PS_TOOL_SPECS) {
    if (matchesKeybinding(e, spec.actionId)) return spec.id;
  }
  return null;
}

/** 拆图工作区动作按键匹配入口，统一委托给全局 keybindings 注册表。 */
export function matchesDecomposeKeybinding(e: KeyboardEventLike, actionId: KeybindingActionId): boolean {
  return matchesKeybinding(e, actionId);
}

export const PS_BRUSH_STEPS = [4, 8, 12, 18, 24, 36, 48, 64, 96] as const;

export function stepBrushRadius(current: number, dir: -1 | 1): number {
  if (dir > 0) {
    for (const s of PS_BRUSH_STEPS) {
      if (s > current) return s;
    }
    return PS_BRUSH_STEPS[PS_BRUSH_STEPS.length - 1]!;
  }
  for (let i = PS_BRUSH_STEPS.length - 1; i >= 0; i -= 1) {
    if (PS_BRUSH_STEPS[i]! < current) return PS_BRUSH_STEPS[i]!;
  }
  return PS_BRUSH_STEPS[0];
}

export interface PsShortcutRow {
  label: string;
  keys: readonly string[];
}

export interface PsShortcutGroup {
  title: string;
  rows: readonly PsShortcutRow[];
}

export const PS_SHORTCUT_GROUPS: readonly PsShortcutGroup[] = [
  {
    title: "工具切换",
    rows: [
      { label: "抓手（按住临时抓手）", keys: ["H", "Space"] },
      { label: "矩形选区", keys: ["M"] },
      { label: "多边形套索", keys: ["L"] },
      { label: "魔棒擦除", keys: ["W"] },
      { label: "画笔选区", keys: ["B"] },
      { label: "橡皮擦", keys: ["E"] },
      { label: "原画还原刷（历史画笔）", keys: ["Y"] },
    ],
  },
  {
    title: "笔刷与选区",
    rows: [
      { label: "缩小 / 放大笔刷", keys: ["[", "]"] },
      { label: "闭合多边形套索", keys: ["Enter"] },
      { label: "取消选区", keys: ["Ctrl+D", "Esc"] },
      { label: "擦除选区像素", keys: ["Backspace"] },
      { label: "智能补图（内容识别填充）", keys: ["Shift+Backspace", "Shift+F5"] },
      { label: "选区提取为新层", keys: ["Ctrl+J"] },
    ],
  },
  {
    title: "面板与视图",
    rows: [
      { label: "隐藏 / 恢复全部工具栏", keys: ["Tab"] },
      { label: "隐藏 / 恢复右侧图层面板", keys: ["Shift+Tab", "F7"] },
      { label: "切换屏幕模式", keys: ["F"] },
      { label: "适应屏幕", keys: ["Ctrl+0"] },
      { label: "放大 / 缩小", keys: ["Ctrl++", "Ctrl+-"] },
      { label: "快捷键速查", keys: ["?"] },
    ],
  },
  {
    title: "历史与图层",
    rows: [
      { label: "撤销笔迹 / 修订", keys: ["Ctrl+Z"] },
      { label: "重做修订", keys: ["Ctrl+Shift+Z"] },
      { label: "隐藏 / 显示当前图层", keys: ["Ctrl+,"] },
      { label: "只看当前层 / 取消独显（Alt+点眼睛）", keys: ["Alt+,"] },
      { label: "显示全部图层", keys: ["Ctrl+Shift+,"] },
      { label: "瞬切单层检视 / 合成还原", keys: ["\\"] },
      { label: "切换上一 / 下一图层", keys: ["Alt+]", "Alt+["] },
      { label: "上移 / 下移当前层 Z 序", keys: ["Ctrl+]", "Ctrl+["] },
    ],
  },
];

export interface LayerChromeState {
  showTools: boolean;
  showLayers: boolean;
  showTopBar: boolean;
  showStatusBar: boolean;
  layersWidth: number;
}

export const LAYER_CHROME_STORAGE_KEY = "sekilive.layer-ps-chrome.v1";
const LEGACY_LAYER_CHROME_STORAGE_KEY = "live2d-agent.layer-ps-chrome.v1";
// 默认宽度 260px / 最小 232px，确保修订下拉框、状态胶囊与「不透明」滑块在 1024x680 下也不贴边紧绷。
export const LAYERS_WIDTH_MIN = 232;
export const LAYERS_WIDTH_MAX = 360;

export const DEFAULT_LAYER_CHROME: LayerChromeState = {
  showTools: true,
  showLayers: true,
  showTopBar: true,
  showStatusBar: true,
  layersWidth: 260,
};

export function clampLayersWidth(w: number): number {
  if (!Number.isFinite(w)) return DEFAULT_LAYER_CHROME.layersWidth;
  return Math.max(LAYERS_WIDTH_MIN, Math.min(LAYERS_WIDTH_MAX, Math.round(w)));
}

export function readLayerChrome(): LayerChromeState {
  try {
    const raw =
      localStorage.getItem(LAYER_CHROME_STORAGE_KEY) ??
      localStorage.getItem(LEGACY_LAYER_CHROME_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_LAYER_CHROME };
    const parsed = JSON.parse(raw) as Partial<LayerChromeState>;
    return {
      showTools: typeof parsed.showTools === "boolean" ? parsed.showTools : DEFAULT_LAYER_CHROME.showTools,
      showLayers: typeof parsed.showLayers === "boolean" ? parsed.showLayers : DEFAULT_LAYER_CHROME.showLayers,
      showTopBar: typeof parsed.showTopBar === "boolean" ? parsed.showTopBar : DEFAULT_LAYER_CHROME.showTopBar,
      showStatusBar: typeof parsed.showStatusBar === "boolean" ? parsed.showStatusBar : DEFAULT_LAYER_CHROME.showStatusBar,
      layersWidth: clampLayersWidth(typeof parsed.layersWidth === "number" ? parsed.layersWidth : DEFAULT_LAYER_CHROME.layersWidth),
    };
  } catch {
    return { ...DEFAULT_LAYER_CHROME };
  }
}

export function writeLayerChrome(state: LayerChromeState): void {
  try {
    localStorage.setItem(LAYER_CHROME_STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* 忽略受限存储 */
  }
}

export function isAnyChromeVisible(c: LayerChromeState): boolean {
  return c.showTools || c.showLayers || c.showTopBar || c.showStatusBar;
}

/** PS Tab 行为：若任意面板可见则记录快照并全部隐藏，否则恢复快照。 */
export function toggleAllChrome(
  cur: LayerChromeState,
  snapshotRef: { current: LayerChromeState },
): LayerChromeState {
  if (isAnyChromeVisible(cur)) {
    snapshotRef.current = { ...cur };
    return { ...cur, showTools: false, showLayers: false, showTopBar: false, showStatusBar: false };
  }
  const snap = snapshotRef.current;
  if (isAnyChromeVisible(snap)) {
    return { ...cur, showTools: snap.showTools, showLayers: snap.showLayers, showTopBar: snap.showTopBar, showStatusBar: snap.showStatusBar };
  }
  return { ...cur, showTools: true, showLayers: true, showTopBar: true, showStatusBar: true };
}

/** PS Shift+Tab / F7：仅切换右侧图层面板。 */
export function toggleRightChrome(cur: LayerChromeState): LayerChromeState {
  return { ...cur, showLayers: !cur.showLayers };
}

/** PS F：在标准模式 / 仅画布+工具栏 / 全屏纯净画布三态间循环。 */
export function cycleScreenMode(cur: LayerChromeState): LayerChromeState {
  if (cur.showTopBar || cur.showLayers || cur.showStatusBar) {
    return { ...cur, showTools: true, showTopBar: false, showLayers: false, showStatusBar: false };
  }
  if (cur.showTools) {
    return { ...cur, showTools: false, showTopBar: false, showLayers: false, showStatusBar: false };
  }
  return { ...cur, showTools: true, showTopBar: true, showLayers: true, showStatusBar: true };
}

/** 判断节点是否属于可输入控件（含 contenteditable 后代），防止全局快捷键误拦截打字与方向键。 */
export function isEditableElement(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (typeof el.tagName === "string") {
    const tag = el.tagName.toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable) return true;
  }
  if (typeof el.closest === "function") {
    if (el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')) {
      return true;
    }
  }
  return false;
}

/** 判断按键事件目标或当前焦点是否处于可编辑控件、模态框或 AI 对话抽屉内。 */
export function isEditableOrChatTarget(target: EventTarget | null): boolean {
  const activeEl = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
  if (isEditableElement(target) || isEditableElement(activeEl)) return true;

  const el = target as HTMLElement | null;
  if (typeof el?.closest === "function" && el.closest('[data-l2d-chat-dock="true"], [data-spine-chat-dock="true"]')) {
    return true;
  }
  if (typeof activeEl?.closest === "function" && activeEl.closest('[data-l2d-chat-dock="true"], [data-spine-chat-dock="true"]')) {
    return true;
  }
  if (typeof document !== "undefined") {
    // 菜单展开时让出全局 capture 键位，避免截断右键菜单自身的 Escape/Enter/方向键处理。
    if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="menu"]')) return true;
  }
  return false;
}

function isMacOs(): boolean {
  // 桌面端优先采信原生注入的 desktopPlatform，防止 Windows 渲染进程受 UA 干扰误显 ⌘。
  const dp = typeof document !== "undefined" ? document.documentElement?.dataset?.desktopPlatform : undefined;
  if (dp) return dp === "darwin";
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(`${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`);
}

export interface SoloLayerPlan {
  ops: DecomposePsdOp[];
  summary: string;
  nextSnapshot: Record<number, boolean> | null;
  soloed: boolean;
}

/**
 * 计算「只查看这一层 / 取消独显」的批量显隐操作：
 * 首次独显保存所有节点显隐快照，再次触发（或切换独显目标后再取消）按快照还原，
 * 无快照时直接显示全部隐藏图层。
 */
export function computeSoloLayerOps(
  layers: FlatDecomposeLayer[],
  targetLyid: number,
  snapshot: Record<number, boolean> | null,
): SoloLayerPlan {
  const byId = new Map<number, FlatDecomposeLayer>();
  for (const entry of layers) byId.set(entry.item.lyid, entry);

  const target = byId.get(targetLyid);
  if (!target) return { ops: [], summary: "", nextSnapshot: snapshot, soloed: false };

  const ancestorIds: number[] = [];
  let curParent = target.parentLyid;
  while (curParent !== null) {
    const parentEntry = byId.get(curParent);
    if (!parentEntry) break;
    ancestorIds.push(parentEntry.item.lyid);
    curParent = parentEntry.parentLyid;
  }

  const leaves = layers.filter((f) => f.item.kind === "layer");
  const otherVisibleLeaves = leaves.filter((f) => f.item.lyid !== targetLyid && !f.item.hidden);

  if (otherVisibleLeaves.length > 0 || target.item.hidden) {
    const nextSnapshot: Record<number, boolean> = snapshot ? { ...snapshot } : {};
    if (!snapshot) {
      for (const entry of layers) nextSnapshot[entry.item.lyid] = Boolean(entry.item.hidden);
    }
    const ops: DecomposePsdOp[] = [];
    for (const gid of ancestorIds) {
      if (byId.get(gid)?.item.hidden) {
        ops.push({ op: "set_layer_props", lyid: gid, hidden: false });
      }
    }
    if (target.item.hidden) {
      ops.push({ op: "set_layer_props", lyid: targetLyid, hidden: false });
    }
    for (const other of otherVisibleLeaves) {
      ops.push({ op: "set_layer_props", lyid: other.item.lyid, hidden: true });
    }
    return {
      ops,
      summary: `仅查看 #${targetLyid} ${target.item.name}`,
      nextSnapshot,
      soloed: true,
    };
  }

  const ops: DecomposePsdOp[] = [];
  if (snapshot) {
    for (const entry of layers) {
      const prevHidden = snapshot[entry.item.lyid];
      if (typeof prevHidden === "boolean" && prevHidden !== Boolean(entry.item.hidden)) {
        ops.push({ op: "set_layer_props", lyid: entry.item.lyid, hidden: prevHidden });
      }
    }
  }
  if (ops.length === 0) {
    for (const entry of layers) {
      if (entry.item.hidden) {
        ops.push({ op: "set_layer_props", lyid: entry.item.lyid, hidden: false });
      }
    }
  }
  return { ops, summary: "恢复图层显示", nextSnapshot: null, soloed: false };
}

/** 计算显示全部隐藏图层/分组的批量显隐操作。 */
export function computeShowAllLayerOps(layers: FlatDecomposeLayer[]): DecomposePsdOp[] {
  const ops: DecomposePsdOp[] = [];
  for (const entry of layers) {
    if (entry.item.hidden) {
      ops.push({ op: "set_layer_props", lyid: entry.item.lyid, hidden: false });
    }
  }
  return ops;
}

/**
 * 将只读模式下的本地显隐预览覆盖层叠加到图层树上，
 * 未变化的分支复用原引用以减少渲染抖动，且不产生任何后端修订。
 */
export function applyLocalHiddenOverrides(
  layers: DecomposeLayerItem[],
  overrides: Record<number, boolean> | null,
): DecomposeLayerItem[] {
  if (!overrides) return layers;
  let treeChanged = false;
  const next = layers.map((node) => {
    const nextHidden = typeof overrides[node.lyid] === "boolean" ? overrides[node.lyid]! : node.hidden;
    const nextChildren = node.children ? applyLocalHiddenOverrides(node.children, overrides) : node.children;
    if (nextHidden === node.hidden && nextChildren === node.children) {
      return node;
    }
    treeChanged = true;
    return {
      ...node,
      hidden: nextHidden,
      ...(nextChildren !== undefined ? { children: nextChildren } : {}),
    };
  });
  return treeChanged ? next : layers;
}

/**
 * 将一组 set_layer_props 显隐操作合并进只读预览映射表，
 * 用于在前端本地完成独显（Solo）、显隐切换与全部显示预览。
 */
export function applyHiddenOpsToMap(
  prev: Record<number, boolean> | null,
  ops: DecomposePsdOp[],
): Record<number, boolean> {
  const next: Record<number, boolean> = prev ? { ...prev } : {};
  for (const op of ops) {
    if (op.op === "set_layer_props" && typeof op.hidden === "boolean") {
      next[op.lyid] = op.hidden;
    }
  }
  return next;
}

export function formatPsKey(combo: string, mac = isMacOs()): string {
  if (!mac) {
    return combo === "Backspace" ? "Del/BS" : combo;
  }
  let mods: string[] = [];
  let last = "";
  // 单独处理以 "+" 结尾的加号快捷键（如 "Ctrl++"），避免 split("+") 吞掉末尾按键。
  if (combo.endsWith("++")) {
    mods = combo.slice(0, -2).split("+").filter(Boolean);
    last = "+";
  } else {
    const parts = combo.split("+");
    last = parts[parts.length - 1] ?? "";
    mods = parts.slice(0, -1);
  }
  const modText = mods
    .map((m) => (m === "Ctrl" ? "⌘" : m === "Shift" ? "⇧" : m === "Alt" ? "⌥" : m))
    .join("");
  const key =
    last === "Backspace"
      ? "⌫"
      : last === "Enter"
        ? "↵"
        : last === "Space"
          ? "Space"
          : last;
  return `${modText}${key}`;
}

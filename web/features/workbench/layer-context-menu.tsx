/**
 * 图层工作区共享右键菜单与剪贴板反馈模块：
 * 保持引擎无关（不依赖 packages/live2d-editor），供 Live2D 与 Spine 的图层视图共用。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

const MENU_MARGIN = 8;
const NOTICE_DURATION_MS = 2200;

/**
 * 计算右键菜单的安全定位：靠近视口右边缘或底部时优先向左/向上翻折，
 * 再钳制在安全边距内，避免被窗口边框裁切。
 */
export function computeContextMenuPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  vw: number,
  vh: number,
  margin = MENU_MARGIN,
): { left: number; top: number } {
  const safeVw = Math.max(vw, width + margin * 2);
  const safeVh = Math.max(vh, height + margin * 2);
  const rawLeft = x + width + margin > safeVw ? x - width : x;
  const rawTop = y + height + margin > safeVh ? y - height : y;
  const left = Math.max(margin, Math.min(safeVw - width - margin, rawLeft));
  const top = Math.max(margin, Math.min(safeVh - height - margin, rawTop));
  return { left: Math.round(left), top: Math.round(top) };
}

export type LayerContextMenuItem =
  | {
      id: string;
      kind: "separator";
    }
  | {
      id: string;
      kind?: "action";
      label: string;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      disabledReason?: string;
      icon?: ReactNode;
      onSelect: () => void;
    };

export interface LayerContextMenuState {
  x: number;
  y: number;
  items: LayerContextMenuItem[];
}

export interface LayerCopyNotice {
  kind: "ok" | "error";
  text: string;
}

/** 仅输入框、可编辑区域或显式标注 data-allow-native-contextmenu 的节点保留浏览器原生右键（兼容 Text 节点与 Shadow DOM）。 */
export function shouldAllowNativeContextMenu(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  let node: Node | null = target as Node;
  while (node) {
    if (node.nodeType === 1) {
      const el = node as Element;
      const tag = el.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
      if (el.getAttribute("data-allow-native-contextmenu") === "true") return true;
      if (el.hasAttribute("contenteditable")) {
        const val = (el.getAttribute("contenteditable") ?? "").trim().toLowerCase();
        if (val !== "false") return true;
      }
    }
    const parent: Node | null = node.parentNode;
    if (parent) {
      node = parent;
      continue;
    }
    // 跨 ShadowRoot 边界继续向上检查宿主节点，避免嵌套组件内输入框被误屏蔽。
    const host: Element | undefined = (node as ShadowRoot).host;
    node = host ? host : null;
  }
  return false;
}

/** 显式写入系统剪贴板；环境不支持或权限失败时直接抛错，避免静默吞错误导画师。 */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    throw new Error("剪贴板不可用");
  }
  await navigator.clipboard.writeText(text);
}

/** 管理图层名复制提示胶囊的生命周期，独立于隐藏态的 Live2dEditorHost toast 栈。 */
export function useLayerCopyNotice() {
  const [notice, setNotice] = useState<LayerCopyNotice | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const copyLayerName = useCallback(async (name: string) => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    try {
      await copyTextToClipboard(name);
      setNotice({ kind: "ok", text: `已复制图层名「${name}」` });
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : String(err);
      setNotice({ kind: "error", text: `复制图层名失败：${msg}` });
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setNotice(null);
    }, NOTICE_DURATION_MS);
  }, []);

  return { notice, copyLayerName };
}

/** 底部居中悬浮复制状态胶囊，脱离文档流避免触发画布或图层列表重排。 */
export function LayerCopyNoticePill({ notice }: { notice: LayerCopyNotice | null }) {
  if (!notice) return null;
  const node = (
    <div
      data-testid="ps-layer-copy-notice"
      role={notice.kind === "error" ? "alert" : "status"}
      className={`pointer-events-none fixed bottom-8 left-1/2 z-[1240] box-border max-w-[min(420px,calc(100vw-32px))] -translate-x-1/2 truncate rounded-xl border px-3 py-1.5 font-sans text-[11px] font-medium shadow-lg backdrop-blur ${
        notice.kind === "error"
          ? "border-danger/40 bg-danger-soft text-danger"
          : "border-border-strong bg-background/95 text-foreground"
      }`}
    >
      {notice.text}
    </div>
  );
  return typeof document !== "undefined" && document.body ? createPortal(node, document.body) : node;
}

/**
 * 图层右键菜单浮层：经 portal 挂载至 body，自动钳制在视口边界内，
 * 支持方向键/Enter/Esc 导航及点击外部、失焦、缩放、滚动自动关闭。
 */
export function LayerContextMenuOverlay({
  state,
  onClose,
}: {
  state: LayerContextMenuState | null;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });
  const [activeIdx, setActiveIdx] = useState<number>(-1);

  useEffect(() => {
    const isOpen = Boolean(state);
    if (isOpen && !wasOpenRef.current) {
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      openerRef.current = activeEl instanceof HTMLElement ? activeEl : null;
    } else if (!isOpen && wasOpenRef.current) {
      openerRef.current = null;
    }
    wasOpenRef.current = isOpen;
    setActiveIdx(-1);
  }, [state]);

  useEffect(() => {
    if (!state) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onCloseEvent = () => onClose();
    const onKeyDown = (e: KeyboardEvent) => {
      const enabledIndices = state.items
        .map((item, idx) => (item.kind !== "separator" && !item.disabled ? idx : -1))
        .filter((idx) => idx >= 0);
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const opener = openerRef.current;
        openerRef.current = null;
        onClose();
        // 按 Esc 取消时恢复打开前的焦点，保证键盘操作流不中断。
        if (opener && opener.isConnected && !(opener as HTMLButtonElement).disabled) {
          opener.focus({ preventScroll: true });
        }
      } else if (e.key === "ArrowDown" && enabledIndices.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((prev) => {
          const cur = enabledIndices.indexOf(prev);
          return enabledIndices[(cur + 1) % enabledIndices.length]!;
        });
      } else if (e.key === "ArrowUp" && enabledIndices.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((prev) => {
          const cur = enabledIndices.indexOf(prev);
          return enabledIndices[(cur - 1 + enabledIndices.length) % enabledIndices.length]!;
        });
      } else if (e.key === "Enter") {
        const picked = activeIdx >= 0 ? state.items[activeIdx] : undefined;
        if (picked && picked.kind !== "separator" && !picked.disabled) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
          picked.onSelect();
        }
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onCloseEvent);
    window.addEventListener("scroll", onCloseEvent, true);
    window.addEventListener("blur", onCloseEvent);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onCloseEvent);
      window.removeEventListener("scroll", onCloseEvent, true);
      window.removeEventListener("blur", onCloseEvent);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [state, activeIdx, onClose]);

  useLayoutEffect(() => {
    if (!state || !menuRef.current) return;
    const el = menuRef.current;
    const rect = el.getBoundingClientRect();
    const width = rect.width || el.offsetWidth || 196;
    const height = rect.height || el.offsetHeight || 160;
    const docW = typeof document !== "undefined" ? document.documentElement?.clientWidth || 0 : 0;
    const docH = typeof document !== "undefined" ? document.documentElement?.clientHeight || 0 : 0;
    const vw = docW > 0 && window.innerWidth > 0 ? Math.min(window.innerWidth, docW) : (window.innerWidth || docW || 1280);
    const vh = docH > 0 && window.innerHeight > 0 ? Math.min(window.innerHeight, docH) : (window.innerHeight || docH || 720);
    setPos(computeContextMenuPosition(state.x, state.y, width, height, vw, vh, MENU_MARGIN));
  }, [state]);

  if (!state) return null;

  // portal 挂载在 document.body（#root 外），须显式重置 border/background/font，避免无 preflight 时退回浏览器默认粗边框按钮。
  const menuStyle = {
    left: pos.left,
    top: pos.top,
    WebkitAppRegion: "no-drag",
  } as CSSProperties;

  const node = (
    <div
      ref={menuRef}
      role="menu"
      data-testid="ps-layer-context-menu"
      data-no-drag="true"
      style={menuStyle}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-[1250] box-border min-w-[184px] max-w-[260px] rounded-xl border border-border bg-background/95 p-1 font-sans text-xs text-foreground shadow-[0_12px_32px_rgba(15,23,42,0.14),0_2px_8px_rgba(15,23,42,0.06)] backdrop-blur-md select-none"
    >
      {state.items.map((item, idx) => {
        if (item.kind === "separator") {
          return <div key={item.id} role="separator" className="mx-1.5 my-1 h-px border-0 bg-border" />;
        }
        const active = idx === activeIdx && !item.disabled;
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            data-menu-item-id={item.id}
            disabled={item.disabled}
            title={item.disabled ? item.disabledReason : undefined}
            onMouseEnter={() => !item.disabled && setActiveIdx(idx)}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
            className={`box-border flex w-full cursor-pointer appearance-none items-center gap-2 rounded-lg border-0 px-2.5 py-1.5 text-left font-sans text-[12px] leading-snug outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
              item.danger
                ? active
                  ? "bg-danger-soft text-danger"
                  : "bg-transparent text-danger hover:bg-danger-soft"
                : active
                  ? "bg-slate-100 text-slate-900"
                  : "bg-transparent text-foreground hover:bg-slate-100 hover:text-slate-900"
            }`}
          >
            <span className="inline-flex size-3.5 shrink-0 items-center justify-center opacity-80">
              {item.icon ?? null}
            </span>
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.shortcut && (
              <kbd className="ml-auto shrink-0 border-0 bg-transparent font-mono text-[10px] text-muted">{item.shortcut}</kbd>
            )}
          </button>
        );
      })}
    </div>
  );

  return typeof document !== "undefined" && document.body ? createPortal(node, document.body) : node;
}

/**
 * 自定义上下文菜单渲染覆盖层：经 portal 挂载至 body，支持键盘导航、视口边界钳制与点击外部收起。
 */

import { Check } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { closeContextMenu, useContextMenu, type ContextMenuItem } from '../contextMenu';

const MARGIN = 8;

export function ContextMenuOverlay() {
  const state = useContextMenu();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });
  const [activeIdx, setActiveIdx] = useState<number>(-1);

  useEffect(() => {
    const isOpen = Boolean(state);
    if (isOpen && !wasOpenRef.current) {
      const ae = typeof document !== 'undefined' ? document.activeElement : null;
      openerRef.current = ae instanceof HTMLElement ? ae : null;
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
      closeContextMenu();
    };
    const onClose = () => closeContextMenu();
    const onKeyDown = (e: KeyboardEvent) => {
      const enabledIndices = state.items
        .map((item, idx) => (item.kind !== 'separator' && !item.disabled ? idx : -1))
        .filter((idx) => idx >= 0);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        const opener = openerRef.current;
        openerRef.current = null;
        closeContextMenu();
        // 按 Esc 取消时恢复打开前触发元素焦点，保持键盘流连续。
        if (opener && opener.isConnected && !(opener as HTMLButtonElement).disabled) {
          opener.focus({ preventScroll: true });
        }
      } else if (e.key === 'ArrowDown' && enabledIndices.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((prev) => {
          const cur = enabledIndices.indexOf(prev);
          return enabledIndices[(cur + 1) % enabledIndices.length]!;
        });
      } else if (e.key === 'ArrowUp' && enabledIndices.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((prev) => {
          const cur = enabledIndices.indexOf(prev);
          return enabledIndices[(cur - 1 + enabledIndices.length) % enabledIndices.length]!;
        });
      } else if (e.key === 'Enter') {
        const picked = activeIdx >= 0 ? state.items[activeIdx] : undefined;
        if (picked && picked.kind !== 'separator' && !picked.disabled) {
          e.preventDefault();
          e.stopPropagation();
          closeContextMenu();
          picked.onSelect();
        }
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', onClose, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [state, activeIdx]);

  useLayoutEffect(() => {
    if (!state || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const left = Math.max(MARGIN, Math.min(vw - rect.width - MARGIN, state.ctx.clientX));
    const top = Math.max(MARGIN, Math.min(vh - rect.height - MARGIN, state.ctx.clientY));
    setPos({ left: Math.round(left), top: Math.round(top) });
  }, [state]);

  if (!state) return null;

  const node = (
    <div
      ref={menuRef}
      role="menu"
      data-testid="l2d-context-menu"
      className="l2d-context-menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {state.items.map((item: ContextMenuItem, idx) => {
        if (item.kind === 'separator') {
          return <div key={item.id} role="separator" className="l2d-context-menu-sep" />;
        }
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            title={item.disabled ? item.disabledReason : undefined}
            className={`l2d-context-menu-item${item.danger ? ' is-danger' : ''}${idx === activeIdx ? ' is-active' : ''}`}
            onMouseEnter={() => !item.disabled && setActiveIdx(idx)}
            onClick={() => {
              if (item.disabled) return;
              closeContextMenu();
              item.onSelect();
            }}
          >
            <span className="l2d-context-menu-check">{item.checked ? <Check size={12} /> : null}</span>
            <span className="l2d-context-menu-label">{item.label}</span>
            {item.shortcut && <kbd className="l2d-context-menu-kbd">{item.shortcut}</kbd>}
          </button>
        );
      })}
    </div>
  );

  return typeof document !== 'undefined' && document.body ? createPortal(node, document.body) : node;
}

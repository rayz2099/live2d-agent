/**
 * 编辑器富帮助 Tooltip 组件：悬停/聚焦即显示名称、键帽快捷键、简短用法与开关状态。
 * 使用共享暖启动计时器（首次 180ms，连续切换 0ms），并禁用原生 title 避免双层气泡冲突。
 */

import {
  cloneElement,
  type CSSProperties,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

const OPEN_DELAY_MS = 180;
const WARM_WINDOW_MS = 350;
const EDGE_MARGIN = 8;
const GAP = 8;

let lastClosedAt = 0;

/** 把组合键串拆分为适合键帽渲染的短标签数组。 */
export function formatShortcutKeys(combo: string): string[] {
  if (!combo) return [];
  return combo
    .split('+')
    .map((part) => {
      if (part === 'ArrowLeft') return '←';
      if (part === 'ArrowRight') return '→';
      if (part === 'ArrowUp') return '↑';
      if (part === 'ArrowDown') return '↓';
      return part;
    })
    .filter(Boolean);
}

export interface EditorTooltipProps {
  title: string;
  shortcut?: string | string[];
  description?: string;
  status?: string;
  placement?: 'bottom' | 'top';
  children: ReactElement<Record<string, unknown>>;
}

export function EditorTooltip({
  title,
  shortcut,
  description,
  status,
  placement = 'bottom',
  children,
}: EditorTooltipProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });
  const anchorRef = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const shortcuts = Array.isArray(shortcut) ? shortcut.filter(Boolean) : shortcut ? [shortcut] : [];

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hideNow = useCallback(() => {
    clearTimer();
    setOpen((prev) => {
      if (prev) lastClosedAt = Date.now();
      return false;
    });
  }, [clearTimer]);

  const scheduleShow = useCallback(
    (el: HTMLElement) => {
      anchorRef.current = el;
      clearTimer();
      const delay = Date.now() - lastClosedAt <= WARM_WINDOW_MS ? 0 : OPEN_DELAY_MS;
      if (delay === 0) {
        setOpen(true);
        return;
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setOpen(true);
      }, delay);
    },
    [clearTimer],
  );

  useEffect(() => () => clearTimer(), [clearTimer]);

  useEffect(() => {
    if (!open) return;
    const close = () => hideNow();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hideNow();
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, hideNow]);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !tipRef.current) return;
    const rect = anchorRef.current.getBoundingClientRect();
    const tipRect = tipRef.current.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(EDGE_MARGIN, Math.min(vw - tipRect.width - EDGE_MARGIN, left));
    let top = placement === 'top' ? rect.top - tipRect.height - GAP : rect.bottom + GAP;
    if (top + tipRect.height > vh - EDGE_MARGIN) top = Math.max(EDGE_MARGIN, rect.top - tipRect.height - GAP);
    if (top < EDGE_MARGIN) top = Math.min(vh - tipRect.height - EDGE_MARGIN, rect.bottom + GAP);
    setCoords({ left: Math.round(left), top: Math.round(top) });
  }, [open, placement, title, description, status]);

  const childProps = children.props;
  const origEnter = childProps.onPointerEnter as ((e: PointerEvent<HTMLElement>) => void) | undefined;
  const origLeave = childProps.onPointerLeave as ((e: PointerEvent<HTMLElement>) => void) | undefined;
  const origMouseEnter = childProps.onMouseEnter as ((e: MouseEvent<HTMLElement>) => void) | undefined;
  const origMouseLeave = childProps.onMouseLeave as ((e: MouseEvent<HTMLElement>) => void) | undefined;
  const origFocus = childProps.onFocus as ((e: FocusEvent<HTMLElement>) => void) | undefined;
  const origBlur = childProps.onBlur as ((e: FocusEvent<HTMLElement>) => void) | undefined;
  const origClick = childProps.onClick as ((e: MouseEvent<HTMLElement>) => void) | undefined;
  const ariaLabel =
    (childProps['aria-label'] as string | undefined) ??
    (shortcuts.length > 0 ? `${title} (${shortcuts.join(' / ')})` : title);

  const isDisabled = Boolean(childProps.disabled);
  const trigger = isDisabled ? (
    // 浏览器不会向 disabled 按钮派发悬停与聚焦事件，改由外层非禁用容器承载 Tooltip 交互。
    <span
      className="l2d-tooltip-anchor"
      tabIndex={0}
      onPointerEnter={(e) => scheduleShow(e.currentTarget)}
      onPointerLeave={hideNow}
      onMouseEnter={(e) => scheduleShow(e.currentTarget)}
      onMouseLeave={hideNow}
      onFocus={(e) => scheduleShow(e.currentTarget)}
      onBlur={hideNow}
      onClick={hideNow}
    >
      {cloneElement(children, {
        title: undefined,
        'aria-label': ariaLabel,
        style: { ...(childProps.style as CSSProperties | undefined), pointerEvents: 'none' },
      })}
    </span>
  ) : (
    cloneElement(children, {
      title: undefined,
      'aria-label': ariaLabel,
      onPointerEnter: (e: PointerEvent<HTMLElement>) => {
        origEnter?.(e);
        scheduleShow(e.currentTarget);
      },
      onPointerLeave: (e: PointerEvent<HTMLElement>) => {
        origLeave?.(e);
        hideNow();
      },
      onMouseEnter: (e: MouseEvent<HTMLElement>) => {
        origMouseEnter?.(e);
        scheduleShow(e.currentTarget);
      },
      onMouseLeave: (e: MouseEvent<HTMLElement>) => {
        origMouseLeave?.(e);
        hideNow();
      },
      onFocus: (e: FocusEvent<HTMLElement>) => {
        origFocus?.(e);
        scheduleShow(e.currentTarget);
      },
      onBlur: (e: FocusEvent<HTMLElement>) => {
        origBlur?.(e);
        hideNow();
      },
      onClick: (e: MouseEvent<HTMLElement>) => {
        hideNow();
        origClick?.(e);
      },
    })
  );

  const bubble = open ? (
    <div
      ref={tipRef}
      role="tooltip"
      data-testid="l2d-rich-tooltip"
      className="l2d-tooltip"
      style={{ left: coords.left, top: coords.top }}
    >
      <div className="l2d-tooltip-head">
        <span className="l2d-tooltip-title">{title}</span>
        {shortcuts.length > 0 && (
          <span className="l2d-tooltip-keys">
            {shortcuts.map((combo, idx) => (
              <span key={`${combo}:${idx}`} className="l2d-tooltip-combo">
                {idx > 0 && <span className="l2d-tooltip-sep">/</span>}
                {formatShortcutKeys(combo).map((k, ki) => (
                  <kbd key={`${k}:${ki}`} className="l2d-tooltip-kbd">
                    {k}
                  </kbd>
                ))}
              </span>
            ))}
          </span>
        )}
      </div>
      {description && <div className="l2d-tooltip-desc">{description}</div>}
      {status && <div className="l2d-tooltip-status">{status}</div>}
    </div>
  ) : null;

  return (
    <>
      {trigger}
      {bubble && typeof document !== 'undefined' && document.body ? createPortal(bubble, document.body) : bubble}
    </>
  );
}

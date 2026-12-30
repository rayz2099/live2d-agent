import { type ReactNode, useEffect } from 'react';
import type { Rgb } from '../../core/model';

/** 线性 RGB [0,1] 与 HTML #rrggbb 字符串互转。 */
export function rgbToHex(rgb: Rgb): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
  const hex = (v: number) => clamp(v).toString(16).padStart(2, '0');
  return `#${hex(rgb.red)}${hex(rgb.green)}${hex(rgb.blue)}`;
}

export function hexToRgb(hex: string): Rgb {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return { red: 1, green: 1, blue: 1 };
  const red = parseInt(clean.slice(0, 2), 16) / 255;
  const green = parseInt(clean.slice(2, 4), 16) / 255;
  const blue = parseInt(clean.slice(4, 6), 16) / 255;
  return {
    red: Number.isFinite(red) ? red : 1,
    green: Number.isFinite(green) ? green : 1,
    blue: Number.isFinite(blue) ? blue : 1,
  };
}

/** 面板内的表单行容器，统一标签宽度与报错展示。 */
export function FieldRow({
  label,
  error,
  children,
}: {
  label: string;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="l2d-field">
      <span className="l2d-field-label" title={label}>
        {label}
      </span>
      <div className="l2d-row" style={{ minWidth: 0 }}>
        {children}
      </div>
      {error && <div className="l2d-field-error">{error}</div>}
    </div>
  );
}

/** 面板分区标题。 */
export function Section({
  title,
  right,
  children,
}: {
  title: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="l2d-section">
      <div className="l2d-section-title">
        <span>{title}</span>
        {right}
      </div>
      {children}
    </div>
  );
}

/** 线性 RGB 颜色选择器（含数值简显与重置）。 */
export function ColorField({
  value,
  disabled,
  onChange,
  onReset,
}: {
  value: Rgb;
  disabled?: boolean;
  onChange: (next: Rgb) => void;
  onReset?: () => void;
}) {
  const hex = rgbToHex(value);
  return (
    <>
      <input
        type="color"
        value={hex}
        disabled={disabled}
        onChange={(e) => onChange(hexToRgb(e.target.value))}
        style={{
          width: 28,
          height: 22,
          padding: 0,
          border: '1px solid var(--l2d-border)',
          borderRadius: 3,
          background: 'transparent',
          cursor: disabled ? 'not-allowed' : 'pointer',
        }}
      />
      <span className="l2d-mono l2d-muted" style={{ fontSize: 10, flex: 1 }}>
        {hex.toUpperCase()}
      </span>
      {onReset && !disabled && (
        <button type="button" className="l2d-btn l2d-btn-sm l2d-btn-ghost" onClick={onReset}>
          重置
        </button>
      )}
    </>
  );
}

/** 模态对话框基础骨架，支持点击遮罩或按 Escape 关闭（冒泡阶段监听，不抢占子控件的捕获监听）。 */
export function Modal({
  title,
  width,
  onClose,
  footer,
  children,
}: {
  title: string;
  width?: number;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="l2d-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="l2d-modal" style={width ? { width: `min(${width}px, 96vw)` } : undefined}>
        <div className="l2d-modal-head">
          <span>{title}</span>
          <button type="button" className="l2d-btn l2d-btn-sm l2d-btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>
        <div className="l2d-modal-body">{children}</div>
        {footer && <div className="l2d-modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

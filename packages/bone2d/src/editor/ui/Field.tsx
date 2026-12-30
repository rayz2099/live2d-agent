import { Diamond } from 'lucide-react';
import type { ReactNode } from 'react';
import { useUi } from '@/store/ui';
import { FieldLabelContext } from './controls';

export type KeyFlagState = 'none' | 'keyed' | 'modified';

/** The diamond that keys a property at the playhead; 3-state LoongBones flag (none / keyed=red / modified=yellow). */
export function KeyButton(props: {
  on: boolean;
  modified?: boolean;
  state?: KeyFlagState;
  onClick: () => void;
  title: string;
  disabled?: boolean;
}) {
  const flagState: KeyFlagState = props.state ?? (props.modified ? 'modified' : props.on ? 'keyed' : 'none');
  const cls =
    flagState === 'keyed'
      ? 'key-btn on lb-flag-keyed'
      : flagState === 'modified'
        ? 'key-btn lb-flag-modified'
        : 'key-btn lb-flag-none';
  const filled = flagState !== 'none';
  return (
    <button
      type="button"
      className={cls}
      aria-pressed={flagState === 'keyed'}
      data-key-state={flagState}
      aria-label={props.title}
      data-tip={props.title}
      data-tip-place="left"
      onClick={props.onClick}
      disabled={props.disabled}
    >
      <Diamond size={11} fill={filled ? 'currentColor' : 'none'} strokeWidth={2.2} />
    </button>
  );
}

/**
 * One row of an inspector: a label, the controls, and (in Animate mode) a column for the key button.
 * The controls share the width equally (two number fields for X and Y, one select across the whole row); put several controls of
 * different widths into one `.hstack` child instead. `stack` puts the controls under the label, each across the whole row.
 */
export function Field(props: { label: string; title?: string; children: ReactNode; keyButton?: ReactNode; stack?: boolean }) {
  const animate = useUi((s) => s.mode === 'animate');
  return (
    <div className={`frow${animate ? ' keys' : ''}${props.stack ? ' stacked' : ''}`}>
      <span
        className="frow-label"
        data-tip={props.title ?? props.label}
        data-tip-clipped={props.title ? undefined : ''}
        data-tip-place="top"
      >
        {props.label}
      </span>
      <div className="frow-body">
        <FieldLabelContext.Provider value={props.label}>{props.children}</FieldLabelContext.Provider>
      </div>
      {animate && <span className="frow-key">{props.keyButton}</span>}
    </div>
  );
}

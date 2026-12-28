import type { ReactNode } from 'react';
import { cn } from './cn';
import { CheckIcon } from './icons';

/** The class string of a filter chip (a rounded toggle with a count); also the look of a chip-shaped menu trigger. */
export function filterChipClass(on: boolean): string {
  return cn(
    'inline-flex h-[22px] shrink-0 items-center gap-[4px] rounded-full border px-[8px] text-[12px] outline-none focus-ring transition-colors',
    on ? 'border-accent bg-accent/15 text-fg-strong' : 'border-control-edge text-dim hover:text-fg',
  );
}

/** A pressed-state filter chip with a count; the chosen state carries a check, not only a colour. */
export function FilterChip({
  label,
  count,
  on,
  onToggle,
}: {
  label: ReactNode;
  count: number;
  on: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <button type="button" aria-pressed={on} onClick={onToggle} className={filterChipClass(on)}>
      {on ? <CheckIcon size={12} aria-hidden /> : null}
      {label}{' '}
      <span className="font-semibold tabular-nums">{count.toLocaleString('en-US')}</span>
    </button>
  );
}

import type { HTMLAttributes } from 'react';
import { cn } from './cn';

type Tone = 'neutral' | 'accent' | 'added' | 'removed' | 'warn';

/**
 * Opacity of a toned badge's fill; styles.contrast.test.ts checks the word on it. The accent
 * tone writes its word in the foreground colour: accent text on an accent wash is under 4.5:1.
 */
export const BADGE_WASH_PERCENT = 12;

/** Literal class strings (Tailwind scans them); the wash percent matches {@link BADGE_WASH_PERCENT}. */
export const BADGE_TONE_CLASSES: Record<Tone, string> = {
  neutral: 'bg-panel-2 text-dim border-edge-strong',
  accent: 'bg-accent/12 text-fg border-accent/45',
  added: 'bg-added/12 text-added border-added/45',
  removed: 'bg-removed/12 text-removed border-removed/45',
  warn: 'bg-warn/12 text-warn border-warn/45',
};

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: Tone;
}

export function Badge({ tone = 'neutral', className, ...rest }: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex h-[16px] items-center rounded-sm border px-[4px] text-[10px] font-medium leading-none',
        BADGE_TONE_CLASSES[tone],
        className,
      )}
      {...rest}
    />
  );
}

const DOT_TONE: Record<Tone, string> = {
  neutral: 'bg-dim',
  accent: 'bg-accent',
  added: 'bg-added',
  removed: 'bg-removed',
  warn: 'bg-warn',
};

export interface StatusDotProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: Tone;
  pulse?: boolean;
}

/** Small connection/state indicator dot. */
export function StatusDot({ tone = 'neutral', pulse = false, className, ...rest }: StatusDotProps) {
  return (
    <span
      className={cn('inline-block h-2 w-2 rounded-full', DOT_TONE[tone], pulse && 'animate-pulse', className)}
      {...rest}
    />
  );
}

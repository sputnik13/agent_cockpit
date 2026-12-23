/**
 * The plan usage limits in the composer's control bar: what is left of each window the user's harness config
 * names (`five-hour-limit`, `weekly-limit`) and when it resets. One button: the bar shows as much as the pane's
 * width allows (quota left and reset when wide, quota left when medium, a glyph when narrow) and the button
 * always opens the full details, so nothing depends on a hover tooltip. A window running low is told by a word
 * and a glyph, not by colour alone; the colours follow the config's `colors`.
 */
import { useId, useState } from 'react';
import type { LimitPart, LimitTone } from '@shared/agent/limitItems';
import { cn } from '../ui';
import { AlertIcon, GaugeIcon } from '../ui/icons';

const pad = (n: number): string => String(n).padStart(2, '0');

/** Local time of a reset: the clock for the 5-hour window, the date and clock for the weekly one. */
export function formatReset(epochSeconds: number, weekly: boolean): string {
  const d = new Date(epochSeconds * 1000);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return weekly ? `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${clock}` : clock;
}

const TONE: Record<LimitTone, string> = { normal: '', warn: 'text-warn', danger: 'text-removed' };
const TONE_WORD: Record<LimitTone, string | null> = { normal: null, warn: 'running low', danger: 'almost used up' };
const RANK: Record<LimitTone, number> = { normal: 0, warn: 1, danger: 2 };

const resetOf = (p: LimitPart): string | null => (p.resetsAt === undefined ? null : formatReset(p.resetsAt, p.item === 'weekly-limit'));

/** One window in words, for the accessible name, the tooltip and the details. */
export function describeLimit(p: LimitPart): string {
  const reset = resetOf(p);
  const word = TONE_WORD[p.tone];
  return `${p.label}: ${p.left}% left${reset ? `, resets ${reset}` : ''}${word ? ` (${word})` : ''}`;
}

export function UsageLimits({ parts, colors }: { parts: LimitPart[]; colors: boolean }): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  if (parts.length === 0) return null;
  const worst = parts.reduce<LimitTone>((t, p) => (RANK[p.tone] > RANK[t] ? p.tone : t), 'normal');
  const tone = (t: LimitTone): string => (colors ? TONE[t] : '');
  const summary = parts.map(describeLimit).join('; ');
  return (
    <span
      className="relative inline-flex shrink-0 items-center"
      data-agent-limits
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        type="button"
        aria-label={`Usage limits: ${summary}`}
        aria-expanded={open}
        aria-controls={open ? detailsId : undefined}
        title={parts.map(describeLimit).join('\n')}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap rounded border border-transparent px-1 py-0.5 text-[length:calc(var(--mono-size)*0.85)] tabular-nums text-dim outline-none hover:border-edge hover:bg-elev hover:text-fg focus-ring focus-visible:text-fg"
      >
        {worst === 'normal' ? (
          <GaugeIcon size={11} />
        ) : (
          <AlertIcon size={11} className={tone(worst)} data-agent-limits-alert={worst} />
        )}
        {parts.map((p, i) => {
          const reset = resetOf(p);
          return (
            <span
              key={p.item}
              aria-hidden
              data-agent-limit={p.item}
              data-tone={p.tone}
              className={cn('@max-[48em]:hidden', i > 0 && 'border-l border-edge-strong pl-1.5', tone(p.tone))}
            >
              {p.short} {p.left}% left
              {reset ? (
                <span className="@max-[88em]:hidden" data-agent-limit-reset>
                  {' '}· resets {reset}
                </span>
              ) : null}
            </span>
          );
        })}
      </button>
      {open ? (
        <div
          id={detailsId}
          role="group"
          aria-label="Usage limits"
          tabIndex={-1}
          data-agent-limits-details
          className="absolute bottom-full right-0 z-10 mb-1.5 w-max max-w-[min(22rem,80cqw)] rounded-lg border border-edge-strong bg-panel p-2 text-[length:calc(var(--mono-size)*0.85)] tabular-nums text-fg elevation-menu outline-none"
        >
          {parts.map((p) => (
            <div key={p.item} className={cn('flex items-center gap-1.5 py-0.5', tone(p.tone))} data-agent-limit-detail={p.item}>
              {p.tone === 'normal' ? <GaugeIcon size={11} /> : <AlertIcon size={11} />}
              <span>{describeLimit(p)}</span>
            </div>
          ))}
        </div>
      ) : null}
    </span>
  );
}

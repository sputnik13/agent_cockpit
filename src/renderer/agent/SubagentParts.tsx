/**
 * The small parts that speak for a session's subagents outside their area: a state mark, the one
 * marker line a run leaves in the transcript, and the header's count button. Each state is a glyph
 * and a word, never colour alone. Titles and types come from the harness and are plain text.
 * See docs/design/ui-subagents-area.md.
 */
import { forwardRef } from 'react';
import {
  countSubagentStates,
  subagentCountsText,
  SUBAGENT_STATE_WORDS,
  type Subagent,
  type SubagentState,
} from '@shared/agent/subagents';
import { cn } from '../ui';
import { AgentsIcon, BanIcon, CheckIcon, ChevronIcon, CrossIcon, PauseIcon, SpinGlyph } from '../ui/icons';

/** The tab strip's needs-you badge. */
export function NeedsYouBadge(): JSX.Element {
  return (
    <span
      aria-hidden
      data-attention="needs-you"
      className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-warn text-[10px] font-bold leading-none text-bg"
    >
      !
    </span>
  );
}

const TONE: Record<SubagentState, string> = {
  'needs-you': 'text-warn',
  running: '',
  completed: '',
  failed: 'text-removed',
  declined: 'text-warn',
  interrupted: 'text-dim',
};

export function SubagentStateGlyph({ state }: { state: SubagentState }): JSX.Element {
  switch (state) {
    case 'needs-you':
      return <NeedsYouBadge />;
    case 'running':
      return <SpinGlyph className="motion-reduce:animate-none" />;
    case 'completed':
      return <CheckIcon size={13} className="text-added" />;
    case 'failed':
      return <CrossIcon size={13} className="text-removed" />;
    case 'declined':
      return <BanIcon size={13} className="text-warn" />;
    case 'interrupted':
      return <PauseIcon size={13} className="text-dim" />;
  }
}

/** A state as its glyph and its word; `count` puts a number before the word. */
export function SubagentStateMark({ state, count }: { state: SubagentState; count?: number }): JSX.Element {
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1', TONE[state])} data-subagent-state={state}>
      <SubagentStateGlyph state={state} />
      <span>
        {count === undefined ? '' : `${count} `}
        {SUBAGENT_STATE_WORDS[state]}
      </span>
    </span>
  );
}

/** Opens the area on these subagents; `opener` is where focus returns when the area closes. */
export type OpenSubagents = (ids: string[], opener: HTMLElement) => void;

/**
 * The line a run of steps leaves in the transcript for the subagents it started: one button that
 * opens the area (one subagent: its detail; several: the list). It never expands in place.
 */
export function SubagentMarker({
  subagents,
  shown,
  onOpen,
}: {
  subagents: Subagent[];
  /** The subagent the area shows now, if any. */
  shown: string | null;
  onOpen: OpenSubagents;
}): JSX.Element {
  const one = subagents.length === 1 ? subagents[0]! : null;
  const current = subagents.some((s) => s.id === shown);
  return (
    <button
      type="button"
      aria-current={current ? 'true' : undefined}
      onClick={(e) => onOpen(subagents.map((s) => s.id), e.currentTarget)}
      data-agent-subagents-marker={subagents.map((s) => s.id).join(' ')}
      className={cn(
        'flex w-full min-w-0 items-center gap-2 rounded-r border-l-2 border-edge-strong py-1 pl-2.5 pr-1.5 text-left text-[length:calc(var(--mono-size)*0.92)] text-dim outline-none',
        'hover:bg-elev/60 hover:text-fg focus-visible:bg-elev/60 focus-ring-inset',
        current && 'border-accent bg-elev/60 text-fg',
      )}
    >
      <AgentsIcon />
      <span className="min-w-0 flex-1 truncate">
        {one ? 'Subagent' : `${subagents.length} subagents`}
        {' · '}
        <span className={cn(one && 'text-fg')}>{subagents.map((s) => s.title).join(', ')}</span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {one ? (
          <SubagentStateMark state={one.state} />
        ) : (
          countSubagentStates(subagents).map((c) => <SubagentStateMark key={c.state} state={c.state} count={c.count} />)
        )}
      </span>
      <ChevronIcon size={12} />
    </button>
  );
}

export interface SubagentsButtonProps {
  list: readonly Subagent[];
  open: boolean;
  /** The area's DOM id. */
  controls: string;
  /** Failed subagents the reader has not had on screen. */
  unseenFailed: number;
  /** Shortcut hint for the tooltip and `aria-keyshortcuts`. */
  shortcut: { label: string; aria: string };
  onToggle: () => void;
}

/**
 * The header's disclosure button for the area: how many subagents are active (all of them when none
 * is), the most urgent state as a mark, and failures not looked at yet. The name spells the counts out.
 */
export const SubagentsButton = forwardRef<HTMLButtonElement, SubagentsButtonProps & { className: string }>(function SubagentsButton(
  { list, open, controls, unseenFailed, shortcut, onToggle, className },
  ref,
) {
  const active = list.filter((s) => s.active).length;
  const needsYou = list.some((s) => s.state === 'needs-you');
  const counts = subagentCountsText(list);
  const name = `Subagents${counts ? `: ${counts}` : ''}`;
  return (
    <button
      ref={ref}
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      aria-label={name}
      aria-keyshortcuts={shortcut.aria}
      title={`${name} (${shortcut.label})`}
      onClick={onToggle}
      data-agent-subagents-toggle
      className={cn(className, 'border-transparent text-dim hover:bg-elev hover:text-fg', open && 'bg-elev text-fg')}
    >
      <AgentsIcon />
      <span className="@max-[40rem]:hidden">Subagents</span>
      <span className="tabular-nums text-fg" data-agent-subagents-count>
        {active || list.length}
      </span>
      {needsYou ? (
        <NeedsYouBadge />
      ) : active ? (
        <span
          aria-hidden
          data-attention="running"
          className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full border-2 border-accent motion-reduce:animate-none"
        />
      ) : null}
      {unseenFailed > 0 ? (
        <span className="inline-flex items-center gap-0.5 text-removed" data-agent-subagents-failed>
          <CrossIcon size={12} />
          {unseenFailed}
          <span className="@max-[40rem]:hidden"> failed</span>
        </span>
      ) : null}
    </button>
  );
});

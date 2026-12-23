/**
 * The thread's goal, at the top of the composer card (above the queued messages): its status as a glyph and a word
 * (never colour alone), the objective on one clipped line with the full text as its tooltip, the tokens spent against
 * the budget when one was set, a one-click Clear, and a one-click Resume while the goal stopped before it was done
 * (`RESUMABLE_GOAL_STATUSES`: paused, blocked, at the usage limit, budget used up). A goal keeps the agent working across turns, so it stays in
 * sight while it exists. Nothing renders when the thread has no goal (or the session reports none: an older host).
 * The objective is the user's text, shown as plain text.
 */
import { useId } from 'react';
import { goalResumeRefusal, goalStatusText, goalTokensText } from '@shared/agent/goal';
import type { AgentGoal } from '@shared/agent/types';
import { Button, cn } from '../ui';
import { AlertIcon, CheckIcon, DotIcon, PauseIcon } from '../ui/icons';

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The glyph and tone of a status: working, stopped by a limit or a block, done, or paused. */
function statusLook(status: AgentGoal['status']): { glyph: JSX.Element; tone: string } {
  switch (status) {
    case 'active':
      return { glyph: <DotIcon size={10} />, tone: 'text-accent' };
    case 'complete':
      return { glyph: <CheckIcon size={10} />, tone: 'text-added' };
    case 'blocked':
    case 'usageLimited':
    case 'budgetLimited':
      return { glyph: <AlertIcon size={10} />, tone: 'text-warn' };
    default:
      return { glyph: <PauseIcon size={10} />, tone: 'text-dim' };
  }
}

export function GoalRow({
  goal,
  clearing = false,
  resuming = false,
  onClear,
  onResume,
}: {
  goal: AgentGoal | null | undefined;
  /** A clear is in flight. */
  clearing?: boolean;
  /** A resume is in flight. */
  resuming?: boolean;
  /** Absent: shown but not clearable (the session is not attached, or no longer keeps goals). */
  onClear?: () => void;
  /** Absent: no Resume (the session cannot resume a goal: an older host, or it no longer keeps goals). */
  onResume?: () => void;
}): JSX.Element | null {
  const headingId = useId();
  if (!goal) return null;
  const { glyph, tone } = statusLook(goal.status);
  const status = goalStatusText(goal.status);
  const tokens = goalTokensText(goal);
  return (
    <section
      aria-labelledby={headingId}
      className="flex min-w-0 items-center gap-2 border-b border-edge px-3 py-1.5 text-[length:calc(var(--mono-size)*0.92)]"
      data-agent-goal={goal.status}
    >
      <h3 id={headingId} className="shrink-0 text-[length:calc(var(--mono-size)*0.85)] font-medium text-dim">
        Goal
      </h3>
      <span
        className={cn('inline-flex shrink-0 items-center gap-1 rounded-sm border border-edge px-1 text-[length:calc(var(--mono-size)*0.77)] leading-4', tone)}
        data-agent-goal-status
      >
        {glyph}
        {status}
      </span>
      <span className="min-w-0 flex-1 truncate text-fg" title={goal.objective} data-agent-goal-objective>
        {oneLine(goal.objective)}
      </span>
      {tokens ? (
        <span className="shrink-0 tabular-nums text-dim @max-lg:hidden" data-agent-goal-tokens>
          {tokens}
        </span>
      ) : null}
      {onResume && goalResumeRefusal(goal) === null ? (
        <Button
          size="sm"
          variant="ghost"
          aria-label="Resume the goal"
          title="Make the goal active again: the agent starts working toward it"
          disabled={clearing || resuming}
          onClick={onResume}
        >
          Resume
        </Button>
      ) : null}
      {onClear ? (
        <Button
          size="sm"
          variant="ghost"
          aria-label="Clear the goal"
          title="Remove the goal (a turn already running is not interrupted)"
          disabled={clearing || resuming}
          onClick={onClear}
        >
          Clear
        </Button>
      ) : null}
    </section>
  );
}

import type { BeadsIssue, BeadsTaskGraph } from '@shared/ipc/channels';
import { Badge, cn } from '../ui';
import {
  AlertIcon,
  BanIcon,
  CheckIcon,
  CircleIcon,
  ClockIcon,
  DotIcon,
  DraftIcon,
  PauseIcon,
  TreeIcon,
  type IconProps,
} from '../ui/icons';
import {
  STATE_TONE,
  deriveState,
  openBlockerCount,
  openChildCount,
  openChildrenWord,
  priorityLabel,
  stateWord,
  type WorkgraphState,
} from './graphSelectors';

/** The mark beside each state's word, so a state never rests on its colour alone. */
export const STATE_ICON: Record<WorkgraphState, (p: IconProps) => JSX.Element> = {
  ready: CircleIcon,
  in_progress: DotIcon,
  dep_blocked: ClockIcon,
  child_blocked: TreeIcon,
  blocked: BanIcon,
  draft: DraftIcon,
  deferred: PauseIcon,
  unknown: AlertIcon,
  done: CheckIcon,
};

/** Shown on an "Other: value" badge: the stored status is outside the tracker's canonical set. */
export const OTHER_STATUS_TITLE = 'Status is not one of the standard values';

/**
 * A bead's state as a toned badge with an icon and its word ("Waiting on 2", "Other: done"). The state comes
 * from `deriveState` (graphSelectors.ts), the one mapping from stored status and edges to a state.
 */
export function StateBadge({
  graph,
  issue,
  className,
}: {
  graph: BeadsTaskGraph;
  issue: BeadsIssue;
  className?: string;
}): JSX.Element {
  const state = deriveState(graph, issue);
  const Icon = STATE_ICON[state];
  const other = state === 'unknown';
  return (
    <Badge
      tone={STATE_TONE[state]}
      data-state={state}
      title={other ? OTHER_STATUS_TITLE : undefined}
      className={cn('gap-[3px] whitespace-nowrap', other && 'border-dashed', className)}
    >
      <Icon size={10} />
      {stateWord(graph, issue, state)}
    </Badge>
  );
}

/**
 * The reasons a bead waits that its own state word does not already say: open dependencies on a bead whose state
 * is not "Waiting on N", and open children on a bead whose state is not "N open children" (a flag-blocked bead
 * with open dependencies, an in-progress epic with open children).
 */
export function ExtraWaitBadges({
  graph,
  issue,
}: {
  graph: BeadsTaskGraph;
  issue: BeadsIssue;
}): JSX.Element | null {
  const state = deriveState(graph, issue);
  const blockerN = state === 'dep_blocked' ? 0 : openBlockerCount(graph, issue);
  const childN = state === 'child_blocked' ? 0 : openChildCount(graph, issue);
  if (blockerN === 0 && childN === 0) return null;
  return (
    <>
      {blockerN > 0 && (
        <Badge
          tone="warn"
          className="gap-[3px] whitespace-nowrap"
          aria-label="blocked by open work"
        >
          <ClockIcon size={10} />
          Waiting on {blockerN}
        </Badge>
      )}
      {childN > 0 && (
        <Badge
          tone="warn"
          className="gap-[3px] whitespace-nowrap"
          aria-label="blocked by open children"
        >
          <TreeIcon size={10} />
          {openChildrenWord(childN)}
        </Badge>
      )}
    </>
  );
}

/** The bead's type as a small outlined tag ("task", "epic", "bug"). */
export function TypeTag({ type }: { type: string }): JSX.Element {
  return (
    <span className="inline-flex h-[16px] shrink-0 items-center rounded-sm border border-edge-strong px-[4px] text-[10px] leading-none text-dim">
      {type}
    </span>
  );
}

/** The id's last segment in monospace secondary text, the whole id as its tooltip. */
export function ShortId({ id }: { id: string }): JSX.Element {
  return (
    <code className="shrink-0 font-mono text-[11px] text-dim" title={id}>
      {id.split('-').pop() ?? id}
    </code>
  );
}

/** A row's main text: the title, then the short id and the priority in secondary text. */
export function IssueTitle({
  issue,
  strong = false,
}: {
  issue: BeadsIssue;
  strong?: boolean;
}): JSX.Element {
  return (
    <span className="flex min-w-0 items-baseline gap-[6px]">
      <span className={cn('truncate', strong && 'font-medium text-fg-strong')}>{issue.title}</span>
      <ShortId id={issue.id} />
      <span className="shrink-0 text-[11px] text-dim">{priorityLabel(issue.priority)}</span>
    </span>
  );
}

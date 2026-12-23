/**
 * The attention inbox's list (docs/design/ui-host-project-model.md "Attention inbox"): one component in two
 * places, the top-bar popover and the optional dock panel. Three sections (Needs you, longest wait first; Problems
 * and Finished, newest first), one row per item, a coverage line per project it cannot see, and the empty state.
 *
 * A row is one button (activating it jumps to the window); problems and finished items have a Dismiss button
 * beside it. There is no approve or deny here: a request is answered on its card. Keys: Up and Down move between
 * rows across sections, Enter jumps, Delete (or Backspace) dismisses a dismissable row.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  INBOX_REASON_WORDS,
  inboxAge,
  inboxSections,
  isDismissable,
  type InboxItem,
  type InboxReason,
  type InboxUncovered,
} from '@shared/agent/inbox';
import { Badge, Button, StateBlock, cn } from '../ui';
import { HarnessIcon } from '../agent/HarnessIcon';
import { clearFinished, dismissInboxItem, loadInbox, useInboxStore } from '../agent/inboxStore';
import { useAttentionStore } from '../agent/attentionStore';
import { agentCockpit, useProjectsStore } from '../providerClient';
import { goToInboxItem } from '../workspace/attentionJump';
import { projectHostOf, projectLabelOf, windowNameOf } from './inboxNames';

const REASON_TONE: Record<InboxReason, string> = {
  approval: 'text-warn',
  question: 'text-warn',
  stopped: 'text-removed',
  'failed-to-start': 'text-removed',
  finished: 'text-accent',
};

/** How often the ages are recomputed while the list is shown. */
const AGE_TICK_MS = 30_000;

export interface InboxListProps {
  /** `popover`: the jump closes it (the caller's `onJumped`); `panel`: it stays. */
  surface: 'popover' | 'panel';
  /** Called after a jump (the popover closes itself here). */
  onJumped?: () => void;
  /** The popover's "Dock" button: open the list as a dock panel. */
  onDock?: () => void;
  /**
   * Mark the rows of the project on screen with a "here" tag and a stronger project name (the All projects area's
   * list; docs/design/ui-global-area.md "Project-aware content"). It only marks: the order, the sections and the
   * scroll position do not change with the active project.
   */
  markHere?: boolean;
}

/**
 * The host as a chip: outlined, neutral, monospace, named "host <name>" for a screen reader. The host's short code
 * and identity hue come with first-class hosts (the proposal's step 3); until then it is the host's name.
 */
export function HostTag({ host }: { host: string }): JSX.Element {
  return (
    <span
      className="inline-flex h-[15px] max-w-[14ch] shrink-0 items-center truncate rounded-sm border border-current px-[4px] font-mono text-[10px] leading-none text-dim"
      aria-label={`host ${host}`}
      title={`host ${host}`}
      data-host-tag
    >
      <span aria-hidden="true" className="truncate">
        {host}
      </span>
    </span>
  );
}

/** The "here" tag: the row belongs to the project on screen. The word carries the meaning. */
function HereTag(): JSX.Element {
  return (
    <span
      data-inbox-here
      className="inline-flex h-[14px] shrink-0 items-center rounded-sm border border-edge-strong px-[4px] text-[10px] leading-none text-dim"
    >
      here
    </span>
  );
}

function rowName(item: InboxItem, now: number, here: boolean): string {
  const what = item.title ? `${INBOX_REASON_WORDS[item.reason]}: ${item.title}` : INBOX_REASON_WORDS[item.reason];
  return `${what}, ${projectLabelOf(item.projectId)}${here ? ' (here)' : ''}, ${windowNameOf(item)}, host ${projectHostOf(item.projectId)}, ${inboxAge(item.since, now)}${
    item.kind !== 'need' && !item.seen ? ', unseen' : ''
  }`;
}

function InboxRow({
  item,
  now,
  onJump,
  here,
}: {
  item: InboxItem;
  now: number;
  onJump: (item: InboxItem) => void;
  here: boolean;
}): JSX.Element {
  const dismissable = isDismissable(item);
  const window = windowNameOf(item);
  return (
    <li className="group flex items-start gap-[8px] border-l-2 border-transparent px-[10px] py-[6px] hover:bg-elev focus-within:border-accent focus-within:bg-elev">
      <button
        type="button"
        data-inbox-row={item.id}
        data-inbox-kind={item.kind}
        aria-label={rowName(item, now, here)}
        data-inbox-project={item.projectId}
        className="flex min-w-0 flex-1 items-start gap-[8px] rounded-sm text-left outline-none focus-ring"
        onClick={() => onJump(item)}
      >
        <span className="mt-[2px] shrink-0" aria-hidden="true">
          <HarnessIcon harness={item.harness} size={14} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px] text-fg-strong">
            <span className={cn('text-[10px] font-semibold uppercase tracking-wide', REASON_TONE[item.reason])}>
              {INBOX_REASON_WORDS[item.reason]}
            </span>
            {item.title ? <span> · {item.title}</span> : null}
          </span>
          <span className="mt-[2px] flex min-w-0 items-center gap-[6px] text-[11px] text-dim">
            <span className={cn('truncate', here ? 'font-semibold text-fg-strong' : 'text-fg')}>{projectLabelOf(item.projectId)}</span>
            <span aria-hidden="true">›</span>
            <span className="truncate">{window}</span>
            <HostTag host={projectHostOf(item.projectId)} />
            {here ? <HereTag /> : null}
          </span>
        </span>
      </button>
      <span className="flex shrink-0 items-center gap-[6px] text-[11px] text-dim">
        {item.kind !== 'need' && !item.seen ? (
          <span aria-hidden="true" data-inbox-unseen className="h-[6px] w-[6px] rounded-full bg-accent" />
        ) : null}
        {dismissable ? (
          <Button
            size="sm"
            variant="ghost"
            className="h-[18px] px-[4px]"
            aria-label={`Dismiss: ${INBOX_REASON_WORDS[item.reason]}, ${window}`}
            data-inbox-dismiss={item.id}
            onClick={() => dismissInboxItem(item.id)}
          >
            Dismiss
          </Button>
        ) : null}
        <span data-inbox-age>{inboxAge(item.since, now)}</span>
      </span>
    </li>
  );
}

function Section({
  title,
  items,
  order,
  count,
  tone,
  now,
  onJump,
  hereProject,
}: {
  title: string;
  items: InboxItem[];
  order?: string;
  count: number;
  tone: 'warn' | 'removed' | 'neutral';
  now: number;
  onJump: (item: InboxItem) => void;
  /** The project whose rows are marked "here" (null: none). */
  hereProject: string | null;
}): JSX.Element | null {
  if (items.length === 0) return null;
  const id = `inbox-section-${title.replace(/\s+/g, '-').toLowerCase()}`;
  return (
    <section aria-labelledby={id} data-inbox-section={title}>
      <h3 id={id} className="flex items-center gap-[6px] px-[10px] pb-[3px] pt-[6px] text-[10px] font-semibold uppercase tracking-wide text-dim">
        {title}
        <Badge tone={tone}>
          {count}
          <span className="sr-only"> {count === 1 ? 'item' : 'items'}</span>
        </Badge>
        <span className="flex-1" />
        {order ? <span className="font-normal normal-case tracking-normal">{order}</span> : null}
      </h3>
      <ul className="m-0 list-none p-0">
        {items.map((item) => (
          <InboxRow key={item.id} item={item} now={now} onJump={onJump} here={hereProject !== null && item.projectId === hereProject} />
        ))}
      </ul>
    </section>
  );
}

/** How many agent sessions the app can see that have not ended (the empty state's "All N ..."). */
export function liveSessionCount(
  byProject: Readonly<Record<string, { byAgent: Readonly<Record<string, { state: string }>> }>>,
  projectId: string | null,
): number {
  let n = 0;
  for (const [pid, p] of Object.entries(byProject)) {
    if (projectId && pid !== projectId) continue;
    for (const a of Object.values(p.byAgent)) if (a.state !== 'ended') n += 1;
  }
  return n;
}

/** Group the projects the inbox cannot see by host, for one coverage line per host. */
export function coverageByHost(uncovered: readonly InboxUncovered[]): Array<{ host: string; projects: InboxUncovered[] }> {
  const byHost = new Map<string, InboxUncovered[]>();
  for (const u of uncovered) byHost.set(u.host, [...(byHost.get(u.host) ?? []), u]);
  return [...byHost].map(([host, projects]) => ({ host, projects }));
}

/**
 * Connect every project of a host that the inbox cannot see, without switching to any of them. Resolves to the
 * failures, as "<project>: <reason>" lines (empty when all connected).
 */
export async function connectUncovered(projects: readonly InboxUncovered[]): Promise<string[]> {
  const api = agentCockpit?.projects;
  if (!api || typeof api.connect !== 'function') return ['connecting is not available'];
  const results = await Promise.allSettled(projects.map((p) => api.connect(p.projectId)));
  return results.flatMap((r, i) =>
    r.status === 'rejected' ? [`${projects[i]!.label}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`] : [],
  );
}

function CoverageLine({ host, projects }: { host: string; projects: InboxUncovered[] }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [failures, setFailures] = useState<string[]>([]);
  const connecting = busy || projects.every((p) => p.state === 'connecting' || p.state === 'reconnecting');
  const where = host === 'local' ? 'This computer' : host;
  const names = projects.map((p) => p.label).join(', ');
  const run = (): void => {
    setBusy(true);
    setFailures([]);
    void connectUncovered(projects).then((failed) => {
      setBusy(false);
      setFailures(failed);
    });
  };
  return (
    <div className="border-t border-edge px-[10px] py-[6px] text-[11px] text-dim" data-inbox-coverage={host}>
      <div className="flex items-center gap-[8px]">
        <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-removed" />
        <span className="min-w-0 flex-1">
          {host === 'local' ? (
            <>
              {where}: {names} {projects.length === 1 ? 'is' : 'are'} not open; {projects.length === 1 ? 'its' : 'their'} agents are not listed.
            </>
          ) : (
            <>
              {where} is not connected: its agents are not listed ({names}).
            </>
          )}
        </span>
        <Button size="sm" variant="ghost" disabled={connecting} onClick={run}>
          {connecting ? 'Connecting…' : failures.length > 0 ? 'Try again' : host === 'local' ? 'Open' : `Connect ${host}`}
        </Button>
      </div>
      {failures.length > 0 ? (
        <p role="alert" className="m-0 mt-[4px] break-words pl-[16px] text-removed" data-inbox-connect-error>
          Could not connect: {failures.join('; ')}
        </p>
      ) : null}
    </div>
  );
}

/** Move focus between rows with the arrow keys; Delete dismisses a dismissable row (focus goes to the next one). */
function onListKey(e: ReactKeyboardEvent<HTMLDivElement>, items: readonly InboxItem[]): void {
  const target = e.target as HTMLElement | null;
  const rowId = target?.getAttribute?.('data-inbox-row');
  const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-inbox-row]')];
  if (rows.length === 0) return;
  const at = rowId ? rows.findIndex((r) => r.getAttribute('data-inbox-row') === rowId) : -1;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = e.key === 'ArrowDown' ? Math.min(rows.length - 1, at + 1) : Math.max(0, at < 0 ? 0 : at - 1);
    rows[next]?.focus();
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && rowId) {
    const item = items.find((i) => i.id === rowId);
    if (!item || !isDismissable(item)) return;
    e.preventDefault();
    (rows[at + 1] ?? rows[at - 1])?.focus();
    dismissInboxItem(item.id);
  }
}

export function InboxList({ surface, onJumped, onDock, markHere = false }: InboxListProps): JSX.Element {
  const items = useInboxStore((s) => s.items);
  const uncovered = useInboxStore((s) => s.uncovered);
  const loaded = useInboxStore((s) => s.loaded);
  const error = useInboxStore((s) => s.error);
  const activeId = useProjectsStore((s) => s.activeId);
  // Re-render on a project rename or a tab rename is not needed for correctness; the names are read at render.
  useProjectsStore((s) => s.projects);
  const [onlyThis, setOnlyThis] = useState(false);
  const sessionCount = useAttentionStore((s) => liveSessionCount(s.byProject, onlyThis ? activeId : null));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), AGE_TICK_MS);
    return () => clearInterval(t);
  }, [items]);

  const scope = onlyThis ? activeId : null;
  const sections = useMemo(() => inboxSections(items, scope), [items, scope]);
  const total = sections.needs.length + sections.problems.length + sections.finished.length;
  const shownUncovered = onlyThis ? uncovered.filter((u) => u.projectId === activeId) : uncovered;
  const hereProject = markHere ? activeId : null;
  // A docked list keeps the keyboard across a project switch. When the switch (with "This project only" on) or an
  // update removes the focused row, the keyboard goes to the list itself rather than falling to the page.
  const rootRef = useRef<HTMLDivElement>(null);
  /** The element in the list that has the keyboard (null once it moved elsewhere). */
  const focusedRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const was = focusedRef.current;
    if (surface !== 'panel' || !root || !was || was.isConnected) return;
    focusedRef.current = null;
    // Only when it fell to the page (the element went with the update), never from somewhere else.
    if (!document.activeElement || document.activeElement === document.body) root.focus({ preventScroll: true });
  }, [surface, sections, loaded, error]);
  const jump = (item: InboxItem): void => {
    goToInboxItem(item);
    onJumped?.();
  };

  let body: JSX.Element;
  if (!loaded && error) {
    body = (
      <StateBlock
        kind="error"
        title="Could not read the attention inbox"
        detail={error}
        actions={[{ label: 'Retry', onAction: () => void loadInbox() }]}
      />
    );
  } else if (!loaded) {
    body = <StateBlock kind="loading" title="Checking agent sessions…" />;
  } else if (total === 0) {
    body = (
      <div className="px-[12px] py-[16px] text-[12px]" data-inbox-empty>
        <p className="m-0 font-semibold text-fg-strong">Nothing needs you.</p>
        <p className="m-0 mt-[4px] text-dim">
          {sessionCount > 0
            ? `All ${sessionCount === 1 ? '1 agent session is' : `${sessionCount} agent sessions are`} idle or working.`
            : 'Agent windows that ask for approval or finish while you are elsewhere appear here.'}
        </p>
      </div>
    );
  } else {
    body = (
      <div onKeyDown={(e) => onListKey(e, items)} data-inbox-sections>
        <Section title="Needs you" items={sections.needs} count={sections.needs.length} tone="warn" order="longest wait first" now={now} onJump={jump} hereProject={hereProject} />
        <Section title="Problems" items={sections.problems} count={sections.problems.length} tone="removed" now={now} onJump={jump} hereProject={hereProject} />
        <Section title="Finished" items={sections.finished} count={sections.finished.length} tone="neutral" order="newest first" now={now} onJump={jump} hereProject={hereProject} />
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className="flex min-h-0 flex-1 flex-col outline-none"
      data-inbox-surface={surface}
      {...(surface === 'panel' ? { tabIndex: -1 } : {})}
      onFocus={(e) => {
        focusedRef.current = e.target as HTMLElement;
      }}
      onBlur={(e) => {
        const to = e.relatedTarget as Node | null;
        if (to) {
          if (!e.currentTarget.contains(to)) focusedRef.current = null;
          return;
        }
        // To the page: a click on nothing focusable, or the element being removed. After this task, a removal has
        // been handled (the effect above); an element still there means the user left the list.
        const was = focusedRef.current;
        queueMicrotask(() => {
          if (was?.isConnected && focusedRef.current === was) focusedRef.current = null;
        });
      }}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-[6px] border-b border-edge px-[10px] py-[6px]">
        {surface === 'popover' ? (
          <h2 className="m-0 text-[13px] font-semibold text-fg-strong">Attention</h2>
        ) : null}
        <Badge>{onlyThis ? 'this project' : 'all projects'}</Badge>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" aria-pressed={onlyThis} disabled={!activeId} onClick={() => setOnlyThis((v) => !v)}>
          This project only
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={sections.finished.length === 0}
          onClick={() => clearFinished(onlyThis ? activeId : null)}
        >
          Clear finished
        </Button>
        {onDock ? (
          <Button size="sm" variant="ghost" title="Keep the list open as a panel" onClick={onDock}>
            Dock
          </Button>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
      {loaded
        ? coverageByHost(shownUncovered).map(({ host, projects }) => <CoverageLine key={host} host={host} projects={projects} />)
        : null}
    </div>
  );
}

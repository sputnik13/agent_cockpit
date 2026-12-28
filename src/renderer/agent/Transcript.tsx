/**
 * Read-only parts of the agent view. All agent output is untrusted. Everything
 * is React text in pre-formatted blocks except an assistant message, which goes
 * through the sanitizing Markdown renderer (no note anchors; an http link opens
 * externally only when the user clicks it). A local-file link (absolute,
 * relative to the session directory, or `file://`, with an optional `:12` or
 * `#L12` suffix) opens in the Content viewer only on a click, through the shared
 * `openLinkTarget` in `confine` mode: any existing file opens (a file outside the
 * project and its worktrees as an external file); another scheme or a missing
 * file leaves a short notice under the message instead. Nothing is read until
 * the click.
 *
 * Layout: a user turn is a right-aligned bubble; an assistant message is plain
 * prose; everything the agent did between messages (tool calls, commands, file
 * changes, web, thinking) is one "activity" card of compact rows whose detail is
 * collapsed. A collapsed detail stays in the DOM (`hidden`), so a card's text is
 * always its whole text.
 *
 * Subagents are the exception: a subagent is never a row of a card and its steps
 * are not in the transcript. A run that started any leaves one marker line under
 * its card, which opens the Subagents area; the steps are drawn there, by the same
 * flow, while that subagent's detail is open (docs/design/ui-subagents-area.md).
 *
 * Rendering: the transcript and its rows are memoized, so a render of the pane for anything else (each key typed in
 * the composer, the caret moving) renders none of them, and an event re-renders only the rows whose entry it replaced
 * (the fold keeps every other entry object as it was). The pane keeps every prop it passes here stable; a fresh object
 * or callback per render (`links`, `rewind`, `onEarlier`) would render the whole transcript on every keystroke
 * (docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs", "Agent pane rendering").
 */
import { createContext, memo, useContext, useId, useMemo, useState, type ReactNode } from 'react';
import type { AgentEntry, AgentView } from '@shared/agent/fold';
import type { UsageShown } from '@shared/agent/limitItems';
import type { Subagent, Subagents } from '@shared/agent/subagents';
import { EARLIER_HISTORY_CODE, type AgentItem, type AgentItemKind, type AgentItemStatus } from '@shared/agent/types';
import type { AgentImageRef } from '@shared/agent/images';
import { SentImages } from './ImageAttachments';
import { RenderedMarkdown } from '../content/markdown';
import type { LinkContext, LinkOutcome } from '../links/openLinkTarget';
import { showOpenedContent } from '../workspace/callbackOpen';
import { cn } from '../ui';
import { SubagentMarker, type OpenSubagents } from './SubagentParts';
import {
  AgentsIcon,
  AlertIcon,
  BanIcon,
  CheckIcon,
  ChevronIcon,
  CircleIcon,
  CrossIcon,
  DotIcon,
  FileIcon,
  GlobeIcon,
  PauseIcon,
  PlanIcon,
  SpinGlyph,
  TerminalIcon,
  ThinkIcon,
  ToolIcon,
} from '../ui/icons';
import { ipcErrorText } from '../providerClient/ipcError';

export const CODE =
  'max-h-60 overflow-auto whitespace-pre-wrap break-words rounded border border-edge bg-bg px-2 py-1.5 font-mono text-[length:calc(var(--mono-size)*0.92)] text-fg';

/** Top-level runs of at least this many activity items fold under one summary row. */
export const GROUP_MIN = 3;

const KIND: Record<Exclude<AgentItemKind, 'message'>, { label: string; one: string; many: string; Icon: typeof ToolIcon }> = {
  command: { label: 'Command', one: 'command', many: 'commands', Icon: TerminalIcon },
  'file-change': { label: 'File change', one: 'file change', many: 'file changes', Icon: FileIcon },
  tool: { label: 'Tool call', one: 'tool call', many: 'tool calls', Icon: ToolIcon },
  web: { label: 'Web', one: 'web request', many: 'web requests', Icon: GlobeIcon },
  subagent: { label: 'Subagent', one: 'subagent', many: 'subagents', Icon: AgentsIcon },
  reasoning: { label: 'Thinking', one: 'thought', many: 'thoughts', Icon: ThinkIcon },
};

/** The status glyph, plus a visible word for every outcome other than plain success. */
export function StatusGlyph({ status }: { status: AgentItemStatus }): JSX.Element {
  switch (status) {
    case 'running':
      return (
        <>
          <SpinGlyph />
          <span className="sr-only">running</span>
        </>
      );
    case 'completed':
      return (
        <>
          <CheckIcon size={13} className="text-added" />
          <span className="sr-only">done</span>
        </>
      );
    case 'failed':
      return <CrossIcon size={13} className="text-removed" />;
    case 'declined':
      return <BanIcon size={13} className="text-warn" />;
    case 'interrupted':
      return <PauseIcon size={13} className="text-dim" />;
  }
}

const OUTCOME: Partial<Record<AgentItemStatus, string>> = {
  failed: 'text-removed',
  declined: 'text-warn',
  interrupted: 'text-dim',
};

export function Section({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <div>
      <div className="mb-0.5 text-[length:calc(var(--mono-size)*0.85)] text-dim">{label}</div>
      {children}
    </div>
  );
}

/** Where the transcript's local-file links resolve: the project and the session directory. */
interface TranscriptLinks {
  projectId: string;
  cwd: string | null;
}

const LinksContext = createContext<TranscriptLinks | null>(null);

/** The notice under a message for a link click that opened nothing (exported for its test). */
export function linkNotice(outcome: LinkOutcome): string | null {
  switch (outcome.kind) {
    case 'missing':
      return `Not found: ${outcome.target}`;
    case 'refused':
      return `Not opened: ${outcome.target} is not a web or file link`;
    case 'unavailable':
      return 'Not opened: the project is not connected';
    default:
      return null;
  }
}

/** The same child items, by identity, under `id` and under each of them (what an activity row draws below it). */
function sameSubtree(id: string, a: Map<string, AgentItem[]>, b: Map<string, AgentItem[]>): boolean {
  const x = a.get(id);
  const y = b.get(id);
  if (x === y) return true;
  if (!x || !y || x.length !== y.length) return false;
  return x.every((child, i) => child === y[i] && sameSubtree(child.id, a, b));
}

const Message = memo(function Message({ item }: { item: AgentItem }): JSX.Element {
  const links = useContext(LinksContext);
  const [notice, setNotice] = useState<string | null>(null);
  const linkContext = useMemo<LinkContext | undefined>(
    () =>
      links
        ? {
            projectId: links.projectId,
            ...(links.cwd ? { base: links.cwd } : {}),
            confine: true,
            onOutcome: (outcome) => {
              setNotice(linkNotice(outcome));
              if (outcome.kind === 'opened') showOpenedContent(outcome.projectId, outcome.selection.path);
            },
          }
        : undefined,
    [links],
  );
  return (
    <div className="-mx-2 min-w-0" data-agent-item={item.id} data-agent-kind="message">
      <RenderedMarkdown
        source={item.output ?? ''}
        compact
        inheritFont
        streaming={item.status === 'running'}
        {...(linkContext ? { linkContext } : {})}
      />
      {notice ? (
        <div role="status" className="px-2 text-[length:calc(var(--mono-size)*0.85)] text-warn break-words" data-agent-link-notice>
          {notice}
        </div>
      ) : null}
    </div>
  );
});

interface ActivityRowProps {
  item: AgentItem;
  nested: Map<string, AgentItem[]>;
}

/**
 * One collapsible activity row: status, kind, title; input/output/files/children below. `nested` is rebuilt on every
 * transcript render, so the row compares only its own item and the items under it.
 */
const ActivityRow = memo(function ActivityRow({ item, nested }: ActivityRowProps): JSX.Element {
  const kind = KIND[item.kind as Exclude<AgentItemKind, 'message'>] ?? KIND.tool;
  const children = nested.get(item.id) ?? [];
  const reasoning = item.kind === 'reasoning';
  // The user's own `!command` is open: its output is what they asked to see.
  const [open, setOpen] = useState(item.kind === 'subagent' || item.meta?.['shell'] === true);
  const regionId = useId();
  const exit = item.meta?.['exitCode'];
  const failedExit = exit !== undefined && exit !== 0 && exit !== '0';
  const hasDetail =
    !!item.input || !!item.output || (item.paths?.length ?? 0) > 0 || children.length > 0;
  const title = reasoning ? (item.status === 'running' ? 'Thinking…' : 'Thinking') : item.title || kind.label;
  const outcome = OUTCOME[item.status];

  const head = (
    <>
      {reasoning ? <kind.Icon className="text-dim" /> : <StatusGlyph status={item.status} />}
      {reasoning ? null : <kind.Icon className="text-dim" />}
      <span className="sr-only">{kind.label}: </span>
      <span
        className={cn(
          'min-w-0 flex-1 truncate',
          item.kind === 'command' && 'font-mono',
          reasoning && 'italic text-dim',
        )}
        title={item.title || undefined}
      >
        {title}
      </span>
      {reasoning && item.status === 'running' ? <SpinGlyph /> : null}
      {item.kind === 'file-change' && (item.paths?.length ?? 0) > 1 ? (
        <span className="shrink-0 text-dim">{item.paths!.length} files</span>
      ) : null}
      {failedExit ? <span className="shrink-0 font-mono text-removed">exit {String(exit)}</span> : null}
      {outcome && !reasoning ? <span className={cn('shrink-0', outcome)}>{item.status}</span> : null}
    </>
  );

  return (
    <div data-agent-item={item.id} data-agent-kind={item.kind} data-agent-status={item.status}>
      {hasDetail ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={regionId}
          onClick={() => setOpen((o) => !o)}
          className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left text-[length:calc(var(--mono-size)*0.92)] text-fg outline-none hover:bg-elev/60 focus-visible:bg-elev/60 focus-ring-inset"
        >
          {head}
          <ChevronIcon size={12} className={cn('text-dim transition-transform', open && 'rotate-90')} />
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-2 px-2.5 py-1.5 text-[length:calc(var(--mono-size)*0.92)] text-fg">{head}</div>
      )}
      {hasDetail ? (
        <div id={regionId} hidden={!open} className="space-y-1.5 pb-2 pl-8 pr-2.5" data-agent-detail>
          {reasoning ? (
            <pre className="whitespace-pre-wrap break-words border-l border-edge-strong pl-2 text-[length:calc(var(--mono-size)*0.92)] italic text-dim">
              {item.output}
            </pre>
          ) : (
            <>
              {item.paths && item.paths.length > 0 ? (
                <Section label="Files">
                  <ul className="font-mono text-[length:calc(var(--mono-size)*0.92)]">
                    {item.paths.map((p) => (
                      <li key={p} className="break-all">
                        {p}
                      </li>
                    ))}
                  </ul>
                </Section>
              ) : null}
              {item.input ? (
                <Section label="Input">
                  <pre className={CODE}>{item.input}</pre>
                </Section>
              ) : null}
              {item.output ? (
                <Section label="Output">
                  <pre className={cn(CODE, item.status === 'failed' && 'border-removed/40')}>{item.output}</pre>
                </Section>
              ) : null}
            </>
          )}
          {children.length > 0 ? (
            <div className="rounded border border-edge bg-bg/40" data-agent-children>
              {children.map((child) =>
                child.kind === 'message' ? (
                  <div key={child.id} className="px-2.5 py-1">
                    <Message item={child} />
                  </div>
                ) : (
                  <ActivityRow key={child.id} item={child} nested={nested} />
                ),
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
},
(prev: ActivityRowProps, next: ActivityRowProps) => prev.item === next.item && sameSubtree(next.item.id, prev.nested, next.nested));

function summarize(items: AgentItem[]): string {
  const counts = new Map<string, number>();
  for (const i of items) {
    if (i.kind === 'reasoning' || i.kind === 'message') continue;
    counts.set(i.kind, (counts.get(i.kind) ?? 0) + 1);
  }
  const parts = [...counts].map(([k, n]) => {
    const kind = KIND[k as Exclude<AgentItemKind, 'message'>] ?? KIND.tool;
    return `${n} ${n === 1 ? kind.one : kind.many}`;
  });
  return parts.length ? parts.join(', ') : 'Thinking';
}

/**
 * A run of consecutive activity items: one card; a long run folds under a summary row, closed by default
 * (while it runs, its latest step shows under the summary; the toggle opens every step).
 */
interface ActivityGroupProps {
  items: AgentItem[];
  nested: Map<string, AgentItem[]>;
}

const ActivityGroup = memo(function ActivityGroup({ items, nested }: ActivityGroupProps): JSX.Element {
  const running = items.some((i) => i.status === 'running');
  const [override, setOverride] = useState<boolean | null>(null);
  const regionId = useId();
  const onlyThinking = items.every((i) => i.kind === 'reasoning');
  const rows = items.map((item) => <ActivityRow key={item.id} item={item} nested={nested} />);
  if (items.length < GROUP_MIN) {
    return (
      <div
        className={cn('min-w-0', !onlyThinking && 'divide-y divide-edge overflow-hidden rounded border border-edge bg-panel/50')}
        data-agent-activity
      >
        {rows}
      </div>
    );
  }
  // Folded unless the user opens it: a run in progress shows only its latest step under the summary, so the
  // card does not grow with every step; a finished run shows the summary alone.
  const open = override ?? false;
  const latestOnly = !open && running;
  const failed = items.filter((i) => i.status === 'failed').length;
  const declined = items.filter((i) => i.status === 'declined').length;
  return (
    <div className="min-w-0 overflow-hidden rounded border border-edge bg-panel/50" data-agent-activity>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOverride(!open)}
        className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left text-[length:calc(var(--mono-size)*0.92)] text-dim outline-none hover:bg-elev/60 hover:text-fg focus-visible:bg-elev/60 focus-ring-inset"
        data-agent-group-toggle
      >
        <ChevronIcon size={12} className={cn('transition-transform', open && 'rotate-90')} />
        <span className="min-w-0 flex-1 truncate">
          <span className="text-fg">{items.length} steps</span>
          <span> · {summarize(items)}</span>
        </span>
        {failed ? <span className="shrink-0 text-removed">{failed} failed</span> : null}
        {declined ? <span className="shrink-0 text-warn">{declined} declined</span> : null}
        {running ? <SpinGlyph /> : null}
      </button>
      <div id={regionId} hidden={!open && !latestOnly} className="divide-y divide-edge border-t border-edge" data-agent-group-body>
        {latestOnly ? rows.slice(-1) : rows}
      </div>
    </div>
  );
},
// `items` is a new array on every transcript render: the card is the same when its items are.
(prev: ActivityGroupProps, next: ActivityGroupProps) =>
  prev.items.length === next.items.length &&
  prev.items.every((item, i) => item === next.items[i] && sameSubtree(item.id, prev.nested, next.nested)));

/**
 * Rewind from a user message (docs/design/agent-pane-controls.md "Rewind"): main dry-runs it, asks with its own
 * dialog and rewinds; the pane only asks. Offered only where the session reports `capabilities.rewind`.
 */
export interface TranscriptRewind {
  kind: 'files' | 'history';
  /** Why it cannot rewind now (null: it can); the button then says so as its tooltip. */
  blocked: string | null;
  /** A rewind is being asked for. */
  busy: boolean;
  onRewind: (point: string) => void;
}

const REWIND_TIP: Record<TranscriptRewind['kind'], string> = {
  files: 'Restore the files Claude changed since this message',
  history: 'Remove this message and everything after it from Codex\'s history',
};

const UserTurn = memo(function UserTurn({
  text,
  images,
  point,
  rewind,
}: {
  text: string;
  images?: AgentImageRef[] | undefined;
  point?: string | undefined;
  rewind?: TranscriptRewind | undefined;
}): JSX.Element {
  const held = rewind ? (rewind.busy ? 'A rewind is being asked for' : rewind.blocked) : null;
  return (
    <div className="group flex flex-col items-end gap-1 pl-6" data-agent-user>
      <span className="sr-only">You:</span>
      <SentImages images={images} />
      {text ? (
        <pre className="min-w-0 max-w-full whitespace-pre-wrap break-words rounded-lg border border-edge bg-panel-2 px-3 py-1.5 text-[length:var(--mono-size)] text-fg">
          {text}
        </pre>
      ) : null}
      {rewind && point ? (
        <button
          type="button"
          // Not `disabled`: a disabled button shows no tooltip, and the tooltip says why it cannot rewind now.
          aria-disabled={held !== null}
          title={held ?? REWIND_TIP[rewind.kind]}
          onClick={() => {
            if (held === null) rewind.onRewind(point);
          }}
          className="rounded px-1.5 py-0.5 text-[length:calc(var(--mono-size)*0.85)] text-dim opacity-0 outline-none hover:bg-elev/60 hover:text-fg focus-visible:opacity-100 focus-visible:focus-ring group-hover:opacity-100 aria-disabled:cursor-default aria-disabled:hover:bg-transparent aria-disabled:hover:text-dim"
          data-agent-rewind
        >
          Rewind…
        </button>
      ) : null}
    </div>
  );
});

function Notice({ level, text }: { level: 'info' | 'warn'; text: string }): JSX.Element {
  if (level === 'warn')
    return (
      <div className="flex items-start gap-1.5 rounded border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[length:calc(var(--mono-size)*0.92)] text-warn" data-agent-notice="warn">
        <AlertIcon className="mt-0.5" />
        <span className="min-w-0 break-words">{text}</span>
      </div>
    );
  return (
    <div className="flex items-center gap-2 text-[length:calc(var(--mono-size)*0.85)] text-dim" data-agent-notice="info">
      <span aria-hidden className="h-px min-w-3 flex-1 bg-edge" />
      <span className="min-w-0 max-w-[85%] break-words text-center">{text}</span>
      <span aria-hidden className="h-px min-w-3 flex-1 bg-edge" />
    </div>
  );
}

/**
 * The notice that older items of the thread are not shown, with "Show earlier items" when the session can read them.
 * The rows arrive as an event and go right below this notice; a failed read is said here and changes nothing else.
 */
function EarlierNotice({ text, onEarlier }: { text: string; onEarlier: () => Promise<void> }): JSX.Element {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = (): void => {
    setLoading(true);
    setError(null);
    void onEarlier().then(
      () => setLoading(false),
      (err: unknown) => {
        setLoading(false);
        setError(ipcErrorText(err));
      },
    );
  };
  return (
    <div className="flex flex-col items-center gap-1" data-agent-earlier>
      <div className="flex w-full items-center gap-2 text-[length:calc(var(--mono-size)*0.85)] text-dim" data-agent-notice="info">
        <span aria-hidden className="h-px min-w-3 flex-1 bg-edge" />
        <span className="min-w-0 break-words text-center">{text}</span>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="shrink-0 rounded px-1.5 py-0.5 text-accent outline-none hover:bg-elev/60 focus-visible:focus-ring disabled:text-dim"
          data-agent-earlier-load
        >
          {loading ? 'Loading…' : 'Show earlier items'}
        </button>
        <span aria-hidden className="h-px min-w-3 flex-1 bg-edge" />
      </div>
      {error ? (
        <div role="status" className="max-w-[85%] break-words text-center text-[length:calc(var(--mono-size)*0.85)] text-warn" data-agent-earlier-error>
          {error}
        </div>
      ) : null}
    </div>
  );
}

export function ErrorBlock({ message }: { message: string }): JSX.Element {
  return (
    <div className="rounded border border-removed/40 bg-removed/10 px-3 py-2" data-agent-error>
      <div className="flex items-center gap-1.5 text-[length:calc(var(--mono-size)*0.92)] font-medium text-removed">
        <AlertIcon />
        Error
      </div>
      <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[length:calc(var(--mono-size)*0.92)] text-fg">{message}</pre>
    </div>
  );
}

type Segment =
  | { key: string; type: 'activity'; items: AgentItem[]; subagents: Subagent[] }
  | { key: string; type: 'entry'; entry: AgentEntry };

/** How the flow reaches the Subagents area. */
export interface SubagentLinks {
  subagents: Subagents;
  /** The subagent the area shows now, if any. */
  shown: string | null;
  onOpen: OpenSubagents;
}

/**
 * One thread's entries as a flow of messages, activity cards and subagent markers: the main thread
 * (`scope` ''), or the steps of one subagent (`scope` its item id; one marker per subagent it started).
 * A subagent does not break a run of steps, and an item whose subagent is no longer in the view is a
 * step of the main thread.
 */
export const Transcript = memo(function Transcript({
  entries,
  omitted,
  links,
  scope = '',
  projectId,
  cwd = null,
  onEarlier,
  rewind,
}: {
  entries: AgentEntry[];
  omitted: number;
  links: SubagentLinks;
  scope?: string;
  /** Reads the next older rows of the thread; absent, the notice that they exist is text only. */
  onEarlier?: () => Promise<void>;
  /** The session's project: enables local-file links (omitted, they stay inert). */
  projectId?: string;
  /** The session directory a relative link resolves against (else the project root). */
  cwd?: string | null;
  /** Rewind from a user message that carries a point; absent, no message offers it. */
  rewind?: TranscriptRewind;
}): JSX.Element {
  const { subagents, shown, onOpen } = links;
  const fileLinks = useMemo<TranscriptLinks | null>(() => (projectId ? { projectId, cwd } : null), [projectId, cwd]);
  const ids = new Set(entries.flatMap((e) => (e.type === 'item' ? [e.item.id] : [])));
  const nested = new Map<string, AgentItem[]>();
  // A step of an item that is not a subagent stays inside that item's row.
  const isChild = (item: AgentItem): boolean =>
    !!item.parentId && item.parentId !== item.id && item.parentId !== scope && ids.has(item.parentId);
  const segments: Segment[] = [];
  for (const e of entries) {
    if (e.type !== 'item') {
      // User turns, notices and errors belong to the main thread.
      if (!scope) segments.push({ key: e.key, type: 'entry', entry: e });
      continue;
    }
    if (e.item.id === scope || subagents.ownerOf(e.item.id) !== scope) continue;
    if (isChild(e.item)) {
      nested.set(e.item.parentId!, [...(nested.get(e.item.parentId!) ?? []), e.item]);
      continue;
    }
    if (e.item.kind === 'message') {
      segments.push({ key: e.key, type: 'entry', entry: e });
      continue;
    }
    let run = segments[segments.length - 1];
    if (run?.type !== 'activity') {
      run = { key: e.key, type: 'activity', items: [], subagents: [] };
      segments.push(run);
    }
    const subagent = e.item.kind === 'subagent' ? subagents.byId.get(e.item.id) : undefined;
    if (subagent) run.subagents.push(subagent);
    else run.items.push(e.item);
  }
  return (
    <LinksContext.Provider value={fileLinks}>
      {omitted > 0 ? <Notice level="info" text={`Earlier history not shown (${omitted} entries)`} /> : null}
      {segments.map((s) => {
        if (s.type === 'activity') {
          return (
            <div key={s.key} className="flex min-w-0 flex-col gap-1" data-agent-run>
              {s.items.length > 0 ? <ActivityGroup items={s.items} nested={nested} /> : null}
              {s.subagents.length === 0 ? null : scope ? (
                s.subagents.map((sub) => <SubagentMarker key={sub.id} subagents={[sub]} shown={shown} onOpen={onOpen} />)
              ) : (
                <SubagentMarker subagents={s.subagents} shown={shown} onOpen={onOpen} />
              )}
            </div>
          );
        }
        const e = s.entry;
        switch (e.type) {
          case 'item':
            return <Message key={e.key} item={e.item} />;
          case 'user':
            return <UserTurn key={e.key} text={e.text} images={e.images} point={e.point} rewind={rewind} />;
          case 'notice':
            return e.code === EARLIER_HISTORY_CODE && onEarlier ? (
              <EarlierNotice key={e.key} text={e.text} onEarlier={onEarlier} />
            ) : (
              <Notice key={e.key} level={e.level} text={e.text} />
            );
          case 'error':
            return <ErrorBlock key={e.key} message={e.message} />;
        }
      })}
    </LinksContext.Provider>
  );
});

type PlanSteps = AgentView['plans'][string];

/** How a plan step's state reads aloud (and, for a skipped or failed step, beside it): never as done. */
const STEP_WORD: Record<PlanSteps[number]['status'], string> = {
  pending: 'pending',
  active: 'in progress',
  done: 'done',
  skipped: 'skipped',
  failed: 'failed',
};

/**
 * A plan as a checklist: the main thread's in the transcript, a subagent's in its detail. A skipped or a failed step
 * (agy's `update_steps`) is drawn with its word and is not counted as done.
 */
export function Plan({ steps, label = 'Plan' }: { steps: PlanSteps | undefined; label?: string }): JSX.Element | null {
  if (!steps || steps.length === 0) return null;
  const done = steps.filter((s) => s.status === 'done').length;
  const failed = steps.filter((s) => s.status === 'failed').length;
  return (
    <section aria-label={label} className="rounded border border-edge bg-panel/50 px-3 py-2" data-agent-plan>
      <div className="flex items-center gap-1.5 text-[length:calc(var(--mono-size)*0.92)] text-dim">
        <PlanIcon />
        <span className="font-medium text-fg">{label}</span>
        <span className="ml-auto tabular-nums">
          {done}/{steps.length} done
          {failed > 0 ? <span className="text-removed">{` · ${failed} failed`}</span> : null}
        </span>
      </div>
      <ol className="mt-1.5 space-y-1 text-[length:calc(var(--mono-size)*0.92)]">
        {steps.map((s, i) => (
          <li key={i} className="flex items-start gap-2">
            {s.status === 'done' ? (
              <CheckIcon size={13} className="mt-px text-added" />
            ) : s.status === 'active' ? (
              <DotIcon size={13} className="mt-px text-accent" />
            ) : s.status === 'failed' ? (
              <CrossIcon size={13} className="mt-px text-removed" />
            ) : s.status === 'skipped' ? (
              <BanIcon size={13} className="mt-px text-dim" />
            ) : (
              <CircleIcon size={13} className="mt-px text-dim" />
            )}
            <span
              className={cn(
                'min-w-0 whitespace-pre-wrap break-words',
                s.status === 'done' && 'text-dim line-through',
                s.status === 'skipped' && 'text-dim',
                s.status === 'active' && 'font-medium text-fg',
              )}
            >
              {s.text}
            </span>
            {s.status === 'skipped' || s.status === 'failed' ? (
              <span aria-hidden className={cn('shrink-0', s.status === 'failed' ? 'text-removed' : 'text-dim')} data-agent-plan-word>
                {STEP_WORD[s.status]}
              </span>
            ) : null}
            <span className="sr-only">({STEP_WORD[s.status] ?? s.status})</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

const n = (v: number): string => v.toLocaleString('en-US');
const short = (v: number): string =>
  v >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}M` : v >= 10_000 ? `${Math.round(v / 1000)}k` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);

/** Usage as quiet composer chrome: a context meter when the window is known, else token counts. */
export function UsageMeter({
  usage,
  show = { context: true, cost: true },
}: {
  usage: NonNullable<AgentView['usage']>;
  /** Which parts the harness config asks for (`configuredUsage`); both by default. Nothing shown: no meter. */
  show?: UsageShown;
}): JSX.Element | null {
  const cost = show.cost && usage.costUsd !== undefined ? usage.costUsd : undefined;
  if (!show.context && cost === undefined) return null;
  const full = [
    ...(show.context
      ? [
          `in ${n(usage.input)}`,
          `cached ${n(usage.cachedInput)}`,
          `out ${n(usage.output)}`,
          usage.contextUsed !== undefined
            ? `context ${n(usage.contextUsed)}${usage.contextWindow ? ` / ${n(usage.contextWindow)}` : ''}`
            : null,
        ]
      : []),
    cost !== undefined ? `cost ~$${cost.toFixed(2)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const pct =
    usage.contextUsed !== undefined && usage.contextWindow
      ? Math.min(100, Math.round((usage.contextUsed / usage.contextWindow) * 100))
      : null;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-[length:calc(var(--mono-size)*0.85)] tabular-nums text-dim" title={full} data-agent-usage>
      <span aria-hidden className="inline-flex min-w-0 items-center gap-1.5 truncate">
        {!show.context ? null : pct !== null ? (
          <>
            <span className="relative h-1 w-8 shrink-0 overflow-hidden rounded-full bg-edge-strong" data-agent-usage-context>
              <span
                className={cn('absolute inset-y-0 left-0 rounded-full', pct >= 85 ? 'bg-warn' : 'bg-accent')}
                style={{ width: `${pct}%` }}
              />
            </span>
            <span>
              {pct}%<span className="@max-md:hidden"> context</span>
            </span>
          </>
        ) : usage.contextUsed !== undefined ? (
          <span data-agent-usage-context>{short(usage.contextUsed)} context</span>
        ) : (
          <span data-agent-usage-context>
            {short(usage.input + usage.cachedInput)} in · {short(usage.output)} out
          </span>
        )}
        {cost !== undefined ? <span data-agent-usage-cost>{show.context ? '· ' : ''}${cost.toFixed(2)}</span> : null}
      </span>
      <span className="sr-only">Usage: {full}</span>
    </span>
  );
}

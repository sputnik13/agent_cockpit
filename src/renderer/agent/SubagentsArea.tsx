/**
 * The Subagents area of the agent pane: a list of the session's subagents, and one subagent's detail in
 * its place. A rail beside the conversation in a wide pane, a sheet over the transcript in a narrow one
 * (the pane decides, by its own width); never a modal dialog. Everything shown is derived from the
 * session view; nothing is answered from here (requests stay on the cards above the message box), and
 * the area never opens, closes, changes its selection or moves focus by itself.
 * See docs/design/ui-subagents-area.md.
 *
 * All text from the harness (titles, types, prompts, results) is untrusted and drawn as plain text; a
 * subagent's steps go through the transcript's own flow.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MutableRefObject } from 'react';
import type { AgentPending, AgentView } from '@shared/agent/fold';
import {
  FINISHED_FOLD_MIN,
  foldFinished,
  hasSteps,
  subagentCountsText,
  subagentSections,
  SUBAGENT_STATE_WORDS,
  type Subagent,
  type SubagentRow,
  type Subagents,
} from '@shared/agent/subagents';
import { Button, cn } from '../ui';
import { ChevronIcon, CloseIcon } from '../ui/icons';
import { SubagentStateGlyph, SubagentStateMark } from './SubagentParts';
import { CODE, ErrorBlock, Plan, Section, Transcript } from './Transcript';
import { ipcErrorText } from '../providerClient/ipcError';

const TEXT = 'text-[length:calc(var(--mono-size)*0.92)]';
const SMALL = 'text-[length:calc(var(--mono-size)*0.85)]';
const QUIET_BUTTON =
  'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-dim outline-none hover:bg-elev hover:text-fg focus-ring';

/** Where focus goes after a user action; `n` makes each ask distinct. */
export interface SubagentsFocusAsk {
  /** `rows`: the first listed of `ids` (the row a detail was left from, a marker's subagents), else the list's own stop. */
  to: 'title' | 'rows';
  ids?: readonly string[];
  n: number;
}

const firstLine = (text: string | undefined): string => text?.split('\n').find((l) => l.trim())?.trim() ?? '';

export function requestTitle(request: AgentPending): string {
  if (request.type === 'approval') return request.title;
  const first = request.questions[0];
  return first?.header || first?.text || 'Question';
}

export function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

export const tokensText = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k tokens` : `${n} tokens`);

/** A small outlined pill; dashed for "background". */
function Chip({ children, dashed }: { children: string; dashed?: boolean }): JSX.Element {
  return (
    <span className={cn('max-w-full truncate rounded-sm border px-1.5 leading-4 text-dim', SMALL, dashed ? 'border-dashed border-edge-strong' : 'border-edge')}>
      {children}
    </span>
  );
}

function Row({
  row,
  parentTitle,
  tabStop,
  onFocus,
  onOpen,
}: {
  row: SubagentRow;
  parentTitle: string | null;
  tabStop: boolean;
  onFocus: () => void;
  onOpen: () => void;
}): JSX.Element {
  const s = row.subagent;
  const word = SUBAGENT_STATE_WORDS[s.state];
  const result = firstLine(s.item.output);
  const second =
    s.state === 'needs-you'
      ? `${word}${s.request ? ` · ${requestTitle(s.request)}` : ''}`
      : s.active
        ? (s.latestStep ?? word)
        : `${word}${result ? ` · ${result}` : ''}`;
  return (
    <button
      type="button"
      tabIndex={tabStop ? 0 : -1}
      onFocus={onFocus}
      onClick={onOpen}
      data-subagent-row={s.id}
      data-subagent-state={s.state}
      className={cn(
        'flex w-full min-w-0 items-start gap-2 py-1.5 pr-2.5 text-left outline-none hover:bg-elev/60 focus-visible:bg-elev/60 focus-ring-inset',
        TEXT,
        row.nested ? 'pl-7' : 'pl-2.5',
      )}
    >
      <span className="mt-0.5 flex shrink-0">
        <SubagentStateGlyph state={s.state} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-fg">{s.title}</span>
        <span className={cn('block truncate', s.state === 'needs-you' ? 'text-warn' : s.state === 'failed' ? 'text-removed' : 'text-dim')}>
          {/* An active row shows its latest step; its state is still said. */}
          {s.state === 'running' && s.latestStep ? <span className="sr-only">{word}: </span> : null}
          {second}
        </span>
        {parentTitle ? <span className="sr-only">, started by {parentTitle}</span> : null}
      </span>
      {s.type || s.background || s.durationMs !== null ? (
        <span className={cn('flex max-w-[40%] shrink-0 flex-col items-end gap-0.5 text-dim @max-[30rem]:hidden', SMALL)}>
          {s.type ? <Chip>{s.type}</Chip> : null}
          {s.background ? <Chip dashed>background</Chip> : null}
          {s.durationMs !== null ? <span className="tabular-nums">{durationText(s.durationMs)}</span> : null}
        </span>
      ) : null}
    </button>
  );
}

function Detail({
  subagent: s,
  parent,
  view,
  subagents,
  onBack,
  onOpen,
  onGoToRequest,
  fileLinks,
  onStop,
}: {
  subagent: Subagent;
  parent: Subagent | null;
  view: Pick<AgentView, 'entries' | 'plans'>;
  subagents: Subagents;
  /** Where a local-file link in a step resolves (the session's project and directory). */
  fileLinks?: { projectId: string; cwd: string | null };
  onBack: () => void;
  onOpen: (id: string) => void;
  onGoToRequest: (requestId: string) => void;
  onStop?: (id: string) => Promise<void>;
}): JSX.Element {
  const [promptOpen, setPromptOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  /** A stop sent and not answered yet; then why it was refused, if it was. */
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const stop = (): void => {
    if (!onStop || stopping) return;
    setStopping(true);
    setStopError(null);
    void onStop(s.id)
      .catch((err: unknown) => setStopError(ipcErrorText(err)))
      .finally(() => setStopping(false));
  };
  const promptId = useId();
  const output = s.item.output ?? '';
  const copy = (): void => {
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(output))
      .then(
        () => setCopied('Copied'),
        () => setCopied('Could not copy'),
      );
  };
  return (
    <div className={cn('min-h-0 flex-1 space-y-2.5 overflow-y-auto px-2.5 py-2', TEXT)} data-subagent-detail={s.id}>
      <button type="button" onClick={onBack} className={cn(QUIET_BUTTON, '-ml-1.5 max-w-full')} data-subagent-back>
        <ChevronIcon size={12} className="rotate-180" />
        <span className="sr-only">Back to </span>
        <span className="truncate">{parent ? parent.title : 'Subagents'}</span>
      </button>
      <div>
        <h3 tabIndex={-1} data-subagent-title className="break-words font-medium text-fg outline-none focus-ring">
          {s.title}
        </h3>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-dim">
          <SubagentStateMark state={s.state} />
          {s.type ? <Chip>{s.type}</Chip> : null}
          {s.background ? <Chip dashed>background</Chip> : null}
          {s.durationMs !== null ? <span className="tabular-nums">{durationText(s.durationMs)}</span> : null}
          {s.tokens !== null ? <span className="tabular-nums">{tokensText(s.tokens)}</span> : null}
        </div>
      </div>
      {s.request ? (
        <div role="note" className="flex flex-wrap items-center gap-2 rounded border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-warn" data-subagent-waiting>
          <span className="min-w-0 flex-1 basis-40 break-words">Waiting for you: {requestTitle(s.request)}</span>
          <Button size="sm" onClick={() => onGoToRequest(s.request!.requestId)}>
            Go to the request
          </Button>
        </div>
      ) : null}
      {s.item.input ? (
        <div>
          <button
            type="button"
            aria-expanded={promptOpen}
            aria-controls={promptId}
            onClick={() => setPromptOpen((o) => !o)}
            className={cn(QUIET_BUTTON, '-ml-1.5')}
          >
            <ChevronIcon size={12} className={cn('transition-transform', promptOpen && 'rotate-90')} />
            Prompt
          </button>
          <pre id={promptId} hidden={!promptOpen} className={cn(CODE, 'mt-1')}>
            {s.item.input}
          </pre>
        </div>
      ) : null}
      {s.active ? <Plan steps={view.plans[s.id]} /> : null}
      <section aria-label="Steps" data-subagent-steps>
        <h4 className={cn('mb-1 text-dim', SMALL)}>Steps</h4>
        {hasSteps(view.entries, subagents, s.id) ? (
          <div className="flex min-w-0 flex-col gap-3">
            <Transcript
              entries={view.entries}
              omitted={0}
              scope={s.id}
              {...(fileLinks ? { projectId: fileLinks.projectId, cwd: fileLinks.cwd } : {})}
              links={{ subagents, shown: null, onOpen: (ids) => (ids[0] ? onOpen(ids[0]) : undefined) }}
            />
          </div>
        ) : (
          <p className="text-dim">{s.active ? 'No steps yet.' : "The steps of this run are not in the session's history."}</p>
        )}
      </section>
      {s.state === 'failed' ? (
        <ErrorBlock message={output || 'The subagent failed without a message.'} />
      ) : s.state === 'completed' && output ? (
        <Section label="Result">
          <pre className={CODE}>{output}</pre>
        </Section>
      ) : s.state === 'declined' || s.state === 'interrupted' ? (
        <Section label={s.state === 'declined' ? 'Declined' : 'Interrupted'}>
          {output ? <pre className={CODE}>{output}</pre> : <p className="text-dim">The harness reported nothing more.</p>}
        </Section>
      ) : null}
      {s.active && onStop ? (
        <div className="flex flex-wrap items-center gap-2" data-subagent-stop-row>
          {/* Its state changes when the harness reports the end, never here: a refused stop leaves it running. */}
          <Button size="sm" onClick={stop} disabled={stopping} data-subagent-stop>
            {stopping ? 'Stopping…' : 'Stop this subagent'}
          </Button>
          {stopError ? (
            <span role="alert" className="min-w-0 flex-1 basis-40 break-words text-removed">
              {stopError}
            </span>
          ) : null}
        </div>
      ) : null}
      {!s.active && output ? (
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={copy}>
            Copy result
          </Button>
          <span role="status" className="text-dim">
            {copied}
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function SubagentsArea({
  id,
  className,
  view,
  subagents,
  selected,
  finishedOpen,
  focusAsk,
  listScroll,
  onSelect,
  onFinishedOpen,
  onClose,
  onGoToRequest,
  fileLinks,
  onStop,
}: {
  id: string;
  className?: string;
  /**
   * Stop one running subagent (its detail's "Stop this subagent"): present only where the session reports
   * `capabilities.stopSubagent`. Rejects with why it was refused.
   */
  onStop?: (id: string) => Promise<void>;
  /** Where a local-file link in a subagent's steps resolves (the session's project and directory). */
  fileLinks?: { projectId: string; cwd: string | null };
  view: Pick<AgentView, 'entries' | 'plans'>;
  subagents: Subagents;
  /** The subagent whose detail shows (one that is in the view), or null for the list. */
  selected: string | null;
  finishedOpen: boolean;
  /** Where the pane wants focus after the action that opened or changed the area. */
  focusAsk: SubagentsFocusAsk | null;
  /** The list's scroll position, kept by the pane across closing and a detail. */
  listScroll: MutableRefObject<number>;
  onSelect: (id: string | null) => void;
  onFinishedOpen: (open: boolean) => void;
  onClose: () => void;
  onGoToRequest: (requestId: string) => void;
}): JSX.Element {
  const rootRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [ask, setAsk] = useState<SubagentsFocusAsk | null>(null);
  const [roving, setRoving] = useState<string | null>(null);
  const nextAsk = useRef(0);
  const activeId = useId();
  const finishedId = useId();

  const focus = (a: SubagentsFocusAsk | null): void => {
    const root = rootRef.current;
    if (!a || !root) return;
    const title = root.querySelector<HTMLElement>('[data-subagent-title]');
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-subagent-row]'));
    if (a.to === 'title' || rows.length === 0) {
      (title ?? root.querySelector<HTMLElement>('[data-subagents-close]'))?.focus();
      return;
    }
    const wanted = (a.ids ?? []).map((want) => rows.find((r) => r.dataset['subagentRow'] === want)).find(Boolean);
    (wanted ?? rows.find((r) => r.tabIndex === 0) ?? rows[0])?.focus();
  };
  useEffect(() => focus(focusAsk), [focusAsk]);
  useEffect(() => focus(ask), [ask]);
  const askFocus = (to: SubagentsFocusAsk['to'], ids?: readonly string[]): void => {
    nextAsk.current += 1;
    setAsk({ to, n: nextAsk.current, ...(ids ? { ids } : {}) });
  };

  const current = selected ? (subagents.byId.get(selected) ?? null) : null;
  const showList = current === null;
  useLayoutEffect(() => {
    if (showList && listRef.current) listRef.current.scrollTop = listScroll.current;
  }, [showList, listScroll]);

  const open = (to: string): void => {
    onSelect(to);
    askFocus('title');
  };
  const toList = (from: string): void => {
    onSelect(null);
    askFocus('rows', [from]);
  };

  const sections = subagentSections(subagents.list);
  const finished = foldFinished(sections.finished, finishedOpen);
  const rowIds = [...sections.active, ...finished.shown].map((r) => r.subagent.id);
  const tabStop = roving && rowIds.includes(roving) ? roving : rowIds[0];
  const rowOf = (row: SubagentRow): JSX.Element => {
    const s = row.subagent;
    return (
      <li key={s.id}>
        <Row
          row={row}
          parentTitle={s.parentId ? (subagents.byId.get(s.parentId)?.title ?? null) : null}
          tabStop={tabStop === s.id}
          onFocus={() => setRoving(s.id)}
          onOpen={() => open(s.id)}
        />
      </li>
    );
  };

  /** One tab stop for the rows: arrows, Home and End move between them. */
  const onListKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-subagent-row]'));
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (at < 0 || e.metaKey || e.ctrlKey || e.altKey) return;
    const to =
      e.key === 'ArrowDown' ? Math.min(rows.length - 1, at + 1) : e.key === 'ArrowUp' ? Math.max(0, at - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    rows[to]?.focus();
  };

  const heading = cn('flex items-center gap-1.5 px-2.5 pb-0.5 pt-2 font-medium text-dim', SMALL);
  return (
    <aside
      ref={rootRef}
      id={id}
      role="complementary"
      aria-label="Subagents"
      data-agent-subagents
      className={cn('flex min-h-0 flex-col bg-panel', className)}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        if (current) toList(current.id);
        else onClose();
      }}
    >
      <div className={cn('flex h-8 shrink-0 items-center gap-2 border-b border-edge px-2.5', TEXT)}>
        <h2 className="shrink-0 font-medium text-fg">Subagents</h2>
        <span className="min-w-0 flex-1 truncate text-dim" data-subagents-counts>
          {subagentCountsText(subagents.list, ' · ')}
        </span>
        <button type="button" aria-label="Close subagents" onClick={onClose} className={cn(QUIET_BUTTON, 'h-6')} data-subagents-close>
          <CloseIcon size={12} />
        </button>
      </div>
      {current ? (
        <Detail
          key={current.id}
          subagent={current}
          parent={current.parentId ? (subagents.byId.get(current.parentId) ?? null) : null}
          view={view}
          subagents={subagents}
          onBack={() => (current.parentId && subagents.byId.has(current.parentId) ? open(current.parentId) : toList(current.id))}
          onOpen={open}
          onGoToRequest={onGoToRequest}
          {...(fileLinks ? { fileLinks } : {})}
          {...(onStop ? { onStop } : {})}
        />
      ) : (
        <div
          ref={listRef}
          className="min-h-0 flex-1 overflow-y-auto pb-2"
          onScroll={(e) => {
            listScroll.current = e.currentTarget.scrollTop;
          }}
          onKeyDown={onListKey}
          data-subagents-list
        >
          {subagents.list.length === 0 ? <p className={cn('px-2.5 py-3 text-dim', TEXT)}>No subagents in this session.</p> : null}
          {sections.active.length > 0 ? (
            <section aria-labelledby={activeId}>
              <h3 id={activeId} className={heading}>
                Active <span className="tabular-nums">{sections.active.length}</span>
              </h3>
              <ul>{sections.active.map(rowOf)}</ul>
            </section>
          ) : null}
          {sections.finished.length > 0 ? (
            <section aria-labelledby={finishedId}>
              <h3 id={finishedId} className={heading}>
                Finished <span className="tabular-nums">{sections.finished.length}</span>
              </h3>
              <ul>{finished.shown.map(rowOf)}</ul>
              {sections.finished.length > FINISHED_FOLD_MIN && (finished.hidden > 0 || finishedOpen) ? (
                <button
                  type="button"
                  aria-expanded={finishedOpen}
                  onClick={() => onFinishedOpen(!finishedOpen)}
                  className={cn(QUIET_BUTTON, 'ml-1 mt-0.5', TEXT)}
                  data-subagents-more
                >
                  <ChevronIcon size={12} className={cn('transition-transform', finishedOpen && 'rotate-90')} />
                  {finishedOpen ? 'Show fewer finished' : `${finished.hidden} more finished`}
                </button>
              ) : null}
            </section>
          ) : null}
        </div>
      )}
    </aside>
  );
}

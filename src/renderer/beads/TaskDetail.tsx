import { useCallback, useEffect, useState } from 'react';
import {
  Badge,
  Button,
  Dialog,
  DropdownMenu,
  Field,
  IconButton,
  Panel,
  StateBlock,
  PanelBody,
  PanelHeaderActions,
  Row,
  cn,
  showToast,
} from '../ui';
import { useActiveBeads, useBeadsStore } from './beadsStore';
import {
  childrenOf,
  edgesFor,
  isTerminal,
  openChildCount,
  priorityLabel,
  stateWord,
  type IssueEdges,
} from './graphSelectors';
import type { BeadsComment, BeadsIssue, BeadsTaskGraph } from '@shared/ipc/channels';
import { RenderedMarkdown } from '../content';
import { MoreIcon, PlusIcon } from '../ui/icons';
import { ExtraWaitBadges, ShortId, StateBadge, TypeTag } from './StateBadge';
import { useActiveKey, useActiveProjectId } from '../workspace/navigationStore';
import { ipcErrorText } from '../providerClient/ipcError';

/** Shared inline error line (D-2: br's message shown verbatim next to the
 *  control that failed). */
function InlineError({ message }: { message: string }): JSX.Element {
  return <p className="whitespace-pre-wrap break-words text-[12px] text-removed">{message}</p>;
}

const INPUT_CLASS = cn(
  'w-full rounded border border-control-edge bg-bg px-2 py-1 text-[13px] text-fg',
  'outline-none placeholder:text-dim hover:border-accent focus-ring',
);

/** A stored timestamp in the reader's locale ("Dec 19, 10:31"); the stored text when it does not parse. */
export function formatWhen(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** The bead as Markdown, for "Copy as Markdown": title, a facts line, then the description. */
export function issueMarkdown(graph: BeadsTaskGraph, issue: BeadsIssue): string {
  const facts = [`\`${issue.id}\``, issue.issueType, priorityLabel(issue.priority), stateWord(graph, issue)];
  const body = issue.body.trim();
  return `# ${issue.title}\n\n${facts.join(' · ')}\n${body ? `\n${body}\n` : ''}`;
}

/**
 * Detail view for the issue selected in the workgraph panel. It reads as a document with a 680px reading width
 * (docs/design/ui-ux-revamp.md, "Workgraph and task detail"): type, id and parent; the title; a row of state and
 * metadata; then Description, Depends on, Blocks, Children and Comments. "Close bead…" (or "Reopen bead" once it
 * is closed) sits in the header with a menu for the other actions.
 */
export function TaskDetail(): JSX.Element {
  const key = useActiveKey();
  const { graph, selectedId } = useActiveBeads();
  const selectAction = useBeadsStore((s) => s.select);
  const activeId = useActiveProjectId();
  const select = (id: string): void => {
    if (key) selectAction(key, id);
  };

  const issue =
    graph != null && selectedId != null
      ? graph.issues.find((i) => i.id === selectedId) ?? null
      : null;

  if (graph == null || issue == null) {
    return (
      <Panel>
        <PanelBody>
          <StateBlock kind="empty" title="No task selected" detail="Select an issue from the workgraph." />
        </PanelBody>
      </Panel>
    );
  }

  const edges = edgesFor(graph, issue.id);
  const children = childrenOf(graph, issue.id);
  const openChildren = openChildCount(graph, issue);

  return (
    <Panel>
      {/* The task's actions sit in the group header, beside the "Task" tab (docs/design/ui-ux-revamp.md,
          "Panel groups"). */}
      <PanelHeaderActions label="Task actions">
        <TaskActions graph={graph} issue={issue} />
      </PanelHeaderActions>
      <PanelBody>
        <article aria-label={`Task ${issue.id}`} className="flex max-w-[680px] flex-col gap-[12px] px-[20px] py-[16px]">
          <header className="flex flex-col gap-[6px]">
            <div className="flex min-w-0 flex-wrap items-center gap-[6px] text-[12px] text-dim">
              <TypeTag type={issue.issueType} />
              <code className="font-mono text-[11px]">{issue.id}</code>
              {edges.parents.map((parent) => (
                <span key={parent.id} className="flex min-w-0 items-center gap-[4px]">
                  <span>in</span>
                  <button
                    type="button"
                    onClick={() => select(parent.id)}
                    title={parent.id}
                    className="min-w-0 truncate rounded-sm text-accent underline-offset-2 outline-none hover:underline focus-ring"
                  >
                    {parent.title}
                  </button>
                </span>
              ))}
            </div>
            <h2 className="text-[15px] font-semibold leading-snug text-fg-strong">{issue.title}</h2>
            <dl aria-label="Facts" className="flex flex-wrap items-center gap-x-[14px] gap-y-[4px] text-[12px]">
              <div className="flex items-center gap-[4px]">
                <dt className="sr-only">State</dt>
                <dd className="flex items-center gap-[4px]">
                  <StateBadge graph={graph} issue={issue} />
                  <ExtraWaitBadges graph={graph} issue={issue} />
                </dd>
              </div>
              <Fact name="Priority">{priorityLabel(issue.priority)}</Fact>
              {issue.updatedAt && <Fact name="Updated">{formatWhen(issue.updatedAt)}</Fact>}
              {issue.externalRef && <Fact name="Ref"><span className="font-mono">{issue.externalRef}</span></Fact>}
            </dl>
            {issue.labels.length > 0 && (
              <div aria-label="Labels" role="group" className="flex flex-wrap items-center gap-[6px]">
                {issue.labels.map((label) => (
                  <Badge key={label}>{label}</Badge>
                ))}
              </div>
            )}
          </header>

          {issue.body.trim().length > 0 && (
            <section aria-label="Description" className="flex flex-col gap-[4px]">
              <SectionTitle>Description</SectionTitle>
              <RenderedMarkdown source={issue.body} compact linkContext={{ projectId: activeId }} />
            </section>
          )}

          <EdgeList title="Depends on" graph={graph} issues={edges.blockedBy} onSelect={select} markComplete />
          <EdgeList title="Blocks" graph={graph} issues={edges.blocks} onSelect={select} />
          <EdgeList
            title="Children"
            count={openChildren > 0 ? `${openChildren} open` : undefined}
            graph={graph}
            issues={children}
            onSelect={select}
          />

          <CommentsSection issueId={issue.id} />
          <AddChildSection parentId={issue.id} />
        </article>
      </PanelBody>
    </Panel>
  );
}

/** One "Name value" pair in the facts row. */
function Fact({ name, children }: { name: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="flex items-baseline gap-[4px]">
      <dt className="text-dim">{name}</dt>
      <dd className="text-fg">{children}</dd>
    </div>
  );
}

/**
 * The header's actions: "Close bead…" for a bead that is not closed (it asks for an optional reason), "Reopen
 * bead" for a closed one, and a menu with Copy id and Copy as Markdown.
 */
function TaskActions({ graph, issue }: { graph: BeadsTaskGraph; issue: BeadsIssue }): JSX.Element | null {
  const activeId = useActiveProjectId();
  const beadsKey = useActiveKey();
  const beadsReopen = useBeadsStore((s) => s.beadsReopen);
  const [closing, setClosing] = useState(false);
  const [reopening, setReopening] = useState(false);

  // A different bead never inherits an open close dialog.
  useEffect(() => setClosing(false), [issue.id]);

  if (!activeId || !beadsKey) return null;
  const closed = isTerminal(issue.status);

  const reopen = async (): Promise<void> => {
    setReopening(true);
    const err = await beadsReopen(beadsKey, issue.id);
    setReopening(false);
    if (err) showToast({ tone: 'error', message: `Could not reopen ${issue.id}`, detail: err });
  };

  const copy = async (text: string, what: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      showToast({ tone: 'success', message: `Copied ${what}` });
    } catch (err) {
      showToast({ tone: 'error', message: `Could not copy ${what}`, detail: ipcErrorText(err) });
    }
  };

  return (
    <>
      {closed ? (
        <Button size="sm" disabled={reopening} onClick={() => void reopen()}>
          {reopening ? 'Reopening…' : 'Reopen bead'}
        </Button>
      ) : (
        <Button size="sm" onClick={() => setClosing(true)}>
          Close bead…
        </Button>
      )}
      <DropdownMenu
        label="Task actions"
        trigger={
          <IconButton size="sm" label="More task actions">
            <MoreIcon />
          </IconButton>
        }
        items={[
          { label: 'Copy id', onSelect: () => void copy(issue.id, 'the id') },
          { label: 'Copy as Markdown', onSelect: () => void copy(issueMarkdown(graph, issue), 'the task as Markdown') },
        ]}
      />
      {!closed && <CloseDialog open={closing} onOpenChange={setClosing} issue={issue} beadsKey={beadsKey} />}
    </>
  );
}

/** Asks for an optional reason, then closes the bead; br's refusal shows in place of the field's help. */
function CloseDialog({
  open,
  onOpenChange,
  issue,
  beadsKey,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  issue: BeadsIssue;
  /** The location key of the workgraph the task is in. */
  beadsKey: string;
}): JSX.Element {
  const beadsClose = useBeadsStore((s) => s.beadsClose);
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setReason('');
    setError(null);
  }, [open]);

  const submit = async (): Promise<void> => {
    setPending(true);
    setError(null);
    const err = await beadsClose(beadsKey, issue.id, reason.trim() || undefined);
    setPending(false);
    if (err) setError(err);
    else onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
      title={`Close ${issue.id}?`}
      description={issue.title}
      footer={
        <>
          <Button variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" disabled={pending} onClick={() => void submit()}>
            {pending ? 'Closing…' : 'Close bead'}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field
          label="Reason"
          hint="optional"
          help="Recorded with the bead, e.g. Fixed in the refund handler."
          {...(error ? { error } : {})}
        >
          {(props) => (
            <input
              {...props}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={pending}
              className={INPUT_CLASS}
            />
          )}
        </Field>
      </form>
    </Dialog>
  );
}

/** Section heading used by the write sections. */
function SectionTitle({ children }: { children: React.ReactNode }): JSX.Element {
  return <div className="flex items-center text-[11px] font-semibold uppercase tracking-wide text-dim">{children}</div>;
}

/** Lists comments and offers an inline add form. */
function CommentsSection({ issueId }: { issueId: string }): JSX.Element | null {
  const activeId = useActiveProjectId();
  const beadsKey = useActiveKey();
  const beadsComment = useBeadsStore((s) => s.beadsComment);
  const beadsListComments = useBeadsStore((s) => s.beadsListComments);
  const [comments, setComments] = useState<BeadsComment[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    if (!activeId || !beadsKey) return;
    const res = await beadsListComments(beadsKey, issueId);
    setComments(res.comments);
    setLoadError(res.error);
  }, [activeId, beadsKey, issueId, beadsListComments]);

  // Reload comments whenever the selected issue changes.
  useEffect(() => {
    setText('');
    setError(null);
    void reload();
  }, [reload]);

  if (!activeId || !beadsKey) return null;

  const submit = async (): Promise<void> => {
    const message = text.trim();
    if (!message) return;
    setPending(true);
    setError(null);
    const err = await beadsComment(beadsKey, issueId, message);
    setPending(false);
    if (err) setError(err);
    else {
      setText('');
      void reload();
    }
  };

  return (
    <section aria-label="Comments" className="flex flex-col gap-[6px]">
      <SectionTitle>
        Comments
        {comments.length > 0 && <Badge className="ml-[6px] tracking-normal">{comments.length}</Badge>}
      </SectionTitle>
      {loadError && <InlineError message={loadError} />}
      {comments.length === 0 && !loadError ? (
        <p className="text-[12px] text-dim">No comments yet.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {comments.map((c) => (
            <li key={c.id} className="rounded border border-edge bg-panel px-2 py-1">
              <div className="flex items-center gap-2 text-[11px] text-dim">
                <span className="font-medium text-fg">{c.author || 'unknown'}</span>
                {c.createdAt && <span title={c.createdAt}>{formatWhen(c.createdAt)}</span>}
              </div>
              <p className="whitespace-pre-wrap break-words text-[12px] text-fg">{c.text}</p>
            </li>
          ))}
        </ul>
      )}
      <textarea
        aria-label="Add comment"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Add a comment…"
        rows={2}
        className={cn(INPUT_CLASS, 'resize-y')}
      />
      <div className="flex items-center gap-2">
        <Button size="sm" variant="primary" disabled={pending || text.trim() === ''} onClick={() => void submit()}>
          {pending ? 'Adding…' : 'Add comment'}
        </Button>
        {error && <InlineError message={error} />}
      </div>
    </section>
  );
}

/** Inline form to create a child bead under the selected issue. */
function AddChildSection({ parentId }: { parentId: string }): JSX.Element | null {
  const activeId = useActiveProjectId();
  const beadsKey = useActiveKey();
  const beadsCreate = useBeadsStore((s) => s.beadsCreate);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState(2);
  const [description, setDescription] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Collapse the form when switching to a different parent issue.
  useEffect(() => {
    setOpen(false);
    setTitle('');
    setDescription('');
    setError(null);
  }, [parentId]);

  if (!activeId || !beadsKey) return null;

  const submit = async (): Promise<void> => {
    const t = title.trim();
    if (!t) return;
    setPending(true);
    setError(null);
    const err = await beadsCreate(beadsKey, {
      title: t,
      parent: parentId,
      priority,
      description: description.trim() || undefined,
    });
    setPending(false);
    if (err) {
      setError(err);
      return;
    }
    setTitle('');
    setDescription('');
    setOpen(false);
  };

  return (
    <section aria-label="Add child bead" className="flex flex-col gap-[6px] border-t border-edge pt-[12px]">
      <SectionTitle>Add child bead</SectionTitle>
      {!open ? (
        <Button size="sm" className="self-start" onClick={() => setOpen(true)}>
          <PlusIcon size={12} />
          Add child
        </Button>
      ) : (
        <>
          <input
            aria-label="Child title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Title (required)"
            className={INPUT_CLASS}
          />
          <label className="flex items-center gap-2 text-[12px] text-dim">
            Priority
            <select
              aria-label="Child priority"
              value={priority}
              onChange={(e) => setPriority(Number(e.target.value))}
              className={cn(INPUT_CLASS, 'w-auto')}
            >
              {[0, 1, 2, 3, 4].map((p) => (
                <option key={p} value={p}>
                  P{p}
                </option>
              ))}
            </select>
          </label>
          <textarea
            aria-label="Child description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Description (optional)"
            rows={2}
            className={cn(INPUT_CLASS, 'resize-y')}
          />
          <div className="flex items-center gap-2">
            <Button size="sm" variant="primary" disabled={pending || title.trim() === ''} onClick={() => void submit()}>
              {pending ? 'Creating…' : 'Create'}
            </Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            {error && <InlineError message={error} />}
          </div>
        </>
      )}
    </section>
  );
}

interface EdgeListProps {
  title: string;
  /** Shown after the title ("2 open"). */
  count?: string;
  graph: BeadsTaskGraph;
  issues: IssueEdges['blocks'];
  onSelect: (id: string) => void;
  /** Strike through + dim items whose status is terminal (a completed blocker no
   *  longer blocks). Used by the "Depends on" list. */
  markComplete?: boolean;
}

function EdgeList({ title, count, graph, issues, onSelect, markComplete = false }: EdgeListProps): JSX.Element | null {
  if (issues.length === 0) return null;
  return (
    <section aria-label={title} className="flex flex-col gap-[2px]">
      <SectionTitle>
        {title}
        {count ? <span className="ml-[6px] normal-case tracking-normal">{count}</span> : null}
      </SectionTitle>
      <div role="list" className="-mx-[8px]">
        {issues.map((dep: BeadsIssue) => {
          const done = markComplete && isTerminal(dep.status);
          return (
            <Row
              key={dep.id}
              role="listitem"
              onClick={() => onSelect(dep.id)}
              className={cn(done && 'opacity-60')}
              prefix={<TypeTag type={dep.issueType} />}
              suffix={<StateBadge graph={graph} issue={dep} />}
            >
              <span className="flex min-w-0 items-baseline gap-[6px]">
                <span className={cn('truncate', done && 'line-through')}>{dep.title}</span>
                <ShortId id={dep.id} />
              </span>
            </Row>
          );
        })}
      </div>
    </section>
  );
}

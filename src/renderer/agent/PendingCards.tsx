/**
 * What waits for the user: an approval card, a question card, or an unsupported
 * request with Decline. Nothing here is pre-selected or focused, and nothing is
 * answered without a click. The cards sit directly above the composer, at the
 * transcript's reading width, outlined in the warning tone with a warning bar on
 * the left, with a heading that says what is asked. An approval card names what
 * will run, on which host and in which directory, then the harness's own choices.
 */
import { useId, useRef, useState, type ReactNode } from 'react';
import type { AgentApproval, AgentPending, AgentQuestionRequest } from '@shared/agent/fold';
import type { AgentPageLink, AgentQuestion, AgentRequestKind } from '@shared/agent/types';
import type { AgentPaneRef } from '@shared/ipc/channels';
import { agentCockpit } from '../providerClient';
import { Button, cn } from '../ui';
import { TypeInTerminalChooser } from '../workspace/HandoffChoosers';
import { checkCommandForTyping, handoffHost } from '../workspace/handoff';
import { AgentsIcon, QuestionIcon, ShieldIcon } from '../ui/icons';
import { READING_WIDTH } from './Composer';
import { ipcErrorText } from '../providerClient/ipcError';

const CARD =
  'rounded border border-l-[3px] border-warn/55 border-l-warn bg-panel px-3 py-2.5 text-[length:calc(var(--mono-size)*0.92)] outline-none focus:outline-solid focus:outline-2 focus:outline-offset-1 focus:outline-focus';
const FIELD =
  'w-full rounded border border-control-edge bg-bg px-2 py-1 text-[length:calc(var(--mono-size)*0.92)] text-fg outline-none placeholder:text-dim focus-ring';
const EYEBROW = 'flex items-center gap-1.5 text-[length:calc(var(--mono-size)*0.85)] font-medium text-warn';

/** What an approval would let the agent do, as the start of the sentence that says where. */
const ACTION: Record<AgentRequestKind, string> = {
  tool: 'Use a tool',
  command: 'Run a command',
  'file-change': 'Change files',
  permissions: 'Grant more permissions',
  'open-url': 'Open a page in your browser',
  unsupported: 'Answer a request this view cannot show',
};

/** Where the session runs: its host (null for this computer) and its directory. */
export interface RequestWhere {
  host: string | null;
  dir: string | null;
}

/**
 * "Run a command on <host> in <dir>": what the approval is for and where it applies. The directory is the one the
 * request reports with it (a Codex command runs in its own), else the session's.
 */
function WhereLine({ kind, cwd, where }: { kind: AgentRequestKind; cwd: string | undefined; where: RequestWhere }): JSX.Element {
  const dir = cwd || where.dir;
  return (
    <span className="min-w-0 break-words text-[length:calc(var(--mono-size)*0.85)] font-normal text-dim" data-agent-request-where>
      {ACTION[kind] ?? ACTION.tool} on{' '}
      {where.host ? (
        <span className="rounded-sm border border-edge-strong px-1 text-fg" title={`Host ${where.host}`}>
          {where.host}
        </span>
      ) : (
        'this computer'
      )}
      {dir ? (
        <>
          {' '}
          in <span className="break-all font-mono text-fg">{dir}</span>
        </>
      ) : null}
    </span>
  );
}

/** The subagent a request comes from, and how its steps are opened. */
export interface RequestOrigin {
  of: (request: AgentPending) => { id: string; title: string } | null;
  onShow: (id: string, opener: HTMLElement) => void;
}

/** "From subagent <title>": absent when the request names no item or its subagent is not in the view. */
function OriginLine({ request, origin }: { request: AgentPending; origin: RequestOrigin | undefined }): JSX.Element | null {
  const from = origin?.of(request);
  if (!origin || !from) return null;
  return (
    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 text-dim" data-agent-request-origin={from.id}>
      <span className="flex min-w-0 items-center gap-1.5">
        <AgentsIcon size={12} />
        <span className="min-w-0 truncate">
          From subagent <span className="text-fg">{from.title}</span>
        </span>
      </span>
      <button
        type="button"
        onClick={(e) => origin.onShow(from.id, e.currentTarget)}
        className="shrink-0 rounded text-accent underline underline-offset-2 outline-none hover:text-fg focus-ring"
      >
        Show its steps
      </button>
    </div>
  );
}

/** The host's refusal of a command goes to the view that issued it. */
type OnError = (error: string) => void;
const run = (command: Promise<unknown>, onError: OnError): void => {
  void command.catch((err: unknown) => onError(ipcErrorText(err)));
};

/**
 * The cards, laid out so that answering one never brings another card's button
 * under the pointer: an answered card stays, disabled, until nothing is pending,
 * and a newer card is placed above the older ones in a bottom-anchored column.
 */
export function PendingStack({
  pending,
  ...card
}: {
  target: AgentPaneRef;
  pending: AgentPending[];
  name: string;
  where: RequestWhere;
  denyWithMessage: boolean;
  onError: OnError;
  origin?: RequestOrigin;
}): JSX.Element | null {
  const held = useRef<AgentPending[]>([]);
  const known = new Set(held.current.map((p) => p.requestId));
  held.current = pending.length ? [...held.current, ...pending.filter((p) => !known.has(p.requestId))] : [];
  if (held.current.length === 0) return null;
  const live = new Set(pending.map((p) => p.requestId));
  return (
    // It gives up height (and scrolls) before the transcript's box does: the Subagents sheet keeps a minimum there.
    <div className="flex max-h-[60%] shrink flex-col-reverse gap-2 overflow-y-auto px-6 pb-2 pt-1" data-agent-pending>
      {held.current.map((p) => (
        <fieldset
          key={p.requestId}
          disabled={!live.has(p.requestId)}
          className={cn(READING_WIDTH, 'min-w-0 shrink-0', !live.has(p.requestId) && 'opacity-40')}
          data-agent-answered={live.has(p.requestId) ? undefined : true}
        >
          <PendingCard request={p} {...card} />
        </fieldset>
      ))}
    </div>
  );
}

function PendingCard({
  target,
  request,
  name,
  where,
  denyWithMessage,
  onError,
  origin,
}: {
  target: AgentPaneRef;
  request: AgentPending;
  name: string;
  where: RequestWhere;
  denyWithMessage: boolean;
  onError: OnError;
  origin?: RequestOrigin;
}): JSX.Element {
  const from = <OriginLine request={request} origin={origin} />;
  return request.type === 'approval' ? (
    <ApprovalCard
      target={target}
      request={request}
      name={name}
      where={where}
      denyWithMessage={denyWithMessage}
      onError={onError}
      origin={from}
    />
  ) : (
    <QuestionCard target={target} request={request} name={name} onError={onError} origin={from} />
  );
}

/**
 * The page an `open-url` request opens, as main checked it, drawn apart from and above the server's own text so that
 * nothing the server writes can stand in for it or push it out of view: the host the browser will contact, set apart,
 * a warning for an international (punycode) name, and the full address to examine before opening it.
 */
function PageToOpen({ link }: { link: AgentPageLink }): JSX.Element {
  return (
    <div className="mt-1.5 rounded border border-edge-strong bg-elev px-2 py-1.5" data-agent-request-link>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-[length:calc(var(--mono-size)*0.85)] text-dim">Opens in your browser, not in Agent Cockpit:</span>
        <span className="break-all font-mono font-semibold text-fg" data-agent-request-host>
          {link.host}
        </span>
      </div>
      {link.punycode ? (
        <div role="note" className="mt-1 text-[length:calc(var(--mono-size)*0.92)] text-warn" data-agent-request-punycode>
          ⚠ This is an international domain name (punycode). It can imitate another site&apos;s name: check it before opening.
        </div>
      ) : null}
      <div className="mt-1 text-[length:calc(var(--mono-size)*0.85)] text-dim">Full address:</div>
      <div className="max-h-24 select-text overflow-auto break-all font-mono text-[length:calc(var(--mono-size)*0.92)] text-fg" data-agent-request-url>
        {link.url}
      </div>
    </div>
  );
}

function ApprovalCard({
  target,
  request,
  name,
  where,
  denyWithMessage,
  onError,
  origin,
}: {
  target: AgentPaneRef;
  request: AgentApproval;
  name: string;
  where: RequestWhere;
  denyWithMessage: boolean;
  onError: OnError;
  origin: ReactNode;
}): JSX.Element {
  const [feedback, setFeedback] = useState('');
  /** "Deny and say why…" was pressed: the reason field is shown, and the deny choices send what it holds. */
  const [explaining, setExplaining] = useState(false);
  const reasonRef = useRef<HTMLInputElement | null>(null);
  const [chooserOpen, setChooserOpen] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const titleId = useId();
  // A command approval can be typed (not run) into a terminal tab; the approval itself is not answered.
  const typeable = request.kind === 'command' && typeof request.command === 'string' && request.command !== '';
  const openTypeIn = (): void => {
    const checked = checkCommandForTyping(request.command);
    if (!checked.ok) {
      setRefusal(checked.message);
      return;
    }
    setRefusal(null);
    if (!handoffHost(target.projectId)) {
      setRefusal('The terminal tabs are not available right now.');
      return;
    }
    setChooserOpen(true);
  };
  const canExplain = denyWithMessage && request.choices.some((c) => c.scope === 'deny' || c.scope === 'cancel');
  return (
    <div
      className={CARD}
      role="group"
      aria-labelledby={titleId}
      // Takes focus only when the reader asks for it ("Go to the request" in a subagent's detail).
      tabIndex={-1}
      data-agent-request={request.requestId}
      data-agent-permission
      data-kind={request.kind}
    >
      <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className={EYEBROW}>
          <ShieldIcon size={13} className="self-center" />
          {request.kind === 'unsupported' ? 'Request this view cannot answer' : 'Approval needed'}
        </span>
        {request.kind === 'unsupported' ? null : request.kind === 'open-url' ? (
          // The page opens in this computer's browser wherever the session runs; nothing runs in a directory.
          <span className="text-[length:calc(var(--mono-size)*0.85)] font-normal text-dim" data-agent-request-where>
            {ACTION['open-url']} on this computer
          </span>
        ) : (
          <WhereLine kind={request.kind} cwd={request.cwd} where={where} />
        )}
      </div>
      <div className="break-words font-medium text-fg" id={titleId} data-agent-request-title>
        {request.title}
      </div>
      {origin}
      {request.kind === 'open-url' && request.link ? <PageToOpen link={request.link} /> : null}
      {request.kind === 'open-url' && request.link ? (
        request.detail ? (
          <div className="mt-1.5">
            <div className="text-[length:calc(var(--mono-size)*0.85)] text-dim">The server says (its own words, not checked):</div>
            <pre
              className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-edge bg-bg px-2 py-1.5 font-mono text-[length:calc(var(--mono-size)*0.92)] text-fg"
              data-agent-request-server-text
            >
              {request.detail}
            </pre>
          </div>
        ) : null
      ) : (
        <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-edge bg-bg px-2 py-1.5 font-mono text-[length:calc(var(--mono-size)*0.92)] text-fg">
          {request.detail}
        </pre>
      )}
      {canExplain && explaining ? (
        <label className="mt-2 block">
          <span className="mb-0.5 block text-[length:calc(var(--mono-size)*0.85)] text-dim">Your reason, sent to {name} with the denial</span>
          <input
            ref={reasonRef}
            className={FIELD}
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            data-agent-deny-reason
          />
        </label>
      ) : null}
      {refusal ? (
        <div role="alert" className="mt-2 break-words text-[length:calc(var(--mono-size)*0.92)] text-removed" data-handoff-refusal>
          {refusal}
        </div>
      ) : null}
      <div className="mt-2 flex flex-wrap justify-end gap-2">
        {typeable ? (
          <Button
            size="md"
            variant="default"
            className="mr-auto"
            aria-haspopup="dialog"
            title="Type this command at a terminal prompt without running it. This request stays waiting."
            onClick={openTypeIn}
          >
            Type in terminal tab
          </Button>
        ) : null}
        {request.choices.map((c) => (
          <Button
            key={c.id}
            size="md"
            variant={c.scope === 'once' ? 'primary' : c.scope === 'deny' || c.scope === 'cancel' ? 'danger' : 'default'}
            onClick={() => {
              const message = c.scope === 'deny' || c.scope === 'cancel' ? feedback.trim() || undefined : undefined;
              run(agentCockpit.agent.approve(target, request.requestId, c.id, message), onError);
            }}
          >
            {c.label}
          </Button>
        ))}
        {canExplain && !explaining ? (
          <Button
            size="md"
            variant="ghost"
            onClick={() => {
              setExplaining(true);
              // The field the reader asked for takes the keyboard once it is drawn.
              requestAnimationFrame(() => reasonRef.current?.focus());
            }}
          >
            Deny and say why…
          </Button>
        ) : null}
        {/* An unsupported request without choices can only be declined. */}
        {request.choices.some((c) => c.scope === 'deny') ? null : (
          <Button
            size="md"
            variant="danger"
            onClick={() => run(agentCockpit.agent.decline(target, request.requestId), onError)}
          >
            Decline
          </Button>
        )}
      </div>
      {typeable ? (
        <TypeInTerminalChooser
          projectId={target.projectId}
          agentId={target.agentId}
          command={request.command ?? ''}
          open={chooserOpen}
          onOpenChange={setChooserOpen}
        />
      ) : null}
    </div>
  );
}

interface Draft {
  picked: string[];
  other: string;
}

const answerOf = (q: AgentQuestion, d: Draft | undefined): string[] => {
  const other = d?.other ?? '';
  const picked = d?.picked ?? [];
  if (!other) return picked;
  return q.multiSelect ? [...picked, other] : [other];
};

function QuestionCard({
  target,
  request,
  name,
  onError,
  origin,
}: {
  target: AgentPaneRef;
  request: AgentQuestionRequest;
  name: string;
  onError: OnError;
  origin: ReactNode;
}): JSX.Element {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const titleId = useId();
  const set = (id: string, next: Draft): void => setDrafts((d) => ({ ...d, [id]: next }));
  // An optional question (an MCP form's optional field) may stay unanswered.
  const complete = request.questions.every((q) => q.optional === true || answerOf(q, drafts[q.id]).length > 0);
  return (
    <div className={CARD} role="group" aria-labelledby={titleId} tabIndex={-1} data-agent-request={request.requestId} data-agent-question>
      <div className={EYEBROW} id={titleId}>
        <QuestionIcon size={13} />
        {/* Who asks when it is not the harness (an MCP server's form), as the adapter cleaned it: plain text. */}
        {request.title ?? `${name} asks`}
        {request.blocking ? null : <span className="font-normal text-dim">· continues without an answer</span>}
      </div>
      {origin}
      {request.detail ? (
        <div className="mt-1 whitespace-pre-wrap break-words text-fg" data-agent-question-detail>
          {request.detail}
        </div>
      ) : null}
      {request.questions.map((q) => {
        const draft = drafts[q.id] ?? { picked: [], other: '' };
        return (
          <fieldset key={q.id} className="mt-2 min-w-0">
            <legend className="mb-1 break-words text-[length:var(--mono-size)] text-fg">
              {q.header ? <span className="text-dim">{q.header}: </span> : null}
              {q.text}
              {q.optional ? <span className="text-dim"> (optional)</span> : null}
            </legend>
            {q.options?.length ? (
              <div className="space-y-1">
                {q.options.map((o) => (
                  <label
                    key={o.label}
                    className="flex cursor-pointer items-start gap-2 rounded border border-edge bg-bg/50 px-2 py-1.5 hover:border-edge-strong hover:bg-elev/50 has-[:checked]:border-accent has-[:checked]:bg-accent/10"
                  >
                    <input
                      type={q.multiSelect ? 'checkbox' : 'radio'}
                      name={`${request.requestId}:${q.id}`}
                      className="mt-0.5 accent-[var(--color-accent)]"
                      checked={draft.picked.includes(o.label)}
                      onChange={(e) =>
                        set(
                          q.id,
                          q.multiSelect
                            ? {
                                ...draft,
                                picked: e.target.checked
                                  ? [...draft.picked, o.label]
                                  : draft.picked.filter((p) => p !== o.label),
                              }
                            : { picked: [o.label], other: '' },
                        )
                      }
                    />
                    <span className="min-w-0 break-words">
                      <span className="text-fg">{o.label}</span>
                      {o.description ? <span className="block text-dim">{o.description}</span> : null}
                    </span>
                  </label>
                ))}
              </div>
            ) : null}
            {q.isOther ? (
              <input
                aria-label={q.options?.length ? `Other answer: ${q.text}` : q.text}
                type={q.isSecret ? 'password' : 'text'}
                autoComplete="off"
                placeholder={q.options?.length ? 'Other' : 'Answer'}
                className={`${FIELD} mt-1`}
                value={draft.other}
                onChange={(e) => set(q.id, { picked: q.multiSelect ? draft.picked : [], other: e.target.value })}
              />
            ) : null}
          </fieldset>
        );
      })}
      <div className="mt-2 flex flex-wrap justify-end gap-2">
        <Button
          size="md"
          variant="danger"
          onClick={() => run(agentCockpit.agent.decline(target, request.requestId), onError)}
        >
          Decline
        </Button>
        <Button
          size="md"
          variant="primary"
          disabled={!complete}
          title={complete ? undefined : 'Answer every required question first'}
          onClick={() => {
            const answers = Object.fromEntries(request.questions.map((q) => [q.id, answerOf(q, drafts[q.id])]));
            run(agentCockpit.agent.answer(target, request.requestId, answers), onError);
          }}
        >
          Answer
        </Button>
      </div>
    </div>
  );
}

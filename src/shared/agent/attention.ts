/**
 * The per-host status feed (docs/design/unified-tabs.md "Attention, jump and notification").
 * One small value per live agent session host of a project, derived in main from its
 * attached view and link, so the renderer knows which tabs need the user without any
 * view being mounted. Pure and harness-agnostic; carries no conversation text beyond the
 * title of the first waiting request (an approval's own title or a question's header).
 */
import type { AgentView } from './fold';
import type { AgentLink } from './types';

/**
 *  - `needs-you`: a pending approval or question;
 *  - `running`: a turn is in progress;
 *  - `idle`: attached, nothing happening;
 *  - `ended`: the harness stopped, or no host listens;
 *  - `unknown`: not attached yet, another profile's host, or a state this build does not know
 *    (an older host), never shown as a need.
 */
export type AgentAttentionState = 'needs-you' | 'running' | 'idle' | 'ended' | 'unknown';

export interface AgentAttention {
  state: AgentAttentionState;
  /** Pending approvals and questions. */
  pending: number;
  /** The first waiting request's title, clipped; null when nothing waits. */
  title: string | null;
  /** Rises on every change a main run publishes: a consumer ignores an older or equal revision. */
  rev: number;
  /** How main stands towards the host; lets a consumer tell "ended" from "not attached". */
  link: AgentLink;
  /**
   * Main is starting the session again on its project's connect (state `unknown`, link `connecting` meanwhile, so a
   * consumer that does not know the field reads it as not attached yet). Absent otherwise.
   */
  restoring?: true;
  /**
   * What the first waiting request is (`needs-you` only, when known): the attention inbox's reason word. Additive: a
   * consumer that does not know the field ignores it.
   */
  waiting?: 'approval' | 'question';
}

/** `evt:agent-status`: one session's status; `attention` null means the session is gone (closed). */
export interface AgentStatusPush {
  projectId: string;
  agentId: string;
  attention: AgentAttention | null;
}

/** The snapshot answer of `agent:status-watch`. */
export interface AgentStatusEntry {
  agentId: string;
  attention: AgentAttention;
}

export const ATTENTION_TITLE_LIMIT = 120;

const clip = (s: string): string => (s.length <= ATTENTION_TITLE_LIMIT ? s : `${s.slice(0, ATTENTION_TITLE_LIMIT - 1)}…`);

/** The first waiting item's title: an approval's title or the first question's header (else its text). */
export function waitingTitle(view: Pick<AgentView, 'pending'>): string | null {
  const first = Array.isArray(view.pending) ? view.pending[0] : undefined;
  if (!first) return null;
  const raw =
    first.type === 'approval'
      ? first.title
      : (first.questions?.[0]?.header || first.questions?.[0]?.text || 'Question');
  return clip(String(raw ?? '').replace(/\s+/g, ' ').trim() || (first.type === 'approval' ? 'Approval' : 'Question'));
}

const KNOWN_RUN_STATES = new Set(['starting', 'idle', 'running', 'waiting', 'ended']);

/** Everything but `rev`, which only the publisher assigns. */
export function attentionOf(
  view: Pick<AgentView, 'state' | 'pending'>,
  link: AgentLink,
): Omit<AgentAttention, 'rev'> {
  const none = { pending: 0, title: null, link };
  // Not talking to the host (yet): nothing is known about it.
  if (link === 'connecting' || link === 'other-profile') return { state: 'unknown', ...none };
  if (link === 'not-running') return { state: 'ended', ...none };
  // An older host's welcome may lack the field: degrade, never throw.
  const pending = Array.isArray(view.pending) ? view.pending.length : 0;
  if (view.state === 'ended') return { state: 'ended', ...none };
  if (pending > 0 || view.state === 'waiting') {
    const first = pending > 0 ? view.pending[0] : undefined;
    const waiting = first?.type === 'approval' ? 'approval' : first?.type === 'question' ? 'question' : undefined;
    return { state: 'needs-you', pending, title: waitingTitle(view), link, ...(waiting ? { waiting } : {}) };
  }
  if (view.state === 'running') return { state: 'running', ...none };
  if (view.state === 'idle' || view.state === 'starting') return { state: 'idle', ...none };
  return { state: KNOWN_RUN_STATES.has(String(view.state)) ? 'idle' : 'unknown', ...none };
}

/** Whether closing the tab ends something the user would want to know about. */
export function isBusy(a: Pick<AgentAttention, 'state' | 'link'> | null | undefined): boolean {
  if (!a) return false;
  if (a.state === 'needs-you' || a.state === 'running') return true;
  // Not attached: it may be running; an inert host of another profile is not ours to end.
  return a.state === 'unknown' && a.link === 'connecting';
}

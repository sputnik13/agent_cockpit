/**
 * What a Fork starts from (docs/design/agent-pane-controls.md "Fork"). A fork is a NEW tab: a new agent id whose
 * harness session starts from the source's conversation, in the source's own directory, under the same consent,
 * with the source's permissions. The source keeps its agent id, its session and its tab; nothing about it changes.
 *
 * Claude forks by argument (`--resume <source> --fork-session --session-id <new>`, built by the helper); Codex with
 * `thread/fork`; agy by the helper's own short `agy acp` (`agent-fork agy`: `session/fork`, never through a broker),
 * whose answer is a new session the new tab then loads by id like a resume. Pi is never forked here: its own
 * `fork`/`clone` move the running process to another session behind the same agent id
 * (docs/design/agent-harness-inventory.md "Pi vs the cockpit invariants").
 */
import type { AgentView } from '@shared/agent/fold';
import type { AgentLink, HarnessId } from '@shared/agent/types';

/** A Codex session id before its thread exists (`brokerManager.ts`'s PENDING_PREFIX): nothing to fork yet. */
const PENDING = 'pending-';

export interface ForkSource {
  harness: 'claude' | 'codex' | 'agy';
  /** The source's own directory: the fork runs there and nowhere else. */
  root: string;
  /** The harness session the fork starts from. */
  sessionId: string;
}

/**
 * The source of a fork of this session, or a refusal saying why it cannot be forked now. Only an attached, idle
 * session whose harness reports `fork` and that has had a conversation: a fork of a running turn would copy a half
 * written one (Claude reads the transcript the turn is still writing; Codex refuses an in-progress turn), and a
 * Claude session has no transcript before its first turn.
 */
export function forkSource(
  session: { harness: HarnessId | null; root: string; link: AgentLink; view: AgentView },
  restoring: boolean,
): ForkSource {
  const { harness, view } = session;
  if (restoring) throw new Error('this agent session is being started again; fork it once it runs');
  if (harness !== 'claude' && harness !== 'codex' && harness !== 'agy') throw new Error(`${harness === 'pi' ? 'A Pi' : 'This'} session cannot be forked`);
  if (session.link !== 'attached' || !view.session) throw new Error('the agent session is not running');
  if (view.session.capabilities.fork !== true) throw new Error('this session cannot be forked');
  if (view.state !== 'idle') throw new Error('a turn is running: fork when it has ended');
  const sessionId = view.session.sessionId;
  if (!sessionId || sessionId.startsWith(PENDING)) throw new Error('this session has no conversation to fork yet');
  if (!view.entries.some((e) => e.type === 'user' || e.type === 'item')) throw new Error('this session has no conversation to fork yet');
  if (!session.root) throw new Error("this session's directory is not known");
  return { harness, root: session.root, sessionId };
}

/**
 * What of the conversation the view shows, to tell whether a turn ran while agy made a fork (the helper's `agy acp`
 * takes seconds): the view's epoch, its session and the newest message or item. Other events (usage, limits,
 * notices) leave it.
 */
export function conversationMark(view: AgentView): string {
  const last = [...view.entries].reverse().find((e) => e.type === 'user' || e.type === 'item');
  return `${view.epoch} ${view.session?.sessionId ?? ''} ${last?.key ?? ''}`;
}

/** The new tab's title: the source's name with "(fork)", within the helper's limit (the caller clips it again). */
export function forkTitle(sourceTitle: string, fallback: string): string {
  const base = sourceTitle.replace(/\s+/g, ' ').trim() || fallback;
  return `${base.replace(/ \(fork\)$/, '')} (fork)`.slice(0, 200);
}

/** A fork whose new session did not run: it was closed again, and whatever the caller holds of `agentId` goes too. */
export class ForkFailed extends Error {
  constructor(
    readonly agentId: string,
    message: string,
  ) {
    super(message);
    this.name = 'ForkFailed';
  }
}


/**
 * One writer per grok session (docs/proposals/_active_grok-harness.md "One writer and the daemon"). grok refuses a
 * second process's `session/load` of a session another grok process holds (-32600 `held_by_other_process` [P1]), but
 * a subagent's child session, and a session held by a broker the cockpit started, are the cockpit's to keep single.
 * The decision fails closed like agy's (U4, G6): a resume or restore whose listing could not be read is refused and
 * can be retried, never launched.
 *
 * Pure: it reads only what it is given. Per HOST, never by the project a broker stores. Main's wiring (P4) calls it for
 * every grok resume, restore and restart.
 */
import { isGrokSessionId } from '@shared/agent/grok';
import type { BrokerListing } from '../broker';

export const GROK_LIST_FAILED =
  "grok was not started: the helper's list of running sessions could not be read, and a second grok on the same conversation would be a second writer. Try again.";
export const GROK_HELD_OTHER_ROOT =
  'this grok conversation is running in another directory on this host; use the tab that runs it, or close it first';
export const GROK_CHILD_SESSION =
  "that session is a subagent's own session inside a grok conversation; it is not opened on its own";
export const GROK_NOT_LISTED = "grok does not list that session for this directory, so it is not resumed";

export type GrokStartDecision = { kind: 'attach'; id: string } | { kind: 'launch' } | { kind: 'refuse'; message: string };

export interface GrokStartWant {
  root: string;
  /** The session to resume or restore; absent for a new session. */
  sessionId?: string;
  /**
   * Child session ids the host's grok brokers reported (the state line's `background.subagents` and their replays),
   * each with the broker holding its parent. A child id is never launched (GT44).
   */
  children?: ReadonlyMap<string, string>;
  /**
   * The ids `agent-threads grok <dir>` listed (ACP `session/list`, which never lists a child [P1]), when main read
   * them for this start (an earlier-session pick). Absent: not read (a restore of the tab's own session).
   */
  listed?: ReadonlySet<string>;
}

/**
 * What a grok start does. A new session launches. A child session id attaches to its parent's live broker, else is
 * refused. A session the directory's list does not hold is refused (GT50). A held session attaches to the oldest
 * live, not exited holder on the host when it runs in the named root, else refused. No listing: refused.
 */
export function grokStartDecision(listing: readonly BrokerListing[] | Error, want: GrokStartWant): GrokStartDecision {
  if (want.sessionId === undefined) return { kind: 'launch' };
  if (!isGrokSessionId(want.sessionId)) return { kind: 'refuse', message: 'that grok session id is not one grok makes' };
  if (listing instanceof Error) return { kind: 'refuse', message: GROK_LIST_FAILED };
  const live = listing.filter((b) => b.harness === 'grok' && b.live && !b.exited);
  const parent = want.children?.get(want.sessionId);
  if (parent !== undefined) {
    const holder = live.find((b) => b.id === parent);
    return holder && holder.root === want.root ? { kind: 'attach', id: holder.id } : { kind: 'refuse', message: GROK_CHILD_SESSION };
  }
  if (want.listed && !want.listed.has(want.sessionId)) return { kind: 'refuse', message: GROK_NOT_LISTED };
  const holder = live
    .filter((b) => b.sessionId === want.sessionId)
    .sort((a, b) => (a.startedAt === b.startedAt ? (a.id < b.id ? -1 : 1) : a.startedAt < b.startedAt ? -1 : 1))[0];
  if (!holder) return { kind: 'launch' };
  return holder.root === want.root ? { kind: 'attach', id: holder.id } : { kind: 'refuse', message: GROK_HELD_OTHER_ROOT };
}

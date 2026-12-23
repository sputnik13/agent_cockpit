/**
 * One writer per agy session (docs/proposals/_active_agy-harness.md "Sessions: resume, history, restore, one writer",
 * decision U4). agy refuses nothing: a second process on a held session took prompts and one of its messages was
 * missing afterwards [P]. Main's lookup in the helper's listing is the only guard, so a resume or restore of an agy
 * session whose listing could not be read is REFUSED (retryable), not launched: the safe failure is no start. This
 * deviates, in the safe direction, from Claude, Codex and Pi, which launch as before.
 *
 * A pure decision `BrokerAgentManager.liveHolder` calls for agy (every resume, restore and restart lookup); it reads
 * only the listing it is given. Per HOST, never by the project a broker stores: the helper lists every session of the
 * profile on its host, and the stored project is only where a broker was started (a moved or imported window keeps
 * it), so a project-keyed lookup would start a second writer. Whose tab a holder is, is the manager's question.
 */
import { isAgySessionId } from '@shared/agent/agy';
import type { BrokerListing } from '../broker';

/**
 * A holder of the session runs it in another directory than this start names (a symlink retargeted since, or a
 * resume from another root): the conversation is one, so a launch here would be its second writer, and attaching
 * would run this tab in a directory it did not name. Refused.
 */
export const AGY_HELD_OTHER_ROOT =
  'this Antigravity conversation is running in another directory on this host; use the tab that runs it, or close it first';

/** The text of the refusal when the listing could not be read. Retryable: the user starts the session again. */
export const AGY_LIST_FAILED =
  "Antigravity was not started: the helper's list of running sessions could not be read, and a second agy on the same conversation would lose a turn. Try again.";

export type AgyStartDecision =
  /** Attach to this broker: a live, not exited holder of the same session (the oldest one). */
  | { kind: 'attach'; id: string }
  | { kind: 'launch' }
  | { kind: 'refuse'; message: string };

export interface AgyStartWant {
  root: string;
  /** The session to resume or restore; absent for a new session. */
  sessionId?: string;
}

/**
 * What an agy start does. A new session (no session id) launches, whatever the listing. A resume, restore or restart
 * finds the holders: `live && !exited` agy brokers of the same session id on the host (any project, ANY root: agy's
 * session id names the conversation, and a root compared as text misses a symlink retargeted since). The oldest
 * holder is attached to when it runs in the root the start names, else the start is refused (`AGY_HELD_OTHER_ROOT`);
 * with no holder it launches; with no listing (the helper could not be asked) it is refused.
 */
export function agyStartDecision(listing: readonly BrokerListing[] | Error, want: AgyStartWant): AgyStartDecision {
  if (want.sessionId === undefined) return { kind: 'launch' };
  if (!isAgySessionId(want.sessionId)) return { kind: 'refuse', message: 'that Antigravity session id is not one agy makes' };
  if (listing instanceof Error) return { kind: 'refuse', message: AGY_LIST_FAILED };
  const holders = listing
    .filter((b) => b.harness === 'agy' && b.live && !b.exited && b.sessionId === want.sessionId)
    .sort((a, b) => (a.startedAt === b.startedAt ? (a.id < b.id ? -1 : 1) : a.startedAt < b.startedAt ? -1 : 1));
  const holder = holders[0];
  if (!holder) return { kind: 'launch' };
  return holder.root === want.root ? { kind: 'attach', id: holder.id } : { kind: 'refuse', message: AGY_HELD_OTHER_ROOT };
}

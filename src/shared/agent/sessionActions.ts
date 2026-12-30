/**
 * Archive, unarchive and delete an earlier session from the launcher's resume list
 * (docs/design/agent-pane-controls.md "Earlier sessions: archive, delete and Pi's list"). The harness does the work:
 * Claude through the SDK's `archiveSession`/`unarchiveSession`/`deleteSession` (this machine only), Codex
 * through `thread/archive`/`thread/unarchive`/`thread/delete` (this machine, or the host's helper). Pi has no
 * such operation. Main decides which actions a listed session offers and refuses every other one.
 */
import type { AgentSessionInfo, HarnessId } from './types';
import { unknownHarness } from './types';

export const SESSION_ACTIONS = ['archive', 'unarchive', 'delete'] as const;
export type AgentSessionAction = (typeof SESSION_ACTIONS)[number];

export const isSessionAction = (v: unknown): v is AgentSessionAction =>
  typeof v === 'string' && (SESSION_ACTIONS as readonly string[]).includes(v);

/** The refusal for a session a tab of any project holds (live, ended or remembered). */
export const SESSION_HELD_MESSAGE = 'This session is open in a tab (of this or another project). Close that tab first.';
/** The refusal for a session a resume is starting right now (any project). */
export const SESSION_STARTING_MESSAGE = 'This session is being resumed right now. Try again once it has started, after closing its tab.';
/**
 * Why an Antigravity session offers no archive or delete: ACP has no such call (only `agy conversations clean`, a CLI
 * that deletes files), so the cockpit offers neither and refuses both (docs/design/agent-harness-inventory.md).
 */
export const AGY_NO_SESSION_ACTIONS =
  "Antigravity sessions cannot be archived or deleted from the cockpit: agy's protocol has no such call.";
/**
 * What the agy list cannot see: a session open in agy's own terminal UI (or another agy process) is listed like any
 * other, and resuming it would make a second writer the cockpit does not detect.
 */
export const AGY_LIST_CAVEAT =
  "A session open in agy's own terminal UI on this host is listed too, and the cockpit cannot tell: resume only one that is not open there.";

/** A host whose helper predates the actions (or the archived listing). */
export const HELPER_TOO_OLD_FOR_SESSION_ACTIONS =
  "This host's helper is older than this app and cannot archive or delete sessions. Reconnect the project to update it.";

/**
 * Whether the launcher can list the archived sessions of a harness, which is where an archived one is unarchived.
 * Claude keeps its archive mark beside the transcript, read by the SDK on this machine only, so a remote Claude list
 * has no archive. Codex lists archived threads on either side (an old helper answers with a refusal). Pi has none.
 */
export function offersArchivedList(harness: HarnessId, remote: boolean): boolean {
  switch (harness) {
    case 'claude':
      return !remote;
    case 'codex':
      return true;
    case 'pi':
    case 'agy':
    case 'grok':
      return false;
    default:
      return unknownHarness(harness);
  }
}

/**
 * The actions a listed session offers, given what the harness on that side supports: an archived one can be
 * unarchived or deleted, any other archived or deleted. Delete is always its own action (never part of another).
 */
export function actionsFor(session: Pick<AgentSessionInfo, 'archived'>, supported: readonly AgentSessionAction[]): AgentSessionAction[] {
  const wanted: AgentSessionAction[] = session.archived ? ['unarchive', 'delete'] : ['archive', 'delete'];
  return wanted.filter((a) => supported.includes(a));
}

/** `sessions` with the actions each offers (none: the field is left out). */
export function withActions(sessions: readonly AgentSessionInfo[], supported: readonly AgentSessionAction[]): AgentSessionInfo[] {
  return sessions.map((s) => {
    const { actions: _drop, ...rest } = s;
    const actions = actionsFor(s, supported);
    return actions.length > 0 ? { ...rest, actions } : rest;
  });
}

/** `sessions` without any action for a held session (`held`: harness session ids). */
export function withoutHeldActions(sessions: readonly AgentSessionInfo[], held: ReadonlySet<string>): AgentSessionInfo[] {
  return sessions.map((s) => {
    if (!s.actions || !held.has(s.id)) return s;
    const { actions: _drop, ...rest } = s;
    return rest;
  });
}
